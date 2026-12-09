#!/usr/bin/env bash
# Works out what a push to main releases (spec REL-2): the version, the
# summary that becomes the GitHub release's notes and the announcement's, and
# whether the release is announced. publish.yml runs it on every push to main,
# once the tests have passed, and on every pull request as a dry run, which
# prints what the merge would release.
#
# Environment:
#   DRY_RUN               "true": a pull request's dry run. HEAD is the merge
#                         GitHub tests the pull request as, and the pull
#                         request's title and description, read from the event
#                         file, stand for the merge's message, as the
#                         repository's merge settings write them.
#   GITHUB_EVENT_PATH     the event file a dry run reads
#   GITHUB_OUTPUT         where the outputs go, as Actions reads them:
#                         release (true or false), version, tag, notify
#   RELEASE_SUMMARY_FILE  where the summary is written
#
# The markers are the Langsys API's (deploy-server.sh), read the same way. A
# marker counts only on a directive line, a line of nothing but [...] markers
# and whitespace, so one named in a sentence is never read. HEAD's directive
# lines decide; only when they hold no version marker do the directive lines
# of every commit since the last version tag, with [bump:none] taken out,
# since only HEAD withholds a release. The first found decides:
# [version:X.Y.Z], then [bump:none] (nothing is released), [bump:major],
# [bump:minor], [bump:patch]; none is a patch.
#
# The last version is the highest vX.Y.Z tag reachable from HEAD, or 0.0.0. A
# HEAD that already carries a vX.Y.Z tag is released as that version whatever
# its markers say, so a run can be re-run. A version not above the last one,
# or whose tag is on another commit, fails the run. The merge that adds this
# script to main carries [bump:none] or [version:X.Y.Z], since main can hold
# changes past the last tag that a computed patch would misname.
#
# The summary is HEAD's body without its directive lines when a directive line
# of HEAD holds [deploy_summary] (the pull request's description); otherwise,
# or when that leaves nothing, the subjects of the commits since the last
# version tag as a list of at most 15, without merge commits, subjects that
# start "Release v", "[bump:" or "[version:", and commits that carry
# [skip changelog] in their subject or on a directive line. The release is not
# announced when a directive line of HEAD holds [skip notification] and none
# holds [notify]; markers on earlier commits never silence one.
#
# Messages and the summary stay in the shell and in files, never in a
# command-line argument or an environment variable, and the text is read with
# bash's own matching, so the plan runs a handful of processes however long
# the history. Any failure is an ::error:: and exit 1, and nothing is
# released.

set -euo pipefail

SCRIPT_PATH=.github/scripts/release-plan.sh
DIRECTIVE='^[[:space:]]*(\[[^]]+\][[:space:]]*)+$'
# The pattern deploy-server.sh removes directive lines from a summary with.
SUMMARY_DIRECTIVE='^[[:space:]]*(\[[^][]+\][[:space:]]*)+$'
VERSION='^([0-9]+)\.([0-9]+)\.([0-9]+)$'
VERSION_TAG='^v[0-9]+\.[0-9]+\.[0-9]+$'
VERSION_MARKER='\[version:([0-9]+\.[0-9]+\.[0-9]+)\]'
CR=$'\r'

dry=false
if [ "${DRY_RUN:-}" = "true" ]; then dry=true; fi

fail() {
  echo "::error::$1"
  exit 1
}

summary_file=${RELEASE_SUMMARY_FILE:-${RUNNER_TEMP:-${TMPDIR:-/tmp}}/release-summary.md}

# The lines of $1 that pattern $2 matches, or with $3 = keep, the others.
lines_matching() {
  local line out=""
  while IFS= read -r line || [ -n "$line" ]; do
    if [[ $line =~ $2 ]]; then
      if [ "${3:-}" != keep ]; then out+="$line"$'\n'; fi
    elif [ "${3:-}" = keep ]; then
      out+="$line"$'\n'
    fi
  done <<< "$1"
  printf '%s' "$out"
}

