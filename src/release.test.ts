// REL-2: every push to main is released by .github/workflows/publish.yml, which runs
// .github/scripts/release-plan.sh (the version, summary and notification), release-publish.sh
// (the npm publish, then the tag and GitHub release) and announce-release.sh (REL-1), and on a
// pull request a dry run of the plan and check-merge-settings.sh. They run here with real bash,
// git and jq, against git histories built in the test, behind stand-ins for npm (a registry), gh
// (GitHub's releases and the repository's settings) and curl (Mattermost). The version vectors
// give what the Langsys API's deploy-server.sh (_directive_lines, _bump_marker) gives for the
// same messages.

import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SCRIPTS = join(ROOT, '.github/scripts');
const PLAN = join(SCRIPTS, 'release-plan.sh');
const PUBLISH = join(SCRIPTS, 'release-publish.sh');
const ANNOUNCE = join(SCRIPTS, 'announce-release.sh');
const SETTINGS = join(SCRIPTS, 'check-merge-settings.sh');
const PACKAGE = 'langsys-js-vue';
const REPOSITORY = 'langsys/langsys-js-vue';
const MATTERMOST = {
    MATTERMOST_BASE_URL: 'https://chat.example.test/api/v4',
    MATTERMOST_BOT_TOKEN: 'bot-token-not-to-print',
    MATTERMOST_BOT_CHANNEL_ID: 'channel-id-not-to-print',
};

/**
 * The git binary itself, first on every PATH here: on macOS, /usr/bin/git is a launcher that
 * costs each call several times what git does.
 */
const GIT_DIR = spawnSync('git', ['--exec-path'], { encoding: 'utf8' }).stdout.trim();
const PATH = `${GIT_DIR}:${process.env.PATH}`;

/** Git with no user or system configuration, so a signing or hook setting cannot reach a test. */
const GIT_ENV = {
    GIT_AUTHOR_NAME: 'Release Test',
    GIT_AUTHOR_EMAIL: 'release-test@example.test',
    GIT_COMMITTER_NAME: 'Release Test',
    GIT_COMMITTER_EMAIL: 'release-test@example.test',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
};

const SHIMS: Record<string, string> = {
    // A registry. `npm pkg set version=X` writes package.json; `npm view <pkg>@<v> version` lists
    // what FAKE_DIR/registry holds, or misses as npm does (E404); `npm publish` refuses a version
    // the registry holds, as npm does, and otherwise adds it.
    npm: `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$FAKE_DIR/npm.calls"
case "$1" in
  pkg)
    jq --arg v "\${3#version=}" '.version = $v' package.json > package.json.new && mv package.json.new package.json ;;
  view)
    v=\${2##*@}
    if grep -qxF "$v" "$FAKE_DIR/registry"; then echo "$v"; else echo "npm error 404 No match found" >&2; exit 1; fi ;;
  publish)
    v=$(jq -r .version package.json)
    if grep -qxF "$v" "$FAKE_DIR/registry"; then
      echo "npm error 403 You cannot publish over the previously published versions: $v." >&2; exit 1
    fi
    echo "$v" >> "$FAKE_DIR/registry"
    echo "npm publish $v" >> "$FAKE_DIR/order" ;;
esac
`,
    // GitHub: releases in FAKE_DIR/releases/<tag>.json as the REST API gives them, made by
    // \`gh release create\` (which also makes the tag on GitHub, recorded in FAKE_DIR/order), read by
    // \`gh release view\` and \`gh api …/releases/tags/<tag>\`; \`gh api repos/<owner>/<repo>\` answers
    // FAKE_GH_REPO, or fails when FAKE_GH_REPO_FAILS is set.
    gh: `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$FAKE_DIR/gh.calls"
releases="$FAKE_DIR/releases"
if [ "$1 $2" = "release view" ]; then
  [ -f "$releases/$3.json" ] || { echo "release not found" >&2; exit 1; }
  exit 0
fi
if [ "$1 $2" = "release create" ]; then
  tag=$3; shift 3; target=""; notes=""
  while [ $# -gt 0 ]; do
    case "$1" in --target) target=$2; shift ;; --notes-file) notes=$2; shift ;; esac
    shift
  done
  jq -n --arg tag "$tag" --arg target "$target" --rawfile body "$notes" \\
    '{tag_name: $tag, target_commitish: $target, body: $body}' > "$releases/$tag.json"
  echo "gh release create $tag $target" >> "$FAKE_DIR/order"
  exit 0
fi
if [ "$1" = api ]; then
  filter=""; [ "\${3:-}" = --jq ] && filter=$4
  case "$2" in
    repos/*/releases/tags/*)
      tag=\${2##*/}
      [ -f "$releases/$tag.json" ] || { echo "gh: Not Found (HTTP 404)" >&2; exit 1; }
      jq "$filter" "$releases/$tag.json" ;;
    *)
      if [ -n "\${FAKE_GH_REPO_FAILS:-}" ]; then echo "gh: Bad credentials (HTTP 401)" >&2; exit 1; fi
      printf '%s' "$FAKE_GH_REPO" | jq -r "$filter" ;;
  esac
  exit 0
fi
echo "unexpected gh call: $*" >&2
exit 1
`,
    // Mattermost: records each post's body and answers 201.
    curl: `#!/usr/bin/env bash
cat >> "$FAKE_DIR/posts"
printf '\\n' >> "$FAKE_DIR/posts"
printf 201
`,
};

let work = '';
let shimDir = '';
let count = 0;

