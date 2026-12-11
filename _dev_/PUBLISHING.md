# Releasing langsys-js-vue

Every merge to `main` is a release. `.github/workflows/publish.yml` runs on each push to `main`. Once the tests pass, it works out the version, publishes it to npm and tags the merge `vX.Y.Z`. It then makes the GitHub release and announces it in the Langsys Logs channel in Mattermost. A run that fails posts a failure notice there instead. Nobody releases by hand, and nothing is committed to `main` for a release: the version lives in its tag, and `package.json` on `main` says `0.0.0`. This follows spec rules REL-2 (release on merge) and REL-1 (the announcement).

## Choosing the version: markers on the pull request

The markers are the Langsys API's, read the same way. Put them on the last line of the pull request's description, on a line of their own (`[bump:minor] [deploy_summary]`). A marker named inside a sentence is not read, and neither is a title made only of markers, since the merge's subject is the title followed by ` (#<number>)`.

A marker line is at most 72 characters, or the dry run fails. GitHub writes the description into the merge commit wrapped at 72 characters, so the release reads the merge through its pull request: the description as it stands when the run reads it, never the wrapped copy. A marker line of 72 characters or fewer reaches the merge commit whole, and the release looks up only a merge whose commit holds one.

| Marker                                         | What the merge releases                                                                                                             |
| ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| none                                           | a patch: `0.3.1` after `v0.3.0`                                                                                                     |
| `[bump:patch]`, `[bump:minor]`, `[bump:major]` | that bump of the last version                                                                                                       |
| `[version:X.Y.Z]`                              | exactly that version: digits, no leading zero, above the last version and every version npm lists                                   |
| `[bump:none]`                                  | nothing: the merge lands on `main` without a release                                                                                |
| `[deploy_summary]`                             | the description, without its marker lines, becomes the release notes                                                                |
| `[skip notification]`                          | the release is not announced in Langsys Logs, unless `[notify]` is beside it; a failure notice still goes out                       |
| `[skip changelog]` (on a commit)               | on a line of its own in the commit's message, it leaves the commit out of the release notes' list; named in a sentence, it does not |

The merge's own markers decide, in this order: `[version:X.Y.Z]`, `[bump:none]`, `[bump:major]`, `[bump:minor]`, `[bump:patch]`. When the merge has no version marker, the markers on every commit since the last release decide, with `[bump:none]` left out: only the merge itself can hold back a release. Anything else written as `[version:…]` or `[bump:…]` on a marker line, in any letter case or with spaces inside the brackets (`[version:2.0.0-beta.1]`, `[version:2.03.0]`, `[bump:minro]`, `[Bump:Minor]`, `[ bump:minor]`), fails the run, and so do two different `[version:X.Y.Z]` among the markers read.

The last version is the highest `vX.Y.Z` tag in the repository. Every release is a plain `X.Y.Z` above it: there are no pre-releases.

Without `[deploy_summary]`, the release notes list the subjects of the commits since the last release: at most 15, newest first, without merge commits.

To ship several changes together, merge each with `[bump:none]`, then release them with the last merge's marker.

## Before merging

- The pull request's **Release** check is a dry run of the merge. It prints the version and the release notes the merge would release, and whether it would be announced. It runs again whenever the description is edited, so a wrong marker shows before the merge.
- Merge with a merge commit, the only method the repository allows: it carries the pull request's title and description to `main`.
- **Verify the base-SDK dependency.** `langsys-js-typescript` in `package.json` must be a published semver range (e.g. `^0.7.4`), and `package-lock.json` must resolve it to `registry.npmjs.org`. Never merge with a `file:../langsys-js-typescript` link, an `npm link`, or an `overrides`/`resolutions` redirect in place: a stale local build silently shadowing the real package has burned us before.

    ```bash
    grep langsys-js-typescript package.json    # expect a ^x.y.z range, not file:
    node -e "console.log(require('./package-lock.json').packages['node_modules/langsys-js-typescript'].resolved)"
    ```

## What a release run does

1. **Tests.** It calls `.github/workflows/ci.yml` (typecheck and the unit suite) and stops if they fail. On its own, `ci.yml` runs only for pull requests.
2. **Version and notes.** `.github/scripts/release-plan.sh` reads the markers, checks the version against the tags and against what npm lists, and writes the release notes.
3. **Publish, tag and release.** `.github/scripts/release-publish.sh` writes the version into `package.json` for the publish only and runs `npm publish --provenance`. Then `gh release create` tags the merge and makes the GitHub release with the notes. The publish comes first, so a publish that fails leaves the version free and pushes no tag.
4. **Announcement.** `.github/scripts/announce-release.sh` waits up to five minutes for npm to list the version, then posts it to Langsys Logs in the layout of the Langsys API's deploy notices: `##### langsys-js-vue - :rocket: Release vX.Y.Z successful`, the version, how long the run took, the npm and GitHub release links, then the release notes under `**Changes:**`. A failed post is a warning and never fails the release.

If the tests or the release fail, a job of its own posts `##### langsys-js-vue - :rotating_light: Release vX.Y.Z failed` (`Release failed` before the run has a version), with the job that failed, a link to the run and how long it took, whatever `[skip notification]` says. A merge carrying `[bump:none]` posts none.

Release runs wait in one queue and run one at a time, tests included, in the order they started waiting, so merges are released in the order they reached `main`, each by its own run with its own markers. When a run finds that a later merge's release already holds its changes (a re-run of an old run), it releases nothing and succeeds.

## Re-running a release

A merge that already carries its tag is released again as that version. A re-run publishes nothing npm already lists, makes the GitHub release only if it is missing, and announces again. So a post that failed goes out by re-running the run.

If a run published to npm but failed before its tag, npm lists a version that has no tag, and the next run that counts to it fails before its publish. Push the tag on the first run's merge by hand (`git tag vX.Y.Z <sha> && git push origin vX.Y.Z`), re-run that run, which makes the release and announces it, then re-run the later failed runs.

## The first release on merge

Until the first release made on a merge, every merge carries `[version:X.Y.Z]`, which releases that version, or `[bump:none]`, which merges without releasing; anything else fails the run before anything is published. `main` can hold changes past the last tag that a computed version would misname. That holds for the merge that adds the workflow, and for every merge after it until one names its version, so a hold with `[bump:none]`, or a release run that failed, does not end it. The run tells by the last version's tag: a tag on a commit without `.github/scripts/release-markers.sh` was not released on a merge.

## Trusted publishing

There is no npm token anywhere. The release job publishes through npm's trusted publishing (OIDC) inside the `npm-publish` GitHub Environment. Three strings must stay in sync, or the publish fails:

- GitHub Environment name: `npm-publish`
- npm trusted publisher config: Environment `npm-publish`, workflow filename `publish.yml`
- `.github/workflows/publish.yml`: `environment: npm-publish`

## Repository settings

- **Merging.** A pull request's description reaches `main`, markers and all, only if the merge writes it there. The repository merges only with a merge commit, titled and written as the pull request is (merge commit title `PR_TITLE`, message `PR_BODY`), with squash and rebase merging off.
- **The environment.** The `npm-publish` environment's deployment rules let `main` deploy: rules limited to `v*` tags refuse the release job.
- **Secrets.** `MATTERMOST_BASE_URL`, `MATTERMOST_BOT_TOKEN` and `MATTERMOST_BOT_CHANNEL_ID` are repository secrets. The **Release announcement (dry run)** workflow says whether each one reaches a run.

Read the first two back with `GITHUB_REPOSITORY=langsys/langsys-js-vue bash .github/scripts/check-merge-settings.sh`, as someone allowed to see them: a workflow's own token cannot.