# Whether text $2 holds marker $1.
holds() { [[ $2 == *"$1"* ]]; }

# The first marker in directive lines $1 that decides: explicit:X.Y.Z, or the
# first of the bump kinds $2 found, or nothing.
bump_marker() {
  if [[ $1 =~ $VERSION_MARKER ]]; then echo "explicit:${BASH_REMATCH[1]}"; return; fi
  local kind
  for kind in $2; do
    if holds "[bump:$kind]" "$1"; then echo "$kind"; return; fi
  done
}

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

output() {
  if [ -n "${GITHUB_OUTPUT:-}" ]; then echo "$1=$2" >> "$GITHUB_OUTPUT"; fi
}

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

# Tags on HEAD itself are not the last release: a HEAD that carries one is
# being released again.
head_tag=$(highest_version_tag "$(git tag --points-at HEAD)" "")
last_tag=$(highest_version_tag "$(git tag --merged HEAD)" "$head_tag")
last_version=${last_tag#v}
last_version=${last_version:-0.0.0}
if [ -n "$last_tag" ]; then range="$last_tag..HEAD"; else range=HEAD; fi

# The commits since the last tag, merge commits left out: each record is its
# subject, a unit separator and its message.
log=$(git log --no-merges --format=$'%x1e%s%x1f%B' "$range")
log=${log//$CR/}

release=true
if [ -n "$head_tag" ]; then
  version=${head_tag#v}
  how="HEAD already carries $head_tag, so its run is released again as that version"
else
  head_marker=$(bump_marker "$head_directives" "none major minor patch")
  marker=$head_marker
  if [ -z "$marker" ]; then
    # A merge commit's markers count here too: only HEAD withholds a release.
    range_directives=$(lines_matching "$(git log --format=%B "$range")" "$DIRECTIVE")
    marker=$(bump_marker "${range_directives//$CR/}" "major minor patch")
  fi

  if ! git cat-file -e "HEAD^1:$SCRIPT_PATH" 2> /dev/null; then
    case "$head_marker" in
      none | explicit:*) ;;
      *) fail "This merge adds the release workflow, so it carries [bump:none] or the version the next release must have ([version:X.Y.Z]) on a directive line: main can hold changes past ${last_tag:-the first release} that a computed version would misname. Nothing is released." ;;
    esac
  fi

  case "${marker:-patch}" in
    none)
      release=false
      how="[bump:none]: nothing is released"
      ;;
    explicit:*)
      version=${marker#explicit:}
      if ! version_above "$version" "$last_version"; then
        fail "[version:$version] is not above the last version, $last_version. Nothing is released."
      fi
      how="[version:$version], after ${last_tag:-no earlier release}"
      ;;
    *)
      version=$(bump_version "$last_version" "${marker:-patch}")
      how="a ${marker:-patch} bump of ${last_tag:-0.0.0}${marker:+, from its marker}"
      ;;
  esac

  if $release && git rev-parse -q --verify "refs/tags/v$version" > /dev/null; then
    fail "v$version is already a tag, on another commit. Nothing is released."
  fi
fi

if ! $release; then
  output release false
  if $dry; then echo "Dry run: this merge releases nothing ($how)."; else echo "Nothing is released ($how)."; fi
  exit 0
fi

# The summary.
summary=""
if holds '[deploy_summary]' "$head_directives"; then
  # Command substitution drops the trailing newlines; the summary ends in one.
  summary=$(lines_matching "$body" "$SUMMARY_DIRECTIVE" keep)
  summary=${summary:+$summary$'\n'}
fi
if [[ ! $summary =~ [^[:space:]] ]]; then
  summary=""
  count=0
  while [ "$count" -lt 15 ] && IFS= read -r -d $'\x1e' record || [ -n "${record:-}" ]; do
    if [ -n "$record" ]; then
      subject=${record%%$'\x1f'*}
      case "$subject" in
        "Release v"* | "[bump:"* | "[version:"* | *"[skip changelog]"*) ;;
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
