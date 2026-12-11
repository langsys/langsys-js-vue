// REL-1: every release is announced in the Langsys Logs channel by
// .github/scripts/announce-release.sh, run here with real bash and jq. Stand-ins for curl, npm and
// gh go first on PATH, so nothing is posted and no socket is opened. Each answers only the request
// the script must make and refuses any other, and a case fails on any refusal (spec CONF-2). The
// curl stand-in is a Mattermost: it answers 201 only to the bot's post, and records the arguments
// curl was given, the request it would send and the body.
//
// The >128 KiB case means something only on Linux, which refuses a single argument or environment
// variable over 128 KiB. macOS refuses neither, so there the case passes whatever the script does
// with the notes, and the control beside it says which platform this run is on. CI runs on Linux.

import { spawnSync } from 'node:child_process';
import {
    chmodSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
    githubWrap,
    MATTERMOST,
    MATTERMOST_CURL,
    REFUSE,
    settled,
    startedAgo,
} from '../test/helpers/release-stand-ins';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SCRIPT = join(ROOT, '.github/scripts/announce-release.sh');
const PACKAGE = 'langsys-js-vue';
const REPOSITORY = 'langsys/langsys-js-vue';
const NPM_READ = '--prefer-online --fetch-retries=0 --fetch-timeout=20000';
const ZWSP = '\u200b';
const SECRET_NAMES = Object.keys(MATTERMOST);
/** What a dry run is handed: whether each secret is set. */
const SET = Object.fromEntries(SECRET_NAMES.map((n) => [n, 'true']));

const SHIMS: Record<string, string> = {
    curl: MATTERMOST_CURL,
    // npm, answering only `npm view <package>@<version> version` with the read's flags, for the
    // package and the version the run announces (FAKE_NPM_VERSION). It takes FAKE_NPM_SLEEP seconds,
    // then misses FAKE_NPM_MISSES times as npm does (E404), then lists the version.
    npm: `#!/usr/bin/env bash
${REFUSE}
printf '%s\\n' "$*" >> "$FAKE_DIR/npm.calls"
[ -n "\${FAKE_NPM_VERSION:-}" ] && [ $# -eq 6 ] && [ "$*" = "view ${PACKAGE}@$FAKE_NPM_VERSION version ${NPM_READ}" ] || refuse "$@"
n=$(wc -l < "$FAKE_DIR/npm.calls")
if [ -n "\${FAKE_NPM_SLEEP:-}" ]; then sleep "$FAKE_NPM_SLEEP"; fi
if [ "$n" -le "\${FAKE_NPM_MISSES:-0}" ]; then echo "npm error 404 No match found" >&2; exit 1; fi
echo "$FAKE_NPM_VERSION"
`,
    // GitHub, answering only `gh api <path> --jq <filter>` for three paths of this repository, by
    // applying the filter as gh does:
    // - `releases/<FAKE_GH_RELEASE_REF>`, the release the run reads (`tags/<tag>` or `latest`):
    //   FAKE_GH_RELEASE, a release as the REST API gives it, recorded in gh.args. FAKE_GH_STATUS=404
    //   is a tag with no release; any other value is a failed read;
    // - `actions/runs/<GITHUB_RUN_ID>`, this run: started at FAKE_GH_RUN_STARTED, or a failed read
    //   with FAKE_GH_RUN_STATUS;
    // - `commits/<FAKE_GH_HEAD>/pulls`, the pull requests GitHub lists for HEAD: FAKE_DIR/pulls.json,
    //   or none, or a failed read with FAKE_GH_PULLS_STATUS.
    gh: `#!/usr/bin/env bash
${REFUSE}
printf '%s %s\\n' "$1" "$2" >> "$FAKE_DIR/gh.calls"
[ $# -eq 4 ] && [ "$1" = api ] && [ "$3" = --jq ] || refuse "$@"
case "$2" in
  "repos/${REPOSITORY}/releases/\${FAKE_GH_RELEASE_REF:-}")
    [ -n "\${FAKE_GH_RELEASE_REF:-}" ] || refuse "$@"
    printf '%s\\n' "$@" > "$FAKE_DIR/gh.args"
    if [ -n "\${FAKE_GH_STATUS:-}" ]; then echo "gh: Not Found (HTTP $FAKE_GH_STATUS)" >&2; exit 1; fi
    jq "$4" "$FAKE_GH_RELEASE" ;;
  "repos/${REPOSITORY}/actions/runs/\${GITHUB_RUN_ID:-}")
    [ -n "\${GITHUB_RUN_ID:-}" ] || refuse "$@"
    if [ -n "\${FAKE_GH_RUN_STATUS:-}" ]; then echo "gh: HTTP $FAKE_GH_RUN_STATUS" >&2; exit 1; fi
    jq -n --arg started "$FAKE_GH_RUN_STARTED" '{id: 4242, run_started_at: $started}' | jq -r "$4" ;;
  "repos/${REPOSITORY}/commits/\${FAKE_GH_HEAD:-}/pulls")
    [ -n "\${FAKE_GH_HEAD:-}" ] || refuse "$@"
    if [ -n "\${FAKE_GH_PULLS_STATUS:-}" ]; then echo "gh: HTTP $FAKE_GH_PULLS_STATUS" >&2; exit 1; fi
    if [ -f "$FAKE_DIR/pulls.json" ]; then jq -r "$4" "$FAKE_DIR/pulls.json"; else echo '[]' | jq -r "$4"; fi ;;
  *) refuse "$@" ;;
esac
`,
};

let shimDir = '';
let runs = '';
let runCount = 0;

beforeAll(() => {
    shimDir = mkdtempSync(join(tmpdir(), 'announce-shims-'));
    runs = mkdtempSync(join(tmpdir(), 'announce-runs-'));
    for (const [name, body] of Object.entries(SHIMS)) {
        writeFileSync(join(shimDir, name), body);
        chmodSync(join(shimDir, name), 0o755);
    }
});

afterAll(() => {
    rmSync(shimDir, { recursive: true, force: true });
    rmSync(runs, { recursive: true, force: true });
});

interface Release {
    tag: string | null;
    notes?: string | null;
}

interface Run {
    status: number | null;
    output: string;
    stdout: string;
    posted: { channel_id: string; message: string } | undefined;
    curlArgs: string[];
    curlHeaders: string[];
    curlUrl: string | undefined;
    curlCalls: number;
    npmCalls: string[];
    ghArgs: string[] | undefined;
    ghCalls: string[];
    /** The requests a stand-in refused as not the right one. */
    refused: string[];
    seconds: number;
}

/**
 * Fails the case on any request a stand-in refused, unless the case sends one on purpose: a
 * refusal must never pass for an answer, which the script may read as a mere warning or a miss.
 */
function expectNoRefusal(refused: string | undefined, onPurpose: boolean): string[] {
    const lines = (refused ?? '').split('\n').filter(Boolean);
    if (!onPurpose) expect(lines, 'a stand-in refused a request that is not the right one').toEqual([]);
    return lines;
}

