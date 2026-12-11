#!/usr/bin/env bash
# Works out what a push to main releases (spec REL-2): the version, the
# summary that becomes the GitHub release's notes and the announcement's, and
# whether the release is announced. publish.yml runs it on every push to main,
# once the tests have passed, and on every pull request as a dry run, which
# prints what the merge would release.
#
# Environment:
#   PACKAGE               the npm package, every listed version of which a new
#                         version must exceed
#   DRY_RUN               "true": a pull request's dry run. HEAD is the merge
#                         GitHub tests the pull request as, which brings the
#                         branch's commits as the merge will, and the pull
#                         request's title and description, read from the event
#                         file, stand for the merge's message, as the
#                         repository's merge settings write it.
#   GITHUB_EVENT_PATH     a dry run's event file, which holds the pull
#                         request
#   GITHUB_OUTPUT         where the outputs go, as Actions reads them:
#                         release (true or false), version, tag, notify
#   RELEASE_SUMMARY_FILE  where the summary is written
#
# The markers are the Langsys API's, read as release-markers.sh says. HEAD's
# directive lines decide; only when they hold no version marker do the
# directive lines of every commit since the last version tag, with
# [bump:none] taken out, since only HEAD withholds a release. The first found
# decides: [version:X.Y.Z], then [bump:none] (nothing is released),
# [bump:major], [bump:minor], [bump:patch]; none is a patch. Any other
# [version:...] or [bump:...] on a directive line read fails the run.
#
# The last version is the highest vX.Y.Z tag in the repository; a tag that
# starts with v and is not a version is not one. A new version must be above
# it and above every version npm lists, or the run fails. When the last
# version's tag is on a commit HEAD does not reach, a later merge was released
# first: if that commit holds HEAD, nothing is released and the run succeeds,
# and otherwise it fails. Until the last version's tag is on a commit that
# releases on a merge, which it tells by release-markers.sh at that commit,
# every push's HEAD carries [version:X.Y.Z] or [bump:none], or the run fails:
# main can hold changes past that tag that a computed version would misname,
# and a repository with no version tag chooses its first. A HEAD that already
# carries a vX.Y.Z tag is released as that version whatever its markers say,
# without these checks, so a run can be re-run.
#
# The summary is HEAD's body without its directive lines when a directive line
# of HEAD holds [deploy_summary] (the pull request's description); otherwise,
# or when that leaves nothing, the subjects of the commits since the last
# version tag as a list of at most 15, newest first, without merge commits,
# subjects that start "Release v", "[bump:" or "[version:", and commits with
# [skip changelog] on a directive line. The release is not announced when a
# directive line of HEAD holds [skip notification] and none holds [notify];
# markers on earlier commits never silence one.
#
# Messages and the summary stay in the shell and in files, never in a
# command-line argument or an environment variable, and the text is read with
# bash's own matching, so the plan runs a handful of processes however long
# the history. Any failure is an ::error:: and exit 1, and nothing is
# released.

set -euo pipefail

# shellcheck source=.github/scripts/release-markers.sh
. "$(dirname "${BASH_SOURCE[0]}")/release-markers.sh"

# A file only release on merge has: a last version tagged on a commit
# without it was not released on a merge.
MARKERS_PATH=.github/scripts/release-markers.sh
# The pattern deploy-server.sh removes directive lines from a summary with.
SUMMARY_DIRECTIVE='^[[:space:]]*(\[[^][]+\][[:space:]]*)+$'
VERSION='^([0-9]+)\.([0-9]+)\.([0-9]+)$'
VERSION_TAG='^v[0-9]+\.[0-9]+\.[0-9]+$'

dry=false
if [ "${DRY_RUN:-}" = "true" ]; then dry=true; fi

fail() {
  echo "::error::$1"
  exit 1
}

summary_file=${RELEASE_SUMMARY_FILE:-${RUNNER_TEMP:-${TMPDIR:-/tmp}}/release-summary.md}

# Whether version $1 is above version $2.
version_above() {
  local a b i
  [[ $1 =~ $VERSION ]] && a=("${BASH_REMATCH[@]:1}")
  [[ $2 =~ $VERSION ]] && b=("${BASH_REMATCH[@]:1}")
  for i in 0 1 2; do
    if [ "$((10#${a[i]}))" -gt "$((10#${b[i]}))" ]; then return 0; fi
    if [ "$((10#${a[i]}))" -lt "$((10#${b[i]}))" ]; then return 1; fi
  done
  return 1
}

