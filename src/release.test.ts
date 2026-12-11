// REL-2: every push to main is released by .github/workflows/publish.yml, which runs
// .github/scripts/release-plan.sh (the version, summary and notification), release-publish.sh
// (the npm publish, then the tag and GitHub release) and announce-release.sh (REL-1's
// announcement, and the failure notice of a run that failed), and on a pull request a dry run of
// the plan. check-merge-settings.sh reads the repository's merge settings back by hand. They run
// here with real bash, git and jq, against git histories built in the test, behind stand-ins for
// npm (a registry), gh (GitHub's releases and the repository's settings) and curl (Mattermost).
// Each answers only the requests the scripts must make and refuses any other, and a case fails on
// any refusal (spec CONF-2).
// The version vectors are the spec's, which give what the Langsys API's deploy-server.sh gives
// for the same messages wherever REL-2 does not say otherwise.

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
const SCRIPTS = join(ROOT, '.github/scripts');
const PLAN = join(SCRIPTS, 'release-plan.sh');
const PUBLISH = join(SCRIPTS, 'release-publish.sh');
const ANNOUNCE = join(SCRIPTS, 'announce-release.sh');
const SETTINGS = join(SCRIPTS, 'check-merge-settings.sh');
const PACKAGE = 'langsys-js-vue';
/** Each case builds git histories and runs real bash, git and jq: seconds on a loaded machine. */
const SLOW = 30_000;
const REPOSITORY = 'langsys/langsys-js-vue';
/** The flags of each read of npm: the plan's of the versions, and a re-run's or the announcement's of one version. */
const NPM_VERSIONS_READ = '--json --prefer-online --fetch-retries=2 --fetch-timeout=20000';
const NPM_VERSION_READ = '--prefer-online --fetch-retries=0 --fetch-timeout=20000';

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

// Each stand-in answers only the requests the release scripts make, and refuses any other
// (REFUSE), which fails the case.
const SHIMS: Record<string, string> = {
    // A registry holding one package. `npm pkg set version=X` writes package.json; `npm view <pkg>
    // versions --json`, with the plan's flags, answers the versions FAKE_DIR/registry holds as npm
    // does (one version as a string, and E404 in JSON for a package never published); `npm view
    // <pkg>@<v> version`, with a re-run's flags, lists the version or misses as npm does (E404);
    // every read fails as a network error with FAKE_NPM_VIEW_FAILS; `npm publish --provenance`
    // publishes package.json's version of this package, refuses a version the registry holds as npm
    // does, and fails with FAKE_NPM_PUBLISH_FAILS.
    npm: `#!/usr/bin/env bash
${REFUSE}
printf '%s\\n' "$*" >> "$FAKE_DIR/npm.calls"
case "$*" in
  "pkg set version="*)
    [ $# -eq 3 ] || refuse "$@"
    jq --arg v "\${3#version=}" '.version = $v' package.json > package.json.new && mv package.json.new package.json ;;
  "view ${PACKAGE} versions ${NPM_VERSIONS_READ}")
    if [ -n "\${FAKE_NPM_VIEW_FAILS:-}" ]; then echo "npm error code ETIMEDOUT" >&2; exit 1; fi
    if [ ! -s "$FAKE_DIR/registry" ]; then
      printf '{"error": {"code": "E404", "summary": "Not Found"}}\\n'; echo "npm error code E404" >&2; exit 1
    fi
    jq -Rn '[inputs] | if length == 1 then .[0] else . end' "$FAKE_DIR/registry" ;;
  "view ${PACKAGE}@"*" version ${NPM_VERSION_READ}")
    [ $# -eq 6 ] || refuse "$@"
    if [ -n "\${FAKE_NPM_VIEW_FAILS:-}" ]; then echo "npm error code ETIMEDOUT" >&2; exit 1; fi
    v=\${2#${PACKAGE}@}
    if grep -qxF "$v" "$FAKE_DIR/registry"; then echo "$v"; else echo "npm error 404 No match found" >&2; exit 1; fi ;;
  "publish --provenance")
    [ "$(jq -r .name package.json)" = ${PACKAGE} ] || refuse "$@"
    if [ -n "\${FAKE_NPM_PUBLISH_FAILS:-}" ]; then echo "npm error code E500" >&2; exit 1; fi
    v=$(jq -r .version package.json)
    if grep -qxF "$v" "$FAKE_DIR/registry"; then
      echo "npm error 403 You cannot publish over the previously published versions: $v." >&2; exit 1
    fi
    echo "$v" >> "$FAKE_DIR/registry"
    echo "npm publish $v" >> "$FAKE_DIR/order" ;;
  *) refuse "$@" ;;
esac
`,
    // GitHub, for this repository: releases in FAKE_DIR/releases/<tag>.json as the REST API gives
    // them, and the pull requests it lists for a commit in FAKE_DIR/pulls/<sha>.json (none for a
    // commit without one), or a failed read with FAKE_GH_PULLS_FAILS. `gh api …/actions/runs/<id>`
    // reads this run (GITHUB_RUN_ID), started at FAKE_GH_RUN_STARTED, or fails with
    // FAKE_GH_RUN_FAILS. `gh release create`, with the repository, HEAD as its target, the tag as its title and
    // the notes from a file, makes one and its tag on GitHub (recorded in FAKE_DIR/order), and
    // refuses a tag that already has one, as GitHub does; `gh release view --repo` and `gh api
    // …/releases/tags/<tag>` read one. `gh api repos/<owner>/<repo>` answers FAKE_GH_REPO, or
    // fails when FAKE_GH_REPO_FAILS is set; the npm-publish environment, its deployment rules and the
    // main branch answer FAKE_GH_ENVIRONMENT, FAKE_GH_POLICIES and FAKE_GH_BRANCH, and fail as GitHub
    // does for a reader not allowed to see them when they are unset.
    gh: `#!/usr/bin/env bash
${REFUSE}
printf '%s' "$*" | tr '\\n' ' ' >> "$FAKE_DIR/gh.calls"
echo >> "$FAKE_DIR/gh.calls"
releases="$FAKE_DIR/releases"
if [ "$1 $2" = "release view" ]; then
  [ $# -eq 7 ] && [ "$4 $5 $6 $7" = "--repo ${REPOSITORY} --json tagName" ] || refuse "$@"
  [ -f "$releases/$3.json" ] || { echo "release not found" >&2; exit 1; }
  exit 0
fi
if [ "$1 $2" = "release create" ]; then
  [ $# -eq 11 ] || refuse "$@"
  tag=$3; repo=""; target=""; title=""; notes=""
  for i in 4 6 8 10; do
    j=$((i + 1))
    case "\${!i}" in
      --repo) repo=\${!j} ;; --target) target=\${!j} ;; --title) title=\${!j} ;; --notes-file) notes=\${!j} ;;
      *) refuse "$@" ;;
    esac
  done
  [[ $tag =~ ^v[0-9]+[.][0-9]+[.][0-9]+$ ]] && [ "$repo" = ${REPOSITORY} ] && [[ $target =~ ^[0-9a-f]{40}$ ]] \\
    && [ "$title" = "$tag" ] && [ -f "$notes" ] || refuse "$@"
  if [ -f "$releases/$tag.json" ]; then echo "HTTP 422: Validation Failed (tag_name already_exists)" >&2; exit 1; fi
  jq -n --arg tag "$tag" --arg target "$target" --rawfile body "$notes" \\
    '{tag_name: $tag, target_commitish: $target, body: $body}' > "$releases/$tag.json"
  echo "gh release create $tag $target" >> "$FAKE_DIR/order"
  exit 0
fi
[ $# -eq 4 ] && [ "$1" = api ] && [ "$3" = --jq ] || refuse "$@"
filter=$4
case "$2" in
  repos/${REPOSITORY}/releases/tags/v*)
    tag=\${2##*/}
    [ "$2" = "repos/${REPOSITORY}/releases/tags/$tag" ] || refuse "$@"
    [ -f "$releases/$tag.json" ] || { echo "gh: Not Found (HTTP 404)" >&2; exit 1; }
    jq "$filter" "$releases/$tag.json" ;;
  repos/${REPOSITORY}/commits/*/pulls)
    sha=\${2#repos/${REPOSITORY}/commits/}
    sha=\${sha%/pulls}
    [[ $sha =~ ^[0-9a-f]{40}$ ]] || refuse "$@"
    if [ -n "\${FAKE_GH_PULLS_FAILS:-}" ]; then echo "gh: Server Error (HTTP 502)" >&2; exit 1; fi
    if [ -f "$FAKE_DIR/pulls/$sha.json" ]; then jq -r "$filter" "$FAKE_DIR/pulls/$sha.json"; else echo '[]' | jq -r "$filter"; fi ;;
  repos/${REPOSITORY}/actions/runs/*)
    [ -n "\${GITHUB_RUN_ID:-}" ] && [ "$2" = "repos/${REPOSITORY}/actions/runs/$GITHUB_RUN_ID" ] || refuse "$@"
    if [ -n "\${FAKE_GH_RUN_FAILS:-}" ]; then echo "gh: Not Found (HTTP 404)" >&2; exit 1; fi
    jq -n --arg started "$FAKE_GH_RUN_STARTED" '{id: 4242, status: "in_progress", run_started_at: $started}' | jq -r "$filter" ;;
  repos/${REPOSITORY}/environments/npm-publish/deployment-branch-policies)
    [ -n "\${FAKE_GH_POLICIES:-}" ] || { echo "gh: Not Found (HTTP 404)" >&2; exit 1; }
    printf '%s' "$FAKE_GH_POLICIES" | jq -r "$filter" ;;
  repos/${REPOSITORY}/environments/npm-publish)
    [ -n "\${FAKE_GH_ENVIRONMENT:-}" ] || { echo "gh: Not Found (HTTP 404)" >&2; exit 1; }
    printf '%s' "$FAKE_GH_ENVIRONMENT" | jq -r "$filter" ;;
  repos/${REPOSITORY}/branches/main)
    [ -n "\${FAKE_GH_BRANCH:-}" ] || { echo "gh: Not Found (HTTP 404)" >&2; exit 1; }
    printf '%s' "$FAKE_GH_BRANCH" | jq -r "$filter" ;;
  repos/${REPOSITORY})
    if [ -n "\${FAKE_GH_REPO_FAILS:-}" ]; then echo "gh: Bad credentials (HTTP 401)" >&2; exit 1; fi
    printf '%s' "$FAKE_GH_REPO" | jq -r "$filter" ;;
  *) refuse "$@" ;;
esac
`,
    curl: MATTERMOST_CURL,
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

/**
 * Fails the case on any request a stand-in refused as not the right one: a refusal must never pass
 * for an answer, which a script may read as a miss (no release yet, a version npm does not list).
 */
function expectNoRefusal(fakeDir: string): void {
    const file = join(fakeDir, 'refused');
    const refused = existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean) : [];
    expect(refused, 'a stand-in refused a request that is not the right one').toEqual([]);
}