/**
 * Runs the script as publish.yml's release run does, reading back by its tag the release the run
 * made, or, with `dryRun`, as announce-dry-run.yml does, reading the latest release or a tag. Both
 * read the release with `gh api`. `refusedOnPurpose` is for a case that sends a request a stand-in
 * refuses.
 */
function announce(
    release: Release | undefined,
    env: Record<string, string> = {},
    dryRun = false,
    refusedOnPurpose = false
): Run {
    const dir = join(runs, String(runCount++));
    mkdirSync(dir);
    const vars: Record<string, string> = {
        PATH: `${shimDir}:${process.env.PATH}`,
        HOME: dir,
        TMPDIR: dir,
        FAKE_DIR: dir,
        GITHUB_REPOSITORY: REPOSITORY,
        PACKAGE,
        NPM_WAIT_SECONDS: '0',
        NPM_POLL_SECONDS: '0.2',
        FAKE_GH_RUN_STARTED: startedAgo(42),
        ...(dryRun ? { DRY_RUN: 'true', ...SET } : MATTERMOST),
    };
    const object = {
        tag_name: release ? release.tag : 'v0.3.1',
        prerelease: false,
        body: release?.notes ?? null,
        html_url: `https://github.com/${REPOSITORY}/releases/tag/${release?.tag}`,
        name: release?.tag,
    };
    writeFileSync(join(dir, 'gh-release.json'), JSON.stringify(object));
    vars.FAKE_GH_RELEASE = join(dir, 'gh-release.json');
    if (!dryRun) vars.RELEASE_TAG = release?.tag || 'v0.3.1';
    Object.assign(vars, env);
    // The right requests: the release run reads back the release it made, by its tag, and a dry
    // run the tag it is given or the latest release; npm is asked about the version announced.
    vars.FAKE_GH_RELEASE_REF ??= vars.RELEASE_TAG ? `tags/${vars.RELEASE_TAG}` : 'latest';
    vars.FAKE_NPM_VERSION ??= (vars.RELEASE_TAG || object.tag_name || '').replace(/^v/, '');
    const started = Date.now();
    const r = spawnSync('bash', [SCRIPT], { env: vars, encoding: 'utf8', cwd: dir });
    const seconds = (Date.now() - started) / 1000;
    const read = (f: string) => (existsSync(join(dir, f)) ? readFileSync(join(dir, f), 'utf8') : undefined);
    const posted = read('curl.body');
    return {
        status: r.status,
        output: `${r.stdout}${r.stderr}`,
        stdout: r.stdout,
        posted: posted === undefined ? undefined : JSON.parse(posted),
        curlArgs: (read('curl.args') ?? '').split('\n'),
        curlHeaders: (read('curl.headers') ?? '').split('\n').filter(Boolean),
        curlUrl: read('curl.url'),
        curlCalls: (read('curl.calls') ?? '').split('\n').filter(Boolean).length,
        npmCalls: (read('npm.calls') ?? '').split('\n').filter(Boolean),
        ghArgs: read('gh.args')?.split('\n').filter(Boolean),
        ghCalls: (read('gh.calls') ?? '').split('\n').filter(Boolean),
        refused: expectNoRefusal(read('refused'), refusedOnPurpose),
        seconds,
    };
}

/**
 * The message REL-1 specifies for notes with no code fence and no @, built independently, with a
 * Duration line when the run's start is read.
 */
function expected(version: string, notes: string, duration?: number): string {
    let n = notes.replace(/\r/g, '');
    // Trailing blanks by a scan back from the end: /\s+$/ backtracks quadratically on long runs.
    let end = n.length;
    while (end > 0 && ' \t\n\v\f'.includes(n[end - 1]!)) end--;
    n = n.slice(0, end);
    const points = Array.from(n);
    if (points.length > 3000) n = points.slice(0, 3000).join('') + '…';
    return (
        `##### ${PACKAGE} - :rocket: Release v${version} successful` +
        `\n\`Version\` ${version}` +
        (duration === undefined ? '' : `\n\`Duration\` ${duration}s`) +
        `\n\`Registry\` [npm](https://www.npmjs.com/package/${PACKAGE}/v/${version})` +
        `\n\`Release notes\` [GitHub](https://github.com/${REPOSITORY}/releases/tag/v${version})` +
        (n ? `\n\n**Changes:**\n${n}` : '')
    );
}

// The two renderers Mattermost uses: its fork of marked on the web and desktop (vendored from
// mattermost/marked at the commit its webapp pins), and CommonMark in the mobile apps.
const require = createRequire(import.meta.url);
const renderMarked = require('../test/fixtures/mattermost-marked.cjs') as (markdown: string) => string;
const commonmark = require('commonmark') as {
    Parser: new () => { parse(markdown: string): unknown };
    HtmlRenderer: new () => { render(tree: unknown): string };
};
const renderCommonMark = (markdown: string) =>
    new commonmark.HtmlRenderer().render(new commonmark.Parser().parse(markdown));

/** Whether each renderer shows both links of a 0.3.1 announcement as links. */
function linksRender(message: string): { marked: boolean; commonmark: boolean } {
    const links = (html: string) =>
        html.includes(`<a href="https://www.npmjs.com/package/${PACKAGE}/v/0.3.1">npm</a>`) &&
        html.includes(`<a href="https://github.com/${REPOSITORY}/releases/tag/v0.3.1">GitHub</a>`);
    return { marked: links(renderMarked(message)), commonmark: links(renderCommonMark(message)) };
}

/** The notes as posted: everything after the `**Changes:**` line below the facts. */
function postedNotes(text: string): string {
    const changes = text.indexOf('\n\n**Changes:**\n');
    return changes === -1 ? '' : text.slice(changes + '\n\n**Changes:**\n'.length);
}

/** Notes with every hazard REL-1 names, over 128 KiB, and four-byte characters at the cut. */
function hazardousNotes(marker: string): string {
    const head = `Quotes "double" and 'single', \`touch ${marker}-backtick\`, $(touch ${marker}-subshell), \${HOME}, %s, \\n.\r\n`;
    const notes = head + '😀'.repeat(40_000) + '\r\n\r\n  \r\n';
    expect(Buffer.byteLength(notes)).toBeGreaterThan(128 * 1024);
    return notes;
}

function expectNoSecret(run: Run): void {
    for (const value of Object.values(MATTERMOST)) expect(run.output).not.toContain(value);
    expect(run.output).not.toContain('chat.example.test');
}