bump_version() {
  [[ $1 =~ $VERSION ]]
  local major=$((10#${BASH_REMATCH[1]})) minor=$((10#${BASH_REMATCH[2]})) patch=$((10#${BASH_REMATCH[3]}))
  case "$2" in
    major) echo "$((major + 1)).0.0" ;;
    minor) echo "$major.$((minor + 1)).0" ;;
    patch) echo "$major.$minor.$((patch + 1))" ;;
  esac
}

# The highest vX.Y.Z tag among the tag names $1, leaving out tag $2.
highest_version_tag() {
  local tag best=""
  while IFS= read -r tag; do
    if [[ $tag =~ $VERSION_TAG ]] && [ "$tag" != "$2" ]; then
      if [ -z "$best" ] || version_above "${tag#v}" "${best#v}"; then best=$tag; fi
    fi
  done <<< "$1"
  printf '%s' "$best"
}

# Fails when directive lines $1 hold a [version:...] or [bump:...] that is
# not a version marker.
refuse_invalid() {
  local marker
  if marker=$(invalid_marker "$1"); then
    fail "$marker: the version markers are one [version:X.Y.Z], its numbers in digits with no leading zero, [bump:major], [bump:minor], [bump:patch] and [bump:none]. Nothing is released."
  fi
}

# Sets $listed to the versions npm lists for the package, one a line, or to
# nothing when npm has never heard of it.
read_listed_versions() {
  local out
  if out=$(npm view "$PACKAGE" versions --json --prefer-online --fetch-retries=2 --fetch-timeout=20000 2> /dev/null); then
    listed=$(jq -r 'if type == "array" then .[] else . end' <<< "$out") \
      || fail "npm's list of the versions of $PACKAGE could not be read. Nothing is released."
  elif [[ $out == *'"E404"'* ]]; then
    listed=""
  else
    fail "npm's list of the versions of $PACKAGE could not be read. Nothing is released."
  fi
}

output() {
  if [ -n "${GITHUB_OUTPUT:-}" ]; then echo "$1=$2" >> "$GITHUB_OUTPUT"; fi
}

# Says that nothing is released, and why, and stops.
release_nothing() {
  output release false
  if $dry; then echo "Dry run: this merge releases nothing ($1)."; else echo "Nothing is released ($1)."; fi
  exit 0
}

[ -n "${PACKAGE:-}" ] || fail "PACKAGE names no package"
git rev-parse --verify -q HEAD > /dev/null || fail "There is no HEAD to release"

# HEAD's message, and its body, which [deploy_summary] makes the summary. A
# description written in the browser ends its lines with CRLF.
if $dry; then
  [ -n "${GITHUB_EVENT_PATH:-}" ] || fail "A dry run reads the pull request from the event file, and there is none"
  title=$(jq -r '.pull_request.title // ""' "$GITHUB_EVENT_PATH") \
    || fail "The pull request could not be read from the event file"
  body=$(jq -r '.pull_request.body // ""' "$GITHUB_EVENT_PATH") \
    || fail "The pull request could not be read from the event file"
  message="$title"$'\n\n'"$body"
else
  message=$(git log -1 --format=%B HEAD)
  body=$(git log -1 --format=%b HEAD)
