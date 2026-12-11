# shellcheck shell=bash
# How a message's release markers are read (spec REL-2), the Langsys API's
# markers read as its deploy-server.sh reads them. release-plan.sh sources it
# to work out a release, and announce-release.sh to tell whether a failed run's
# merge carried [bump:none].
#
# A marker counts only on a directive line, a line of nothing but [...]
# markers and whitespace, of a commit's subject line or of its text (below),
# so one named in a sentence is never read. A line inside a fenced code block
# counts too, as the deploy script reads it. The
# version markers are [version:X.Y.Z] (three numbers in digits, none starting
# with 0 unless it is 0), [bump:major], [bump:minor], [bump:patch] and
# [bump:none], written exactly so; any other [version:...] or [bump:...] on a
# directive line read for the version, in any letter case and with any spaces
# inside its brackets ([Bump:Minor], [ bump:minor]), is refused, and so are
# two different [version:X.Y.Z].

DIRECTIVE='^[[:space:]]*(\[[^]]+\][[:space:]]*)+$'
NUMBER='(0|[1-9][0-9]*)'
VERSION_MARKER="\\[version:($NUMBER\\.$NUMBER\\.$NUMBER)\\]"
# Anything that reads as a version marker: either word in any letter case,
# spaces allowed inside the brackets.
MARKER_TOKEN='\[[[:space:]]*([Vv][Ee][Rr][Ss][Ii][Oo][Nn]|[Bb][Uu][Mm][Pp])[[:space:]]*:[^]]*\]'
VALID_VERSION_MARKER="^$VERSION_MARKER\$"
# The pattern deploy-server.sh removes directive lines from a summary with.
SUMMARY_DIRECTIVE='^[[:space:]]*(\[[^][]+\][[:space:]]*)+$'
CR=$'\r'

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

# The directive lines of message $1, carriage returns removed.
directive_lines() { lines_matching "${1//$CR/}" "$DIRECTIVE"; }

# What is wrong with the markers in directive lines $1: the first
# [version:...] or [bump:...] that is not a version marker, or two different
# [version:X.Y.Z]; nothing (and status 1) when nothing is.
invalid_marker() {
  local rest=$1 marker version=""
  while [[ $rest =~ $MARKER_TOKEN ]]; do
    marker=${BASH_REMATCH[0]}
    case "$marker" in
      "[bump:major]" | "[bump:minor]" | "[bump:patch]" | "[bump:none]") ;;
      *)
        if [[ ! $marker =~ $VALID_VERSION_MARKER ]]; then
          printf '%s is not a version marker' "$marker"
          return 0
        fi
        if [ -n "$version" ] && [ "$version" != "$marker" ]; then
          printf '%s and %s name two versions' "$version" "$marker"
          return 0
        fi
        version=$marker
        ;;
    esac
    rest=${rest#*"$marker"}
  done
  return 1
}

# The marker in directive lines $1 that decides: explicit:X.Y.Z, or the first
# of the bump kinds $2 found, or nothing.
bump_marker() {
  if [[ $1 =~ $VERSION_MARKER ]]; then
    echo "explicit:${BASH_REMATCH[1]}"
    return
  fi
  local kind
  for kind in $2; do
    if holds "[bump:$kind]" "$1"; then
      echo "$kind"
      return
    fi
  done
}

# A commit's text (spec REL-2): what the run reads of a commit below its
# subject line, for its markers and its notes. The subject line is read as it
# is, since GitHub never wraps it. GitHub writes a merge commit from its pull
# request's description hard-wrapped at 72 characters: a longer line is broken
# at its spaces, and the lines a break makes lose their indentation. Read from
# the merge commit, the notes would reach the release with their bullets
# broken, and a marker named in a sentence could land alone on a line and
# count. So a merge's text is its pull request's description, carriage returns
# removed: the pull request GitHub lists for the commit (`gh api
# repos/<repo>/commits/<sha>/pulls`) whose merge_commit_sha is the commit,
# since the list also holds a pull request for each commit on its branch. The
# description is read as it stands when the run reads it. Every other commit's
# text is its body: a direct push, or a merge no pull request names.
#
# A directive line of a description is at most 72 characters, which the dry
# run checks, so the wrap never breaks one and the merge commit holds it whole:
# a body without a directive line comes from a description without one, and a
# merge with none has no notes to read, since they need [deploy_summary]. So
# only a commit whose body holds a directive line is looked up.

# Reads commit $1, whose message is $2, setting:
#   SUBJECT     the message's first line
#   BODY        the message below its subject line and the blank line under
#               it, carriage returns removed
#   TEXT        the commit's text, carriage returns removed
#   DIRECTIVES  the directive lines of its subject line and its text
# It returns 1 when the lookup fails. GITHUB_REPOSITORY names the repository.
read_commit() {
  local message=${2//$CR/} subject_directive="" body_directives answer
  SUBJECT=${message%%$'\n'*}
  BODY=""
  if [[ $message == *$'\n'* ]]; then
    BODY=${message#*$'\n'}
    BODY=${BODY#$'\n'}
  fi
  TEXT=$BODY
  if [[ $SUBJECT =~ $DIRECTIVE ]]; then subject_directive="$SUBJECT"$'\n'; fi
  body_directives=$(lines_matching "$BODY" "$DIRECTIVE")
  DIRECTIVES=$subject_directive$body_directives
  [ -n "$body_directives" ] || return 0

  answer=$(gh api "repos/$GITHUB_REPOSITORY/commits/$1/pulls" \
    --jq 'map(select(.merge_commit_sha == "'"$1"'")) | first | if . == null then "" else "#\(.number)\n\(.body // "")" end') \
    || return 1
  [ -n "$answer" ] || return 0
  TEXT=""
  if [[ $answer == *$'\n'* ]]; then TEXT=${answer#*$'\n'}; fi
  TEXT=${TEXT//$CR/}
  DIRECTIVES=$subject_directive$(lines_matching "$TEXT" "$DIRECTIVE")
}
