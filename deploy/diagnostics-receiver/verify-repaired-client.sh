#!/bin/sh
# The acceptance of the REPAIRED client of the target.
#
# The shipped client of the trace sends the literal "unknown" as the
# installation id of its batch when the environment does not name one, and
# the receiver refuses such a batch: the schema of the ingest wants 8 to 64
# characters and the literal has 7. The target bridges it with
# PI_LOG_INSTALLATION_ID in the settings of the agent.
#
# This script proves on the target that:
#
#   - the shipped client is refused by the receiver of the target with the
#     real key files (the "before"),
#   - the repaired client delivers the same event with the same key files and
#     without any installation id in the environment (the "after"),
#   - the queue of the repaired client stays empty and the receiver holds the
#     event under the installation id of the machine,
#   - nothing in production moved.
#
# The repaired harness file is staged next to this script; its name is the
# first argument (the default is session-diagnostics.repaired.ts).
#
# The archive and the spool of the probe live in a temporary directory, so the
# archive and the queue of the real client are never touched. The value of
# the credential is never printed: it is read from its file.
set -u

HERE=$(cd "$(dirname "$0")" && pwd)
HOME_DIR=${HOME:-/home/frappe}
KEYS="$HOME_DIR/.pi-harness-runtime/keys"
EXT="$HOME_DIR/.pi/agent/npm/node_modules/pi-harness-runtime"
CHECKOUT="$HOME_DIR/pi-harness-runtime"
BUN="$HOME_DIR/.bun/bin/bun"
URL=http://127.0.0.1:18099
REPAIRED=${1:-"$HERE/session-diagnostics.repaired.ts"}
PROBE="$HERE/probe-client.mjs"
SESSION=probe-session
WORK=$(mktemp -d "${TMPDIR:-/tmp}/sd-repaired-XXXXXX")

passed=0
failed=0
checks=0

check() {
	# check <name> <expected> <actual>
	checks=$((checks + 1))
	if [ "$2" = "$3" ]; then
		passed=$((passed + 1))
		echo "PASS  $1  ($3)"
	else
		failed=$((failed + 1))
		echo "FAIL  $1  (expected $2, got $3)"
	fi
}

cleanup() {
	rm -rf "$WORK"
}
trap cleanup EXIT

TOKEN=$(cat "$KEYS/log-ingest-token.txt")
INSTALL_ID=$(cat "$HOME_DIR/.pi-harness-runtime/installation-id.txt")

# The number of the events of the probe that the receiver holds.
probe_entries() {
	curl -s -X POST "$URL/api/logs/query" \
		-H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
		-d "{\"sessionId\": \"$SESSION\", \"limit\": 100}" | python3 -c "
import sys, json
d = json.load(sys.stdin)
print(len(d.get('entries', [])))
"
}

# The number of the events of the probe that the receiver recorded under
# another installation id than the one of the machine.
probe_wrong_ids() {
	curl -s -X POST "$URL/api/logs/query" \
		-H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
		-d "{\"sessionId\": \"$SESSION\", \"limit\": 100}" | python3 -c "
import sys, json
expected = sys.argv[1]
d = json.load(sys.stdin)
entries = d.get('entries', [])
print(sum(1 for e in entries if e.get('installationId') != expected))
" "$INSTALL_ID"
}

# The number of the bytes of the queue of the probe. A delivery that is
# acknowledged never writes the queue, so the file is often absent.
spool_bytes() {
	if [ -f "$WORK/spool/spool.ndjson" ]; then
		wc -c < "$WORK/spool/spool.ndjson" | tr -d ' '
	else
		echo 0
	fi
}

# Run the probe with a harness module and print its delivery status.
probe() {
	# probe <harness module>
	PI_SESSION_DIAGNOSTICS=both \
	PI_SESSION_DIAGNOSTICS_URL="$URL/api/logs" \
	PI_SESSION_DIAGNOSTICS_DIR="$WORK/archive" \
	PI_SESSION_DIAGNOSTICS_SPOOL_DIR="$WORK/spool" \
	"$BUN" "$PROBE" "$1" 2>"$WORK/probe.err" | tail -1
}

field() {
	# field <key> <json>
	echo "$2" | python3 -c "
import sys, json
print(json.load(sys.stdin).get('$1', ''))
"
}

