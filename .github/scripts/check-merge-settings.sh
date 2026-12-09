#!/usr/bin/env bash
# Reads back the repository's merge settings, which release-on-merge depends
# on (spec REL-2). publish.yml runs it on every pull request.
#
# A pull request's description, and the markers on its last line, reach main
# only when the repository writes the description into the merge: GitHub's
# default merge commit carries only the title. So both merge methods take the
# pull request's title and description (merge_commit_message and
# squash_merge_commit_message PR_BODY), and rebase merging is off, since a
# rebase brings the branch's commits with nothing to carry the description.
#
# Environment:
#   GITHUB_REPOSITORY  owner/repo, which Actions sets
#   GH_TOKEN           a token gh reads, which can read the repository
#
# It fails, naming each setting that differs, when one does.

set -euo pipefail

repo=${GITHUB_REPOSITORY:?GITHUB_REPOSITORY names no repository}

settings=$(gh api "repos/$repo" \
  --jq '[.merge_commit_message, .squash_merge_commit_message, .allow_rebase_merge] | map(tostring) | join(" ")') \
  || { echo "::error::The repository's merge settings could not be read with gh api"; exit 1; }
read -r merge squash rebase <<< "$settings"

wrong=""
if [ "$merge" != PR_BODY ]; then
  wrong="$wrong merge_commit_message is $merge, not PR_BODY (Default to pull request title and description);"
fi
if [ "$squash" != PR_BODY ]; then
  wrong="$wrong squash_merge_commit_message is $squash, not PR_BODY (Default to pull request title and description);"
fi
if [ "$rebase" != false ]; then
  wrong="$wrong allow_rebase_merge is $rebase, not false;"
fi

if [ -n "$wrong" ]; then
  echo "::error::A merge would not carry the pull request's description and its markers to main:$wrong change them under Settings, General, Pull Requests."
  exit 1
fi
echo "Merges carry the pull request's title and description, and rebase merging is off."
