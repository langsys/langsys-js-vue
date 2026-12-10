#!/usr/bin/env bash
# Reads back the repository's settings that release on merge depends on
# (spec REL-2), once they are set: how pull requests merge, and whether the
# publish environment lets main deploy. Run it by hand with a gh logged in as
# someone allowed to see them (an admin): a reader who is not, such as a
# workflow's own token, gets an answer without the fields, which fails.
#
#   GITHUB_REPOSITORY=langsys/langsys-js-vue bash .github/scripts/check-merge-settings.sh
#
# A pull request's description, and the markers on its last line, reach main
# only when the merge carries it: GitHub's default merge commit carries the
# title alone, and a squash the branch's commit messages. So the repository
# merges only with a merge commit, titled and written as the pull request is
# (merge_commit_title PR_TITLE, merge_commit_message PR_BODY), with squash
# and rebase merging off, so the commits a merge brings are the ones its dry
# run reads. The release job runs in the npm-publish environment (ENVIRONMENT),
# whose deployment rules must let main deploy: one limited to v* tags refuses
# a job on a push to main.
#
# It reads both, then fails, naming each setting that differs, when one does.

set -euo pipefail

repo=${GITHUB_REPOSITORY:?GITHUB_REPOSITORY names no repository}
environment=${ENVIRONMENT:-npm-publish}

EXPECTED="allow_merge_commit=true allow_squash_merge=false allow_rebase_merge=false merge_commit_title=PR_TITLE merge_commit_message=PR_BODY"

settings=$(gh api "repos/$repo" --jq '
  [.allow_merge_commit, .allow_squash_merge, .allow_rebase_merge, .merge_commit_title, .merge_commit_message]
  | map(tostring) | join(" ")') \
  || { echo "::error::The repository's merge settings could not be read with gh api"; exit 1; }
read -r -a values <<< "$settings"

wrong=""
i=0
for pair in $EXPECTED; do
  name=${pair%%=*}
  want=${pair#*=}
  got=${values[i]:-null}
  if [ "$got" != "$want" ]; then wrong="$wrong $name is $got, not $want;"; fi
  i=$((i + 1))
done

status=0
if [ -n "$wrong" ]; then
  echo "::error::A merge would not carry the pull request's description and its markers to main:$wrong a null is a setting this reader cannot see. Set them under Settings, General, Pull Requests."
  status=1
else
  echo "Merges are merge commits only, carrying the pull request's title and description."
fi

# The environment's deployment rules: none, the protected branches, or its
# own branch patterns.
policy=$(gh api "repos/$repo/environments/$environment" --jq '.deployment_branch_policy
  | if . == null then "any" elif .protected_branches then "protected" elif .custom_branch_policies then "custom" else "unknown" end') \
  || { echo "::error::The $environment environment could not be read with gh api"; exit 1; }
case "$policy" in
  any) allowed=true ;;
  protected)
    allowed=$(gh api "repos/$repo/branches/main" --jq '.protected') \
      || { echo "::error::Whether main is protected could not be read with gh api"; exit 1; }
    ;;
  custom)
    names=$(gh api "repos/$repo/environments/$environment/deployment-branch-policies" \
      --jq '.branch_policies[] | select((.type // "branch") == "branch") | .name') \
      || { echo "::error::The $environment environment's deployment rules could not be read with gh api"; exit 1; }
    allowed=false
    while IFS= read -r name; do
      # shellcheck disable=SC2053 # a deployment rule is a pattern
      if [ -n "$name" ] && [[ main == $name ]]; then allowed=true; fi
    done <<< "$names"
    ;;
  *) allowed=false ;;
esac
if [ "$allowed" != true ]; then
  echo "::error::The $environment environment does not let main deploy, so it refuses the release job: add main to its deployment branches under Settings, Environments."
  status=1
else
  echo "The $environment environment lets main deploy."
fi
exit "$status"
