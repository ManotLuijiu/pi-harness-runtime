#!/bin/sh
# The acceptance of the lost acknowledgement on the target.
#
# A proxy forwards the trace to the receiver and drops the first answer, so
# the client cannot know whether the receiver took the batch. The armed retry
# posts the same batch again. The receiver has to keep ONE batch in its
# outbox and ONE entry in its view.
#
# The configuration of the target is restored before the script ends.
set -u

HOME_DIR=${HOME:-/home/frappe}
DEPLOY="$HOME_DIR/.pi-harness-runtime/diagnostics-receiver"
KEYS="$HOME_DIR/.pi-harness-runtime/keys"
SETTINGS="$HOME_DIR/.pi/agent/settings.json"
SPOOL="$HOME_DIR/.pi-harness-runtime/logs/sessions-spool"
SESSION=diag-lost-ack
URL=http://127.0.0.1:18099
PROXY_URL=http://127.0.0.1:18098
STATS=/tmp/drop-ack-proxy.stats
BUN=/home/frappe/.bun/bin/bun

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

restore() {
	# The configuration of the target is restored in every case.
	python3 - "$SETTINGS" <<'PY' 2>/dev/null
import json, sys
p = sys.argv[1]
d = json.load(open(p))
d["env"]["PI_SESSION_DIAGNOSTICS_URL"] = "http://127.0.0.1:18099/api/logs"
json.dump(d, open(p, "w"), indent=2)
PY
	if [ -f "$DEPLOY/proxy.pid" ]; then
		kill "$(cat "$DEPLOY/proxy.pid")" 2>/dev/null
		rm -f "$DEPLOY/proxy.pid"
	fi
	tmux kill-session -t "$SESSION" 2>/dev/null
}
trap restore EXIT INT TERM

query() {
	curl -s --max-time 10 -X POST "$URL/api/logs/query" \
		-H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
		-d '{"limit": 500}' 2>/dev/null
}

