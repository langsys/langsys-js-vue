#!/usr/bin/env bash
# Publishes the version release-plan.sh worked out to npm, then tags HEAD and
# makes its GitHub release with the summary as its notes (spec REL-2).
# publish.yml runs it after the tests and the plan, and announces the release
# after it.
#
# Environment:
#   PACKAGE               the npm package name
#   VERSION, TAG          the version and its tag, from release-plan.sh
#   RELEASE_SUMMARY_FILE  the summary release-plan.sh wrote
#   GITHUB_REPOSITORY     owner/repo, which Actions sets
#   GH_TOKEN              the workflow's token, which gh reads (contents: write)
#
# The version lives in its tag alone: it is written into package.json here,
# for the publish, and never committed. The publish comes first, so a publish
# that fails leaves the version free for the next run and pushes no tag. The
# tag and the release come from one `gh release create --target <HEAD>`, made
# with the workflow's own token, which starts no other workflow.
#
# A HEAD that already carries the tag is a re-run: it publishes only when npm
# does not list the version yet, and makes the release only when the tag has
# none, so a re-run never publishes twice and announces again. A HEAD without
# the tag whose version npm already lists never gets here: the plan fails on
# it, since that version holds other code.

set -euo pipefail

fail() {
  echo "::error::$1"
  exit 1
}

for name in PACKAGE VERSION TAG RELEASE_SUMMARY_FILE GITHUB_REPOSITORY; do
  [ -n "${!name:-}" ] || fail "$name is not set"
done
[[ $VERSION =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || fail "The version, $VERSION, is not X.Y.Z"
[ "$TAG" = "v$VERSION" ] || fail "The tag, $TAG, is not v$VERSION"
[ -f "$RELEASE_SUMMARY_FILE" ] || fail "There is no summary at $RELEASE_SUMMARY_FILE"

head=$(git rev-parse HEAD)
tagged=false
if [ "$(git rev-parse -q --verify "refs/tags/$TAG^{commit}" || true)" = "$head" ]; then tagged=true; fi

npm_lists() {
  [ "$(npm view "$PACKAGE@$VERSION" version \
    --prefer-online --fetch-retries=0 --fetch-timeout=20000 2> /dev/null || true)" = "$VERSION" ]
}

npm pkg set "version=$VERSION" || fail "The version could not be written into package.json"

if $tagged && npm_lists; then
  echo "npm already lists $PACKAGE@$VERSION: nothing is published again."
elif ! npm publish --provenance; then
  if $tagged; then
    fail "npm did not publish $PACKAGE@$VERSION. $TAG is already on HEAD, so if npm lists the version, its answer did not reach this run: re-run it, and it publishes nothing and makes the release."
  fi
  fail "npm did not publish $PACKAGE@$VERSION, and no tag was pushed."
else
  echo "Published $PACKAGE@$VERSION."
fi

if gh release view "$TAG" --repo "$GITHUB_REPOSITORY" --json tagName > /dev/null 2>&1; then
  echo "$TAG already has its GitHub release."
else
  gh release create "$TAG" --repo "$GITHUB_REPOSITORY" --target "$head" --title "$TAG" \
    --notes-file "$RELEASE_SUMMARY_FILE" > /dev/null \
    || fail "The tag $TAG and its GitHub release could not be made, and $PACKAGE@$VERSION is on npm. Push $TAG on $head by hand, then re-run this run: it makes the release and announces it."
  echo "Tagged $head as $TAG and made its GitHub release."
fi