function fresh(prefix: string): string {
    const dir = join(work, `${prefix}-${count++}`);
    mkdirSync(dir);
    return dir;
}

/** A repository on `main`, its commits a second apart, so the log's order is their order. */
class Repo {
    readonly dir = fresh('repo');
    /** The pull requests GitHub lists for each commit, by its hash. */
    readonly pulls: Record<string, Pull[]> = {};
    private tick = 0;

    /** `withScript: false` leaves release-markers.sh out of the first commit, as on a repository before this rule. */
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

    /** Stages release-markers.sh, the file only release on merge has: a tag on a commit that holds it was released on a merge. */
    addScript(): void {
        mkdirSync(join(this.dir, '.github/scripts'), { recursive: true });
        writeFileSync(join(this.dir, '.github/scripts/release-markers.sh'), '# reads the markers\n');
        this.git('add', '.github');
    }

    /** Stages a publish.yml that publishes on release: published, as a repository had before this rule. */
    addReleasePublishedWorkflow(): void {
        mkdirSync(join(this.dir, '.github/workflows'), { recursive: true });
        writeFileSync(join(this.dir, '.github/workflows/publish.yml'), 'on:\n  release:\n    types: [published]\n');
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

    /**
     * Merges `branch` as GitHub merges pull request `number` under the repository's settings: the
     * title and number as the subject line, the description wrapped at 72 columns as the body.
     * GitHub then lists the pull request for the merge commit and for each commit the branch
     * brought, with the merge commit as its merge_commit_sha and its description as it reads now,
     * `edited` once someone edited it.
     */
    mergePull(
        branch: string,
        { number, title, description, edited }: { number: number; title: string; description: string; edited?: string }
    ): void {
        const brought = this.git('rev-list', `HEAD..${branch}`).split('\n').filter(Boolean);
        this.merge(branch, `${title} (#${number})\n\n${githubWrap(description)}`);
        const pull = { number, body: edited ?? description, merge_commit_sha: this.head(), merged_at: MERGED_AT };
        for (const sha of [this.head(), ...brought]) this.listPull(sha, pull);
    }

    /** GitHub lists `pull` for commit `sha`. */
    listPull(sha: string, pull: Pull): void {
        (this.pulls[sha] ??= []).push(pull);
    }

    tag(name: string, ref = 'HEAD'): void {
        this.git('tag', name, ref);
    }

    head(): string {
        return this.git('rev-parse', 'HEAD');
    }
}

/** A pull request as `gh api repos/<repo>/commits/<sha>/pulls` lists it, the fields the plan reads. */
interface Pull {
    number: number;
    body: string | null;
    merge_commit_sha: string | null;
    merged_at: string | null;
}

const MERGED_AT = '2027-01-15T08:00:00Z';

/** Writes the pull requests GitHub lists for `repo`'s commits into the stand-ins' world `dir`. */
function listPulls(repo: Repo, dir: string): void {
    mkdirSync(join(dir, 'pulls'), { recursive: true });
    for (const [sha, pulls] of Object.entries(repo.pulls)) {
        writeFileSync(join(dir, 'pulls', `${sha}.json`), JSON.stringify(pulls));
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
 * does: HEAD is the merge GitHub tests, and the event file holds the pull request. npm lists the
 * versions `listed` names, or those of the stand-ins' world `worldDir`.
 */
function plan(
    repo: Repo,
    {
        pullRequest,
        script = PLAN,
        listed = [],
        worldDir = world(listed),
        env: extra = {},
    }: {
        pullRequest?: { title: string; body: string | null; number?: number };
        script?: string;
        listed?: string[];
        worldDir?: string;
        env?: Record<string, string>;
    } = {}
): Plan {
    const dir = fresh('plan');
    const summaryFile = join(dir, 'summary.md');
    listPulls(repo, worldDir);
    const env: Record<string, string> = {
        ...GIT_ENV,
        PATH: `${shimDir}:${PATH}`,
        HOME: dir,
        TMPDIR: dir,
        FAKE_DIR: worldDir,
        PACKAGE,
        GITHUB_REPOSITORY: REPOSITORY,
        GITHUB_OUTPUT: join(dir, 'output'),
        RELEASE_SUMMARY_FILE: summaryFile,
        ...extra,
    };
    if (pullRequest) {
        writeFileSync(
            join(dir, 'event.json'),
            JSON.stringify({ action: 'opened', pull_request: { number: 4, ...pullRequest } })
        );
        Object.assign(env, { DRY_RUN: 'true', GITHUB_EVENT_PATH: join(dir, 'event.json') });
    }
    const r = spawnSync('bash', [script], { cwd: repo.dir, env, encoding: 'utf8' });
    expectNoRefusal(worldDir);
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

/**
 * A copy of the plan, beside the release-markers.sh it sources, with `from` replaced by `to` in
 * one of them (the plan by default), for controls. It returns the copy of the plan.
 */
function mutatedPlan(
    from: string,
    to: string,
    file: 'release-plan.sh' | 'release-markers.sh' = 'release-plan.sh'
): string {
    const dir = fresh('mutant');
    for (const name of ['release-plan.sh', 'release-markers.sh']) {
        let text = readFileSync(join(SCRIPTS, name), 'utf8');
        if (name === file) {
            expect(text.split(from)).toHaveLength(2);
            text = text.replace(from, to);
        }
        writeFileSync(join(dir, name), text);
    }
    return join(dir, 'release-plan.sh');
}

describe('the version', { timeout: SLOW }, () => {
    it('no marker anywhere is a patch of the highest vX.Y.Z tag; a v tag that is not a version is not one', () => {
        const repo = new Repo();
        repo.tag('v4.0.0');
        repo.commit('Add the Svelte 5 store');
        repo.tag('v4.1.0');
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

        // A repository whose only v tag is not a version has no version yet: its first release is named.
        const unversioned = new Repo();
        unversioned.tag('v-last-svelte4-compat');
        unversioned.commit('First feature\n\n[version:0.1.0]');
        expect(released(plan(unversioned))).toBe('0.1.0');
    });

    it('[bump:minor] on a line of its own in HEAD is a minor bump, CRLF too; the same words in a sentence are a patch', () => {
        for (const message of [
            'Add plural forms\n\nThe catalog carries them.\n\n[bump:minor]\n',
            'Add plural forms\r\n\r\nThe catalog carries them.\r\n\r\n[bump:minor]\r\n',
        ]) {
            const directive = new Repo();
            directive.tag('v1.2.3');
            directive.commit(message);
            expect(released(plan(directive))).toBe('1.3.0');
        }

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
        const anywhere = mutatedPlan('head_directives=$DIRECTIVES', 'head_directives=$(git log -1 --format=%B HEAD)');
        expect(released(plan(sentence, { script: anywhere }))).toBe('1.3.0');
    });

    it('HEAD decides first: [bump:patch] on HEAD is a patch whatever an earlier commit says', () => {
        for (const earlierMarker of ['[bump:major]', '[version:2.0.0]']) {
            const repo = new Repo();
            repo.tag('v1.0.0');
            repo.commit(`Drop Node 16\n\n${earlierMarker}`);
            repo.commit('Fix the build\n\n[bump:patch]');
            expect(released(plan(repo)), earlierMarker).toBe('1.0.1');
        }

        // Without a marker on HEAD, the commits since the last tag decide, major before minor.
        const range = new Repo();
        range.tag('v1.0.0');
        range.commit('Drop Node 16\n\n[bump:major]');
        range.commit('Add a hook\n\n[bump:minor]');
        range.commit('Fix the build');
        expect(released(plan(range))).toBe('2.0.0');

        const head = new Repo();
        head.tag('v1.0.0');
        head.commit('Drop Node 16 and add a hook\n\n[bump:minor] [bump:major]');
        expect(released(plan(head))).toBe('2.0.0');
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

    it('[version:X.Y.Z] decides over [bump:major], written as npm writes it', () => {
        const repo = new Repo();
        repo.tag('v1.4.2');
        repo.commit('Ship 3.0\n\n[version:3.0.0] [bump:major]');
        expect(released(plan(repo))).toBe('3.0.0');

        // Two different versions among the lines read fail; one on HEAD settles the commits'.
        const both = new Repo();
        both.tag('v1.4.2');
        both.commit('Ship it\n\n[version:3.0.0] [version:2.5.0]');
        expect(released(plan(both))).toBe('failed');
        expect(plan(both).output).toContain('::error::[version:3.0.0] and [version:2.5.0] name two versions');
        const two = new Repo();
        two.tag('v1.4.2');
        two.commit('Ship 3.0\n\n[version:3.0.0]');
        two.commit('Ship 2.5\n\n[version:2.5.0]');
        two.commit('Fix A');
        expect(released(plan(two))).toBe('failed');
        two.commit('Ship it\n\n[version:3.0.0]');
        expect(released(plan(two))).toBe('3.0.0');
        // The same version twice is one version.
        const same = new Repo();
        same.tag('v1.4.2');
        same.commit('Ship 3.0\n\n[version:3.0.0]\n[version:3.0.0] [deploy_summary]');
        expect(released(plan(same))).toBe('3.0.0');
    });

    it('fails, releasing nothing, for a version not above the last tag or a version npm lists', () => {
        for (const version of ['1.0.0', '0.9.9']) {
            const repo = new Repo();
            repo.tag('v1.0.0');
            repo.commit(`Release again\n\n[version:${version}]`);
            const p = plan(repo, { listed: ['1.0.0'] });
            expect(released(p)).toBe('failed');
            expect(p.output).toContain(`::error::[version:${version}] is not above the last version, 1.0.0.`);
            expect(p.outputs).toEqual({});
        }

        // npm lists 1.1.0, published by a run that failed before its tag, so a computed 1.0.1 is not
        // above it, and nor is 1.1.0; a pre-release of 1.2.0 is below 1.2.0, and above 1.1.5.
        const build = (marker: string) => {
            const repo = new Repo();
            repo.tag('v1.0.0');
            repo.commit(`Fix A${marker}`);
            return repo;
        };
        for (const [marker, listed, expected] of [
            ['', ['1.0.0', '1.1.0'], 'failed'],
            ['\n\n[version:1.1.0]', ['1.0.0', '1.1.0'], 'failed'],
            ['\n\n[version:1.1.5]', ['1.0.0', '1.1.0', '1.2.0-beta.1'], 'failed'],
            ['\n\n[version:1.2.0]', ['1.0.0', '1.1.0', '1.2.0-beta.1'], '1.2.0'],
            ['\n\n[version:1.1.1]', ['1.0.0', '1.1.0'], '1.1.1'],
            // npm answers one version as a string, not a list.
            ['\n\n[version:1.1.1]', ['1.1.0'], '1.1.1'],
            ['', ['1.0.1'], 'failed'],
        ] as const) {
            const p = plan(build(marker), { listed: [...listed] });
            expect(released(p), `${marker} over ${listed.join(' ')}`).toBe(expected);
            if (expected === 'failed') expect(p.output).toMatch(/::error::npm lists langsys-js-vue@/);
        }

        // A registry npm cannot read fails the run; a package npm has never heard of lists nothing.
        const unread = plan(build(''), { worldDir: world(['1.0.0']), script: PLAN, listed: [] });
        expect(released(unread)).toBe('1.0.1');
        const failing = plan(build(''), { listed: ['1.0.0'], env: { FAKE_NPM_VIEW_FAILS: '1' } });
        expect(failing.status).toBe(1);
        expect(failing.stdout).toContain("::error::npm's list of the versions of langsys-js-vue could not be read.");
        expect(released(plan(build('')))).toBe('1.0.1');
    });

    it('fails, releasing nothing, on a [version:…] or [bump:…] that is not a version marker, on a directive line read', () => {
        for (const marker of [
            '[version:2.0.0-beta.1]',
            '[version:2.03.0]',
            '[bump:minro]',
            '[version:v2.0.0]',
            '[bump:]',
            '[Bump:Minor]',
            '[ bump:minor]',
            '[bump :minor]',
            '[bump: minor]',
            '[bump:minor ]',
            '[VERSION:2.0.0]',
        ]) {
            const repo = new Repo();
            repo.tag('v1.0.0');
            repo.commit(`Ship it\n\n${marker} [deploy_summary]`);
            const p = plan(repo);
            expect(released(p), marker).toBe('failed');
            expect(p.output).toContain(`::error::${marker} is not a version marker`);
            expect(p.outputs).toEqual({});
        }

        // On an earlier commit it is read, and refused, only when HEAD names no version marker.
        const earlier = new Repo();
        earlier.tag('v1.0.0');
        earlier.commit('Try a beta\n\n[version:2.0.0-beta.1]');
        earlier.commit('Fix A');
        expect(released(plan(earlier))).toBe('failed');
        earlier.commit('Fix B\n\n[bump:minor]');
        expect(released(plan(earlier))).toBe('1.1.0');

        // In a sentence it is not a marker.
        const sentence = new Repo();
        sentence.tag('v1.0.0');
        sentence.commit('Fix A\n\nA [bump:minro] in a sentence is not read.');
        expect(released(plan(sentence))).toBe('1.0.1');
    });

    it('a merge a later release already holds releases nothing and succeeds; one off main’s line fails', () => {
        // A run that waited behind a later merge's: v1.0.1 is on a commit that holds HEAD.
        const repo = new Repo();
        repo.tag('v1.0.0');
        repo.commit('Fix A');
        const slow = repo.head();
        repo.commit('Fix B');
        repo.tag('v1.0.1');
        repo.git('checkout', '-q', slow);
        const held = plan(repo, { listed: ['1.0.0', '1.0.1'] });
        expect(held.status).toBe(0);
        expect(held.outputs).toEqual({ release: 'false' });
        expect(held.stdout).toContain('Nothing is released (v1.0.1, on a later commit, already holds this merge).');

        // v2.0.0 is on a commit that does not hold HEAD.
        const elsewhere = new Repo();
        elsewhere.tag('v1.0.0');
        elsewhere.git('checkout', '-q', '-b', 'side');
        elsewhere.commit('An experiment');
        elsewhere.tag('v2.0.0');
        elsewhere.git('checkout', '-q', 'main');
        elsewhere.commit('Ship 2.1\n\n[version:2.1.0]');
        const off = plan(elsewhere);
        expect(released(off)).toBe('failed');
        expect(off.output).toContain('::error::The last version, v2.0.0, is on a commit that HEAD does not reach');
        expect(off.outputs).toEqual({});
    });

    it('a HEAD that already carries vX.Y.Z is released as that version whatever its markers say', () => {
        const repo = new Repo();
        repo.tag('v1.0.0');
        repo.commit('Add A');
        repo.commit('Fix B\n\n[bump:minor]');
        repo.tag('v1.0.1');
        // npm lists it, and a later version is tagged: a re-run skips both checks.
        repo.commit('Fix C');
        repo.tag('v1.0.2');
        repo.git('checkout', '-q', 'v1.0.1');
        const p = plan(repo, { listed: ['1.0.0', '1.0.1', '1.0.2'] });
        expect(p.outputs).toEqual({ release: 'true', version: '1.0.1', tag: 'v1.0.1', notify: 'true' });
        // Its summary is its own release's: the commits since the tag before it on its line.
        expect(p.summary).toBe('- Fix B\n- Add A\n');

        repo.git('checkout', '-q', 'main');
        repo.git('reset', '-q', '--hard', 'v1.0.1');
        repo.git('tag', '-d', 'v1.0.1', 'v1.0.2');
        expect(released(plan(repo))).toBe('1.1.0');
    });

    it('with no version tag, only [version:X.Y.Z] on HEAD releases, with the newest 15 subjects', () => {
        for (const marker of ['', '\n\n[bump:minor]', '\n\n[bump:patch]']) {
            const repo = new Repo();
            repo.commit(`First feature${marker}`);
            const p = plan(repo);
            expect(released(p), marker).toBe('failed');
            expect(p.output).toContain('::error::There is no version tag yet, so HEAD names the first version');
        }
        const none = new Repo();
        none.commit('First feature\n\n[bump:none]');
        expect(released(plan(none))).toBe('none');
        // HEAD names it: a [version:X.Y.Z] on an earlier commit does not.
        const earlier = new Repo();
        earlier.commit('First feature\n\n[version:0.1.0]');
        earlier.commit('Fix a thing');
        expect(released(plan(earlier))).toBe('failed');

        const first = new Repo();
        for (let i = 1; i <= 19; i++) first.commit(`Change ${i}`);
        first.commit('First feature\n\n[version:0.1.0]');
        const p = plan(first, { listed: [] });
        expect(released(p)).toBe('0.1.0');
        const lines = p.summary!.trimEnd().split('\n');
        expect(lines).toHaveLength(15);
        expect(lines[0]).toBe('- First feature');
        expect(lines[14]).toBe('- Change 6');
    });

    it('until the last version was released on a merge, every push names its version or holds', () => {
        const held = '::error::The last version, v1.0.0, was not released on a merge to main';
        /** main at v1.0.0, released before this rule, then the merge that adds release on merge. */
        const adopted = (marker: string) => {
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
        /** A later merge onto `repo`'s main, carrying `marker`. */
        const mergeOnto = (repo: Repo, marker: string) => {
            const branch = `feature-${count++}`;
            repo.git('checkout', '-q', '-b', branch);
            repo.commit('Add a hook');
            repo.git('checkout', '-q', 'main');
            repo.merge(branch, `Add a hook (#5)\n\nAdds it.\n${marker}`);
            return repo;
        };

        // The push that adds the workflow.
        for (const marker of ['', '\n[bump:major]\n', '\n[bump:minor]\n']) {
            const p = plan(adopted(marker));
            expect(released(p), marker).toBe('failed');
            expect(p.output).toContain(held);
            expect(p.outputs).toEqual({});
        }
        expect(released(plan(adopted('\n[version:2.0.0]\n')))).toBe('2.0.0');
        expect(released(plan(adopted('\n[bump:none]\n')))).toBe('none');
        // HEAD names it: a [version:X.Y.Z] on an earlier commit does not.
        const earlier = new Repo({ withScript: false });
        earlier.tag('v1.0.0');
        earlier.commit('Change the public API\n\n[version:2.0.0]');
        earlier.addScript();
        earlier.commit('Release on every merge to main');
        expect(released(plan(earlier))).toBe('failed');

        // A direct push of several commits, the first adding the workflow.
        const direct = new Repo({ withScript: false });
        direct.tag('v1.0.0');
        direct.addScript();
        direct.commit('Release on every merge to main');
        direct.commit('Fix a thing');
        expect(released(plan(direct))).toBe('failed');
        direct.commit('Fix another\n\n[version:1.0.1]');
        expect(released(plan(direct))).toBe('1.0.1');

        // A [bump:minor] merge after the adoption's own run failed, and one after it held.
        for (const adoption of ['\n[version:2.0.0]\n', '\n[bump:none]\n']) {
            const p = plan(mergeOnto(adopted(adoption), '\n[bump:minor]\n'));
            expect(released(p), adoption).toBe('failed');
            expect(p.output).toContain(held);
            expect(released(plan(mergeOnto(adopted(adoption), '\n[version:2.0.0]\n')))).toBe('2.0.0');
        }
        // Control: a check of only the push's main before it, which already holds the workflow, lets them through.
        const pushOnly = mutatedPlan('"$last_tag^{commit}:$MARKERS_PATH"', '"HEAD^1:$MARKERS_PATH"');
        const afterHold = mergeOnto(adopted('\n[bump:none]\n'), '\n[bump:minor]\n');
        expect(released(plan(afterHold, { script: pushOnly }))).toBe('1.1.0');

        // Once a release is made on a merge, the push after it is versioned by its markers.
        const after = adopted('\n[version:2.0.0]\n');
        after.tag('v2.0.0');
        expect(released(plan(mergeOnto(after, '')))).toBe('2.0.1');
        expect(released(plan(mergeOnto(after, '\n[bump:minor]\n')))).toBe('2.1.0');

        // A repository whose publish.yml already existed, publishing on release: published, is held the same.
        const published = () => {
            const repo = new Repo({ withScript: false });
            repo.addReleasePublishedWorkflow();
            repo.commit('Publish on a GitHub release');
            repo.tag('v1.0.0');
            repo.addScript();
            repo.commit('Release on every merge to main');
            return repo;
        };
        const p = plan(published());
        expect(released(p)).toBe('failed');
        expect(p.output).toContain(held);
        // Control: reading publish.yml at the tag takes that repository as released on a merge.
        const byWorkflow = mutatedPlan(
            '"$last_tag^{commit}:$MARKERS_PATH"',
            '"$last_tag^{commit}:.github/workflows/publish.yml"'
        );
        expect(released(plan(published(), { script: byWorkflow }))).toBe('1.0.1');
    });
});

describe('the summary', { timeout: SLOW }, () => {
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

    it('leaves out commits with [skip changelog] on a directive line and subjects that are only a release or a marker', () => {
        const repo = new Repo();
        repo.tag('v1.0.0');
        repo.commit('Add A');
        repo.commit('Tidy the tests, whose subject names [skip changelog] in a sentence');
        repo.commit('Rename an internal helper\n\n[skip changelog]\n');
        repo.commit('[skip changelog]');
        repo.commit('Release v1.0.0 again');
        repo.commit('[bump:patch]');
        repo.commit('[version:1.0.9] is what the next one will be\n\n[bump:patch]');
        repo.commit('Fix C\n\nA sentence that names [skip changelog] keeps the commit.');
        expect(plan(repo).summary).toBe(
            '- Fix C\n- Tidy the tests, whose subject names [skip changelog] in a sentence\n- Add A\n'
        );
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

    it('a repository with no version tag lists every commit', () => {
        const repo = new Repo();
        repo.commit('First feature\n\n[version:0.1.0]');
        const p = plan(repo);
        expect(released(p)).toBe('0.1.0');
        expect(p.summary).toBe('- First feature\n- Start\n');
    });
});

describe('the notification', { timeout: SLOW }, () => {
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

describe('the dry run on a pull request', { timeout: SLOW }, () => {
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
        expect(missing.output).toContain('::error::The last version, v1.0.0, was not released on a merge to main');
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
        // Each post's Duration line checked against a run that started 42 seconds ago, and written
        // as exactly that.
        posts: lines('posts').map((l) => {
            const post = JSON.parse(l) as { channel_id: string; message: string };
            return /\n`Duration` /.test(post.message) ? { ...post, message: settled(post.message) } : post;
        }),
        release: (tag) => {
            const f = join(dir, 'releases', `${tag}.json`);
            return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : undefined;
        },
    };
}

const RUN_ID = '4242';

/**
 * A push to main through publish.yml, job by job, with their conditions: the tests (`testsFail`
 * makes them fail); then the release job: the plan; when it releases, the publish script; when
 * that succeeded and the plan announces, the announcement; and when the tests or the release job
 * failed, the failure-notice job, which names the job that failed and the version the plan gave,
 * if any. `publishEnv` reaches the publish step. The workflow tests below hold publish.yml to
 * these conditions.
 */
function releaseRun(
    repo: Repo,
    worldDir: string,
    {
        testsFail = false,
        publishEnv = {},
        runEnv = {},
    }: { testsFail?: boolean; publishEnv?: Record<string, string>; runEnv?: Record<string, string> } = {}
) {
    listPulls(repo, worldDir);
    // What every step of the run sees: Actions sets the repository and the run, which started
    // 42 seconds ago.
    const env = {
        ...GIT_ENV,
        PATH: `${shimDir}:${PATH}`,
        HOME: worldDir,
        FAKE_DIR: worldDir,
        GITHUB_REPOSITORY: REPOSITORY,
        GITHUB_RUN_ID: RUN_ID,
        FAKE_GH_RUN_STARTED: startedAgo(42),
        ...runEnv,
    };
    let p: Plan | undefined;
    let publish: ReturnType<typeof spawnSync> | undefined;
    let announce: ReturnType<typeof spawnSync> | undefined;
    let failedJob = testsFail ? 'Tests' : undefined;
    if (!testsFail) {
        p = plan(repo, { worldDir, env: runEnv });
        if (p.status !== 0) failedJob = 'Release';
        else if (p.outputs.release === 'true') {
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
                    ...publishEnv,
                },
            });
            if (publish.status !== 0) failedJob = 'Release';
            else if (p.outputs.notify === 'true') {
                announce = spawnSync('bash', [ANNOUNCE], {
                    cwd: repo.dir,
                    encoding: 'utf8',
                    env: { ...env, ...MATTERMOST, PACKAGE, RELEASE_TAG: p.outputs.tag, NPM_WAIT_SECONDS: '0' },
                });
            }
        }
    }
    let notice: ReturnType<typeof spawnSync> | undefined;
    if (failedJob) {
        notice = spawnSync('bash', [ANNOUNCE], {
            cwd: repo.dir,
            encoding: 'utf8',
            env: {
                ...env,
                ...MATTERMOST,
                PACKAGE,
                FAILED_JOB: failedJob,
                RELEASE_VERSION: p?.outputs.version ?? '',
            },
        });
    }
    const result = (r: ReturnType<typeof spawnSync> | undefined) =>
        r && { status: r.status, output: `${r.stdout}${r.stderr}` };
    expectNoRefusal(worldDir);
    return {
        plan: p,
        publish: result(publish),
        announce: result(announce),
        notice: result(notice),
        state: state(worldDir),
    };
}

describe('a release run', { timeout: SLOW }, () => {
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
            `##### ${PACKAGE} - :rocket: Release v1.1.0 successful\n` +
                '`Version` 1.1.0\n' +
                '`Duration` 42s\n' +
                `\`Registry\` [npm](https://www.npmjs.com/package/${PACKAGE}/v/1.1.0)\n` +
                `\`Release notes\` [GitHub](https://github.com/${REPOSITORY}/releases/tag/v1.1.0)\n\n` +
                '**Changes:**\n- Add A'
        );
        expect(run.announce!.output).toBe('');
        expect(run.notice).toBeUndefined();
        // The version reached the publish through package.json, published with provenance, and
        // nothing was committed.
        const writes = run.state.npmCalls.filter((c) => !c.startsWith('view '));
        expect(writes).toEqual(['pkg set version=1.1.0', 'publish --provenance']);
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
        expect(again.plan!.outputs.version).toBe('1.1.0');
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

    it('a HEAD with no tag whose version npm already lists fails before its publish and pushes no tag', () => {
        const repo = new Repo();
        repo.tag('v1.0.0');
        repo.commit('Fix A');
        const run = releaseRun(repo, world(['1.0.0', '1.0.1']));
        expect(run.plan!.status).toBe(1);
        expect(run.plan!.output).toContain('::error::npm lists langsys-js-vue@1.0.1, and 1.0.1 is not above it.');
        expect(run.publish).toBeUndefined();
        expect(run.state.order).toEqual([]);
        // Only the failure notice's read of the run's start.
        expect(run.state.ghCalls).toEqual([`api repos/${REPOSITORY}/actions/runs/${RUN_ID} --jq .run_started_at`]);
        expect(run.announce).toBeUndefined();
    });

    it('a publish npm refuses pushes no tag; on a tagged HEAD it says to re-run, not to push the tag', () => {
        const repo = new Repo();
        repo.tag('v1.0.0');
        repo.commit('Fix A');
        const untagged = releaseRun(repo, world(['1.0.0']), { publishEnv: { FAKE_NPM_PUBLISH_FAILS: '1' } });
        expect(untagged.publish!.status).toBe(1);
        expect(untagged.publish!.output).toContain(
            '::error::npm did not publish langsys-js-vue@1.0.1, and no tag was pushed.'
        );
        expect(untagged.state.order).toEqual([]);
        expect(untagged.state.ghCalls.filter((c) => c.startsWith('release '))).toEqual([]);

        // A re-run whose read of npm failed: npm lists 1.0.1 and refuses it again.
        repo.tag('v1.0.1');
        const rerun = releaseRun(repo, world(['1.0.0', '1.0.1']), { publishEnv: { FAKE_NPM_VIEW_FAILS: '1' } });
        expect(rerun.publish!.status).toBe(1);
        expect(rerun.publish!.output).toContain(
            '::error::npm did not publish langsys-js-vue@1.0.1. v1.0.1 is already on HEAD, so if npm lists the version, its answer did not reach this run: re-run it'
        );
        expect(rerun.publish!.output).not.toContain('no tag was pushed');
    });

    it('a merge a later release already holds publishes, tags and posts nothing, and succeeds', () => {
        const repo = new Repo();
        repo.tag('v1.0.0');
        repo.commit('Fix A');
        const slow = repo.head();
        repo.commit('Fix B');
        repo.tag('v1.0.1');
        repo.git('checkout', '-q', slow);
        const run = releaseRun(repo, world(['1.0.0', '1.0.1']));
        expect(run.plan!.status).toBe(0);
        expect(run.publish).toBeUndefined();
        expect(run.notice).toBeUndefined();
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
        // Only HEAD's pull request was looked up, since its body holds a directive line.
        expect(run.state.ghCalls.map((c) => c.split(' ').slice(0, 2).join(' '))).toEqual([
            `api repos/${REPOSITORY}/commits/${repo.head()}/pulls`,
        ]);
        expect(run.state.posts).toHaveLength(0);
    });
});

describe('a run that fails', { timeout: SLOW }, () => {
    /** The failure notice for a run that failed at `job`, with `version` once the plan gave one. */
    const failed = (job: string, version?: string) =>
        `##### ${PACKAGE} - :rotating_light: Release ${version ? `v${version} ` : ''}failed\n` +
        (version ? `\`Version\` ${version}\n` : '') +
        `\`Failed at\` ${job}\n` +
        `\`Run\` [${RUN_ID}](https://github.com/${REPOSITORY}/actions/runs/${RUN_ID})\n` +
        '`Duration` 42s';

    it('at its tests posts one failure notice with the run’s page, [skip notification] or not', () => {
        for (const message of ['Fix A', 'Fix A\n\n[skip notification]']) {
            const repo = new Repo();
            repo.tag('v1.0.0');
            repo.commit(message);
            const run = releaseRun(repo, world(['1.0.0']), { testsFail: true });
            expect(run.notice!.status).toBe(0);
            expect(run.state.posts).toEqual([
                {
                    channel_id: MATTERMOST.MATTERMOST_BOT_CHANNEL_ID,
                    message: failed('Tests'),
                },
            ]);
            expect(run.state.registry).toEqual(['1.0.0']);
        }
    });

    it('at its publish posts one failure notice naming the version, [skip notification] or not', () => {
        for (const message of ['Fix A', 'Fix A\n\n[skip notification]']) {
            const repo = new Repo();
            repo.tag('v1.0.0');
            repo.commit(message);
            const run = releaseRun(repo, world(['1.0.0']), { publishEnv: { FAKE_NPM_PUBLISH_FAILS: '1' } });
            expect(run.announce).toBeUndefined();
            expect(run.state.posts.map((p) => p.message)).toEqual([failed('Release', '1.0.1')]);
        }
    });

    it('at its plan posts one failure notice without a version', () => {
        const repo = new Repo();
        repo.tag('v1.0.0');
        repo.commit('Fix A\n\n[bump:minro]');
        const run = releaseRun(repo, world(['1.0.0']));
        expect(run.state.posts.map((p) => p.message)).toEqual([failed('Release')]);
    });

    it('on a merge carrying [bump:none] posts nothing; a version marker beside it, or the words in a sentence, do not hold it', () => {
        const run = (message: string) => {
            const repo = new Repo();
            repo.tag('v1.0.0');
            repo.commit(message);
            return releaseRun(repo, world(['1.0.0']), { testsFail: true });
        };
        const none = run('Fix a typo\n\n[bump:none]');
        expect(none.notice!.status).toBe(0);
        expect(none.notice!.output).toContain(
            'HEAD carries [bump:none], which releases nothing: no failure notice is posted.'
        );
        expect(none.state.posts).toHaveLength(0);
        expect(run('Fix a typo\n\n[bump:none]\r\n').state.posts).toHaveLength(0);
        expect(run('Ship 2.0\n\n[version:2.0.0] [bump:none]').state.posts).toHaveLength(1);
        expect(run('Fix a typo; a [bump:none] in a sentence holds nothing').state.posts).toHaveLength(1);
    });

    it('never fails itself: with the secrets missing it warns and posts nothing', () => {
        const repo = new Repo();
        repo.tag('v1.0.0');
        repo.commit('Fix A');
        const dir = world(['1.0.0']);
        const r = spawnSync('bash', [ANNOUNCE], {
            cwd: repo.dir,
            encoding: 'utf8',
            env: {
                ...GIT_ENV,
                PATH: `${shimDir}:${PATH}`,
                HOME: dir,
                FAKE_DIR: dir,
                GITHUB_REPOSITORY: REPOSITORY,
                PACKAGE,
                FAILED_JOB: 'Tests',
                GITHUB_RUN_ID: RUN_ID,
            },
        });
        expectNoRefusal(dir);
        expect(r.status).toBe(0);
        expect(r.stdout).toBe(
            '::warning::Not set for this run: MATTERMOST_BASE_URL MATTERMOST_BOT_TOKEN MATTERMOST_BOT_CHANNEL_ID; the failure notice was not posted in Langsys Logs\n'
        );
        expect(state(dir).posts).toHaveLength(0);
    });
});

describe('a commit’s text, read through the pull request that merged it', { timeout: SLOW }, () => {
    /** A sentence whose last words GitHub's wrap leaves alone on a line: the marker. */
    const NONE_SENTENCE = 'Fix a typo. Nothing here holds this merge back; a merge that would says [bump:none]';
    const MAJOR_SENTENCE = 'Rename an option. Nothing here breaks anything; a change that did says [bump:major]';

    /** main tagged v1.0.0, and a branch of one commit merged as pull request `number`. */
    function pulled(
        description: string,
        { title = 'Add A', number = 4, edited }: { title?: string; number?: number; edited?: string } = {}
    ): Repo {
        const repo = new Repo();
        repo.tag('v1.0.0');
        repo.git('checkout', '-q', '-b', 'feature');
        repo.commit('Add A');
        repo.git('checkout', '-q', 'main');
        repo.mergePull('feature', { number, title, description, edited });
        return repo;
    }

    /** Never looks a commit up: the merge commit's body is its text, as before spec 8.10.1. */
    const bodyOnly = () => mutatedPlan('[ -n "$body_directives" ] || return 0', 'return 0', 'release-markers.sh');

    it('the wrap leaves a marker in a sentence alone on a line: it counts in neither the dry run nor the merge', () => {
        for (const sentence of [NONE_SENTENCE, MAJOR_SENTENCE]) {
            expect(githubWrap(sentence).split('\n')[1]).toMatch(/^\[bump:(none|major)\]$/);
        }
        const merge = pulled(`${NONE_SENTENCE}\n`);
        expect(released(plan(merge))).toBe('1.0.1');
        // The dry run reads the description as it is written.
        const dry = plan(merge, { pullRequest: { title: 'Add A', body: `${NONE_SENTENCE}\n` } });
        expect(released(dry)).toBe('1.0.1');

        // An earlier merge's text suggests no bump either.
        const earlier = pulled(`${MAJOR_SENTENCE}\n`);
        earlier.commit('Fix B');
        expect(released(plan(earlier))).toBe('1.0.1');

        // Control: a plan that reads the merge commit's body as is reads both as markers.
        expect(released(plan(merge, { script: bodyOnly() }))).toBe('none');
        expect(released(plan(earlier, { script: bodyOnly() }))).toBe('2.0.0');
    });

    it('[deploy_summary] gives the description as it was written, long lines and nested lists whole', () => {
        const long = `${'Every catalog read now names the locale it answers for. '.repeat(4)}Nothing else changes.`;
        const nested = '  - its nested bullet, which runs well past the seventy-two columns GitHub wraps a merge at';
        expect(long.length).toBeGreaterThan(200);
        const notes = `Adds A.\n\n${long}\n\n- A does this:\n${nested}\n- B does that.`;
        const description = `${notes}\n\n[bump:minor] [deploy_summary]\n`;
        const merge = pulled(description);
        expect(merge.git('log', '-1', '--format=%b')).toContain('the seventy-two columns\nGitHub wraps a merge at');
        const p = plan(merge);
        expect(released(p)).toBe('1.1.0');
        expect(p.summary).toBe(`${notes}\n`);
        // Written in the browser, with CRLF line ends, the notes hold no carriage return.
        expect(plan(pulled(description.replace(/\n/g, '\r\n'))).summary).toBe(`${notes}\n`);
        // The dry run's summary is the same.
        expect(plan(merge, { pullRequest: { title: 'Add A', body: description } }).summary).toBe(`${notes}\n`);

        // Control: the merge commit's body gives the lines broken, and the nested bullet's tail at
        // the margin.
        const control = plan(merge, { script: bodyOnly() });
        expect(released(control)).toBe('1.1.0');
        expect(control.summary).not.toBe(`${notes}\n`);
        expect(control.summary).toContain('\nGitHub wraps a merge at\n');
    });

    it('reads a description as it stands when the run reads it, an edit after the merge included', () => {
        const description = 'Adds A.\n\n[bump:minor] [deploy_summary]';
        const edited = 'Adds A and B.\n\n[bump:minor] [deploy_summary]';
        const head = pulled(description, { edited });
        const p = plan(head);
        expect(released(p)).toBe('1.1.0');
        expect(p.summary).toBe('Adds A and B.\n');

        // An earlier merge's description, too: here, with its marker edited away.
        const earlier = pulled('Adds A.\n\n[bump:minor]', { edited: 'Adds A.' });
        earlier.commit('Fix B');
        expect(released(plan(earlier))).toBe('1.0.1');
        // Control: its merge commit's body still holds the marker.
        expect(released(plan(earlier, { script: bodyOnly() }))).toBe('1.1.0');
    });

    it('a commit no pull request merged is read as its body, as is one GitHub lists for another merge', () => {
        const direct = new Repo();
        direct.tag('v1.0.0');
        direct.commit('Add A\n\n[bump:minor]');
        expect(released(plan(direct))).toBe('1.1.0');

        for (const pull of [
            // A branch's commit, listed for the pull request that merged it elsewhere.
            { merge_commit_sha: 'f'.repeat(40), merged_at: MERGED_AT },
            // An open pull request, which names no merge.
            { merge_commit_sha: null, merged_at: null },
        ]) {
            const repo = new Repo();
            repo.tag('v1.0.0');
            repo.commit('Add A\n\n[bump:minor]');
            repo.listPull(repo.head(), { number: 9, body: 'Something else.\n\n[bump:major]', ...pull });
            expect(released(plan(repo))).toBe('1.1.0');
        }
    });

    it('a lookup that fails fails the run, HEAD’s or an earlier commit’s, and nothing is published', () => {
        const head = new Repo();
        head.tag('v1.0.0');
        head.commit('Add A\n\n[bump:minor]');
        const run = releaseRun(head, world(['1.0.0']), { runEnv: { FAKE_GH_PULLS_FAILS: '1' } });
        expect(run.plan!.status).toBe(1);
        expect(run.plan!.output).toContain(
            `::error::The pull request that merged ${head.head().slice(0, 7)} could not be looked up with gh api`
        );
        expect(run.publish).toBeUndefined();
        expect(run.state.registry).toEqual(['1.0.0']);
        expect(run.state.order).toEqual([]);
        // The failure notice cannot read the markers either, and posts.
        expect(run.state.posts).toHaveLength(1);

        const earlier = new Repo();
        earlier.tag('v1.0.0');
        earlier.commit('Add A\n\n[bump:minor]');
        const a = earlier.head();
        earlier.commit('Fix B');
        const p = plan(earlier, { env: { FAKE_GH_PULLS_FAILS: '1' } });
        expect(p.status).toBe(1);
        expect(p.output).toContain(`::error::The pull request that merged ${a.slice(0, 7)} could not be looked up`);
    });

    it('looks up only a commit whose body holds a directive line, each once', () => {
        const repo = new Repo();
        repo.tag('v1.0.0');
        repo.commit('Add A\n\nWords, and a [bump:major] in a sentence.');
        repo.commit('[skip changelog]');
        repo.commit('Fix B');
        // No lookup is made, so one that would fail fails nothing.
        const dir = world(['1.0.0']);
        expect(released(plan(repo, { worldDir: dir, env: { FAKE_GH_PULLS_FAILS: '1' } }))).toBe('1.0.1');
        expect(state(dir).ghCalls).toEqual([]);

        // A body with a directive line is looked up once, though the version and the summary both
        // read it.
        repo.commit('Fix C\n\n[skip changelog]');
        repo.commit('Fix D');
        const read = world(['1.0.0']);
        expect(plan(repo, { worldDir: read }).summary).toBe('- Fix D\n- Fix B\n- Add A\n');
        expect(state(read).ghCalls.map((c) => c.split(' ')[1])).toEqual([
            `repos/${REPOSITORY}/commits/${repo.git('rev-parse', 'HEAD~1')}/pulls`,
        ]);
    });

    it('reads the subject line as it is: a direct push of [bump:none] holds, a title of it merged does not', () => {
        const direct = new Repo();
        direct.tag('v1.0.0');
        direct.commit('[bump:none]');
        const dir = world(['1.0.0']);
        expect(released(plan(direct, { worldDir: dir }))).toBe('none');
        expect(state(dir).ghCalls).toEqual([]);

        // GitHub writes the title as the subject with the number after it, and the dry run reads it
        // so.
        const merged = pulled('Fixes a typo.', { title: '[bump:none]', number: 4 });
        expect(merged.git('log', '-1', '--format=%s')).toBe('[bump:none] (#4)');
        expect(released(plan(merged))).toBe('1.0.1');
        const dry = plan(merged, { pullRequest: { title: '[bump:none]', body: 'Fixes a typo.', number: 4 } });
        expect(released(dry)).toBe('1.0.1');
        // Control: a dry run that reads the bare title as the subject holds the release.
        const bare = mutatedPlan('SUBJECT="${title//$CR/} (#$number)"', 'SUBJECT=${title//$CR/}');
        expect(
            released(plan(merged, { script: bare, pullRequest: { title: '[bump:none]', body: 'Fixes a typo.' } }))
        ).toBe('none');
    });

    it('counts a marker line inside a fenced code block', () => {
        const merge = pulled('Adds A.\n\n```\n[bump:minor]\n```\n');
        expect(released(plan(merge))).toBe('1.1.0');
        expect(
            released(plan(merge, { pullRequest: { title: 'Add A', body: 'Adds A.\n\n```\n[bump:minor]\n```\n' } }))
        ).toBe('1.1.0');
    });

    it('fails a dry run whose description holds a directive line over 72 characters, code points with its indentation', () => {
        /** A directive line of `n` characters, indented, its last marker of two-byte characters. */
        const line = (n: number) => `  [bump:minor] [deploy_summary] [ci:${'é'.repeat(n - 37)}]`;
        expect([line(72).length, line(73).length]).toEqual([72, 73]);
        expect(Buffer.byteLength(line(72))).toBeGreaterThan(100);
        // GitHub's wrap keeps the one and splits the other.
        expect(githubWrap(line(72))).toBe(line(72));
        expect(githubWrap(line(73)).split('\n')).toHaveLength(2);

        const dry = (n: number, script = PLAN) =>
            plan(pulled('Adds A.'), { script, pullRequest: { title: 'Add A', body: `Adds A.\r\n\r\n${line(n)}\r\n` } });
        expect(released(dry(72))).toBe('1.1.0');
        const failed = dry(73);
        expect(failed.status).toBe(1);
        expect(failed.output).toContain(
            '::error::A directive line of the description is 73 characters long, and GitHub wraps the merge commit at 72'
        );
        // A long line that is not a directive line is wrapped and read back whole: nothing to fail.
        const prose = plan(pulled('Adds A.'), {
            pullRequest: { title: 'Add A', body: `Adds A. ${'word '.repeat(40)}` },
        });
        expect(released(prose)).toBe('1.0.1');

        // Control: counted in bytes, as bash counts outside a UTF-8 locale, the 72 fails.
        const bytes = mutatedPlan(
            `length=$(jq -n --arg line "$line" '$line | length') || fail "A directive line of the description could not be measured"`,
            'length=${#line}'
        );
        expect(released(dry(72, bytes))).toBe('failed');
    });
});

describe('a run of a tagged HEAD below what npm lists', { timeout: SLOW }, () => {
    it('fails before its publish: a re-run never publishes below the highest version npm lists', () => {
        const repo = new Repo();
        repo.tag('v1.0.0');
        repo.commit('Fix A');
        repo.tag('v1.0.1');
        const run = releaseRun(repo, world(['1.0.0', '1.1.0']));
        expect(run.plan!.status).toBe(1);
        expect(run.plan!.output).toContain(
            '::error::v1.0.1 is on HEAD, and npm lacks 1.0.1 but lists langsys-js-vue@1.1.0, above it: a re-run never publishes below the highest version npm lists.'
        );
        expect(run.publish).toBeUndefined();
        expect(run.state.registry).toEqual(['1.0.0', '1.1.0']);
        expect(run.state.order).toEqual([]);

        // Control: with nothing above it on npm, the same HEAD is published.
        expect(releaseRun(repo, world(['1.0.0'])).state.registry).toEqual(['1.0.0', '1.0.1']);
        // And when npm lists it, the re-run publishes nothing whatever npm lists above it.
        const listed = releaseRun(repo, world(['1.0.0', '1.0.1', '1.1.0']));
        expect(listed.plan!.status).toBe(0);
        expect(listed.publish!.output).toContain('npm already lists langsys-js-vue@1.0.1: nothing is published again.');
    });
});

describe('a post’s Duration line', { timeout: SLOW }, () => {
    it('is left out, with a warning, when the run’s start cannot be read; the post still goes out', () => {
        const repo = new Repo();
        repo.tag('v1.0.0');
        repo.commit('Fix A');
        const run = releaseRun(repo, world(['1.0.0']), { runEnv: { FAKE_GH_RUN_FAILS: '1' } });
        expect(run.announce!.status).toBe(0);
        expect(run.announce!.output).toContain(
            "::warning::The run's start could not be read with gh api, so the post has no Duration line"
        );
        expect(run.state.posts).toHaveLength(1);
        expect(run.state.posts[0]!.message).not.toContain('`Duration`');
        expect(run.state.posts[0]!.message).toContain('\n`Release notes` [GitHub](');
    });
});

describe('the repository settings, read back by hand', { timeout: SLOW }, () => {
    const MERGE = {
        allow_merge_commit: true,
        allow_squash_merge: false,
        allow_rebase_merge: false,
        merge_commit_title: 'PR_TITLE',
        merge_commit_message: 'PR_BODY',
    };
    const MAIN = {
        environment: { deployment_branch_policy: { protected_branches: false, custom_branch_policies: true } },
        policies: {
            branch_policies: [
                { name: 'v*', type: 'tag' },
                { name: 'main', type: 'branch' },
            ],
        },
    };

    function check(
        settings: Record<string, unknown> | undefined,
        {
            environment = MAIN.environment as unknown,
            policies = MAIN.policies as unknown,
            branch = undefined as unknown,
        } = {}
    ) {
        const dir = fresh('settings');
        const env: Record<string, string> = {
            PATH: `${shimDir}:${PATH}`,
            HOME: dir,
            FAKE_DIR: dir,
            GITHUB_REPOSITORY: REPOSITORY,
            ...(settings ? { FAKE_GH_REPO: JSON.stringify(settings) } : { FAKE_GH_REPO_FAILS: '1' }),
        };
        // null leaves it unanswered, as GitHub answers a reader not allowed to see it.
        if (environment !== null) env.FAKE_GH_ENVIRONMENT = JSON.stringify(environment);
        if (policies !== undefined) env.FAKE_GH_POLICIES = JSON.stringify(policies);
        if (branch !== undefined) env.FAKE_GH_BRANCH = JSON.stringify(branch);
        const r = spawnSync('bash', [SETTINGS], { encoding: 'utf8', env });
        expectNoRefusal(dir);
        return { status: r.status, output: `${r.stdout}${r.stderr}` };
    }

    it('passes for merge commits only, carrying the description, and a publish environment main deploys from', () => {
        const ok = check(MERGE);
        expect(ok.status).toBe(0);
        expect(ok.output).toBe(
            "Merges are merge commits only, carrying the pull request's title and description.\n" +
                'The npm-publish environment lets main deploy.\n'
        );
        // No deployment rules, a pattern that takes main, or main protected under protected branches.
        expect(check(MERGE, { environment: { deployment_branch_policy: null } }).status).toBe(0);
        expect(check(MERGE, { policies: { branch_policies: [{ name: 'ma*', type: 'branch' }] } }).status).toBe(0);
        const protectedOnly = { deployment_branch_policy: { protected_branches: true, custom_branch_policies: false } };
        expect(check(MERGE, { environment: protectedOnly, branch: { protected: true } }).status).toBe(0);
        expect(check(MERGE, { environment: protectedOnly, branch: { protected: false } }).status).toBe(1);
    });

    it('fails on GitHub’s defaults, naming each setting, on an environment limited to tags, and on what it cannot see', () => {
        const defaults = check(
            {
                allow_merge_commit: true,
                allow_squash_merge: true,
                allow_rebase_merge: true,
                merge_commit_title: 'MERGE_MESSAGE',
                merge_commit_message: 'PR_TITLE',
            },
            { policies: { branch_policies: [{ name: 'v*', type: 'tag' }] } }
        );
        expect(defaults.status).toBe(1);
        for (const wrong of [
            'allow_squash_merge is true, not false',
            'allow_rebase_merge is true, not false',
            'merge_commit_title is MERGE_MESSAGE, not PR_TITLE',
            'merge_commit_message is PR_TITLE, not PR_BODY',
        ]) {
            expect(defaults.output).toContain(wrong);
        }
        expect(defaults.output).toContain('::error::The npm-publish environment does not let main deploy');

        // A branch rule for another branch, and a tag rule named main, are not main's.
        for (const branch_policies of [[{ name: 'release', type: 'branch' }], [{ name: 'main', type: 'tag' }]]) {
            expect(check(MERGE, { policies: { branch_policies } }).status).toBe(1);
        }

        expect(check(undefined).output).toContain("::error::The repository's merge settings could not be read");
        // A reader not allowed to see the settings gets an answer without them, which fails.
        const hidden = check({});
        expect(hidden.status).toBe(1);
        expect(hidden.output).toContain('allow_merge_commit is null, not true');
        expect(hidden.output).toContain('merge_commit_message is null, not PR_BODY');
        const noEnvironment = check(MERGE, { environment: null });
        expect(noEnvironment.status).toBe(1);
        expect(noEnvironment.output).toContain('::error::The npm-publish environment could not be read');
    });
});

describe('the workflows', { timeout: SLOW }, () => {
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

    const LEVEL: Record<string, number> = { none: 0, read: 1, write: 2 };

    /**
     * What the `permissions:` key at `indent` in `text` sets, scope → level, `*` for every scope
     * (`read-all`, `write-all`, `{}`); undefined when there is none, so the job inherits.
     */
    function permissions(text: string, indent: string): Record<string, string> | undefined {
        const m = text.match(
            new RegExp(`(?:^|\\n)${indent}permissions:([^\\n]*)\\n((?:${indent}  [a-z-]+: [a-z-]+\\n)*)`)
        );
        if (!m) return undefined;
        const scalar = m[1]!.trim();
        if (scalar) return { '*': scalar === '{}' ? 'none' : scalar.replace(/-all$/, '') };
        return Object.fromEntries(
            m[2]!
                .trim()
                .split('\n')
                .map((l) => l.trim().split(': ') as [string, string])
        );
    }

    /** A workflow's jobs, name → text, without the comment lines between them. */
    function jobs(text: string): Record<string, string> {
        const parts = text.slice(text.indexOf('\njobs:\n') + '\njobs:\n'.length).split(/\n(?= {2}[a-z#-])/);
        return Object.fromEntries(
            parts.filter((p) => /^ {2}[a-z-]+:\n/.test(p)).map((p) => [p.match(/^ {2}([a-z-]+):/)![1]!, `${p}\n`])
        );
    }

    /**
     * Every permission a job of a workflow `caller` calls asks for, its own or its workflow's,
     * beyond what the calling job grants, its own or the caller's: GitHub refuses such a run at its
     * start.
     */
    function ungranted(caller: string, read: (file: string) => string): string[] {
        const top = (text: string) => permissions(text.slice(0, text.indexOf('\njobs:\n') + 1), '');
        const missing: string[] = [];
        for (const [name, job] of Object.entries(jobs(caller))) {
            const file = job.match(/\n {4}uses: \.\/\.github\/workflows\/(\S+)\n/)?.[1];
            if (!file) continue;
            const granted = permissions(job, '    ') ?? top(caller) ?? {};
            const called = read(file);
            for (const [calledName, calledJob] of Object.entries(jobs(called))) {
                const asked = permissions(calledJob, '    ') ?? top(called) ?? {};
                for (const [scope, level] of Object.entries(asked)) {
                    const have = granted[scope] ?? granted['*'] ?? 'none';
                    if (LEVEL[level]! > LEVEL[have]!)
                        missing.push(`${name} calls ${file}: ${calledName} asks ${scope}: ${level}`);
                }
            }
        }
        return missing;
    }

    it('every permission a job of a called workflow asks for is granted by the job that calls it', () => {
        expect(Object.keys(jobs(publish))).toEqual(['dry-run', 'ci', 'release', 'release-failed']);
        expect(permissions(publish.slice(0, publish.indexOf('\njobs:\n') + 1), '')).toEqual({ contents: 'read' });
        expect(ungranted(publish, workflow)).toEqual([]);

        // Control: a test job that asks for actions: read, which the ci job does not grant, as a
        // job of its own or for the whole workflow; granted by the ci job, it passes.
        const asks = workflow('ci.yml').replace(
            '    runs-on: ubuntu-latest\n',
            '    runs-on: ubuntu-latest\n    permissions:\n      contents: read\n      actions: read\n'
        );
        const asksAll = workflow('ci.yml').replace('\njobs:\n', '\npermissions: read-all\n\njobs:\n');
        const read = (text: string) => (file: string) => (file === 'ci.yml' ? text : workflow(file));
        expect(ungranted(publish, read(asks))).toEqual(['ci calls ci.yml: check asks actions: read']);
        expect(ungranted(publish, read(asksAll))).toEqual(['ci calls ci.yml: check asks *: read']);
        const grants = publish.replace(
            '    uses: ./.github/workflows/ci.yml\n',
            '    permissions:\n      contents: read\n      actions: read\n    uses: ./.github/workflows/ci.yml\n'
        );
        expect(ungranted(grants, read(asks))).toEqual([]);
    });

    it('releases on every push to main and dry-runs every pull request, its description edits included', () => {
        expect(block(publish, 'on')).toBe(
            'on:\n  push:\n    branches: [main]\n  pull_request:\n    types: [opened, synchronize, reopened, edited]\n'
        );
    });

    it('releases only once the CI workflow, which no longer runs on its own on a push to main, passes', () => {
        const ci = block(publish, 'ci', '  ');
        expect(ci).toBe(
            "  ci:\n    name: Tests\n    if: github.event_name == 'push'\n    uses: ./.github/workflows/ci.yml\n"
        );
        const release = block(publish, 'release', '  ');
        expect(release).toContain("\n    if: github.event_name == 'push'\n    needs: ci\n");
        expect(block(workflow('ci.yml'), 'on')).toBe('on:\n  pull_request:\n  workflow_call:\n');
        // A called workflow holds no more than its caller grants, and GitHub refuses the whole run
        // at its start when one of its jobs asks for more: nothing would release and no failure
        // notice would post. The tests ask for nothing, and the ci job grants the workflow's own.
        expect(workflow('ci.yml')).not.toMatch(/^ *permissions:/m);
        expect(ci).not.toMatch(/^ *permissions:/m);
    });

    it('push runs queue as a whole, tests included, every run waiting its turn; a pull request never waits', () => {
        expect(block(publish, 'concurrency')).toBe(
            "concurrency:\n  group: ${{ github.event_name == 'push' && 'release' || github.run_id }}\n  queue: max\n"
        );
        // No job queues on its own, and nothing cancels a run.
        expect(publish.match(/concurrency:/g)).toHaveLength(1);
        expect(publish).not.toContain('cancel-in-progress');
    });

    it('the release job: the plan, then the publish, tag and release, then the announcement', () => {
        const release = block(publish, 'release', '  ');
        expect(release).toContain('\n    environment: npm-publish\n');
        // The plan reads a merge through its pull request, and the announcement reads the run's
        // start for its Duration line.
        expect(release).toContain(
            '\n    permissions:\n      contents: write\n      id-token: write\n      pull-requests: read\n      actions: read\n    outputs:'
        );
        // The failure notice reads the version; no job or step output carries the summary.
        expect(release).toContain('\n    outputs:\n      version: ${{ steps.plan.outputs.version }}\n    steps:\n');
        expect(publish).not.toMatch(/outputs\.summary|summary:/);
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
        expect(stepEnv(s[1]!)).toEqual({
            PACKAGE,
            RELEASE_SUMMARY_FILE: '${{ runner.temp }}/release-summary.md',
            GH_TOKEN: '${{ github.token }}',
        });
        const script = readFileSync(PUBLISH, 'utf8');
        for (const name of Object.keys(env).filter((n) => !n.startsWith('GH_'))) {
            expect(script, `release-publish.sh reads ${name}`).toMatch(new RegExp(`\\b${name}\\b`));
        }
        expect(readFileSync(PLAN, 'utf8')).toMatch(/\bPACKAGE\b/);
        expect(stepEnv(announceStep).RELEASE_TAG).toBe('${{ steps.plan.outputs.tag }}');
    });

    it('a run that failed, from its tests to its release, posts the failure notice from a job of its own', () => {
        const notice = block(publish, 'release-failed', '  ');
        expect(notice).toContain("\n    if: github.event_name == 'push' && failure()\n    needs: [ci, release]\n");
        // It reads HEAD's pull request, for [bump:none], and the run's start, for its Duration line.
        expect(notice).toContain(
            '\n    permissions:\n      contents: read\n      pull-requests: read\n      actions: read\n    steps:'
        );
        const s = steps(notice);
        expect(s[0]).toBe('      - uses: actions/checkout@v5');
        expect(s).toHaveLength(2);
        expect(s[1]).toMatch(/\n {8}run: bash \.github\/scripts\/announce-release\.sh$/);
        expect(s[1]).toContain('\n        continue-on-error: true\n');
        expect(s[1]).not.toMatch(/\n {8}if:/);
        expect(Number(s[1]!.match(/\n {8}timeout-minutes: (\d+)\n/)?.[1])).toBeGreaterThan(0);
        // releaseRun above names the job that failed, and the version, as these do.
        expect(stepEnv(s[1]!)).toEqual({
            PACKAGE,
            FAILED_JOB: "${{ needs.ci.result == 'failure' && 'Tests' || 'Release' }}",
            RELEASE_VERSION: '${{ needs.release.outputs.version }}',
            GH_TOKEN: '${{ github.token }}',
            MATTERMOST_BASE_URL: '${{ secrets.MATTERMOST_BASE_URL }}',
            MATTERMOST_BOT_TOKEN: '${{ secrets.MATTERMOST_BOT_TOKEN }}',
            MATTERMOST_BOT_CHANNEL_ID: '${{ secrets.MATTERMOST_BOT_CHANNEL_ID }}',
        });
        expect(block(publish, 'ci', '  ')).toContain('\n    name: Tests\n');
        expect(block(publish, 'release', '  ')).toContain('\n    name: Release\n');
        const announce = readFileSync(ANNOUNCE, 'utf8');
        for (const name of ['FAILED_JOB', 'RELEASE_VERSION', 'GITHUB_RUN_ID'])
            expect(announce).toMatch(new RegExp(`\\b${name}\\b`));
    });

    it('the dry run reads the whole history on pull requests, with no more than read access', () => {
        const dryRun = block(publish, 'dry-run', '  ');
        expect(dryRun).toContain("\n    if: github.event_name == 'pull_request'\n");
        // It reads the branch's commits through their pull requests.
        expect(dryRun).toContain('\n    permissions:\n      contents: read\n      pull-requests: read\n    steps:');
        expect(dryRun).not.toContain('secrets.');
        expect(block(publish, 'permissions')).toBe('permissions:\n  contents: read\n');
        const s = steps(dryRun);
        expect(s).toHaveLength(2);
        expect(s[0]).toBe('      - uses: actions/checkout@v5\n        with:\n          fetch-depth: 0');
        expect(s[1]).toMatch(/\n {8}run: bash \.github\/scripts\/release-plan\.sh$/);
        expect(stepEnv(s[1]!)).toEqual({ PACKAGE, DRY_RUN: "'true'", GH_TOKEN: '${{ github.token }}' });
    });

    it('no other workflow publishes, or runs on a release or a tag push, and none runs by hand but a dry run', () => {
        /** Whether a workflow publishes, or runs on a published release or a tag push. */
        const publishes = (text: string) =>
            /npm publish|release-publish\.sh|gh release create/.test(text) ||
            /\n {2}release:|\n {4}tags:/.test(block(text, 'on'));
        // Control: the hand release this repository used to have is caught.
        expect(
            publishes(
                'on:\n  release:\n    types: [published]\n\njobs:\n  p:\n    steps:\n      - run: npm publish --provenance\n'
            )
        ).toBe(true);
        const names = readdirSync(join(ROOT, '.github/workflows')).filter((n) => /\.ya?ml$/.test(n));
        expect(names).toContain('publish.yml');
        for (const name of names.filter((n) => n !== 'publish.yml')) {
            expect(publishes(workflow(name)), name).toBe(false);
        }
        expect(block(publish, 'on')).not.toMatch(/\n {2}release:|tags:|workflow_dispatch/);
        // A manual run of anything else is a dry run.
        for (const name of names.filter((n) => /workflow_dispatch/.test(workflow(n)))) {
            expect(workflow(name), name).toContain("DRY_RUN: 'true'");
        }
    });
});

// CONF-2 counts these tests only if the stand-ins refuse every request but the right one. Each
// stand-in is called here directly: with each request the scripts make, which it answers, then
// with near misses, each of which it refuses and records.
describe('the stand-ins refuse every request but the right one', { timeout: SLOW }, () => {
    const SHA = 'a'.repeat(40);
    const RUN_STARTED = '2027-01-15T08:00:00Z';

    /**
     * A call in a world whose registry lists 1.0.0, whose repository has v1.0.0's release and pull
     * request #4, merged as commit SHA, and whose run 4242 started at RUN_STARTED.
     */
    function call(tool: string, args: string[], { name = PACKAGE, version = '1.0.1' } = {}) {
        const dir = world(['1.0.0'], { 'v1.0.0': 'old' });
        writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, version }));
        writeFileSync(join(dir, 'notes.md'), 'new');
        mkdirSync(join(dir, 'pulls'));
        writeFileSync(
            join(dir, 'pulls', `${SHA}.json`),
            JSON.stringify([{ number: 4, body: 'Adds A.', merge_commit_sha: SHA, merged_at: MERGED_AT }])
        );
        const r = spawnSync(join(shimDir, tool), args, {
            cwd: dir,
            encoding: 'utf8',
            env: {
                PATH,
                FAKE_DIR: dir,
                FAKE_GH_REPO: '{"allow_merge_commit": true}',
                FAKE_GH_ENVIRONMENT: '{"deployment_branch_policy": null}',
                FAKE_GH_POLICIES: '{"branch_policies": []}',
                FAKE_GH_BRANCH: '{"protected": true}',
                GITHUB_RUN_ID: RUN_ID,
                FAKE_GH_RUN_STARTED: RUN_STARTED,
            },
        });
        const read = (f: string) => (existsSync(join(dir, f)) ? readFileSync(join(dir, f), 'utf8') : '');
        return {
            status: r.status,
            stdout: r.stdout,
            refused: read('refused').split('\n').filter(Boolean).length,
            registry: read('registry').split('\n').filter(Boolean),
            release: state(dir).release('v1.0.1'),
        };
    }

    it('npm answers the plan’s read of the versions, a read of one version, the version’s write and the publish', () => {
        expect(call('npm', ['view', PACKAGE, 'versions', ...NPM_VERSIONS_READ.split(' ')])).toMatchObject({
            status: 0,
            stdout: '"1.0.0"\n',
            refused: 0,
        });
        expect(call('npm', ['view', `${PACKAGE}@1.0.0`, 'version', ...NPM_VERSION_READ.split(' ')])).toMatchObject({
            status: 0,
            stdout: '1.0.0\n',
            refused: 0,
        });
        expect(call('npm', ['pkg', 'set', 'version=1.0.1'])).toMatchObject({ status: 0, refused: 0 });
        expect(call('npm', ['publish', '--provenance'])).toMatchObject({
            status: 0,
            refused: 0,
            registry: ['1.0.0', '1.0.1'],
        });
        // A version the registry holds is refused as npm refuses it, not as a wrong request.
        expect(call('npm', ['publish', '--provenance'], { version: '1.0.0' })).toMatchObject({
            status: 1,
            refused: 0,
            registry: ['1.0.0'],
        });
    });

    it('npm refuses another package, a read npm may answer from its cache, and any other command', () => {
        const versions = NPM_VERSIONS_READ.split(' ');
        const version = NPM_VERSION_READ.split(' ');
        for (const args of [
            ['view', 'langsys-js-typescript', 'versions', ...versions],
            ['view', PACKAGE, 'versions', '--json'],
            ['view', PACKAGE, 'versions', '--json', '--fetch-retries=2', '--fetch-timeout=20000'],
            ['view', 'langsys-js-typescript@1.0.0', 'version', ...version],
            ['view', `${PACKAGE}@1.0.0`, 'version', '--fetch-retries=0', '--fetch-timeout=20000'],
            ['view', `${PACKAGE}@1.0.0`, 'version', 'extra', ...version],
            ['pkg', 'set', 'name=langsys-js-react'],
            ['pkg', 'set', 'version=1.0.1', 'name=x'],
            ['publish'],
            ['publish', '--provenance', '--tag', 'next'],
            ['unpublish', `${PACKAGE}@1.0.0`],
            ['dist-tag', 'add', `${PACKAGE}@1.0.0`, 'latest'],
        ]) {
            expect(call('npm', args), args.join(' ')).toMatchObject({ status: 1, stdout: '', refused: 1 });
        }
        expect(call('npm', ['publish', '--provenance'], { name: 'langsys-js-react' })).toMatchObject({
            status: 1,
            refused: 1,
            registry: ['1.0.0'],
        });
    });

    it('GitHub answers the release’s read and making, and the settings’ reads, of this repository', () => {
        const create = ['release', 'create', 'v1.0.1', '--repo', REPOSITORY, '--target', SHA, '--title', 'v1.0.1'];
        expect(call('gh', ['release', 'view', 'v1.0.0', '--repo', REPOSITORY, '--json', 'tagName'])).toMatchObject({
            status: 0,
            refused: 0,
        });
        expect(call('gh', ['release', 'view', 'v1.0.1', '--repo', REPOSITORY, '--json', 'tagName'])).toMatchObject({
            status: 1,
            refused: 0,
        });
        expect(call('gh', [...create, '--notes-file', 'notes.md'])).toMatchObject({
            status: 0,
            refused: 0,
            release: { tag_name: 'v1.0.1', target_commitish: SHA, body: 'new' },
        });
        // A tag that already has its release is refused as GitHub refuses it, not as a wrong request.
        expect(
            call('gh', [
                'release',
                'create',
                'v1.0.0',
                '--repo',
                REPOSITORY,
                '--target',
                SHA,
                '--title',
                'v1.0.0',
                '--notes-file',
                'notes.md',
            ])
        ).toMatchObject({ status: 1, refused: 0 });
        expect(call('gh', ['api', `repos/${REPOSITORY}/releases/tags/v1.0.0`, '--jq', '.body'])).toMatchObject({
            status: 0,
            stdout: '"old"\n',
            refused: 0,
        });
        for (const [path, answer] of [
            [`repos/${REPOSITORY}`, 'true\n'],
            [`repos/${REPOSITORY}/environments/npm-publish`, 'null\n'],
            [`repos/${REPOSITORY}/environments/npm-publish/deployment-branch-policies`, '[]\n'],
            [`repos/${REPOSITORY}/branches/main`, 'true\n'],
        ]) {
            const filter = path.endsWith('policies')
                ? '.branch_policies'
                : path.endsWith('main')
                  ? '.protected'
                  : path.endsWith('publish')
                    ? '.deployment_branch_policy'
                    : '.allow_merge_commit';
            expect(call('gh', ['api', path!, '--jq', filter]), path).toMatchObject({
                status: 0,
                stdout: answer,
                refused: 0,
            });
        }
    });

    it('GitHub refuses another repository, a release made without its repository, target, title or notes file, and any write', () => {
        const create = ['release', 'create', 'v1.0.1'];
        for (const args of [
            ['release', 'view', 'v1.0.0', '--json', 'tagName'],
            ['release', 'view', 'v1.0.0', '--repo', 'langsys/langsys-js-react', '--json', 'tagName'],
            [...create, '--target', SHA, '--title', 'v1.0.1', '--notes-file', 'notes.md'],
            [
                ...create,
                '--repo',
                'langsys/langsys-js-react',
                '--target',
                SHA,
                '--title',
                'v1.0.1',
                '--notes-file',
                'notes.md',
            ],
            [...create, '--repo', REPOSITORY, '--target', 'main', '--title', 'v1.0.1', '--notes-file', 'notes.md'],
            [...create, '--repo', REPOSITORY, '--target', SHA, '--title', '1.0.1', '--notes-file', 'notes.md'],
            [...create, '--repo', REPOSITORY, '--target', SHA, '--title', 'v1.0.1', '--notes', 'new'],
            [...create, '--repo', REPOSITORY, '--target', SHA, '--title', 'v1.0.1', '--notes-file', 'missing.md'],
            [
                ...create,
                '--repo',
                REPOSITORY,
                '--target',
                SHA,
                '--title',
                'v1.0.1',
                '--notes-file',
                'notes.md',
                '--draft',
            ],
            ['release', 'delete', 'v1.0.0', '--repo', REPOSITORY, '--yes'],
            ['api', 'repos/langsys/langsys-js-react', '--jq', '.'],
            ['api', `repos/${REPOSITORY}/releases/latest`, '--jq', '.'],
            ['api', `repos/${REPOSITORY}/releases/tags/v1.0.0/assets`, '--jq', '.'],
            ['api', `repos/${REPOSITORY}/environments/production`, '--jq', '.'],
            ['api', `repos/${REPOSITORY}/branches/master`, '--jq', '.'],
            ['api', `repos/${REPOSITORY}/branches/main`, '--jq', '.protected', '-X', 'PUT'],
            ['api', `repos/${REPOSITORY}`],
            ['api', '--method', 'PATCH', `repos/${REPOSITORY}`, '-F', 'allow_squash_merge=true'],
        ]) {
            expect(call('gh', args), args.join(' ')).toMatchObject({ status: 1, stdout: '', refused: 1 });
        }
    });

    it('GitHub answers the pull requests it lists for a commit and this run’s start, and refuses near misses', () => {
        const pulls = `repos/${REPOSITORY}/commits/${SHA}/pulls`;
        expect(call('gh', ['api', pulls, '--jq', '.[0].number'])).toMatchObject({
            status: 0,
            stdout: '4\n',
            refused: 0,
        });
        // A commit GitHub lists no pull request for.
        expect(
            call('gh', ['api', `repos/${REPOSITORY}/commits/${'b'.repeat(40)}/pulls`, '--jq', 'length'])
        ).toMatchObject({ status: 0, stdout: '0\n', refused: 0 });
        const run = `repos/${REPOSITORY}/actions/runs/${RUN_ID}`;
        expect(call('gh', ['api', run, '--jq', '.run_started_at'])).toMatchObject({
            status: 0,
            stdout: `${RUN_STARTED}\n`,
            refused: 0,
        });
        for (const args of [
            ['api', `repos/langsys/langsys-js-react/commits/${SHA}/pulls`, '--jq', '.'],
            ['api', `repos/${REPOSITORY}/commits/main/pulls`, '--jq', '.'],
            ['api', `repos/${REPOSITORY}/commits/${SHA}`, '--jq', '.'],
            ['api', `${pulls}?per_page=100`, '--jq', '.'],
            ['api', pulls],
            ['api', `repos/${REPOSITORY}/actions/runs/4243`, '--jq', '.run_started_at'],
            ['api', `repos/${REPOSITORY}/actions/runs`, '--jq', '.'],
            ['api', run, '--jq', '.run_started_at', '-X', 'DELETE'],
        ]) {
            expect(call('gh', args), args.join(' ')).toMatchObject({ status: 1, stdout: '', refused: 1 });
        }
    });
});
