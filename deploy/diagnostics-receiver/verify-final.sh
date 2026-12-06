#!/bin/sh
# The final validation tier of the deployment of the receiver.
#
# It runs the acceptance of the deployed receiver AFTER a restart cycle of
# the deployment, so the receiver has to survive its own stop and start, and
# it proves that nothing in production moved.
#
# The value of the credential is never printed: it is read from its file.
set -u

DEPLOY=/home/frappe/.pi-harness-runtime/diagnostics-receiver
KEYS=/home/frappe/.pi-harness-runtime/keys
CHECKOUT=/home/frappe/pi-harness-runtime
REPAIRED_SHA=0c0f6a9db0f171971a02f23eb171e09c17df35c7eaaac47965a93c17566e383d

passed=0
failed=0

check() {
	# check <name> <expected> <actual>
	if [ "$2" = "$3" ]; then
		passed=$((passed + 1))
		echo "PASS  $1  ($3)"
	else
		failed=$((failed + 1))
		echo "FAIL  $1  (expected $2, got $3)"
	fi
}

echo "=== the restart cycle ==="
"$DEPLOY/stop.sh" >/dev/null 2>&1
sleep 1
CODE=$(curl -s -o /dev/null -w "%{http_code}" --max-time 5 http://127.0.0.1:18099/api/logs/health 2>/dev/null)
check "the port is closed after the stop" "000" "$CODE"
"$DEPLOY/start.sh" >/dev/null 2>&1
CODE=$(curl -s -o /dev/null -w "%{http_code}" --max-time 10 http://127.0.0.1:18099/api/logs/health 2>/dev/null)
check "the receiver answers again after the start" "401" "$CODE"

echo ""
echo "=== the acceptance after the restart ==="
cd "$DEPLOY"
ACCEPTANCE_OUT=$(/home/frappe/.bun/bin/bun run acceptance.ts 2>&1)
ACCEPTANCE=$?
echo "$ACCEPTANCE_OUT"
# The acceptance prints its own count ("x/y checks passed"); the summary of
# this script has to count what really ran.
ACCEPTANCE_COUNT=$(echo "$ACCEPTANCE_OUT" | sed -n "s#^[0-9]*/\([0-9]*\) checks passed#\1#p" | tail -1)
ACCEPTANCE_COUNT=${ACCEPTANCE_COUNT:-0}
check "the acceptance of the deployed receiver passes" "0" "$ACCEPTANCE"

echo ""
echo "=== the deployment is intact ==="
MODE=$(stat -c "%a" "$KEYS/log-ingest-token.txt")
check "the credential is mode 600" "600" "$MODE"
OWNER=$(stat -c "%U" "$KEYS/log-ingest-token.txt")
check "the credential is owned by frappe" "frappe" "$OWNER"
REBOOT=$(crontab -l 2>/dev/null | grep -c "diagnostics-receiver/start.sh")
check "the @reboot entry is installed" "1" "$REBOOT"
SHA=$(sha256sum "$DEPLOY/vendor/logging/dist/server/service.js" | cut -d" " -f1)
check "the deployed artifact is the repaired one" "$REPAIRED_SHA" "$SHA"
BOOT_SHA=$(sha256sum "$DEPLOY/receiver.ts" | cut -d" " -f1)
check "the deployed bootstrap is the one of the repository" "13b323ac6ed702363d3f63acca0d762c5b67a976d9377b35400565cca986d058" "$BOOT_SHA"
ACC_SHA=$(sha256sum "$DEPLOY/acceptance.ts" | cut -d" " -f1)
check "the deployed acceptance is the one of the repository" "9f3b6fe5c0c2a29de429da22448f0e6b5ec020d78e3c182c0925e75b27886da2" "$ACC_SHA"
PID=$(cat "$DEPLOY/receiver.pid" 2>/dev/null)
ALIVE=$(kill -0 "$PID" 2>/dev/null && echo yes || echo no)
check "the receiver process lives" "yes" "$ALIVE"

echo ""
echo "=== nothing in production moved ==="
HEAD_SHA=$(git -C "$CHECKOUT" log --oneline -1 | cut -d" " -f1 | cut -c1-8)
check "the production checkout is still 765eb269" "765eb269" "$HEAD_SHA"
DIRTY=$(git -C "$CHECKOUT" status --porcelain | wc -l)
check "the production checkout is clean" "0" "$DIRTY"
ACTIVE=$(systemctl is-active unified-webhook.service 2>/dev/null)
check "the production service is active" "active" "$ACTIVE"
PROD=$(curl -s -o /dev/null -w "%{http_code}" --max-time 5 http://127.0.0.1:8443/api/logs/health 2>/dev/null)
check "the production health route on 8443 is unchanged" "404" "$PROD"

echo ""
echo "$((passed + ACCEPTANCE_COUNT)) checks ran, $passed passed, $failed failed"
[ "$failed" -eq 0 ] || exit 1
exit 0
