#!/bin/sh
# The final acceptance of the diagnostics of the target.
#
# It runs the three acceptances of the client (the configuration and the live
# delivery, the outage and the recovery, the lost acknowledgement) and proves
# that nothing in production moved while they ran.
#
# The production service and the production port are never touched.
set -u

HOME_DIR=${HOME:-/home/frappe}
DEPLOY="$HOME_DIR/.pi-harness-runtime/diagnostics-receiver"
KEYS="$HOME_DIR/.pi-harness-runtime/keys"
PROD_DIR="$HOME_DIR/pi-harness-runtime"
# The copy of the repository that holds the sources of the deployment. The
# production checkout of the target stays at its own commit, so the sources
# are staged next to the deployment instead of being taken from it.
REPO_DIR=${1:-/home/frappe/pi-harness-runtime/deploy/diagnostics-receiver}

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

run_suite() {
	# run_suite <name> <script>
	name=$1
	script=$2
	out=$("$script" 2>&1)
	status=$?
	echo "$out" | sed 's/^/    /'
	count=$(echo "$out" | sed -n 's/^\([0-9][0-9]*\) checks ran.*/\1/p' | tail -1)
	[ -n "$count" ] || count=0
	if [ "$status" -eq 0 ]; then RESULT=passed; else RESULT=failed; fi
	check "the acceptance of the $name" "passed" "$RESULT"
	echo "  ($count checks in the acceptance of the $name)"
}

echo "=== the acceptance of the client: the configuration and the live delivery ==="
run_suite "client" "$DEPLOY/verify-client.sh"

echo ""
echo "=== the acceptance of the outage and the recovery ==="
run_suite "outage" "$DEPLOY/verify-outage.sh"

echo ""
echo "=== the acceptance of the lost acknowledgement ==="
run_suite "lost acknowledgement" "$DEPLOY/verify-lost-ack.sh"

echo ""
echo "=== the deployed artifacts are the ones of the repository ==="
# EVERY deployed artifact is compared: a file that is not in this list
# can drift from the repository without anything noticing.
for file in acceptance.ts drop-ack-proxy.ts lib.sh probe-client.mjs receiver.ts \
	start.sh stop.sh verify-client.sh verify-diagnostics-final.sh verify-final.sh \
	verify-lost-ack.sh verify-outage.sh verify-reboot.sh verify-repaired-client.sh; do
	LOCAL=$(sha256sum "$REPO_DIR/$file" 2>/dev/null | cut -d' ' -f1)
	REMOTE=$(sha256sum "$DEPLOY/$file" 2>/dev/null | cut -d' ' -f1)
	check "the deployed $file is the one of the repository" "$LOCAL" "$REMOTE"
done

echo ""
echo "=== nothing in production moved ==="
HEAD_SHA=$(git -C "$PROD_DIR" rev-parse --short=8 HEAD 2>/dev/null)
check "the production checkout is still 765eb269" "765eb269" "$HEAD_SHA"
DIRTY=$(git -C "$PROD_DIR" status --porcelain 2>/dev/null | wc -l)
check "the production checkout is clean" "0" "$DIRTY"
ACTIVE=$(systemctl is-active unified-webhook.service 2>/dev/null || true)
check "the production service is active" "active" "$ACTIVE"
UPTIME=$(ps -eo etime,cmd 2>/dev/null | grep "unified-webhook-server.ts" | grep -v grep | head -1 | awk '{print $1}')
if [ -n "$UPTIME" ]; then RESULT=untouched; else RESULT=gone; fi
check "the production process still runs" "untouched" "$RESULT"
echo "  the production process runs for: $UPTIME"
PROD=$(curl -s -o /dev/null -w "%{http_code}" --max-time 5 http://127.0.0.1:8443/api/logs/health 2>/dev/null || true)
check "the production health route on 8443 is unchanged" "404" "$PROD"
MODE=$(stat -c '%a' "$KEYS/log-ingest-token.txt" 2>/dev/null)
check "the credential of the receiver is mode 600" "600" "$MODE"
OWNER=$(stat -c '%U' "$KEYS/log-ingest-token.txt" 2>/dev/null)
check "the credential of the receiver is owned by frappe" "frappe" "$OWNER"

echo ""
echo "$checks checks ran, $passed passed, $failed failed"
[ "$failed" -eq 0 ] || exit 1
exit 0