trace_entries() {
	query | python3 -c "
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
	query | python3 -c "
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

pending_batches() {
	curl -s --max-time 10 "$URL/api/logs/health" -H "Authorization: Bearer $TOKEN" \
		| python3 -c "import sys,json; print(json.load(sys.stdin).get('outbox',{}).get('pending', -1))" \
		2>/dev/null || echo -1
}

echo "=== the state before ==="
BEFORE_ENTRIES=$(trace_entries)
BEFORE_PENDING=$(pending_batches)
echo "  the entries of the trace: $BEFORE_ENTRIES, the pending batches: $BEFORE_PENDING"

echo ""
echo "=== the proxy that loses the acknowledgement ==="
rm -f "$STATS"
setsid nohup "$BUN" run "$DEPLOY/drop-ack-proxy.ts" >>"$DEPLOY/proxy.log" 2>&1 &
echo $! >"$DEPLOY/proxy.pid"
i=0
while [ "$i" -lt 20 ]; do
	if curl -s -o /dev/null --max-time 2 "$PROXY_URL/api/logs/health" \
		-H "Authorization: Bearer $TOKEN" 2>/dev/null; then break; fi
	i=$((i + 1))
	sleep 1
done
PROXY_UP=$(curl -s -o /dev/null -w "%{http_code}" --max-time 5 "$PROXY_URL/api/logs/health" \
	-H "Authorization: Bearer $TOKEN" 2>/dev/null || true)
check "the proxy answers" "200" "$PROXY_UP"

echo ""
echo "=== the client points at the proxy ==="
python3 - "$SETTINGS" <<'PY'
import json, sys
p = sys.argv[1]
d = json.load(open(p))
d["env"]["PI_SESSION_DIAGNOSTICS_URL"] = "http://127.0.0.1:18098/api/logs"
json.dump(d, open(p, "w"), indent=2)
print("  the endpoint of the trace points at the proxy")
PY

echo ""
echo "=== a live session whose first answer is lost ==="
tmux kill-session -t "$SESSION" 2>/dev/null
sleep 1
tmux new-session -d -s "$SESSION" -x 220 -y 60 "/home/frappe/.local/bin/pi"
sleep 50
tmux capture-pane -p -t "$SESSION" > /tmp/diag-lost-ack.txt
REFUSED=$(grep -c "is delivered to the server" /tmp/diag-lost-ack.txt)
check "the row names the delivery of the retried batch" "1" "$REFUSED"

echo ""
echo "=== the armed retry posts the same batch again ==="
i=0
while [ "$i" -lt 45 ]; do
	if [ -f "$SPOOL/spool.ndjson" ]; then
		BYTES=$(wc -c <"$SPOOL/spool.ndjson")
	else
		BYTES=0
	fi
	if [ -f "$SPOOL/inflight.json" ]; then
		SLICE=$(cat "$SPOOL/inflight.json")
	else
		SLICE=""
	fi
	[ "$BYTES" -eq 0 ] && [ -z "$SLICE" ] && break
	i=$((i + 1))
	sleep 2
done
check "the queue of the client is empty again" "0" "$BYTES"
check "the in-flight slice is cleared" "" "$SLICE"

DROPPED=$(cat "$STATS" 2>/dev/null | sed -n 's/dropped=//p')
check "the proxy lost exactly one acknowledgement" "1" "${DROPPED:-0}"

echo ""
echo "=== the views of the receiver ==="
# The batch that the proxy answered without an answer is the newest one of
# the outbox. It has to be stored ONCE, although the client posted it
# twice, and the view holds one entry per record of that batch.
FACTS=$(python3 - <<'PY'
import glob, json, os

pending = [
    path
    for path in glob.glob(os.path.expanduser("~/.pi-harness-runtime/logs/outbox/pending/*.json"))
    if not path.endswith(".meta.json")
]
pending.sort(key=lambda path: os.path.getmtime(path), reverse=True)
if not pending:
    print("none")
    print(0)
    print(0)
    raise SystemExit(0)

newest = pending[0]
batch = os.path.basename(newest)[:-5].split("--")[1]
stored = [path for path in pending if os.path.basename(path)[:-5].split("--")[1] == batch]
records = -1
data = json.load(open(newest))
body = data.get("batch") or data
records = len(body.get("records") or [])
print(batch)
print(len(stored))
print(records)
PY
)
BATCH=$(echo "$FACTS" | sed -n 1p)
FILES=$(echo "$FACTS" | sed -n 2p)
RECORDS=$(echo "$FACTS" | sed -n 3p)
check "the receiver stored the retried batch once" "1" "$FILES"
ENTRIES=$(query | python3 -c "
import sys, json
try:
    d = json.load(sys.stdin)
except Exception:
    print(0)
    raise SystemExit(0)
print(len([e for e in d.get('entries', []) if e.get('batchId') == '$BATCH']))
")
check "the view holds one entry per record of the batch" "$RECORDS" "$ENTRIES"
echo "  the batch $BATCH holds $RECORDS record(s), $FILES file(s) in the outbox and $ENTRIES entries in the view"

AFTER_PENDING=$(pending_batches)
STORED=$((AFTER_PENDING - BEFORE_PENDING))
if [ "$STORED" -ge 1 ]; then RESULT=yes; else RESULT=no; fi
check "the receiver stored the batch of the retried slice" "yes" "$RESULT"
echo "  the pending batches: $BEFORE_PENDING before, $AFTER_PENDING after"

FAILURES=$(curl -s --max-time 10 "$URL/api/logs/health" -H "Authorization: Bearer $TOKEN" \
	| python3 -c "import sys,json; print(json.load(sys.stdin).get('outbox',{}).get('failures', -1))" 2>/dev/null || echo -1)
check "the receiver reports no failure" "0" "$FAILURES"

echo ""
echo "$checks checks ran, $passed passed, $failed failed"
[ "$failed" -eq 0 ] || exit 1
exit 0
