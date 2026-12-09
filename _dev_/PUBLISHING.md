# Releasing langsys-js-vue

Every merge to `main` is a release. `.github/workflows/publish.yml` runs on each push to `main`. Once the tests pass, it works out the version, publishes it to npm and tags the merge `vX.Y.Z`. It then makes the GitHub release and announces it in the Langsys Logs channel in Mattermost. Nobody releases by hand, and nothing is committed to `main` for a release: the version lives in its tag. This follows spec rules REL-2 (release on merge) and REL-1 (the announcement).

## Choosing the version: markers on the pull request

The markers are the Langsys API's, read the same way. Put them on the last line of the pull request's description, on a line of their own (`[bump:minor] [deploy_summary]`). A marker named inside a sentence is not read.

| Marker                                         | What the merge releases                                                      |
| ---------------------------------------------- | ---------------------------------------------------------------------------- |
| none                                           | a patch: `0.3.1` after `v0.3.0`                                              |
| `[bump:patch]`, `[bump:minor]`, `[bump:major]` | that bump of the last version                                                |
| `[version:X.Y.Z]`                              | exactly that version, digits only; it must be above the last one             |
| `[bump:none]`                                  | nothing: the merge lands on `main` without a release                         |
| `[deploy_summary]`                             | the description, without its marker lines, becomes the release notes         |
| `[skip notification]`                          | the release is not announced in Langsys Logs, unless `[notify]` is beside it |
| `[skip changelog]` (on a commit)               | the commit is left out of the release notes' list                            |

The merge's own markers decide. When it has no version marker, the markers on every commit since the last release decide, with `[bump:none]` left out: only the merge itself can withhold a release. The last version is the highest `vX.Y.Z` tag on `main`.

Without `[deploy_summary]`, the release notes list the subjects of the commits since the last release: at most 15, newest first, without merge commits.

To ship several changes together, merge each with `[bump:none]`, then release them with the last merge's marker.

## Before merging

- The pull request's **Release** check is a dry run of the merge. It prints the version and the release notes the merge would release, and whether it would be announced. It runs again whenever the description is edited, so a wrong marker shows before the merge.
- **Verify the base-SDK dependency.** `langsys-js-typescript` in `package.json` must be a published semver range (e.g. `^0.7.4`), and `package-lock.json` must resolve it to `registry.npmjs.org`. Never merge with a `file:../langsys-js-typescript` link, an `npm link`, or an `overrides`/`resolutions` redirect in place: a stale local build silently shadowing the real package has burned us before.

    ```bash
    grep langsys-js-typescript package.json    # expect a ^x.y.z range, not file:
    node -e "console.log(require('./package-lock.json').packages['node_modules/langsys-js-typescript'].resolved)"
    ```

## What a release run does

1. **Tests.** It calls `.github/workflows/ci.yml` (typecheck and the unit suite) and stops if they fail. On its own, `ci.yml` runs only for pull requests.
2. **Version and notes.** `.github/scripts/release-plan.sh` reads the markers and writes the release notes.
3. **Publish, tag and release.** `.github/scripts/release-publish.sh` writes the version into `package.json` for the publish only and runs `npm publish --provenance`. Then `gh release create` tags the merge and makes the GitHub release with the notes. The publish comes first, so a publish that fails leaves the version free and pushes no tag.
4. **Announcement.** `.github/scripts/announce-release.sh` waits for npm to list the version, then posts it to Langsys Logs. A failed post is a warning and never fails the release.

Releases run one at a time and are never cancelled, so two merges in a row release one after the other.

`package.json`'s `version` field is not the released version: the tag is.

## Re-running a release

A merge that already carries its tag is released again as that version. A re-run publishes nothing npm already lists, makes the GitHub release only if it is missing, and announces again. So a post that failed goes out by re-running the run.

If a run published to npm but failed before its tag, the next run counting to that version fails at the publish, since npm refuses a version twice. Push the tag on the first run's merge by hand (`git tag vX.Y.Z <sha> && git push origin vX.Y.Z`), then re-run that run: it makes the release and announces it.

## Trusted publishing

There is no npm token anywhere. The release job publishes through npm's trusted publishing (OIDC) inside the `npm-publish` GitHub Environment, whose deployment rules must allow `main`. Three strings must stay in sync, or the publish fails:

- GitHub Environment name: `npm-publish`
- npm trusted publisher config: Environment `npm-publish`, workflow filename `publish.yml`
- `.github/workflows/publish.yml`: `environment: npm-publish`

## Repository settings

A pull request's description reaches `main`, markers and all, only if the merge writes it there. Under Settings → General → Pull Requests, both merge commits and squash merging are set to "Default to pull request title and description", and rebase merging is off. The dry run checks this (`.github/scripts/check-merge-settings.sh`).

The three Mattermost secrets (`MATTERMOST_BASE_URL`, `MATTERMOST_BOT_TOKEN`, `MATTERMOST_BOT_CHANNEL_ID`) are repository secrets. The **Release announcement (dry run)** workflow says whether each one reaches a run.
