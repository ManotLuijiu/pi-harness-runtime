#!/bin/sh
# The acceptance of the durability of the receiver after a reboot.
#
# The @reboot entry of the crontab is the promise that the receiver comes back
# after a boot. This acceptance proves the part of that promise that can be
# proved WITHOUT a reboot:
#
#   - the entry of the crontab names the start script of the deployment,
#   - the command of the entry works in the environment of a cron job (a
#     minimal PATH, no terminal, the home as the working directory),
#   - the pid file holds the pid of the RUNNING receiver, so the receiver can
#     be stopped again,
#   - a second invocation does not start a second receiver.
#
# What stays unproven: that the cron daemon of the target runs the entry at
# the boot. Only a real reboot can show that, and the reboot is the decision
# of the owner.
#
# The redirection of the entry is not replayed: the output of the simulation
# goes to its own file, so the boot log stays empty and its emptiness remains
# the honest proof that no boot has happened since the entry was installed.
#
# Nothing here touches the production service or the production port.
set -u

HOME_DIR=${HOME:-/home/frappe}
DEPLOY="$HOME_DIR/.pi-harness-runtime/diagnostics-receiver"
KEYS="$HOME_DIR/.pi-harness-runtime/keys"
URL=http://127.0.0.1:18099
SIMLOG=$(mktemp)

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

health() {
	# curl prints the code and exits non zero when the receiver is down, so
	# the value is captured and normalised - never appended to.
	code=$(curl -s -o /dev/null -w "%{http_code}" --max-time 5 \
		-H "Authorization: Bearer $TOKEN" "$URL/api/logs/health" 2>/dev/null)
	[ -n "$code" ] || code=000
	echo "$code"
}

receiver_processes() {
	pgrep -f "bun run $DEPLOY/receiver.ts" 2>/dev/null | wc -l | tr -d ' '
}

receiver_pid() {
	cat "$DEPLOY/receiver.pid" 2>/dev/null || echo none
}

bind_errors() {
	# grep -c prints 0 and exits non zero when there is no match.
	n=$(grep -c "address already in use\|EADDRINUSE" "$DEPLOY/receiver.log" 2>/dev/null)
	[ -n "$n" ] || n=0
	echo "$n"
}

restore() {
	# The receiver must be running when this acceptance ends, whatever
	# happened in between: the deployment is a service of the target.
	if ! kill -0 "$(receiver_pid)" 2>/dev/null; then
		sh "$DEPLOY/start.sh" >/dev/null 2>&1 || true
	fi
	rm -f "$SIMLOG"
}
trap restore EXIT INT TERM

echo "=== the entry of the crontab ==="
ENTRY=$(crontab -l 2>/dev/null | grep '^@reboot' | grep -F "$DEPLOY/start.sh" | head -1)
if [ -z "$ENTRY" ]; then
	echo "  the crontab holds no @reboot entry for the receiver"
	check "the crontab names the start script of the deployment" "yes" "no"
	echo "0 checks ran, 0 passed, 1 failed"
	exit 1
fi
echo "  the entry names the start script: yes"
check "the crontab names the start script of the deployment" "yes" "yes"

# The command of the entry without its redirection: the redirection only
# decides where cron puts the output, and the simulation writes to its own
# file so that the boot log keeps its honest emptiness.
COMMAND=$(printf '%s\n' "$ENTRY" | sed -e 's/^@reboot[[:space:]]*//' -e 's/[[:space:]]*>>.*$//')
echo "  the command of the entry: $COMMAND"

run_like_cron() {
	# The environment of a cron job: the minimal PATH, no terminal, the home
	# as the working directory.
	(
		cd "$HOME_DIR" || exit 1
		env -i HOME="$HOME_DIR" PATH=/usr/bin:/bin LOGNAME="${USER:-frappe}" \
			USER="${USER:-frappe}" SHELL=/bin/sh /bin/sh -c "$COMMAND"
	) >"$SIMLOG" 2>&1
}

echo "=== the receiver before the simulated boot ==="
sh "$DEPLOY/stop.sh" >/dev/null 2>&1 || true
check "the receiver is stopped before the simulated boot" "000" "$(health)"
BIND_BEFORE=$(bind_errors)

echo "=== the command of the entry in the environment of a cron job ==="
run_like_cron
check "the command of the entry exits with 0" "0" "$?"
FIRST_PID=$(receiver_pid)
check "the pid file holds a pid" "yes" "$([ "$FIRST_PID" != none ] && echo yes || echo no)"
check "the pid of the pid file runs" "yes" \
	"$(kill -0 "$FIRST_PID" 2>/dev/null && echo yes || echo no)"
check "exactly one receiver runs" "1" "$(receiver_processes)"
check "the health route answers with the credential" "200" "$(health)"

echo "=== the command of the entry a second time (the double start) ==="
run_like_cron
check "the second invocation exits with 0" "0" "$?"
check "the second invocation keeps the same pid" "$FIRST_PID" "$(receiver_pid)"
check "the second invocation starts no second receiver" "1" "$(receiver_processes)"
check "the health route still answers" "200" "$(health)"
check "the receiver log holds no bind error" "$BIND_BEFORE" "$(bind_errors)"

echo "=== the boot log ==="
if [ -f "$DEPLOY/boot.log" ]; then
	check "the boot log is still absent (no real boot)" "absent" "present"
else
	check "the boot log is still absent (no real boot)" "absent" "absent"
fi

echo "=== the receiver at the end ==="
check "the receiver runs at the end of the acceptance" "1" "$(receiver_processes)"
check "the health route answers at the end of the acceptance" "200" "$(health)"

echo "$checks checks ran, $passed passed, $failed failed"
[ "$failed" -eq 0 ] || exit 1
