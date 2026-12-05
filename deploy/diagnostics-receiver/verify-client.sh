#!/bin/sh
# The acceptance of the CLIENT of the target: the configuration of the trace
# of the session and a live delivery to the receiver.
#
# It starts a real Pi session in tmux, waits for the startup row, and then
# checks that the receiver holds the events of that session and that the
# queue of the client is empty afterwards.
#
# The value of the credential is never printed: it is read from its file.
set -u

HOME_DIR=${HOME:-/home/frappe}
DEPLOY="$HOME_DIR/.pi-harness-runtime/diagnostics-receiver"
KEYS="$HOME_DIR/.pi-harness-runtime/keys"
SETTINGS="$HOME_DIR/.pi/agent/settings.json"
SPOOL="$HOME_DIR/.pi-harness-runtime/logs/sessions-spool"
SESSION=diag-verify
URL=http://127.0.0.1:18099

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

TOKEN=$(cat "$KEYS/log-ingest-token.txt")

echo "=== the configuration of the client ==="
CONFIG=$(python3 - "$SETTINGS" <<'PY'
import json, re, sys
d = json.load(open(sys.argv[1]))
env = d.get("env") or {}
mode = env.get("PI_SESSION_DIAGNOSTICS", "")
url = env.get("PI_SESSION_DIAGNOSTICS_URL", "")
install = env.get("PI_LOG_INSTALLATION_ID", "")
token = env.get("PI_LOG_WEBHOOK_TOKEN", "")
print(mode)
print(url)
print("valid" if re.fullmatch(r"[A-Za-z0-9._:-]{8,64}", install) else "invalid")
print("present" if token else "absent")
PY
)
MODE=$(echo "$CONFIG" | sed -n 1p)
URL_CONFIG=$(echo "$CONFIG" | sed -n 2p)
INSTALL=$(echo "$CONFIG" | sed -n 3p)
TOKEN_STATE=$(echo "$CONFIG" | sed -n 4p)

check "the storage mode delivers to the server" "both" "$MODE"
check "the endpoint is the ingest route" "$URL/api/logs" "$URL_CONFIG"
check "the installation id matches the schema of the ingest" "valid" "$INSTALL"
check "no token is in the settings of the agent" "absent" "$TOKEN_STATE"

echo ""
echo "=== the state before the session ==="
BEFORE=$(curl -s -X POST "$URL/api/logs/query" \
	-H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
	-d '{"limit": 500}' | python3 -c "
import sys, json
d = json.load(sys.stdin)
print(len([e for e in d.get('entries', []) if e.get('source') == 'harness.session-diagnostics']))
")
echo "  the entries of the trace before the session: $BEFORE"

echo ""
echo "=== a live session ==="
tmux kill-session -t "$SESSION" 2>/dev/null
sleep 1
tmux new-session -d -s "$SESSION" -x 220 -y 60 "/home/frappe/.local/bin/pi"
sleep 50
tmux capture-pane -p -t "$SESSION" > /tmp/diag-client-verify.txt
ROW=$(grep -o "\[OK\] Logging: local + server" /tmp/diag-client-verify.txt | head -1)
check "the startup row reports the delivered trace" "[OK] Logging: local + server" "$ROW"
DELIVERED=$(grep -c "is delivered to the server" /tmp/diag-client-verify.txt)
check "the row names the delivery to the server" "1" "$DELIVERED"

echo ""
echo "=== the delivery in the query view of the receiver ==="
AFTER=$(curl -s -X POST "$URL/api/logs/query" \
	-H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
	-d '{"limit": 500}' | python3 -c "
import sys, json
d = json.load(sys.stdin)
entries = d.get('entries', [])
mine = [e for e in entries if e.get('source') == 'harness.session-diagnostics']
print(len(mine))
")
GROWN=$((AFTER - BEFORE))
if [ "$GROWN" -ge 1 ]; then RESULT=yes; else RESULT=no; fi
check "the receiver holds the events of the session" "yes" "$RESULT"
echo "  the entries of the trace: $BEFORE before, $AFTER after"

echo ""
echo "=== the queue of the client ==="
SPOOL_BYTES=$(wc -c < "$SPOOL/spool.ndjson" 2>/dev/null || echo 0)
INFLIGHT=$(cat "$SPOOL/inflight.json" 2>/dev/null || echo "")
check "the queue of the client is empty" "0" "$SPOOL_BYTES"
check "the in-flight slice is cleared" "" "$INFLIGHT"

echo ""
echo "=== the authentication of the view ==="
ANON=$(curl -s -o /dev/null -w "%{http_code}" -X POST "$URL/api/logs/query" \
	-H "Content-Type: application/json" -d '{"limit": 1}')
check "the view refuses an unauthenticated read" "401" "$ANON"
AUTH=$(curl -s -o /dev/null -w "%{http_code}" -X POST "$URL/api/logs/query" \
	-H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" -d '{"limit": 1}')
check "the view accepts the credential of the key file" "200" "$AUTH"

echo ""
echo "=== the receiver ==="
FAILURES=$(curl -s "$URL/api/logs/health" -H "Authorization: Bearer $TOKEN" \
	| python3 -c "import sys,json; print(json.load(sys.stdin).get('outbox',{}).get('failures', -1))")
check "the receiver reports no failure" "0" "$FAILURES"

tmux kill-session -t "$SESSION" 2>/dev/null

echo ""
echo "$checks checks ran, $passed passed, $failed failed"
[ "$failed" -eq 0 ] || exit 1
exit 0