describe('a release is announced once npm lists it', () => {
    it('posts once as the bot, notes intact and cut on a code point, nothing evaluated, no secret shown', () => {
        const marker = join(runs, 'evaluated');
        const notes = hazardousNotes(marker);
        const run = announce({ tag: 'v0.3.1', notes });

        expect(run.status).toBe(0);
        expect(run.output).toBe('');
        expect(run.curlCalls).toBe(1);
        expect(run.posted).toEqual({
            channel_id: MATTERMOST.MATTERMOST_BOT_CHANNEL_ID,
            message: expected('0.3.1', notes),
        });
        expect(run.posted!.message).toContain(`$(touch ${marker}-subshell)`);
        expect(run.posted!.message).toMatch(/😀…$/);
        expect(run.posted!.message).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
        expect(existsSync(`${marker}-subshell`)).toBe(false);
        expect(existsSync(`${marker}-backtick`)).toBe(false);
        expect(run.curlUrl).toBe('https://chat.example.test/api/v4/posts');
        expect(run.curlHeaders).toEqual([
            'Content-Type: application/json',
            `Authorization: Bearer ${MATTERMOST.MATTERMOST_BOT_TOKEN}`,
        ]);
        expect(run.curlArgs).toEqual(
            expect.arrayContaining(['-X', 'POST', '--data-binary', '@-', '--max-time', '30', '-K'])
        );
        expect(run.curlArgs.join(' ')).toContain('-o /dev/null -w %{http_code}');
        // A recorder in front of curl finds no secret in its arguments: the URL and the token reach
        // it in a config file.
        for (const value of Object.values(MATTERMOST)) expect(run.curlArgs.join('\n')).not.toContain(value);
        expect(run.curlArgs.join('\n')).not.toContain('chat.example.test');
        expectNoSecret(run);
        expect(run.npmCalls).toEqual([`view ${PACKAGE}@0.3.1 version ${NPM_READ}`]);
        // The release the run made, read back by its tag.
        expect(run.ghArgs).toEqual(['api', `repos/${REPOSITORY}/releases/tags/v0.3.1`, '--jq', '{release: .}']);
    });

    it('control: the same notes pasted into a JSON string give a payload that does not parse', () => {
        const notes = hazardousNotes('/nonexistent');
        expect(() => JSON.parse(`{"message": "${notes}"}`)).toThrow();
    });

    it('control: the notes as one argument or one variable are refused on Linux, never on macOS', () => {
        const notes = hazardousNotes('/nonexistent');
        const asArgument = spawnSync('jq', ['-n', '--arg', 'notes', notes, '$notes | length']);
        const asVariable = spawnSync('jq', ['-n', 'env.NOTES | length'], { env: { ...process.env, NOTES: notes } });
        if (process.platform === 'linux') {
            expect((asArgument.error as NodeJS.ErrnoException | undefined)?.code).toBe('E2BIG');
            expect((asVariable.error as NodeJS.ErrnoException | undefined)?.code).toBe('E2BIG');
        } else {
            // This platform takes both, so the >128 KiB case above passed without testing the limit.
            expect(asArgument.status).toBe(0);
            expect(asVariable.status).toBe(0);
        }
    });

    it('reads long notes in linear time: whitespace runs before text, and carriage returns', () => {
        const notes = [' '.repeat(90_000) + 'x', 'line   \n'.repeat(12_000) + 'end', '\r\n'.repeat(60_000) + 'x'];
        for (const n of notes) {
            const run = announce({ tag: 'v0.3.1', notes: n });
            expect(run.seconds).toBeLessThan(5);
            expect(run.posted!.message).toBe(expected('0.3.1', n));
        }
    });

    it('cuts at 3,000 code points, not UTF-16 units, and only past them', () => {
        const at = announce({ tag: 'v0.3.1', notes: 'é'.repeat(3000) });
        const past = announce({ tag: 'v0.3.1', notes: 'é'.repeat(3001) });
        const astral = announce({ tag: 'v0.3.1', notes: '😀'.repeat(3001) });
        expect(at.posted!.message).toBe(expected('0.3.1', 'é'.repeat(3000)));
        expect(at.posted!.message).not.toContain('…');
        expect(postedNotes(past.posted!.message)).toBe(`${'é'.repeat(3000)}…`);
        expect(postedNotes(astral.posted!.message)).toBe(`${'😀'.repeat(3000)}…`);
    });

    it('ends the post at its last fact for empty notes, missing notes or notes of blank lines', () => {
        for (const notes of ['', null, '\r\n  \n\n']) {
            const run = announce({ tag: 'v0.3.1', notes });
            expect(run.posted!.message).toBe(expected('0.3.1', ''));
            expect(run.posted!.message).toMatch(/\n`Release notes` \[GitHub\]\([^)\n]*\)$/);
            expect(run.posted!.message).not.toContain('**Changes:**');
            const timed = announce({ tag: 'v0.3.1', notes }, { GITHUB_RUN_ID: '4242' });
            expect(settled(timed.posted!.message)).toBe(expected('0.3.1', '', 42));
            expect(timed.posted!.message).toMatch(/\n`Release notes` \[GitHub\]\([^)\n]*\)$/);
        }
    });

    it('lays the post out as the API’s deploy notice: the heading, the facts, then the changes', () => {
        const run = announce({ tag: 'v0.3.1', notes: 'n' }, { GITHUB_RUN_ID: '4242' });
        expect(settled(run.posted!.message).split('\n')).toEqual([
            `##### ${PACKAGE} - :rocket: Release v0.3.1 successful`,
            '`Version` 0.3.1',
            '`Duration` 42s',
            `\`Registry\` [npm](https://www.npmjs.com/package/${PACKAGE}/v/0.3.1)`,
            `\`Release notes\` [GitHub](https://github.com/${REPOSITORY}/releases/tag/v0.3.1)`,
            '',
            '**Changes:**',
            'n',
        ]);
        expect(run.output).toBe('');
    });

    it('gives the whole seconds since the run started, read from the run, as the Duration line', () => {
        for (const seconds of [42, 3725]) {
            const run = announce(
                { tag: 'v0.3.1', notes: 'n' },
                { GITHUB_RUN_ID: '4242', FAKE_GH_RUN_STARTED: startedAgo(seconds) }
            );
            expect(settled(run.posted!.message, seconds)).toBe(expected('0.3.1', 'n', seconds));
            expect(run.ghCalls).toEqual([
                `api repos/${REPOSITORY}/releases/tags/v0.3.1`,
                `api repos/${REPOSITORY}/actions/runs/4242`,
            ]);
        }
    });

    it('leaves the Duration line out, with a warning, when the run’s start cannot be read', () => {
        const run = announce({ tag: 'v0.3.1', notes: 'n' }, { GITHUB_RUN_ID: '4242', FAKE_GH_RUN_STATUS: '403' });
        expect(run.status).toBe(0);
        expect(run.posted!.message).toBe(expected('0.3.1', 'n'));
        expect(run.output).toBe(
            "::warning::The run's start could not be read with gh api, so the post has no Duration line\n"
        );
    });

    it('leaves the links above whatever the cut leaves open, so both Mattermost renderers show them', () => {
        const long = (n: number) => 'x'.repeat(n);
        const cases: [string, string][] = [
            ['a fenced code block', `Install:\n\`\`\`bash\n${long(4000)}`],
            [
                'a fence opened under a list item',
                `Changes:\n\n- Install it:\n\n  \`\`\`bash\n${`  npm install ${PACKAGE}\n`.repeat(200)}`,
            ],
            ['a fence on a list item’s marker line', `- \`\`\`bash\n${`  npm install ${PACKAGE}\n`.repeat(200)}`],
            ['a list item’s paragraph', `- ${'word '.repeat(1000)}`],
            ['a cut just after a closing fence', `\`\`\`\n${'c'.repeat(2992)}\n\`\`\`\nmore\n${long(2000)}`],
        ];
        for (const [name, notes] of cases) {
            const message = announce({ tag: 'v0.3.1', notes }).posted!.message;
            // The notes are the first 3,000 code points and the `…`, with nothing after it.
            expect(message, name).toBe(expected('0.3.1', notes));
            expect(message, name).toMatch(/…$/);
            expect(linksRender(message), name).toEqual({ marked: true, commonmark: true });
        }

        // Control: the same post with the links below the notes renders them as code in CommonMark
        // where the cut leaves a fence open at the margin. The fork shows a fence left open at the
        // end of a post as plain text, so only CommonMark can fail it; inside a list item, links at
        // the margin after a blank line end the item and its fence, so those cases cannot fail it.
        for (const [name, notes] of [cases[0]!, cases[4]!]) {
            const lines = announce({ tag: 'v0.3.1', notes }).posted!.message.split('\n');
            const blank = lines.indexOf('');
            const below = [lines[0], ...lines.slice(blank + 1), '', ...lines.slice(1, blank)].join('\n');
            expect(linksRender(below), name).toEqual({ marked: true, commonmark: false });
        }
    });

    it('neutralizes every @all, @channel and @here, in any case, and no other @ word', () => {
        const mentions = ['@channel', '@Here', '@ALL:', '@allison', '_@here_', 'x.@channel', 'dev@here.example'];
        const others = ['@babel/core', '@vue/runtime-core', '@chan', '@her'];
        const run = announce({ tag: 'v0.3.1', notes: [...mentions, ...others].join(' ') });
        const neutralized = mentions.map((m) => m.replace(/@(all|channel|here)/i, `@${ZWSP}$1`));
        expect(postedNotes(run.posted!.message)).toBe([...neutralized, ...others].join(' '));
    });

    it('neutralizes a mention whose @ or letters are character references, which Mattermost decodes first', () => {
        const mentions = [
            '&#64;channel',
            '&#x040;here',
            '&commat;all',
            '@&#99;hannel',
            '&#X40;ALL',
            '&#0064;Here',
            '@&#x68;&#101;RE',
            '&#x40;&#x63;&#x68;&#x61;&#x6E;&#x6E;&#x65;&#x6C;',
            // An upper-case letter as its reference: C, then H.
            '@&#67;HANNEL',
            '&#64;&#x48;ere',
            // Past the eight digits the server reads, still quieted.
            '&#0000000000064;all',
        ];
        const others = [
            '&#64;babel/core',
            '&#x40;her',
            '@&#99;han',
            '&#65;all',
            '&#64 channel',
            // Without its ; a reference is plain text, which notifies no one.
            '&#64channel',
            '&#x40here',
            '@&#99hannel',
            '&commatall',
        ];
        const run = announce({ tag: 'v0.3.1', notes: [...mentions, ...others].join(' ') });
        // The zero-width space goes after the @ as written.
        const neutralized = mentions.map((m) => m.replace(/^(@|&#0*64;|&#x0*40;|&commat;)/i, `$1${ZWSP}`));
        expect(postedNotes(run.posted!.message)).toBe([...neutralized, ...others].join(' '));
    });

    it('neutralizes what the cut leaves: notes cut after @all', () => {
        const run = announce({ tag: 'v0.3.1', notes: `${'x'.repeat(2996)}@allison` });
        expect(postedNotes(run.posted!.message)).toBe(`${'x'.repeat(2996)}@${ZWSP}all…`);
    });

    it('waits for npm to list the version, then announces it', () => {
        const run = announce({ tag: 'v0.3.1', notes: 'n' }, { FAKE_NPM_MISSES: '2', NPM_WAIT_SECONDS: '5' });
        expect(run.npmCalls).toHaveLength(3);
        expect(run.curlCalls).toBe(1);
        expect(run.output).toBe('');
    });

    it('announces with a warning when npm never lists it in time, since the publish succeeded', () => {
        const run = announce({ tag: 'v0.3.1', notes: 'n' }, { FAKE_NPM_MISSES: '100', NPM_WAIT_SECONDS: '2' });
        expect(run.status).toBe(0);
        expect(run.npmCalls.length).toBeGreaterThanOrEqual(2);
        expect(run.output).toContain(`::warning::npm does not list ${PACKAGE}@0.3.1 after 2s`);
        expect(run.curlCalls).toBe(1);
    });

    it('counts a slow registry’s reads against the one deadline', () => {
        const run = announce(
            { tag: 'v0.3.1', notes: 'n' },
            { FAKE_NPM_MISSES: '100', FAKE_NPM_SLEEP: '1.5', NPM_WAIT_SECONDS: '1' }
        );
        expect(run.npmCalls).toHaveLength(1);
        expect(run.output).toContain('::warning::npm does not list');
        expect(run.curlCalls).toBe(1);
        expect(run.seconds).toBeLessThan(5);
    });
});

describe('an announcement never fails a release', () => {
    it('Mattermost answering 500 warns, naming no host and no secret', () => {
        const run = announce({ tag: 'v0.3.1', notes: 'n' }, { FAKE_CURL_STATUS: '500' });
        expect(run.status).toBe(0);
        expect(run.output).toBe(
            '::warning::The release could not be announced in Langsys Logs (curl exit 0, HTTP 500)\n'
        );
        expectNoSecret(run);
    });

    it('nothing listening warns, and curl’s own error, which names the host, is not shown', () => {
        const run = announce({ tag: 'v0.3.1', notes: 'n' }, { FAKE_CURL_EXIT: '7' });
        expect(run.status).toBe(0);
        expect(run.output).toBe(
            '::warning::The release could not be announced in Langsys Logs (curl exit 7, HTTP 000)\n'
        );
        expectNoSecret(run);
    });

    it('a request Mattermost refuses warns: a wrong token, a wrong channel', () => {
        const token = announce({ tag: 'v0.3.1', notes: 'n' }, { MATTERMOST_BOT_TOKEN: 'another-token' }, false, true);
        const channel = announce(
            { tag: 'v0.3.1', notes: 'n' },
            { MATTERMOST_BOT_CHANNEL_ID: 'another-channel' },
            false,
            true
        );
        expect(token.output).toContain('(curl exit 0, HTTP 401)');
        expect(channel.output).toContain('(curl exit 0, HTTP 400)');
        expect(token.refused).toEqual(['curl: Mattermost answered 401']);
        expect(channel.refused).toEqual(['curl: Mattermost answered 400']);
    });

    it('with a secret missing it warns, naming it, and posts nothing, without waiting for npm', () => {
        for (const name of SECRET_NAMES) {
            const run = announce({ tag: 'v0.3.1', notes: 'n' }, { [name]: '' });
            expect(run.status).toBe(0);
            expect(run.output).toBe(
                `::warning::Not set for this run: ${name}; the release was not announced in Langsys Logs\n`
            );
            expect(run.curlCalls).toBe(0);
            expect(run.npmCalls).toHaveLength(0);
        }
    });

    it('posts to the API root with or without a trailing slash', () => {
        const run = announce(
            { tag: 'v0.3.1', notes: 'n' },
            { MATTERMOST_BASE_URL: `${MATTERMOST.MATTERMOST_BASE_URL}/` }
        );
        expect(run.curlUrl).toBe('https://chat.example.test/api/v4/posts');
        expect(run.output).toBe('');
    });

    it('a release it cannot read warns and posts nothing', () => {
        const run = announce({ tag: null, notes: 'n' });
        expect(run.status).toBe(0);
        expect(run.output).toContain('::warning::The release names no tag');
        expect(run.curlCalls).toBe(0);
    });

    it('a release it cannot read back warns and posts nothing, a tag with no release included', () => {
        for (const status of ['404', '500']) {
            const run = announce({ tag: 'v0.3.1', notes: 'n' }, { FAKE_GH_STATUS: status });
            expect(run.status).toBe(0);
            expect(run.output).toBe('::warning::The release could not be read with gh api\n');
            expect(run.curlCalls).toBe(0);
        }
    });

    it('with no tag to announce it warns and posts nothing', () => {
        const run = announce({ tag: 'v0.3.1', notes: 'n' }, { RELEASE_TAG: '' });
        expect(run.status).toBe(0);
        expect(run.output).toBe('::warning::No release tag was given to announce\n');
        expect(run.ghArgs).toBeUndefined();
        expect(run.curlCalls).toBe(0);
    });
});

describe('a failed release posts a failure notice', () => {
    const RUN = `\`Run\` [4242](https://github.com/${REPOSITORY}/actions/runs/4242)`;
    const HEADING = `##### ${PACKAGE} - :rotating_light: Release`;

    /**
     * The failure-notice job's step, in a checkout whose HEAD's message is `message`. With `pull`,
     * GitHub lists HEAD as that pull request's merge commit.
     */
    function notice(
        message: string,
        env: Record<string, string> = {},
        dryRun = false,
        pull?: { number: number; body: string }
    ) {
        const dir = join(runs, String(runCount++));
        mkdirSync(dir);
        const git = (...args: string[]) =>
            spawnSync('git', args, {
                cwd: dir,
                encoding: 'utf8',
                env: {
                    ...process.env,
                    GIT_CONFIG_GLOBAL: '/dev/null',
                    GIT_CONFIG_NOSYSTEM: '1',
                    GIT_AUTHOR_NAME: 'Release Test',
                    GIT_AUTHOR_EMAIL: 'release-test@example.test',
                    GIT_COMMITTER_NAME: 'Release Test',
                    GIT_COMMITTER_EMAIL: 'release-test@example.test',
                },
            });
        git('init', '-q', '-b', 'main');
        writeFileSync(join(dir, 'message'), message);
        git('commit', '-q', '--allow-empty', '--cleanup=verbatim', '-F', 'message');
        const head = git('rev-parse', 'HEAD').stdout.trim();
        if (pull) {
            const merged = { ...pull, merge_commit_sha: head, merged_at: '2026-12-11T17:22:20Z' };
            writeFileSync(join(dir, 'pulls.json'), JSON.stringify([merged]));
        }
        const r = spawnSync('bash', [SCRIPT], {
            cwd: dir,
            encoding: 'utf8',
            env: {
                PATH: `${shimDir}:${process.env.PATH}`,
                HOME: dir,
                TMPDIR: dir,
                FAKE_DIR: dir,
                FAKE_GH_HEAD: head,
                FAKE_GH_RUN_STARTED: startedAgo(42),
                GITHUB_REPOSITORY: REPOSITORY,
                GITHUB_RUN_ID: '4242',
                PACKAGE,
                FAILED_JOB: 'Release',
                ...(dryRun ? { DRY_RUN: 'true', ...SET } : MATTERMOST),
                ...env,
            },
        });
        const read = (f: string) => (existsSync(join(dir, f)) ? readFileSync(join(dir, f), 'utf8') : undefined);
        const posted = read('curl.body');
        return {
            status: r.status,
            stdout: r.stdout,
            output: `${r.stdout}${r.stderr}`,
            head,
            posted: posted === undefined ? undefined : JSON.parse(posted),
            curlArgs: (read('curl.args') ?? '').split('\n'),
            curlCalls: (read('curl.calls') ?? '').split('\n').filter(Boolean).length,
            npmCalls: (read('npm.calls') ?? '').split('\n').filter(Boolean),
            ghCalls: (read('gh.calls') ?? '').split('\n').filter(Boolean),
            refused: expectNoRefusal(read('refused'), false),
        };
    }

    it('posts once as the bot, naming the version once the run has it, the job that failed and the run', () => {
        const run = notice('Fix A\n\n[skip notification]', { RELEASE_VERSION: '0.3.1' });
        expect(run.status).toBe(0);
        expect(run.output).toBe('');
        expect(run.curlCalls).toBe(1);
        expect(run.posted!.channel_id).toBe(MATTERMOST.MATTERMOST_BOT_CHANNEL_ID);
        expect(settled(run.posted!.message)).toBe(
            `${HEADING} v0.3.1 failed\n\`Version\` 0.3.1\n\`Failed at\` Release\n${RUN}\n\`Duration\` 42s`
        );
        for (const secret of Object.values(MATTERMOST)) expect(run.curlArgs.join('\n')).not.toContain(secret);
        // It reads neither npm nor the release, which a failed run may not have, only the run's start
        // and the pull request that merged HEAD, whose body holds a directive line.
        expect(run.npmCalls).toEqual([]);
        expect(run.ghCalls).toEqual([
            `api repos/${REPOSITORY}/commits/${run.head}/pulls`,
            `api repos/${REPOSITORY}/actions/runs/4242`,
        ]);

        const early = notice('Fix A', { FAILED_JOB: 'Tests' });
        expect(settled(early.posted!.message)).toBe(`${HEADING} failed\n\`Failed at\` Tests\n${RUN}\n\`Duration\` 42s`);
        // HEAD's body holds no directive line, so its pull request is not looked up.
        expect(early.ghCalls).toEqual([`api repos/${REPOSITORY}/actions/runs/4242`]);
    });

    it('leaves the Duration line out, with a warning, when the run’s start cannot be read', () => {
        const run = notice('Fix A', { RELEASE_VERSION: '0.3.1', FAKE_GH_RUN_STATUS: '403' });
        expect(run.posted!.message).toBe(`${HEADING} v0.3.1 failed\n\`Version\` 0.3.1\n\`Failed at\` Release\n${RUN}`);
        expect(run.output).toBe(
            "::warning::The run's start could not be read with gh api, so the post has no Duration line\n"
        );
    });

    it('never fails anything: Mattermost answering 500, or nothing listening, warns naming no host or secret', () => {
        for (const [env, warning] of [
            [{ FAKE_CURL_STATUS: '500' }, 'curl exit 0, HTTP 500'],
            [{ FAKE_CURL_EXIT: '7' }, 'curl exit 7, HTTP 000'],
        ] as const) {
            const run = notice('Fix A', env);
            expect(run.status).toBe(0);
            expect(run.output).toBe(`::warning::The failure notice could not be posted in Langsys Logs (${warning})\n`);
        }
    });

    it('posts nothing for a merge carrying [bump:none], which releases nothing', () => {
        const run = notice('Fix a typo\n\n[bump:none]');
        expect(run.status).toBe(0);
        expect(run.curlCalls).toBe(0);
        // Control: the same merge without it posts.
        expect(notice('Fix a typo').curlCalls).toBe(1);
    });

    it('reads HEAD’s markers through its pull request: a marker the wrap left alone on a line holds nothing', () => {
        const sentence = 'Fix a typo. Nothing here holds this merge back; a merge that would says [bump:none]';
        const pull = { number: 5, body: `${sentence}\n` };
        const merge = `Fix a typo (#5)\n\n${githubWrap(pull.body)}`;
        // The merge commit holds the marker alone on a line, the description in a sentence.
        expect(merge.split('\n')).toContain('[bump:none]');
        expect(notice(merge, {}, false, pull).curlCalls).toBe(1);
        // Control: with no pull request to read, the merge commit's line holds the release.
        expect(notice(merge).curlCalls).toBe(0);
        // A lookup that fails posts the notice: a merge that held may be reported, but a failed
        // release is never missed.
        const failed = notice(merge, { FAKE_GH_PULLS_STATUS: '500' });
        expect(failed.curlCalls).toBe(1);
        // gh's own error follows it, for whoever reads the log.
        expect(failed.output).toBe(
            '::warning::The pull request that merged HEAD could not be looked up with gh api, so the failure notice is posted whatever its markers say\ngh: HTTP 500\n'
        );
    });

    it('in a dry run prints the notice and posts nothing', () => {
        const run = notice('Fix A', { RELEASE_VERSION: '0.3.1' }, true);
        expect(run.status).toBe(0);
        expect(run.curlCalls).toBe(0);
        expect(run.stdout).toContain('"channel_id": "<MATTERMOST_BOT_CHANNEL_ID>"');
        expect(run.stdout).toContain(`Release v0.3.1 failed\\n\`Version\` 0.3.1\\n\`Failed at\` Release\\n${RUN}`);
    });
});

describe('the dry run', () => {
    const stopped = /^::stop-commands::([0-9a-f]{32})\n([\s\S]*)\n::\1::$/m;

    it('reads the latest release in the event’s shape and prints the payload with workflow commands stopped', () => {
        const notes = 'Fixed "this" and $(that).\r\n::error::x\n::warning file=a::y';
        const run = announce({ tag: 'v0.3.0', notes }, {}, true);
        expect(run.status).toBe(0);
        expect(run.ghArgs).toEqual(['api', `repos/${REPOSITORY}/releases/latest`, '--jq', '{release: .}']);
        expect(run.output).toContain('Dry run: nothing is posted.');
        for (const name of SECRET_NAMES) expect(run.output).toContain(`${name} is set.`);
        expect(run.output).toContain(`npm lists ${PACKAGE}@0.3.0.`);
        const block = run.stdout.match(stopped)?.[2] ?? '';
        const [payload, message] = block.replace(/^Payload:\n/, '').split('\nMessage as posted:\n');
        // The channel shows as its secret's name: a run outside GitHub has no log masking.
        expect(JSON.parse(payload!)).toEqual({
            channel_id: '<MATTERMOST_BOT_CHANNEL_ID>',
            message: expected('0.3.0', notes),
        });
        expect(message).toBe(expected('0.3.0', notes));
        // Every `::` line of the notes is inside the stopped block, none outside it.
        expect(run.stdout.replace(stopped, '')).not.toMatch(/^::(error|warning)/m);
        expect(run.curlCalls).toBe(0);
    });

    it('stops workflow commands under a token of its own each run', () => {
        const a = announce({ tag: 'v0.3.0', notes: 'n' }, {}, true);
        const b = announce({ tag: 'v0.3.0', notes: 'n' }, {}, true);
        expect(a.stdout.match(stopped)?.[1]).toBeTruthy();
        expect(a.stdout.match(stopped)?.[1]).not.toBe(b.stdout.match(stopped)?.[1]);
    });

    it('reads the tag it is given, and says which secrets are missing and when npm does not list it', () => {
        const run = announce(
            { tag: 'v0.2.1', notes: 'n' },
            {
                RELEASE_TAG: 'v0.2.1',
                MATTERMOST_BOT_TOKEN: 'false',
                MATTERMOST_BOT_CHANNEL_ID: '',
                FAKE_NPM_MISSES: '1',
            },
            true
        );
        expect(run.status).toBe(0);
        expect(run.ghArgs!.slice(0, 2)).toEqual(['api', `repos/${REPOSITORY}/releases/tags/v0.2.1`]);
        expect(run.output).toContain('MATTERMOST_BASE_URL is set.');
        expect(run.output).toContain('MATTERMOST_BOT_TOKEN is missing.');
        expect(run.output).toContain('MATTERMOST_BOT_CHANNEL_ID is missing.');
        expect(run.output).toContain(`npm does not list ${PACKAGE}@0.2.1.`);
        expect(run.npmCalls).toHaveLength(1);
    });

    it('reads a tag with no release as one with empty notes', () => {
        const run = announce(undefined, { RELEASE_TAG: 'v0.3.0', FAKE_GH_STATUS: '404' }, true);
        expect(run.status).toBe(0);
        expect(run.stdout.match(stopped)?.[2]).toContain(`Message as posted:\n${expected('0.3.0', '')}`);
    });

    it('fails when it cannot read the release, so CI shows a step a release would swallow', () => {
        const run = announce(undefined, { FAKE_GH_STATUS: '401' }, true);
        expect(run.status).toBe(1);
        expect(run.output).toContain('::error::The release could not be read with gh api');
        expect(run.curlCalls).toBe(0);
    });
});

describe('the workflows', () => {
    const workflow = (name: string) => readFileSync(join(ROOT, '.github/workflows', name), 'utf8');
    const script = readFileSync(SCRIPT, 'utf8');
    const packageName = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).name as string;

    /** The step that runs the script in a workflow, from its `- name:` to the next step or the end. */
    function announceStep(text: string): string {
        const run = text.indexOf('run: bash .github/scripts/announce-release.sh');
        expect(run).toBeGreaterThan(-1);
        const start = text.lastIndexOf('\n      - ', run);
        const next = text.indexOf('\n      - ', run);
        return text.slice(start + 1, next === -1 ? undefined : next);
    }

    /** The step's `env:` as name → value. */
    function stepEnv(step: string): Record<string, string> {
        const block = step
            .slice(step.indexOf('\n        env:\n') + 1)
            .split('\n')
            .slice(1);
        const env: Record<string, string> = {};
        for (const line of block) {
            const m = line.match(/^ {10}([A-Z_]+): (.*)$/);
            if (!m) break;
            env[m[1]!] = m[2]!;
        }
        return env;
    }

    /** Every name a step sets is one the script reads, and the package is this one. */
    function expectWiredToScript(env: Record<string, string>): void {
        for (const name of Object.keys(env).filter((n) => !n.startsWith('GH_'))) {
            expect(script, `the script reads ${name}`).toMatch(new RegExp(`\\b${name}\\b`));
        }
        expect(env.PACKAGE).toBe(packageName);
    }

    it('the script carries no invisible character: the zero-width space it adds is written as \\u200b', () => {
        expect(script).toContain('"\\(.at)\\u200b\\(.w)"');
        expect(script).not.toMatch(/[\u200b-\u200f\u2060\ufeff]/);
    });

    it('no workflow hands a step the notes, or the event or context that holds them', () => {
        // github.event.release.body, github.event.pull_request.body and
        // github.event.head_commit.message (a merge's summary), toJSON(github.event.release),
        // github.event.release['body'], toJSON(github), github['event'] and a step output named
        // summary all carry the notes; github.token and github.event_name do not.
        const notes = /github\s*(\.\s*event\b|\[|\))|release\.body|\bNOTES\b|outputs\.summary/i;
        for (const leak of [
            '${{ github.event.release.body }}',
            '${{ github.event.pull_request.body }}',
            '${{ github.event.head_commit.message }}',
            '${{ toJSON(github.event.commits) }}',
            '${{ github.event.commits[0].message }}',
            '${{ toJSON(github.event.release) }}',
            "${{ github.event.release['body'] }}",
            '${{ toJSON(github) }}',
            "${{ github['event'] }}",
            '${{ steps.plan.outputs.summary }}',
        ]) {
            expect(leak).toMatch(notes);
        }
        expect('${{ github.token }}').not.toMatch(notes);
        expect("${{ github.event_name == 'push' }}").not.toMatch(notes);
        const names = readdirSync(join(ROOT, '.github/workflows')).filter((n) => /\.ya?ml$/.test(n));
        expect(names).toEqual(expect.arrayContaining(['publish.yml', 'ci.yml', 'announce-dry-run.yml']));
        for (const name of names) expect(workflow(name), name).not.toMatch(notes);
    });

    it('publish.yml announces last, after the publish, the tag and the release, never failing the release', () => {
        const publish = workflow('publish.yml');
        const from = publish.indexOf('\n  release:\n');
        const release = publish.slice(from, publish.indexOf('\n  release-failed:\n', from));
        const step = announceStep(release);
        const steps = release.slice(release.indexOf('    steps:\n')).split('\n      - ').slice(1);
        expect(steps[steps.length - 1]!.trimEnd()).toBe(step.slice('      - '.length).trimEnd());
        expect(steps[steps.length - 2]).toMatch(/\n {8}run: bash \.github\/scripts\/release-publish\.sh\n/);
        expect(step).toMatch(/\n {8}if: success\(\) && /);
        expect(step).not.toMatch(/always\(\)/);
        expect(step).toMatch(/\n {8}continue-on-error: true\n/);
        // The step's limit, not the job's (only a step's honours continue-on-error), longer than the
        // script's five-minute wait for npm.
        const minutes = Number(step.match(/\n {8}timeout-minutes: (\d+)\n/)?.[1]);
        expect(minutes).toBeGreaterThan(5);
        expect(release.slice(0, release.indexOf('    steps:\n'))).not.toContain('timeout-minutes');
        const env = stepEnv(step);
        expect(Object.keys(env).sort()).toEqual(['GH_TOKEN', 'PACKAGE', 'RELEASE_TAG', ...SECRET_NAMES].sort());
        expect(env.RELEASE_TAG).toBe('${{ steps.plan.outputs.tag }}');
        expect(env.GH_TOKEN).toBe('${{ github.token }}');
        for (const name of SECRET_NAMES) expect(env[name]).toBe(`\${{ secrets.${name} }}`);
        expectWiredToScript(env);
    });

    it('the dry run runs on every push and pull request, and by hand for a tag, handed no secret', () => {
        const dryRun = workflow('announce-dry-run.yml');
        expect(dryRun.slice(dryRun.indexOf('\non:'), dryRun.indexOf('\njobs:'))).toBe(
            "\non:\n  push:\n  pull_request:\n  workflow_dispatch:\n    inputs:\n      tag:\n        description: Release tag, such as v0.3.0 (empty for the latest release)\n        required: false\n        default: ''\n"
        );
        // It reads its own run's start for the Duration line.
        expect(dryRun).toContain('\n    permissions:\n      contents: read\n      actions: read\n    steps:');
        const env = stepEnv(announceStep(dryRun));
        expect(env.DRY_RUN).toBe("'true'");
        expect(env.RELEASE_TAG).toBe('${{ inputs.tag }}');
        expect(env.GH_TOKEN).toBe('${{ github.token }}');
        for (const name of SECRET_NAMES) expect(env[name]).toBe(`\${{ secrets.${name} != '' }}`);
        expect(dryRun).not.toMatch(/secrets\.[A-Z_]+ \}\}/);
        expectWiredToScript(env);
    });
});

