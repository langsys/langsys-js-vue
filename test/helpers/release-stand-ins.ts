import { expect } from 'vitest';

/**
 * What the stand-ins for npm, GitHub and Mattermost share, for the release tests (REL-1, REL-2).
 * Spec CONF-2 counts those tests as evidence only if the stand-ins for the services they talk to
 * refuse every request but the right one.
 */

/**
 * A bash function each stand-in calls on a request that is not the right one: it says so on
 * stderr, records it in `$FAKE_DIR/refused`, and fails as the tool would. The run helpers fail a
 * case on any refusal, since a script may read a failed call as a mere miss or a warning.
 */
export const REFUSE = `refuse() { echo "unexpected \${0##*/} call: $*" >&2; printf '%s %s\\n' "\${0##*/}" "$*" >> "$FAKE_DIR/refused"; exit 1; }`;

/** The three repository secrets a release run is given, as test values. */
export const MATTERMOST = {
    MATTERMOST_BASE_URL: 'https://chat.example.test/api/v4',
    MATTERMOST_BOT_TOKEN: 'bot-token-not-to-print',
    MATTERMOST_BOT_CHANNEL_ID: 'channel-id-not-to-print',
};

/**
 * curl, as a Mattermost that answers 201 only to `POST <base>/posts` with the bot's bearer token,
 * `Content-Type: application/json` and a body of exactly `channel_id` (the channel) and a string
 * `message`. It appends each post it accepts to `$FAKE_DIR/posts`, one compact JSON line per post,
 * and answers anything else as Mattermost would (405, 404, 401, 415, 400). It also records each
 * refusal in `$FAKE_DIR/refused`, so a test sees one even when the script reads the status as a
 * mere warning.
 *
 * For the last call it records what curl was given and would send: the arguments (`curl.args`),
 * the headers from `-H` and from a `-K` config file as curl reads it (`curl.headers`), the URL
 * (`curl.url`) and the body (`curl.body`). It also adds a line per call to `curl.calls`. Like
 * curl, it writes the response to stdout unless `-o` sends it elsewhere, then what `-w` asks for.
 *
 * Failures a test injects apply only after the request is judged: `FAKE_CURL_STATUS` replaces the
 * answer, and `FAKE_CURL_EXIT=7` is nothing listening (curl's error, which names the host, on
 * stderr, and status 000).
 */
export const MATTERMOST_CURL = `#!/usr/bin/env bash
printf '%s\\n' "$@" > "$FAKE_DIR/curl.args"
: > "$FAKE_DIR/curl.headers"
rm -f "$FAKE_DIR/curl.url"
prev=""; w=""; o=""; method=""
for a in "$@"; do
  case "$prev" in
    -H) printf '%s\\n' "$a" >> "$FAKE_DIR/curl.headers" ;;
    -K) sed -n 's/^header = //p' "$a" | jq -r . >> "$FAKE_DIR/curl.headers"
        sed -n 's/^url = //p' "$a" | jq -j . > "$FAKE_DIR/curl.url" ;;
    -w) w=$a ;;
    -o) o=$a ;;
    -X) method=$a ;;
  esac
  prev=$a
done
cat > "$FAKE_DIR/curl.body"
echo x >> "$FAKE_DIR/curl.calls"
status=201
if ! jq -e '(keys == ["channel_id", "message"]) and .channel_id == "${MATTERMOST.MATTERMOST_BOT_CHANNEL_ID}" and (.message | type == "string")' "$FAKE_DIR/curl.body" > /dev/null 2>&1; then status=400; fi
if ! grep -qxF "Content-Type: application/json" "$FAKE_DIR/curl.headers"; then status=415; fi
if ! grep -qxF "Authorization: Bearer ${MATTERMOST.MATTERMOST_BOT_TOKEN}" "$FAKE_DIR/curl.headers"; then status=401; fi
if [ "$(cat "$FAKE_DIR/curl.url" 2>/dev/null)" != "${MATTERMOST.MATTERMOST_BASE_URL}/posts" ]; then status=404; fi
if [ "$method" != POST ]; then status=405; fi
if [ "$status" != 201 ]; then printf 'curl: Mattermost answered %s\\n' "$status" >> "$FAKE_DIR/refused"; fi
if [ "\${FAKE_CURL_EXIT:-0}" != 0 ]; then
  echo "curl: (7) Failed to connect to chat.example.test port 443" >&2
  if [ "$w" = '%{http_code}' ]; then printf 000; fi
  exit "$FAKE_CURL_EXIT"
fi
status="\${FAKE_CURL_STATUS:-$status}"
if [ "$status" = 201 ]; then jq -c . "$FAKE_DIR/curl.body" >> "$FAKE_DIR/posts"; fi
if [ "$o" != /dev/null ]; then printf '{"status_code": %s}' "$status"; fi
if [ "$w" = '%{http_code}' ]; then printf '%s' "$status"; fi
exit 0
`;

/**
 * A pull request's description as GitHub writes it into the merge commit's body: each line longer
 * than 72 columns broken at its spaces, the lines a break makes starting at the margin, whatever
 * the indentation of the line they came from.
 */
export function githubWrap(text: string, width = 72): string {
    return text
        .split('\n')
        .flatMap((line) => {
            if (line.length <= width) return [line];
            const indent = line.match(/^\s*/)![0];
            const words = line.slice(indent.length).split(' ');
            const lines: string[] = [];
            let current = indent + words.shift()!;
            for (const word of words) {
                if (`${current} ${word}`.length <= width) current += ` ${word}`;
                else {
                    lines.push(current);
                    current = word;
                }
            }
            return [...lines, current];
        })
        .join('\n');
}

/** A run's start `seconds` ago, as GitHub writes `run_started_at`. */
export function startedAgo(seconds: number): string {
    return new Date(Date.now() - seconds * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/**
 * The post with its Duration line, which counts real seconds, checked against a run that started
 * `seconds` ago and written as exactly that, so the rest compares whole.
 */
export function settled(message: string, seconds = 42): string {
    const m = message.match(/\n`Duration` (\d+)s(?=\n|$)/);
    expect(m, 'a Duration line').not.toBeNull();
    expect(Number(m![1])).toBeGreaterThanOrEqual(seconds);
    expect(Number(m![1])).toBeLessThan(seconds + 30);
    return message.replace(/\n`Duration` \d+s(?=\n|$)/, `\n\`Duration\` ${seconds}s`);
}