fi
message=${message//$CR/}
body=${body//$CR/}
head_directives=$(lines_matching "$message" "$DIRECTIVE")

head_tag=$(highest_version_tag "$(git tag --points-at HEAD)" "")
if [ -n "$head_tag" ]; then
  version=${head_tag#v}
  how="HEAD already carries $head_tag, so its run is released again as that version"
  # The summary counts from the release before it on HEAD's line.
  last_tag=$(highest_version_tag "$(git tag --merged HEAD)" "$head_tag")
else
  last_tag=$(highest_version_tag "$(git tag -l 'v*')" "")
  if [ -n "$last_tag" ] && ! git merge-base --is-ancestor "$last_tag" HEAD; then
    if git merge-base --is-ancestor HEAD "$last_tag"; then
      release_nothing "$last_tag, on a later commit, already holds this merge"
    fi
    fail "The last version, $last_tag, is on a commit that HEAD does not reach and that does not hold HEAD, so HEAD is not on the line main releases. Nothing is released."
  fi
fi
last_version=${last_tag#v}
if [ -n "$last_tag" ]; then range="$last_tag..HEAD"; else range=HEAD; fi

if [ -z "$head_tag" ]; then
  refuse_invalid "$head_directives"
  head_marker=$(bump_marker "$head_directives" "none major minor patch")
  marker=$head_marker
  if [ -z "$marker" ]; then
    # A merge commit's markers count here too: only HEAD withholds a release.
    range_directives=$(directive_lines "$(git log --format=%B "$range")")
    refuse_invalid "$range_directives"
    marker=$(bump_marker "$range_directives" "major minor patch")
  fi

  # Until a release is made on a merge, HEAD names the version or holds.
  if [ -z "$last_tag" ] || ! git cat-file -e "$last_tag^{commit}:$MARKERS_PATH" 2> /dev/null; then
    case "$head_marker" in
      none | explicit:*) ;;
      *)
        if [ -z "$last_tag" ]; then
          fail "There is no version tag yet, so HEAD names the first version with [version:X.Y.Z] on a directive line, or merges without releasing with [bump:none]. Nothing is released."
        fi
        fail "The last version, $last_tag, was not released on a merge to main, so until one is, HEAD names the next version with [version:X.Y.Z] on a directive line, or merges without releasing with [bump:none]: main can hold changes past $last_tag that a computed version would misname. Nothing is released."
        ;;
    esac
  fi

  case "${marker:-patch}" in
    none)
      release_nothing "[bump:none]"
      ;;
    explicit:*)
      version=${marker#explicit:}
      if [ -n "$last_tag" ] && ! version_above "$version" "$last_version"; then
        fail "[version:$version] is not above the last version, $last_version. Nothing is released."
      fi
      how="[version:$version], after ${last_tag:-no earlier version}"
      ;;
    *)
      version=$(bump_version "$last_version" "${marker:-patch}")
      how="a ${marker:-patch} bump of $last_tag${marker:+, from its marker}"
      ;;
  esac

  # Above every version npm lists too: a pre-release is below its version.
  read_listed_versions
  while IFS= read -r one; do
    core=${one%%[-+]*}
    [[ $core =~ $VERSION ]] || continue
    if [[ $one == "$core-"* ]]; then
      if version_above "$core" "$version"; then
        fail "npm lists $PACKAGE@$one, above $version. Nothing is released."
      fi
    elif ! version_above "$version" "$core"; then
      fail "npm lists $PACKAGE@$one, and $version is not above it. Nothing is released."
    fi
  done <<< "$listed"
fi

# The summary.
summary=""
if holds '[deploy_summary]' "$head_directives"; then
  # Command substitution drops the trailing newlines; the summary ends in one.
  summary=$(lines_matching "$body" "$SUMMARY_DIRECTIVE" keep)
  summary=${summary:+$summary$'\n'}
fi
if [[ ! $summary =~ [^[:space:]] ]]; then
  # The commits since the last tag, merge commits left out: each record is
  # its subject, a unit separator and its message.
  log=$(git log --no-merges --format=$'%x1e%s%x1f%B' "$range")
  log=${log//$CR/}
  summary=""
  count=0
  while [ "$count" -lt 15 ] && IFS= read -r -d $'\x1e' record || [ -n "${record:-}" ]; do
    if [ -n "$record" ]; then
      subject=${record%%$'\x1f'*}
      case "$subject" in
        "Release v"* | "[bump:"* | "[version:"*) ;;
        *)
          if ! holds '[skip changelog]' "$(lines_matching "${record#*$'\x1f'}" "$DIRECTIVE")"; then
            summary+="- $subject"$'\n'
            count=$((count + 1))
          fi
          ;;
      esac
    fi
    record=""
  done <<< "$log"
fi
printf '%s' "$summary" > "$summary_file" || fail "The summary could not be written to $summary_file"

notify=true
if holds '[skip notification]' "$head_directives" && ! holds '[notify]' "$head_directives"; then
  notify=false
fi

output release true
output version "$version"
output tag "v$version"
output notify "$notify"

if $dry; then echo "Dry run: this merge releases $version ($how)."; else echo "Releasing $version ($how)."; fi
if $notify; then
  echo "It is announced in Langsys Logs."
else
  echo "It is not announced in Langsys Logs: HEAD carries [skip notification] without [notify]."
fi
# The summary can hold lines that start with `::`, so workflow commands are
# stopped while it prints.
token=$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')
echo "::stop-commands::$token"
echo "Summary:"
printf '%s' "$summary"
echo "::$token::"
