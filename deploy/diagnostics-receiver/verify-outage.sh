#!/bin/sh
# The acceptance of the outage and the recovery of the receiver of the target.
#
# The receiver is stopped, a live session queues its chain, the receiver comes
# back, and the armed retry of the client delivers the chain exactly once.
#
# Nothing here touches the production service or the production port.
set -u

HOME_DIR=${HOME:-/home/frappe}
DEPLOY="$HOME_DIR/.pi-harness-runtime/diagnostics-receiver"
KEYS="$HOME_DIR/.pi-harness-runtime/keys"
SPOOL="$HOME_DIR/.pi-harness-runtime/logs/sessions-spool"
SESSION=diag-outage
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

trace_entries() {
	curl -s --max-time 10 -X POST "$URL/api/logs/query" \
		-H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
		-d '{"limit": 500}' 2>/dev/null | python3 -c "
import sys, json
try:
    d = json.load(sys.stdin)
except Exception:
    print(0)
    raise SystemExit(0)
print(len([e for e in d.get('entries', []) if e.get('source') == 'harness.session-diagnostics']))
"
}

newest_batch_entries() {
	curl -s --max-time 10 -X POST "$URL/api/logs/query" \
		-H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
		-d '{"limit": 500}' 2>/dev/null | python3 -c "
import sys, json
try:
    d = json.load(sys.stdin)
except Exception:
    print(0)
    raise SystemExit(0)
entries = [e for e in d.get('entries', []) if e.get('source') == 'harness.session-diagnostics']
if not entries:
    print(0)
    raise SystemExit(0)
entries.sort(key=lambda e: e.get('ts') or '')
batch = entries[-1].get('batchId')
print(len([e for e in entries if e.get('batchId') == batch]))
"
}

spool_bytes() {
	if [ -f "$SPOOL/spool.ndjson" ]; then
		wc -c <"$SPOOL/spool.ndjson"
	else
		echo 0
	fi
}

inflight_slice() {
	if [ -f "$SPOOL/inflight.json" ]; then
		cat "$SPOOL/inflight.json"
	else
		echo ""
	fi
}

echo "=== the state before the outage ==="
BEFORE=$(trace_entries)
echo "  the entries of the trace before: $BEFORE"

echo ""
echo "=== the receiver is stopped ==="
"$DEPLOY/stop.sh" >/dev/null 2>&1
DOWN=$(curl -s -o /dev/null -w "%{http_code}" --max-time 5 "$URL/api/logs/health" 2>/dev/null || true)
check "the receiver does not answer any more" "000" "$DOWN"

echo ""
echo "=== a live session during the outage ==="
tmux kill-session -t "$SESSION" 2>/dev/null
sleep 1
tmux new-session -d -s "$SESSION" -x 220 -y 60 "/home/frappe/.local/bin/pi"
sleep 50
tmux capture-pane -p -t "$SESSION" > /tmp/diag-outage.txt
REFUSED=$(grep -c "is NOT delivered to the server" /tmp/diag-outage.txt)
check "the row names the failed delivery" "1" "$REFUSED"
WAITING=$(grep -c "wait in the queue for the acknowledgement" /tmp/diag-outage.txt)
check "the row names the queue" "1" "$WAITING"
BYTES=$(spool_bytes)
if [ "$BYTES" -gt 0 ]; then RESULT=yes; else RESULT=no; fi
check "the chain waits in the queue of the client" "yes" "$RESULT"
echo "  the queue of the client holds $BYTES bytes"

echo ""
echo "=== the receiver comes back ==="
"$DEPLOY/start.sh" >/dev/null 2>&1
UP=$(curl -s -o /dev/null -w "%{http_code}" --max-time 10 "$URL/api/logs/health" \
	-H "Authorization: Bearer $TOKEN" 2>/dev/null)
# curl prints the code and exits non zero when the receiver is down, so the
# value is normalised - never appended to.
[ -n "$UP" ] || UP=000
check "the receiver answers again" "200" "$UP"

echo ""
echo "=== the armed retry delivers the chain ==="
i=0
while [ "$i" -lt 45 ]; do
	BYTES=$(spool_bytes)
	SLICE=$(inflight_slice)
	[ "$BYTES" -eq 0 ] && [ -z "$SLICE" ] && break
	i=$((i + 1))
	sleep 2
done
check "the queue of the client is empty again" "0" "$BYTES"
check "the in-flight slice is cleared" "" "$SLICE"

AFTER=$(trace_entries)
GROWN=$((AFTER - BEFORE))
if [ "$GROWN" -ge 1 ]; then RESULT=yes; else RESULT=no; fi
check "the receiver holds the chain of the failed session" "yes" "$RESULT"
echo "  the entries of the trace: $BEFORE before, $AFTER after"
BATCH_ENTRIES=$(newest_batch_entries)
check "the delivered batch has exactly one entry in the view" "1" "$BATCH_ENTRIES"

FAILURES=$(curl -s --max-time 10 "$URL/api/logs/health" -H "Authorization: Bearer $TOKEN" \
	| python3 -c "import sys,json; print(json.load(sys.stdin).get('outbox',{}).get('failures', -1))" 2>/dev/null || echo -1)
check "the receiver reports no failure" "0" "$FAILURES"

tmux kill-session -t "$SESSION" 2>/dev/null

echo ""
echo "$checks checks ran, $passed passed, $failed failed"
[ "$failed" -eq 0 ] || exit 1
exit 0
