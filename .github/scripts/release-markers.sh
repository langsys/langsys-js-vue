# shellcheck shell=bash
# How a message's release markers are read (spec REL-2), the Langsys API's
# markers read as its deploy-server.sh reads them. release-plan.sh sources it
# to work out a release, and announce-release.sh to tell whether a failed run's
# merge carried [bump:none].
#
# A marker counts only on a directive line, a line of nothing but [...]
# markers and whitespace, so one named in a sentence is never read. The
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