beforeAll(() => {
    work = mkdtempSync(join(tmpdir(), 'release-'));
    shimDir = join(work, 'bin');
    mkdirSync(shimDir);
    for (const [name, body] of Object.entries(SHIMS)) {
        writeFileSync(join(shimDir, name), body);
        chmodSync(join(shimDir, name), 0o755);
    }
});

afterAll(() => {
    rmSync(work, { recursive: true, force: true });
});

function fresh(prefix: string): string {
    const dir = join(work, `${prefix}-${count++}`);
    mkdirSync(dir);
    return dir;
}

/** A repository on `main`, its commits a second apart, so the log's order is their order. */
class Repo {
    readonly dir = fresh('repo');
    private tick = 0;

    /** `withScript: false` leaves release-plan.sh out of the first commit, as on a repository before this rule. */
    constructor({ withScript = true }: { withScript?: boolean } = {}) {
        this.git('init', '-q', '-b', 'main');
        writeFileSync(join(this.dir, 'package.json'), JSON.stringify({ name: PACKAGE, version: '0.0.0' }));
        this.git('add', 'package.json');
        if (withScript) this.addScript();
        this.commit('Start');
    }

    git(...args: string[]): string {
        const date = `@${1_800_000_000 + this.tick} +0000`;
        const r = spawnSync(join(GIT_DIR, 'git'), args, {
            cwd: this.dir,
            env: { ...process.env, ...GIT_ENV, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
            encoding: 'utf8',
        });
        if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
        return r.stdout.trim();
    }

    /** Stages release-plan.sh, the file whose arrival on main marks the merge that adds the workflow. */
    addScript(): void {
        mkdirSync(join(this.dir, '.github/scripts'), { recursive: true });
        writeFileSync(join(this.dir, '.github/scripts/release-plan.sh'), '# the release plan\n');
        this.git('add', '.github');
    }

    /** A commit, of whatever is staged or nothing, whose message is exactly `message`, carriage returns included. */
    commit(message: string): void {
        this.tick++;
        const file = join(work, `message-${count++}`);
        writeFileSync(file, message);
        this.git('commit', '-q', '--allow-empty', '--cleanup=verbatim', '-F', file);
    }

    /** Merges `branch` into the branch checked out, with a merge commit whose message is exactly `message`. */
    merge(branch: string, message: string): void {
        this.tick++;
        const file = join(work, `message-${count++}`);
        writeFileSync(file, message);
        this.git('merge', '-q', '--no-ff', '--cleanup=verbatim', '-F', file, branch);
    }

    tag(name: string, ref = 'HEAD'): void {
        this.git('tag', name, ref);
    }

    head(): string {
        return this.git('rev-parse', 'HEAD');
    }
}

interface Plan {
    status: number | null;
    output: string;
    stdout: string;
    outputs: Record<string, string>;
    summary: string | undefined;
    summaryFile: string;
}

/**
 * Runs the plan on HEAD as publish.yml's release job does, or, with `pullRequest`, as its dry run
 * does: HEAD is the merge GitHub tests, and the event file holds the pull request.
 */
function plan(
    repo: Repo,
    { pullRequest, script = PLAN }: { pullRequest?: { title: string; body: string | null }; script?: string } = {}
): Plan {
    const dir = fresh('plan');
    const summaryFile = join(dir, 'summary.md');
    const env: Record<string, string> = {
        ...GIT_ENV,
        PATH,
        HOME: dir,
        TMPDIR: dir,
        GITHUB_OUTPUT: join(dir, 'output'),
        RELEASE_SUMMARY_FILE: summaryFile,
    };
    if (pullRequest) {
        writeFileSync(join(dir, 'event.json'), JSON.stringify({ action: 'opened', pull_request: pullRequest }));
        Object.assign(env, { DRY_RUN: 'true', GITHUB_EVENT_PATH: join(dir, 'event.json') });
    }
    const r = spawnSync('bash', [script], { cwd: repo.dir, env, encoding: 'utf8' });
    const outputs: Record<string, string> = {};
    if (existsSync(env.GITHUB_OUTPUT!)) {
        for (const line of readFileSync(env.GITHUB_OUTPUT!, 'utf8').split('\n').filter(Boolean)) {
            const at = line.indexOf('=');
            outputs[line.slice(0, at)] = line.slice(at + 1);
        }
    }
    return {
        status: r.status,
        output: `${r.stdout}${r.stderr}`,
        stdout: r.stdout,
        outputs,
        summary: existsSync(summaryFile) ? readFileSync(summaryFile, 'utf8') : undefined,
        summaryFile,
    };
}

/** The version a plan releases, `none`, or `failed`. */
function released(p: Plan): string {
    if (p.status !== 0) return 'failed';
    return p.outputs.release === 'true' ? p.outputs.version! : 'none';
}

/** A copy of the plan with `from` replaced by `to`, for controls. */
function mutatedPlan(from: string, to: string): string {
    const text = readFileSync(PLAN, 'utf8');
    expect(text.split(from)).toHaveLength(2);
    const file = join(fresh('mutant'), 'release-plan.sh');
    writeFileSync(file, text.replace(from, to));
    return file;
}

describe('the version', () => {
    it('no marker anywhere is a patch of the highest vX.Y.Z tag; a v tag that is not a version is not one', () => {
        const repo = new Repo();
        repo.tag('v4.0.0');
        repo.commit('Add the Svelte 5 store');
        repo.tag('v4.1.0');
        repo.commit('Keep a Svelte 4 build');
        repo.tag('v-last-svelte4-compat');
        repo.commit('Fix the store’s teardown');
        expect(released(plan(repo))).toBe('4.1.1');

        // The highest tag, not the nearest: a lower version tagged later is not the last release.
        const lower = new Repo();
        lower.tag('v4.1.0');
        lower.commit('Backport a fix');
        lower.tag('v4.0.9');
        lower.commit('Fix another thing');
        expect(released(plan(lower))).toBe('4.1.1');

        // Versions compare as numbers: 1.10.0 is above 1.9.0, which sorts after it as text.
        const numeric = new Repo();
        numeric.tag('v1.9.0');
        numeric.commit('Add a feature');
        numeric.tag('v1.10.0');
        numeric.commit('Fix it');
        expect(released(plan(numeric))).toBe('1.10.1');
    });

    it('[bump:minor] on a line of its own in HEAD is a minor bump; the same words in a sentence are a patch', () => {
        const directive = new Repo();
        directive.tag('v1.2.3');
        directive.commit('Add plural forms\n\nThe catalog carries them.\n\n[bump:minor]\n');
        expect(released(plan(directive))).toBe('1.3.0');

        const sentence = new Repo();
        sentence.tag('v1.2.3');
        sentence.commit('Add plural forms\n\nThis would be a [bump:minor] if it stood on its own line.\n');
        expect(released(plan(sentence))).toBe('1.2.4');

        // On an earlier commit, a sentence is not a marker either.
        const earlier = new Repo();
        earlier.tag('v1.2.3');
        earlier.commit('Add plural forms\n\nThis would be a [bump:minor] if it stood on its own line.\n');
        earlier.commit('Fix a typo');
        expect(released(plan(earlier))).toBe('1.2.4');

        // Control: a parser that reads a marker anywhere in a message reads the sentence as a minor bump.
        const anywhere = mutatedPlan(
            'head_directives=$(lines_matching "$message" "$DIRECTIVE")',
            'head_directives=$message'
        );
        expect(released(plan(sentence, { script: anywhere }))).toBe('1.3.0');
    });

    it('HEAD decides first: [bump:patch] on HEAD with [bump:major] on an earlier commit is a patch', () => {
        const repo = new Repo();
        repo.tag('v1.0.0');
        repo.commit('Drop Node 16\n\n[bump:major]');
        repo.commit('Fix the build\n\n[bump:patch]');
        expect(released(plan(repo))).toBe('1.0.1');

        // Without a marker on HEAD, the commits since the last tag decide.
        const range = new Repo();
        range.tag('v1.0.0');
        range.commit('Drop Node 16\n\n[bump:major]');
        range.commit('Fix the build');
        expect(released(plan(range))).toBe('2.0.0');
    });

    it('[bump:none] on HEAD releases nothing; on an earlier commit it is taken out, and [bump:minor] decides', () => {
        const head = new Repo();
        head.tag('v1.0.0');
        head.commit('Fix a typo\n\n[bump:none]');
        const none = plan(head);
        expect(released(none)).toBe('none');
        expect(none.outputs).toEqual({ release: 'false' });
        expect(none.stdout).toContain('Nothing is released ([bump:none]');

        const earlier = new Repo();
        earlier.tag('v1.0.0');
        earlier.commit('Start the feature\n\n[bump:none]');
        earlier.commit('Finish the feature\n\n[bump:minor]');
        earlier.commit('Tidy');
        expect(released(plan(earlier))).toBe('1.1.0');
    });

    it('[version:X.Y.Z] decides over [bump:major], digits only', () => {
        const repo = new Repo();
        repo.tag('v0.9.0');
        repo.commit('Ship 1.0\n\n[version:1.0.0] [bump:major]');
        expect(released(plan(repo))).toBe('1.0.0');

        // Where the two would differ: [bump:major] alone gives 2.0.0.
        const differ = new Repo();
        differ.tag('v1.4.0');
        differ.commit('Ship 1.5\n\n[bump:major] [version:1.5.0]');
        expect(released(plan(differ))).toBe('1.5.0');

        const notDigits = new Repo();
        notDigits.tag('v0.9.0');
        notDigits.commit('Ship a beta\n\n[version:1.0.0-beta.1]');
        expect(released(plan(notDigits))).toBe('0.9.1');
    });

    it('fails, releasing nothing, for a version not above the last or one tagged on another commit', () => {
        for (const version of ['1.0.0', '0.9.9']) {
            const repo = new Repo();
            repo.tag('v1.0.0');
            repo.commit(`Release again\n\n[version:${version}]`);
            const p = plan(repo);
            expect(released(p)).toBe('failed');
            expect(p.output).toContain(`::error::[version:${version}] is not above the last version, 1.0.0.`);
            expect(p.outputs).toEqual({});
        }

        // v2.0.0 is on a commit main does not reach, so it is not the last release, and it is taken.
        const elsewhere = new Repo();
        elsewhere.tag('v1.0.0');
        elsewhere.git('checkout', '-q', '-b', 'side');
        elsewhere.commit('An experiment');
        elsewhere.tag('v2.0.0');
        elsewhere.git('checkout', '-q', 'main');
        elsewhere.commit('Ship 2.0\n\n[version:2.0.0]');
        const taken = plan(elsewhere);
        expect(released(taken)).toBe('failed');
        expect(taken.output).toContain('::error::v2.0.0 is already a tag, on another commit.');
        expect(taken.outputs).toEqual({});
    });

    it('a HEAD that already carries vX.Y.Z is released as that version whatever its markers say', () => {
        const repo = new Repo();
        repo.tag('v1.0.0');
        repo.commit('Add A');
        repo.commit('Fix B\n\n[bump:minor]');
        repo.tag('v1.0.1');
        const p = plan(repo);
        expect(p.outputs).toEqual({ release: 'true', version: '1.0.1', tag: 'v1.0.1', notify: 'true' });
        // Its summary is its own release's: the commits since the tag before it.
        expect(p.summary).toBe('- Fix B\n- Add A\n');

        repo.git('tag', '-d', 'v1.0.1');
        expect(released(plan(repo))).toBe('1.1.0');
    });

    it('the merge that adds the release workflow must carry [bump:none] or [version:X.Y.Z]', () => {
        const build = (marker: string) => {
            const repo = new Repo({ withScript: false });
            repo.tag('v1.0.0');
            repo.commit('Change the public API');
            repo.git('checkout', '-q', '-b', 'release-on-merge');
            repo.addScript();
            repo.commit('Release on every merge to main');
            repo.git('checkout', '-q', 'main');
            repo.merge('release-on-merge', `Release on every merge to main (#4)\n\nAdds the workflow.\n${marker}`);
            return repo;
        };
        for (const marker of ['', '\n[bump:major]\n', '\n[bump:minor]\n']) {
            const p = plan(build(marker));
            expect(released(p), marker).toBe('failed');
            expect(p.output).toContain('::error::This merge adds the release workflow, so it carries [bump:none] or');
            expect(p.outputs).toEqual({});
        }
        expect(released(plan(build('\n[version:2.0.0]\n')))).toBe('2.0.0');
        expect(released(plan(build('\n[bump:none]\n')))).toBe('none');

        // The merge itself names it: a version marker on an earlier commit does not.
        const earlier = new Repo({ withScript: false });
        earlier.tag('v1.0.0');
        earlier.commit('Change the public API\n\n[version:2.0.0]');
        earlier.git('checkout', '-q', '-b', 'release-on-merge');
        earlier.addScript();
        earlier.commit('Release on every merge to main');
        earlier.git('checkout', '-q', 'main');
        earlier.merge('release-on-merge', 'Release on every merge to main (#4)');
        expect(released(plan(earlier))).toBe('failed');

        // The next merge, onto a main that has the workflow, counts as usual.
        const next = build('\n[bump:none]\n');
        next.commit('Fix a thing');
        expect(released(plan(next))).toBe('1.0.1');
    });
});

describe('the summary', () => {
    /** main tagged v1.0.0, a branch of three commits merged into it with `message`. */
    function merged(message: string): Repo {
        const repo = new Repo();
        repo.tag('v1.0.0');
        repo.git('checkout', '-q', '-b', 'feature');
        repo.commit('Add A');
        repo.commit('Add B');
        repo.git('checkout', '-q', 'main');
        repo.commit('Fix C on main');
        repo.merge('feature', message);
        return repo;
    }

    it('[deploy_summary] gives HEAD’s body without its directive lines, a description written with CRLF included', () => {
        const description =
            'Adds A and B.\r\n\r\n- A does this.\r\n- B does that.\r\n\r\n[bump:minor] [deploy_summary]\r\n';
        const p = plan(merged(`Add A and B (#7)\r\n\r\n${description}`));
        expect(released(p)).toBe('1.1.0');
        expect(p.summary!.trimEnd()).toBe('Adds A and B.\n\n- A does this.\n- B does that.');
        expect(p.summary).not.toContain('\r');
        expect(p.summary).not.toContain('[deploy_summary]');
    });

    it('otherwise, the subjects since the last tag, newest first, without merge commits', () => {
        const p = plan(merged('Merge branch feature'));
        expect(p.summary).toBe('- Fix C on main\n- Add B\n- Add A\n');
    });

    it('[deploy_summary] with nothing beside its directive lines gives the subjects', () => {
        const p = plan(merged('Merge branch feature\n\n[deploy_summary]\n'));
        expect(p.summary).toBe('- Fix C on main\n- Add B\n- Add A\n');
    });

    it('leaves out [skip changelog] commits and subjects that are only a release or a marker', () => {
        const repo = new Repo();
        repo.tag('v1.0.0');
        repo.commit('Add A');
        repo.commit('Tidy the tests [skip changelog]');
        repo.commit('Rename an internal helper\n\n[skip changelog]\n');
        repo.commit('Release v9.9.9');
        repo.commit('[bump:minor]');
        repo.commit('[version:1.5.0] is what the next one will be');
        repo.commit('Fix C\n\nA sentence that names [skip changelog] keeps the commit.');
        expect(plan(repo).summary).toBe('- Fix C\n- Add A\n');
    });

    it('lists at most 15 subjects', () => {
        const repo = new Repo();
        repo.tag('v1.0.0');
        for (let i = 1; i <= 20; i++) repo.commit(`Change ${i}`);
        const lines = plan(repo).summary!.trimEnd().split('\n');
        expect(lines).toHaveLength(15);
        expect(lines[0]).toBe('- Change 20');
        expect(lines[14]).toBe('- Change 6');
    });

    it('a repository with no version tag counts from 0.0.0 and lists every commit', () => {
        const repo = new Repo();
        repo.commit('First feature\n\n[version:0.1.0]');
        const p = plan(repo);
        expect(released(p)).toBe('0.1.0');
        expect(p.summary).toBe('- First feature\n- Start\n');
    });
});

describe('the notification', () => {
    const notify = (...messages: string[]) => {
        const repo = new Repo();
        repo.tag('v1.0.0');
        for (const m of messages) repo.commit(m);
        return plan(repo).outputs.notify;
    };

    it('[skip notification] on HEAD is not announced; [notify] beside it is; on an earlier commit it silences nothing', () => {
        expect(notify('Fix A\n\n[skip notification]')).toBe('false');
        expect(notify('Fix A\n\n[skip notification] [notify]')).toBe('true');
        expect(notify('Fix A\n\n[skip notification]\n[notify]')).toBe('true');
        expect(notify('Start\n\n[skip notification]', 'Fix A')).toBe('true');
        expect(notify('Fix A, with [skip notification] named in a sentence')).toBe('true');
        expect(notify('Fix A')).toBe('true');
    });
});

describe('the dry run on a pull request', () => {
    const stopped = /^::stop-commands::([0-9a-f]{32})\nSummary:\n([\s\S]*)\n::\1::$/m;

    /** The merge GitHub tests a pull request as: main, with the pull request's branch merged in. */
    function testMerge({ addsScript = false } = {}): Repo {
        const repo = new Repo({ withScript: !addsScript });
        repo.tag('v1.0.0');
        repo.git('checkout', '-q', '-b', 'pr');
        if (addsScript) repo.addScript();
        repo.commit('Add A');
        repo.git('checkout', '-q', 'main');
        repo.merge('pr', 'Merge 1111111 into 2222222');
        return repo;
    }

    it('reads the description as the merge’s body and prints the version and summary, workflow commands stopped', () => {
        const body = 'Adds A.\r\n::error::not a command\r\n\r\n[bump:minor] [deploy_summary]';
        const p = plan(testMerge(), { pullRequest: { title: 'Add A', body } });
        expect(p.status).toBe(0);
        expect(p.outputs).toMatchObject({ release: 'true', version: '1.1.0', tag: 'v1.1.0', notify: 'true' });
        expect(p.stdout).toContain('Dry run: this merge releases 1.1.0');
        expect(p.stdout).toContain('It is announced in Langsys Logs.');
        expect(p.stdout.match(stopped)?.[2]?.trimEnd()).toBe('Adds A.\n::error::not a command');
        expect(p.stdout.replace(stopped, '')).not.toMatch(/^::error/m);
    });

    it('without markers, a patch summarized by the subjects; with none at all, an empty description', () => {
        for (const body of [null, '', 'Adds A.']) {
            const p = plan(testMerge(), { pullRequest: { title: 'Add A', body } });
            expect(p.outputs).toMatchObject({ release: 'true', version: '1.0.1' });
            expect(p.summary).toBe('- Add A\n');
        }
    });

    it('fails a pull request that adds the release workflow without [bump:none] or [version:X.Y.Z]', () => {
        const missing = plan(testMerge({ addsScript: true }), {
            pullRequest: { title: 'Release on merge', body: 'Adds it.' },
        });
        expect(missing.status).toBe(1);
        expect(missing.output).toContain('::error::This merge adds the release workflow');
        const named = plan(testMerge({ addsScript: true }), {
            pullRequest: { title: 'Release on merge', body: 'Adds it.\r\n\r\n[version:1.1.0] [deploy_summary]' },
        });
        expect(named.outputs).toMatchObject({ release: 'true', version: '1.1.0' });
        expect(named.stdout).toContain('Dry run: this merge releases 1.1.0');
    });

    it('says when a merge releases nothing, or is not announced', () => {
        const none = plan(testMerge(), { pullRequest: { title: 'Docs', body: 'Typo.\n\n[bump:none]' } });
        expect(none.stdout).toContain('Dry run: this merge releases nothing ([bump:none]');
        const quiet = plan(testMerge(), { pullRequest: { title: 'Fix', body: 'Fix.\n\n[skip notification]' } });
        expect(quiet.stdout).toContain('It is not announced in Langsys Logs');
        expect(quiet.outputs.notify).toBe('false');
    });
});

interface RunState {
    dir: string;
    registry: string[];
    order: string[];
    npmCalls: string[];
    ghCalls: string[];
    posts: { channel_id: string; message: string }[];
    release: (tag: string) => { tag_name: string; target_commitish: string; body: string } | undefined;
}

/** The stand-ins' shared state: a registry holding `listed`, and GitHub holding the releases in `releases`. */
function world(listed: string[] = [], releases: Record<string, string> = {}): string {
    const dir = fresh('world');
    writeFileSync(join(dir, 'registry'), listed.map((v) => `${v}\n`).join(''));
    mkdirSync(join(dir, 'releases'));
    for (const [tag, body] of Object.entries(releases)) {
        writeFileSync(join(dir, 'releases', `${tag}.json`), JSON.stringify({ tag_name: tag, body }));
    }
    return dir;
}

function state(dir: string): RunState {
    const lines = (f: string) =>
        existsSync(join(dir, f)) ? readFileSync(join(dir, f), 'utf8').split('\n').filter(Boolean) : [];
    return {
        dir,
        registry: lines('registry'),
        order: lines('order'),
        npmCalls: lines('npm.calls'),
        ghCalls: lines('gh.calls'),
        posts: lines('posts').map((l) => JSON.parse(l)),
        release: (tag) => {
            const f = join(dir, 'releases', `${tag}.json`);
            return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : undefined;
        },
    };
}

/**
 * The release job of publish.yml on a push to main, step by step, with its conditions: the plan;
 * when it releases, the publish script; when that succeeded and the plan announces, the
 * announcement. The workflow test below holds publish.yml to these conditions.
 */
function releaseRun(repo: Repo, worldDir: string) {
    const env = {
        ...GIT_ENV,
        PATH: `${shimDir}:${PATH}`,
        HOME: worldDir,
        FAKE_DIR: worldDir,
        GITHUB_REPOSITORY: REPOSITORY,
    };
    const p = plan(repo);
    let publish: ReturnType<typeof spawnSync> | undefined;
    let announce: ReturnType<typeof spawnSync> | undefined;
    if (p.status === 0 && p.outputs.release === 'true') {
        publish = spawnSync('bash', [PUBLISH], {
            cwd: repo.dir,
            encoding: 'utf8',
            env: {
                ...env,
                PACKAGE,
                VERSION: p.outputs.version,
                TAG: p.outputs.tag,
                RELEASE_SUMMARY_FILE: p.summaryFile,
                GH_TOKEN: 'workflow-token',
            },
        });
        if (publish.status === 0 && p.outputs.notify === 'true') {
            announce = spawnSync('bash', [ANNOUNCE], {
                cwd: repo.dir,
                encoding: 'utf8',
                env: { ...env, ...MATTERMOST, PACKAGE, RELEASE_TAG: p.outputs.tag, NPM_WAIT_SECONDS: '0' },
            });
        }
    }
    return {
        plan: p,
        publish: publish && { status: publish.status, output: `${publish.stdout}${publish.stderr}` },
        announce: announce && { status: announce.status, output: `${announce.stdout}${announce.stderr}` },
        state: state(worldDir),
    };
}

describe('a release run', () => {
    it('publishes, then tags HEAD and makes its release with the summary, then announces once', () => {
        const repo = new Repo();
        repo.tag('v1.0.0');
        repo.commit('Add A\n\n[bump:minor]');
        const run = releaseRun(repo, world(['1.0.0'], { 'v1.0.0': 'old' }));
        expect(run.publish).toEqual({ status: 0, output: expect.stringContaining('Published langsys-js-vue@1.1.0.') });
        expect(run.state.order).toEqual(['npm publish 1.1.0', `gh release create v1.1.0 ${repo.head()}`]);
        expect(run.state.registry).toEqual(['1.0.0', '1.1.0']);
        expect(run.state.release('v1.1.0')).toEqual({
            tag_name: 'v1.1.0',
            target_commitish: repo.head(),
            body: '- Add A\n',
        });
        expect(run.state.posts).toHaveLength(1);
        expect(run.state.posts[0]!.message).toBe(
            `**${PACKAGE} 1.1.0** released\n` +
                `[npm](https://www.npmjs.com/package/${PACKAGE}/v/1.1.0) · ` +
                `[Release notes](https://github.com/${REPOSITORY}/releases/tag/v1.1.0)\n\n- Add A`
        );
        expect(run.announce!.output).toBe('');
        // The version reached the publish through package.json, and nothing was committed.
        expect(run.state.npmCalls[0]).toBe('pkg set version=1.1.0');
        expect(repo.git('status', '--porcelain')).toBe('M package.json');
        expect(repo.git('log', '-1', '--format=%s')).toBe('Add A');
    });

    it('a re-run of a released HEAD publishes nothing, makes no release and announces once more', () => {
        const repo = new Repo();
        repo.tag('v1.0.0');
        repo.commit('Add A\n\n[bump:minor]');
        const dir = world(['1.0.0']);
        releaseRun(repo, dir);
        // The re-run's checkout holds the tag the first run made on GitHub.
        repo.tag('v1.1.0');
        const again = releaseRun(repo, dir);
        expect(again.plan.outputs.version).toBe('1.1.0');
        expect(again.publish!.status).toBe(0);
        expect(again.publish!.output).toContain('npm already lists langsys-js-vue@1.1.0: nothing is published again.');
        expect(again.state.order).toEqual(['npm publish 1.1.0', `gh release create v1.1.0 ${repo.head()}`]);
        expect(again.state.registry).toEqual(['1.0.0', '1.1.0']);
        expect(again.state.posts).toHaveLength(2);
    });

    it('a re-run whose tag has no release makes it, and announces', () => {
        // A run published 1.0.1 and failed before its tag; the tag was then pushed by hand on its HEAD.
        const repo = new Repo();
        repo.tag('v1.0.0');
        repo.commit('Fix A');
        repo.tag('v1.0.1');
        const run = releaseRun(repo, world(['1.0.0', '1.0.1']));
        expect(run.publish!.status).toBe(0);
        expect(run.state.order).toEqual([`gh release create v1.0.1 ${repo.head()}`]);
        expect(run.state.release('v1.0.1')!.body).toBe('- Fix A\n');
        expect(run.state.posts).toHaveLength(1);
    });

    it('a tagged HEAD npm does not list yet is published, then released', () => {
        const repo = new Repo();
        repo.tag('v1.0.0');
        repo.commit('Fix A');
        repo.tag('v1.0.1');
        const run = releaseRun(repo, world(['1.0.0']));
        expect(run.publish!.status).toBe(0);
        expect(run.state.order).toEqual(['npm publish 1.0.1', `gh release create v1.0.1 ${repo.head()}`]);
        expect(run.state.posts).toHaveLength(1);
    });

    it('a HEAD with no tag whose version npm already lists fails at the publish and pushes no tag', () => {
        const repo = new Repo();
        repo.tag('v1.0.0');
        repo.commit('Fix A');
        const run = releaseRun(repo, world(['1.0.0', '1.0.1']));
        expect(run.publish!.status).toBe(1);
        expect(run.publish!.output).toContain(
            '::error::npm did not publish langsys-js-vue@1.0.1, and no tag was pushed.'
        );
        expect(run.state.order).toEqual([]);
        expect(run.state.ghCalls).toEqual([]);
        expect(run.announce).toBeUndefined();
        expect(run.state.posts).toHaveLength(0);
    });

    it('[skip notification] on HEAD posts nothing; with [notify] beside it, the post goes out', () => {
        const quiet = new Repo();
        quiet.tag('v1.0.0');
        quiet.commit('Fix A\n\n[skip notification]');
        const q = releaseRun(quiet, world(['1.0.0']));
        expect(q.state.registry).toEqual(['1.0.0', '1.0.1']);
        expect(q.state.posts).toHaveLength(0);

        const loud = new Repo();
        loud.tag('v1.0.0');
        loud.commit('Fix A\n\n[skip notification] [notify]');
        expect(releaseRun(loud, world(['1.0.0'])).state.posts).toHaveLength(1);
    });

    it('[bump:none] publishes, tags and announces nothing', () => {
        const repo = new Repo();
        repo.tag('v1.0.0');
        repo.commit('Fix a typo\n\n[bump:none]');
        const run = releaseRun(repo, world(['1.0.0']));
        expect(run.publish).toBeUndefined();
        expect(run.state.npmCalls).toEqual([]);
        expect(run.state.ghCalls).toEqual([]);
        expect(run.state.posts).toHaveLength(0);
    });
});

describe('the merge settings', () => {
    function check(settings: Record<string, unknown> | undefined) {
        const dir = fresh('settings');
        const r = spawnSync('bash', [SETTINGS], {
            encoding: 'utf8',
            env: {
                PATH: `${shimDir}:${PATH}`,
                HOME: dir,
                FAKE_DIR: dir,
                GITHUB_REPOSITORY: REPOSITORY,
                GH_TOKEN: 'workflow-token',
                ...(settings ? { FAKE_GH_REPO: JSON.stringify(settings) } : { FAKE_GH_REPO_FAILS: '1' }),
            },
        });
        return {
            status: r.status,
            output: `${r.stdout}${r.stderr}`,
            calls: readFileSync(join(dir, 'gh.calls'), 'utf8'),
        };
    }

    it('passes when both merge methods write the description and rebase merging is off', () => {
        const ok = check({
            merge_commit_title: 'PR_TITLE',
            merge_commit_message: 'PR_BODY',
            squash_merge_commit_title: 'PR_TITLE',
            squash_merge_commit_message: 'PR_BODY',
            allow_rebase_merge: false,
        });
        expect(ok.status).toBe(0);
        expect(ok.calls).toMatch(new RegExp(`^api repos/${REPOSITORY} --jq `));
    });

    it('fails on GitHub’s defaults, naming each setting, and when it cannot read them', () => {
        const defaults = check({
            merge_commit_title: 'MERGE_MESSAGE',
            merge_commit_message: 'PR_TITLE',
            squash_merge_commit_title: 'COMMIT_OR_PR_TITLE',
            squash_merge_commit_message: 'COMMIT_MESSAGES',
            allow_rebase_merge: true,
        });
        expect(defaults.status).toBe(1);
        expect(defaults.output).toContain('merge_commit_message is PR_TITLE, not PR_BODY');
        expect(defaults.output).toContain('squash_merge_commit_message is COMMIT_MESSAGES, not PR_BODY');
        expect(defaults.output).toContain('allow_rebase_merge is true, not false');

        const unreadable = check(undefined);
        expect(unreadable.status).toBe(1);
        expect(unreadable.output).toContain("::error::The repository's merge settings could not be read");

        // A token that cannot see the settings reads them as null, which is not PR_BODY.
        const hidden = check({});
        expect(hidden.status).toBe(1);
        expect(hidden.output).toContain('merge_commit_message is null, not PR_BODY');
    });
});

describe('the workflows', () => {
    const workflow = (name: string) => readFileSync(join(ROOT, '.github/workflows', name), 'utf8');
    const publish = workflow('publish.yml');

    /**
     * A top-level block (`on:`, `concurrency:`), up to the blank line, comment or key after it, or
     * a job (`indent` two spaces), up to the next job.
     */
    function block(text: string, key: string, indent = ''): string {
        const start = text.indexOf(`\n${indent}${key}:`);
        expect(start, key).toBeGreaterThan(-1);
        const rest = text.slice(start + 1);
        const end = indent === '' ? /\n(?=\n|#|[a-z-]+:)/ : new RegExp(`\\n(?=${indent}[a-z-]+:)`);
        const next = rest.slice(1).search(end);
        return `${(next === -1 ? rest : rest.slice(0, next + 2)).trimEnd()}\n`;
    }

    /** A job's steps, each from its `- ` to the next, without the comment lines above the next. */
    function steps(job: string): string[] {
        return job
            .slice(job.indexOf('    steps:\n') + '    steps:\n'.length)
            .split(/\n(?= {6}- )/)
            .map((s) => s.replace(/(\n *#[^\n]*|\n *)+$/, ''));
    }

    /** A step's `env:` as name → value. */
    function stepEnv(step: string): Record<string, string> {
        const env: Record<string, string> = {};
        const at = step.indexOf('\n        env:\n');
        if (at === -1) return env;
        for (const line of step.slice(at + '\n        env:\n'.length).split('\n')) {
            const m = line.match(/^ {10}([A-Z_]+): (.*)$/);
            if (!m) break;
            env[m[1]!] = m[2]!;
        }
        return env;
    }

    it('releases on every push to main and dry-runs every pull request, its description edits included', () => {
        expect(block(publish, 'on')).toBe(
            'on:\n  push:\n    branches: [main]\n  pull_request:\n    types: [opened, synchronize, reopened, edited]\n'
        );
    });

    it('releases only once the CI workflow, which no longer runs on its own on a push to main, passes', () => {
        const ci = block(publish, 'ci', '  ');
        expect(ci).toBe("  ci:\n    if: github.event_name == 'push'\n    uses: ./.github/workflows/ci.yml\n");
        const release = block(publish, 'release', '  ');
        expect(release).toContain("\n    if: github.event_name == 'push'\n    needs: ci\n");
        expect(block(workflow('ci.yml'), 'on')).toBe('on:\n  pull_request:\n  workflow_call:\n');
    });

    it('runs releases one at a time and never cancels one in progress', () => {
        expect(block(publish, 'concurrency')).toBe(
            "concurrency:\n  group: ${{ github.event_name == 'push' && 'release' || format('release-dry-run-{0}', github.ref) }}\n  cancel-in-progress: false\n"
        );
    });

    it('the release job: the plan, then the publish, tag and release, then the announcement', () => {
        const release = block(publish, 'release', '  ');
        expect(release).toContain('\n    environment: npm-publish\n');
        expect(release).toContain('\n    permissions:\n      contents: write\n      id-token: write\n');
        const s = steps(release);
        expect(s[0]).toBe('      - uses: actions/checkout@v5\n        with:\n          fetch-depth: 0');
        expect(s[1]).toContain('\n        id: plan\n');
        expect(s[1]).toMatch(/\n {8}run: bash \.github\/scripts\/release-plan\.sh$/);
        const publishStep = s.find((x) => x.includes('release-publish.sh'))!;
        const announceStep = s.find((x) => x.includes('announce-release.sh'))!;
        expect(s.indexOf(publishStep)).toBe(s.length - 2);
        expect(s.indexOf(announceStep)).toBe(s.length - 1);
        expect(s.filter((x) => /npm publish|gh release|git tag|git push/.test(x))).toEqual([]);

        // releaseRun above follows these conditions.
        const released = "steps.plan.outputs.release == 'true'";
        for (const step of s.slice(2, -1)) expect(step).toContain(`\n        if: ${released}\n`);
        expect(announceStep).toContain(
            `\n        if: success() && ${released} && steps.plan.outputs.notify == 'true'\n`
        );
        expect(announceStep).toContain('\n        continue-on-error: true\n');
        expect(Number(announceStep.match(/\n {8}timeout-minutes: (\d+)\n/)?.[1])).toBeGreaterThan(5);

        const env = stepEnv(publishStep);
        expect(env).toEqual({
            PACKAGE,
            VERSION: '${{ steps.plan.outputs.version }}',
            TAG: '${{ steps.plan.outputs.tag }}',
            RELEASE_SUMMARY_FILE: '${{ runner.temp }}/release-summary.md',
            GH_TOKEN: '${{ github.token }}',
        });
        expect(stepEnv(s[1]!)).toEqual({ RELEASE_SUMMARY_FILE: '${{ runner.temp }}/release-summary.md' });
        const script = readFileSync(PUBLISH, 'utf8');
        for (const name of Object.keys(env).filter((n) => !n.startsWith('GH_'))) {
            expect(script, `release-publish.sh reads ${name}`).toMatch(new RegExp(`\\b${name}\\b`));
        }
        expect(stepEnv(announceStep).RELEASE_TAG).toBe('${{ steps.plan.outputs.tag }}');
    });

    it('the dry run reads the whole history and checks the merge settings, on pull requests only', () => {
        const dryRun = block(publish, 'dry-run', '  ');
        expect(dryRun).toContain("\n    if: github.event_name == 'pull_request'\n");
        const s = steps(dryRun);
        expect(s[0]).toBe('      - uses: actions/checkout@v5\n        with:\n          fetch-depth: 0');
        expect(s[1]).toMatch(/\n {8}run: bash \.github\/scripts\/release-plan\.sh$/);
        expect(stepEnv(s[1]!)).toEqual({ DRY_RUN: "'true'" });
        expect(s[2]).toMatch(/\n {8}run: bash \.github\/scripts\/check-merge-settings\.sh$/);
        // It reports even when the plan failed.
        expect(s[2]).toContain('\n        if: ${{ !cancelled() }}\n');
        expect(stepEnv(s[2]!)).toEqual({ GH_TOKEN: '${{ github.token }}' });
    });

    it('no other workflow publishes, or runs on a release or a tag push', () => {
        for (const name of ['ci.yml', 'announce-dry-run.yml']) {
            const text = workflow(name);
            expect(text, name).not.toMatch(/npm publish|release-publish\.sh|gh release create/);
            expect(block(text, 'on'), name).not.toMatch(/\n {2}release:|\n {4}tags:/);
        }
        expect(block(publish, 'on')).not.toMatch(/\n {2}release:|tags:/);
    });
});