echo "=== the shipped client of the target ==="
SHIPPED="$EXT/harness/session-diagnostics.ts"
check "the shipped harness is there" "yes" "$([ -f "$SHIPPED" ] && echo yes || echo no)"
# grep -c prints 0 and exits non zero when there is no match, so the value
# is normalised - never appended to.
FALLBACK=$(grep -c 'PI_LOG_INSTALLATION_ID ?? "unknown"' "$SHIPPED" 2>/dev/null)
[ -n "$FALLBACK" ] || FALLBACK=0
check "the shipped harness sends the literal fallback" "1" "$FALLBACK"

BEFORE_ENTRIES=$(probe_entries)
echo "  the events of the probe in the receiver before: $BEFORE_ENTRIES"

RESULT=$(probe "$SHIPPED")
SHIPPED_VERIFIED=$(field deliveryVerified "$RESULT")
SHIPPED_FAILED=$(field deliveryFailed "$RESULT")
SHIPPED_ERROR=$(field lastError "$RESULT")
SPOOL_BYTES=$(spool_bytes)

check "the shipped client is not acknowledged" "False" "$SHIPPED_VERIFIED"
check "the shipped client has a refused delivery" "1" "$SHIPPED_FAILED"
check "the refused event waits in the queue" "yes" \
	"$([ "$SPOOL_BYTES" -gt 0 ] && echo yes || echo no)"
check "the shipped client delivered nothing to the receiver" "$BEFORE_ENTRIES" \
	"$(probe_entries)"
echo "  the last error of the shipped client: $SHIPPED_ERROR"

echo ""
echo "=== the repaired client ==="
mkdir -p "$WORK/after"
cp -R "$EXT/harness" "$WORK/after/harness"
cp "$REPAIRED" "$WORK/after/harness/session-diagnostics.ts"
ln -s "$EXT/packages" "$WORK/after/packages"
REPAIRED_SHA=$(sha256sum "$WORK/after/harness/session-diagnostics.ts" | cut -d' ' -f1)
STAGED_SHA=$(sha256sum "$REPAIRED" | cut -d' ' -f1)
check "the repaired harness is the staged one" "$STAGED_SHA" "$REPAIRED_SHA"

rm -rf "$WORK/spool"
RESULT=$(probe "$WORK/after/harness/session-diagnostics.ts")
REPAIRED_VERIFIED=$(field deliveryVerified "$RESULT")
REPAIRED_HEALTHY=$(field deliveryHealthy "$RESULT")
REPAIRED_SHIPPED=$(field shipped "$RESULT")
REPAIRED_FAILED=$(field deliveryFailed "$RESULT")
SPOOL_BYTES=$(spool_bytes)

check "the repaired client is acknowledged" "True" "$REPAIRED_VERIFIED"
check "the delivery of the repaired client is healthy" "True" "$REPAIRED_HEALTHY"
check "the repaired client shipped the event" "1" "$REPAIRED_SHIPPED"
check "the repaired client has no refused delivery" "0" "$REPAIRED_FAILED"
check "the queue of the repaired client is empty" "0" "$SPOOL_BYTES"

echo ""
echo "=== the view of the receiver ==="
AFTER_ENTRIES=$(probe_entries)
check "the receiver holds one more event of the probe" "$((BEFORE_ENTRIES + 1))" \
	"$AFTER_ENTRIES"
check "the receiver recorded the installation id of the machine for every event" \
	"0" "$(probe_wrong_ids)"

echo ""
echo "=== production did not move ==="
HASH=$(git -C "$CHECKOUT" rev-parse --short=8 HEAD 2>/dev/null || echo unknown)
check "the production checkout is still 765eb269" "765eb269" "$HASH"
DIRTY=$(git -C "$CHECKOUT" status --porcelain 2>/dev/null | wc -l | tr -d ' ')
check "the production checkout is clean" "0" "$DIRTY"
SERVICE=$(systemctl is-active unified-webhook.service 2>/dev/null || echo unknown)
check "the production service is active" "active" "$SERVICE"
PROD=$(curl -s -o /dev/null -w "%{http_code}" http://127.0.0.1:8443/api/logs/health)
check "the production health route on 8443 is unchanged" "404" "$PROD"

echo ""
echo "=== the cleanup ==="
cleanup
check "the temporary directory is gone" "yes" \
	"$([ -e "$WORK" ] && echo no || echo yes)"

echo ""
echo "$checks checks ran, $passed passed, $failed failed"
[ "$failed" -eq 0 ] || exit 1
exit 0