// CONF-2 counts these tests only if the stand-ins refuse every request but the right one. Each
// stand-in is called here directly: once with the right request, which it answers, then with near
// misses, each of which it refuses and records.
describe('the stand-ins refuse every request but the right one', () => {
    const HEAD = 'c'.repeat(40);

    /**
     * A call in a world with release v0.3.1, on npm too, run 4242, started at 08:00, and HEAD,
     * which pull request #4 merged.
     */
    function call(tool: string, args: string[], input = '') {
        const dir = join(runs, String(runCount++));
        mkdirSync(dir);
        writeFileSync(join(dir, 'gh-release.json'), JSON.stringify({ tag_name: 'v0.3.1', body: 'n' }));
        writeFileSync(
            join(dir, 'pulls.json'),
            JSON.stringify([{ number: 4, body: 'b', merge_commit_sha: HEAD, merged_at: '2027-01-15T08:00:00Z' }])
        );
        const r = spawnSync(join(shimDir, tool), args, {
            encoding: 'utf8',
            input,
            env: {
                PATH: process.env.PATH,
                FAKE_DIR: dir,
                FAKE_GH_RELEASE: join(dir, 'gh-release.json'),
                FAKE_GH_RELEASE_REF: 'tags/v0.3.1',
                FAKE_NPM_VERSION: '0.3.1',
                GITHUB_RUN_ID: '4242',
                FAKE_GH_RUN_STARTED: '2027-01-15T08:00:00Z',
                FAKE_GH_HEAD: HEAD,
            },
        });
        const read = (f: string) => (existsSync(join(dir, f)) ? readFileSync(join(dir, f), 'utf8') : '');
        return {
            status: r.status,
            stdout: r.stdout,
            refused: read('refused').split('\n').filter(Boolean).length,
            posts: read('posts').split('\n').filter(Boolean),
        };
    }

    it('npm answers only a read of the version announced, with its flags', () => {
        const flags = NPM_READ.split(' ');
        expect(call('npm', ['view', `${PACKAGE}@0.3.1`, 'version', ...flags])).toMatchObject({
            status: 0,
            stdout: '0.3.1\n',
            refused: 0,
        });
        for (const args of [
            ['view', 'langsys-js-typescript@0.3.1', 'version', ...flags],
            ['view', `${PACKAGE}@0.3.0`, 'version', ...flags],
            ['view', `${PACKAGE}@0.3.1`, 'version'],
            ['view', `${PACKAGE}@0.3.1`, 'version', '--fetch-retries=0', '--fetch-timeout=20000'],
            ['view', `${PACKAGE}@0.3.1`, 'version', '--prefer-online', '--fetch-timeout=20000'],
            ['view', `${PACKAGE}`, 'versions', '--json', ...flags],
            ['publish', '--provenance'],
        ]) {
            expect(call('npm', args), args.join(' ')).toMatchObject({ status: 1, stdout: '', refused: 1 });
        }
    });

    it('GitHub answers only a read of the release the run announces', () => {
        const path = `repos/${REPOSITORY}/releases/tags/v0.3.1`;
        expect(call('gh', ['api', path, '--jq', '.tag_name'])).toMatchObject({
            status: 0,
            stdout: '"v0.3.1"\n',
            refused: 0,
        });
        for (const args of [
            ['api', 'repos/langsys/langsys-js-react/releases/tags/v0.3.1', '--jq', '.'],
            ['api', `repos/${REPOSITORY}/releases/tags/v0.3.0`, '--jq', '.'],
            ['api', `repos/${REPOSITORY}/releases/latest`, '--jq', '.'],
            ['api', path, '--jq', '.', '--method', 'DELETE'],
            ['api', '--method', 'PATCH', path, '-f', 'body=x'],
            ['release', 'view', 'v0.3.1', '--repo', REPOSITORY],
        ]) {
            expect(call('gh', args), args.join(' ')).toMatchObject({ status: 1, stdout: '', refused: 1 });
        }
    });

    it('GitHub answers only a read of this run’s start and of the pull requests listed for HEAD', () => {
        const run = `repos/${REPOSITORY}/actions/runs/4242`;
        expect(call('gh', ['api', run, '--jq', '.run_started_at'])).toMatchObject({
            status: 0,
            stdout: '2027-01-15T08:00:00Z\n',
            refused: 0,
        });
        const pulls = `repos/${REPOSITORY}/commits/${HEAD}/pulls`;
        expect(call('gh', ['api', pulls, '--jq', '.[0].number'])).toMatchObject({
            status: 0,
            stdout: '4\n',
            refused: 0,
        });
        for (const args of [
            ['api', `repos/${REPOSITORY}/actions/runs/4243`, '--jq', '.run_started_at'],
            ['api', 'repos/langsys/langsys-js-react/actions/runs/4242', '--jq', '.run_started_at'],
            ['api', `repos/${REPOSITORY}/actions/runs`, '--jq', '.'],
            ['api', run, '--jq', '.run_started_at', '--method', 'DELETE'],
            ['api', `repos/${REPOSITORY}/commits/${'d'.repeat(40)}/pulls`, '--jq', '.'],
            ['api', `repos/langsys/langsys-js-react/commits/${HEAD}/pulls`, '--jq', '.'],
            ['api', `repos/${REPOSITORY}/commits/${HEAD}`, '--jq', '.'],
        ]) {
            expect(call('gh', args), args.join(' ')).toMatchObject({ status: 1, stdout: '', refused: 1 });
        }
    });

    it('Mattermost answers 201 only to the bot’s post in the channel, and keeps only that post', () => {
        const dir = join(runs, String(runCount++));
        mkdirSync(dir);
        const config = (url: string, token: string) => {
            const file = join(dir, `config-${runCount++}`);
            writeFileSync(
                file,
                `url = ${JSON.stringify(url)}\nheader = ${JSON.stringify(`Authorization: Bearer ${token}`)}\n`
            );
            return file;
        };
        const posts = `${MATTERMOST.MATTERMOST_BASE_URL}/posts`;
        const right = config(posts, MATTERMOST.MATTERMOST_BOT_TOKEN);
        const body = JSON.stringify({ channel_id: MATTERMOST.MATTERMOST_BOT_CHANNEL_ID, message: 'hello' });
        const post = (method: string, file: string, type: string, payload: string) =>
            call(
                'curl',
                [
                    '-s',
                    '-o',
                    '/dev/null',
                    '-w',
                    '%{http_code}',
                    '-X',
                    method,
                    '-H',
                    type,
                    '--data-binary',
                    '@-',
                    '-K',
                    file,
                ],
                payload
            );
        expect(post('POST', right, 'Content-Type: application/json', body)).toMatchObject({
            stdout: '201',
            refused: 0,
            posts: [body],
        });
        for (const [answer, request] of [
            ['405', post('PUT', right, 'Content-Type: application/json', body)],
            [
                '404',
                post(
                    'POST',
                    config(`${MATTERMOST.MATTERMOST_BASE_URL}/hooks/x`, MATTERMOST.MATTERMOST_BOT_TOKEN),
                    'Content-Type: application/json',
                    body
                ),
            ],
            ['401', post('POST', config(posts, 'another-token'), 'Content-Type: application/json', body)],
            ['415', post('POST', right, 'Content-Type: text/plain', body)],
            [
                '400',
                post(
                    'POST',
                    right,
                    'Content-Type: application/json',
                    JSON.stringify({ channel_id: 'another-channel', message: 'hello' })
                ),
            ],
            [
                '400',
                post(
                    'POST',
                    right,
                    'Content-Type: application/json',
                    JSON.stringify({ channel_id: MATTERMOST.MATTERMOST_BOT_CHANNEL_ID, message: 'hello', props: {} })
                ),
            ],
            [
                '400',
                post(
                    'POST',
                    right,
                    'Content-Type: application/json',
                    JSON.stringify({ channel_id: MATTERMOST.MATTERMOST_BOT_CHANNEL_ID, message: 1 })
                ),
            ],
        ] as const) {
            expect(request).toMatchObject({ stdout: answer, refused: 1, posts: [] });
        }
    });
});
