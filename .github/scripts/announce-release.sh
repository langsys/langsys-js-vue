#!/usr/bin/env bash
# Announces a release in the Langsys Logs channel in Mattermost (spec REL-1),
# posting as the `langsys` bot the way the Langsys API posts its own notices.
# publish.yml runs it in the run that releases a merge (spec REL-2), after the
# npm publish, the tag and the GitHub release, and, with FAILED_JOB, in the
# job that runs when that run failed, to post the failure notice;
# announce-dry-run.yml runs it with DRY_RUN=true, which prints the payload and
# posts nothing, on every push and pull request against the latest release,
# and by hand for a tag.
#
# Environment:
#   PACKAGE                    the npm package name
#   GITHUB_REPOSITORY          owner/repo, which Actions sets
#   MATTERMOST_BASE_URL        the server's API root, ending in /api/v4  } repository
#   MATTERMOST_BOT_TOKEN       the bot's access token                    } secrets
#   MATTERMOST_BOT_CHANNEL_ID  the Langsys Logs channel                  }
#   DRY_RUN                    "true": print the payload, which secrets are set
#                              and whether npm lists the version; post nothing.
#                              A dry run is handed whether each secret is set
#                              (true or false), never its value.
#   RELEASE_TAG                the release to announce: the tag the run made, or
#                              the one a dry run reads (empty for the latest)
#   NPM_WAIT_SECONDS           how long to wait for npm to list the version (300)
#   NPM_POLL_SECONDS           how long to pause between reads (10)
#   FAILED_JOB                 the failure notice: the job that failed, in a
#                              run that failed; with it, the script posts
#                              `**<package>** release failed` (with the version
#                              when RELEASE_VERSION has it) and a link to the
#                              run (GITHUB_RUN_ID), whatever HEAD's markers say,
#                              unless HEAD's merge carries [bump:none], which
#                              releases nothing
#   RELEASE_VERSION            the failed run's version, once it had one
#
# The release is read back with `gh api` into a file as {"release": …}, by a
# run and a dry run alike, so both read release.tag_name and release.body the
# same way. In a dry run, a tag with no release reads as one with empty notes.
# The notes go from that file to jq and never through an
# environment variable or a command-line argument: Linux refuses either over
# 128 KiB, and a release's notes can be longer. jq drops carriage returns and
# trailing blank lines, cuts the notes at 3,000 characters (code points, so no
# character is split), gives every @all, @channel and @here a zero-width space
# after the @, its @ or letters written as character references too, so a
# release never notifies the whole channel, and builds the
# JSON, so nothing in the notes can break the payload or reach the shell. The
# links come above the notes, so a code block or list the cut leaves open runs
# to the end of the post and holds only notes; nothing is appended to close it.
# What reads the whole notes runs in linear time; jq's regular expressions,
# which slow sharply as their matches grow, see only the cut.
#
# Each npm read gives up after 20 seconds and makes no retries of its own, and
# the wait has one deadline, so a registry that hangs cannot hold the step;
# publish.yml's timeout-minutes on the step backs that up.
#
# On a release, every failure is a ::warning:: and the script exits 0: an
# announcement, or a failure notice, never fails anything. A dry run exits 1 when the payload cannot
# be built, so CI shows a broken step that a release would swallow, and prints
# the payload with workflow commands stopped, so a line of the notes that starts
# with `::` is not run as one, and the channel as its secret's name. Nothing here
# prints the three secrets: the URL and the token reach curl in a config file
# only this user can read, never as arguments, which the process list shows
# while curl runs, and curl's own error output, which can name the host, is
# discarded.

set -u

SECRETS="MATTERMOST_BASE_URL MATTERMOST_BOT_TOKEN MATTERMOST_BOT_CHANNEL_ID"

dry=false
if [ "${DRY_RUN:-}" = "true" ]; then dry=true; fi

warn() { echo "::warning::$1"; }
fail() {
  if $dry; then
    echo "::error::$1"
    exit 1
  fi
  warn "$1"
  exit 0
}

# Whether a secret is set: its variable holds a value, and in a dry run that value is `true`.
is_set() { [ -n "${!1:-}" ] && [ "${!1}" != false ]; }

tmp=$(mktemp -d) || fail "The release announcement could not create a temporary directory"
trap 'rm -rf "$tmp"' EXIT

repo=${GITHUB_REPOSITORY:-}
if [ -z "$repo" ]; then fail "GITHUB_REPOSITORY names no repository"; fi

# Posts payload $1, as the bot, in the channel; a failure is warning $2.
post() {
  # The URL and the token go to curl in a config file, read by jq from the
  # environment and quoted by tojson, whose escapes are the ones curl reads.
  local request="$tmp/request" status rc
  (umask 077 && jq -rn '
    "url = " + ($ENV.MATTERMOST_BASE_URL | sub("/+$"; "") + "/posts" | tojson),
    "header = " + ("Authorization: Bearer " + $ENV.MATTERMOST_BOT_TOKEN | tojson)
  ' > "$request") || fail "$2: its request could not be written"
  status=$(printf '%s' "$1" | curl -s -o /dev/null -w '%{http_code}' --max-time 30 \
    -X POST -H 'Content-Type: application/json' --data-binary @- -K "$request" 2>/dev/null)
  rc=$?
  if [ "$rc" -ne 0 ] || [[ "$status" != 2* ]]; then
    warn "$2 in Langsys Logs (curl exit $rc, HTTP ${status:-none})"
  fi
}

missing=""
for name in $SECRETS; do
  if ! is_set "$name"; then missing="$missing $name"; fi
done

if [ -n "${FAILED_JOB:-}" ]; then
  # shellcheck source=.github/scripts/release-markers.sh
  . "$(dirname "${BASH_SOURCE[0]}")/release-markers.sh"
  message=$(git log -1 --format=%B HEAD 2>/dev/null) || fail "HEAD's message could not be read for the failure notice"
  if [ "$(bump_marker "$(directive_lines "$message")" "none")" = none ]; then
    echo "HEAD carries [bump:none], which releases nothing: no failure notice is posted."
    exit 0
  fi
  payload=$(jq -nc --arg package "$PACKAGE" --arg version "${RELEASE_VERSION:-}" --arg repo "$repo" \
    --arg run "${GITHUB_RUN_ID:-}" --arg job "$FAILED_JOB" --argjson dry "$dry" '
    {channel_id: (if $dry then "<MATTERMOST_BOT_CHANNEL_ID>" else $ENV.MATTERMOST_BOT_CHANNEL_ID end),
     message: ("**\($package)\(if $version == "" then "" else " " + $version end)** release failed"
      + "\n[Run](https://github.com/\($repo)/actions/runs/\($run | @uri)) · failed in \($job)")}
  ') || fail "The failure notice could not be built"
  if $dry; then
    echo "Dry run: nothing is posted."
    printf '%s\n' "$payload" | jq .
    exit 0
  fi
  if [ -n "$missing" ]; then
    warn "Not set for this run:$missing; the failure notice was not posted in Langsys Logs"
    exit 0
  fi
  post "$payload" "The failure notice could not be posted"
  exit 0
fi

if ! $dry && [ -z "${RELEASE_TAG:-}" ]; then fail "No release tag was given to announce"; fi
release="$tmp/release.json"
if [ -n "${RELEASE_TAG:-}" ]; then path="releases/tags/$RELEASE_TAG"; else path="releases/latest"; fi
if ! gh api "repos/$repo/$path" --jq '{release: .}' > "$release" 2> "$tmp/gh.err"; then
  if $dry && [ -n "${RELEASE_TAG:-}" ] && grep -q 'HTTP 404' "$tmp/gh.err"; then
    jq -n --arg tag "$RELEASE_TAG" '{release: {tag_name: $tag, body: ""}}' > "$release"
  else
    fail "The release could not be read with gh api"
  fi
fi

version=$(jq -er '.release.tag_name | sub("^v"; "")' "$release") \
  || fail "The release names no tag"

npm_lists() {
  [ "$(npm view "$PACKAGE@$version" version \
    --prefer-online --fetch-retries=0 --fetch-timeout=20000 2>/dev/null)" = "$version" ]
}

if $dry; then
  if npm_lists; then listed="lists"; else listed="does not list"; fi
else
  if [ -n "$missing" ]; then
    warn "Not set for this run:$missing; the release was not announced in Langsys Logs"
    exit 0
  fi
  wait_for=${NPM_WAIT_SECONDS:-300}
  deadline=$((SECONDS + wait_for))
  until npm_lists; do
    if [ "$SECONDS" -ge "$deadline" ]; then
      warn "npm does not list $PACKAGE@$version after ${wait_for}s; announcing it anyway, since the publish succeeded"
      break
    fi
    sleep "${NPM_POLL_SECONDS:-10}"
  done
fi

payload=$(jq -c --arg package "$PACKAGE" --arg version "$version" --arg repo "$repo" --argjson dry "$dry" '
  # The code points of the notes without carriage returns or trailing blanks,
  # found by scanning back from the end rather than by a regular expression.
  def notes_codes:
    explode | map(select(. != 13))
    | (first(range(length - 1; -1; -1) as $i | select(.[$i] | IN(32, 9, 10, 11, 12) | not) | $i) // -1) as $last
    | .[:$last + 1];

  # A mention of the whole channel: an @ and then all, channel or here, in
  # any letter case and with no word boundary. Mattermost decodes character
  # references, each ending in ;, before it looks for mentions (without its ;
  # a reference is plain text), and joins the text around them,
  # so the @ counts as itself, as a decimal or hexadecimal reference with any
  # leading zeros, or as &commat;, and each letter as itself or as its
  # decimal or hexadecimal reference, in either case.
  def hex: [(. / 16 | floor), (. % 16)] | map("0123456789abcdef"[.:. + 1]) | add;
  def letter:
    explode[0] as $c
    | "(?:" + ([$c] | implode)
      + ([$c, $c - 32] | map("|&#0*\(.);|&#x0*\(hex);") | add) + ")";
  def mention:
    "(?<at>@|&#0*64;|&#x0*40;|&commat;)(?<w>"
    + (["all", "channel", "here"] | map(split("") | map(letter) | add) | join("|")) + ")";

  .release.tag_name as $tag
  | ((.release.body // "") | notes_codes) as $codes
  | (($codes | length) > 3000) as $cut
  | ($codes[:3000] | implode | gsub(mention; "\(.at)\u200b\(.w)"; "i")
     + (if $cut then "…" else "" end)) as $notes
  | {channel_id: (if $dry then "<MATTERMOST_BOT_CHANNEL_ID>" else $ENV.MATTERMOST_BOT_CHANNEL_ID end),
     message: ("**\($package) \($version)** released"
      + "\n[npm](https://www.npmjs.com/package/\($package)/v/\($version))"
      + " · [Release notes](https://github.com/\($repo)/releases/tag/\($tag | @uri))"
      + (if $notes == "" then "" else "\n\n" + $notes end))}
' "$release") || fail "The release announcement could not be built"

if $dry; then
  echo "Dry run: nothing is posted."
  for name in $SECRETS; do
    if is_set "$name"; then echo "$name is set."; else echo "$name is missing."; fi
  done
  echo "npm $listed $PACKAGE@$version."
  token=$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')
  echo "::stop-commands::$token"
  echo "Payload:"
  printf '%s\n' "$payload" | jq .
  echo "Message as posted:"
  printf '%s\n' "$payload" | jq -r .message
  echo "::$token::"
  exit 0
fi

post "$payload" "The release could not be announced"
exit 0
