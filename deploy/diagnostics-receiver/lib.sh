#!/bin/sh
# The shared parts of the start and the stop of the receiver of the target.
#
# The receiver is a process of the user frappe, so the deployment manages it
# through its own pid. A pid alone is not a proof: the kernel reuses the
# numbers, so the pid of the receiver is proven against the identity of the
# process before anything is signalled.
#
# Every path and every bound can be overridden from the environment, so the
# scripts can be exercised against a temporary home without touching the
# machine.

# The deployment of the receiver and the keys of the machine.
DEPLOY=${DEPLOY:-${HOME:-/home/frappe}/.pi-harness-runtime/diagnostics-receiver}
KEYS=${KEYS:-${HOME:-/home/frappe}/.pi-harness-runtime/keys}
# The listener of the receiver and the tenant of the deployment.
HOST=${HOST:-127.0.0.1}
PORT=${PORT:-18099}
LOG_INGEST_TENANT=${LOG_INGEST_TENANT:-frappe-target}
# The bun of the user.
BUN=${BUN:-/home/frappe/.bun/bin/bun}
# The files of the deployment.
PIDFILE=${PIDFILE:-$DEPLOY/receiver.pid}
STATEFILE=${STATEFILE:-$DEPLOY/receiver.state}
LOCKDIR=${LOCKDIR:-$DEPLOY/.receiver.lock}
LOGFILE=${LOGFILE:-$DEPLOY/receiver.log}
# The entry of the receiver, named by the command line of its process.
RECEIVER_ENTRY=${RECEIVER_ENTRY:-$DEPLOY/receiver.ts}
# The credential of the ingest. It is never printed.
TOKENFILE=${TOKENFILE:-$KEYS/log-ingest-token.txt}
# The bounds of the startup: every attempt has a deadline of its own and the
# whole startup has a deadline of its own.
REQUEST_TIMEOUT=${REQUEST_TIMEOUT:-3}
START_TIMEOUT=${START_TIMEOUT:-60}
# The bound of the polite stop of the receiver.
STOP_TIMEOUT=${STOP_TIMEOUT:-15}

# The lock of the deployment, held by the process that owns it.
LOCKED=no

# The pid of the receiver from the pid file, or nothing.
#
# A pid that is not a positive number is refused: kill reads a group when it
# reads a zero and a negative number, and a malformed value is a residue.
receiver_pid() {
	pid=$(cat "$PIDFILE" 2>/dev/null | tr -d '[:space:]' || true)
	case "$pid" in
		'' | *[!0-9]*) return 1 ;;
	esac
	[ "$pid" -gt 0 ] || return 1
	echo "$pid"
}

# The birth identity of a process: the field 22 of /proc/<pid>/stat.
#
# The command of the process can hold spaces and parentheses, so the fields
# are counted behind the last ')'.
process_start_time() {
	stat=$(cat "/proc/$1/stat" 2>/dev/null) || return 1
	rest=${stat##*') '}
	# The rest starts at the field 3 (the state), so the start time, the
	# field 22, is the twentieth field of the rest.
	set -- $rest
	[ "$#" -ge 20 ] || return 1
	echo "${20}"
}

# The command line of a process, with the separators of the kernel replaced.
process_cmdline() {
	tr '\000' ' ' <"/proc/$1/cmdline" 2>/dev/null || true
}

# The owner of a process.
process_owner() {
	stat -c %u "/proc/$1" 2>/dev/null || true
}

# The proof that a pid belongs to the receiver of THIS deployment.
#
# The process must be alive, belong to this user and name the receiver of
# this deployment in its command line. When the state file holds the birth
# identity, it must match as well: a reused pid has a different one.
pid_is_the_receiver() {
	pid=${1:-}
	case "$pid" in
		'' | *[!0-9]*) return 1 ;;
	esac
	[ "$pid" -gt 0 ] || return 1
	kill -0 "$pid" 2>/dev/null || return 1
	owner=$(process_owner "$pid")
	[ -n "$owner" ] || return 1
	[ "$owner" = "$(id -u)" ] || return 1
	cmdline=$(process_cmdline "$pid")
	case "$cmdline" in
		*"$RECEIVER_ENTRY"*) ;;
		*) return 1 ;;
	esac
	if [ -f "$STATEFILE" ]; then
		recorded_pid=$(awk 'NR==1 {print $1}' "$STATEFILE" 2>/dev/null)
		recorded_start=$(awk 'NR==1 {print $2}' "$STATEFILE" 2>/dev/null)
		if [ -n "$recorded_pid" ] && [ "$recorded_pid" != "$pid" ]; then
			return 1
		fi
		if [ -n "$recorded_start" ] && [ "$recorded_start" != unknown ]; then
			actual=$(process_start_time "$pid")
			[ -n "$actual" ] || return 1
			[ "$actual" = "$recorded_start" ] || return 1
		fi
	fi
	return 0
}

# The pid of the running receiver, found by its entry, or nothing.
find_receiver_pid() {
	pgrep -f "$RECEIVER_ENTRY" 2>/dev/null | head -1 || true
}

# The state of the receiver: the pid and the birth identity of the process,
# written atomically so that a crash never leaves a half written state.
write_state() {
	pid=${1:-}
	start=$(process_start_time "$pid" 2>/dev/null || echo unknown)
	[ -n "$start" ] || start=unknown
	tmp="$STATEFILE.tmp.$$"
	printf '%s %s\n' "$pid" "$start" >"$tmp"
	mv -f "$tmp" "$STATEFILE"
}

# The removal of the state of the receiver.
clear_state() {
	rm -f "$STATEFILE" "$STATEFILE.tmp.$$" 2>/dev/null || true
}

# The pid file, written atomically. The file holds the pid alone, so every
# other script of the deployment keeps reading it.
write_pid() {
	tmp="$PIDFILE.tmp.$$"
	printf '%s\n' "$1" >"$tmp"
	mv -f "$tmp" "$PIDFILE"
}

# The lock of the deployment.
#
# The creation of a directory is atomic, so mkdir is the lock. A lock that is
# older than a minute is the residue of a process that died and is taken
# over.
lock_acquire() {
	i=0
	while [ "$i" -lt 15 ]; do
		if mkdir "$LOCKDIR" 2>/dev/null; then
			LOCKED=yes
			return 0
		fi
		now=$(date +%s)
		created=$(stat -c %Y "$LOCKDIR" 2>/dev/null || echo "$now")
		if [ "$((now - created))" -gt 60 ]; then
			rmdir "$LOCKDIR" 2>/dev/null || true
			continue
		fi
		i=$((i + 1))
		sleep 1
	done
	echo "another process holds the lock of the deployment: $LOCKDIR" >&2
	return 1
}

# The release of the lock of the deployment.
lock_release() {
	if [ "$LOCKED" = yes ]; then
		rmdir "$LOCKDIR" 2>/dev/null || true
		LOCKED=no
	fi
}

# The readiness of the receiver: a real answer of the health route.
#
# The route answers 503 without a credential, 401 without the right one and
# 200 with the body of the receiver. The request has a deadline of its own,
# so a listener that never answers cannot hold the startup.
readiness() {
	[ -n "${TOKEN:-}" ] || return 1
	answer=$(curl -s --max-time "$REQUEST_TIMEOUT" -w '\n%{http_code}' \
		-H "Authorization: Bearer $TOKEN" \
		"http://$HOST:$PORT/api/logs/health" 2>/dev/null) || return 1
	status=$(printf '%s\n' "$answer" | tail -1)
	body=$(printf '%s\n' "$answer" | sed '$d')
	[ "$status" = 200 ] || return 1
	case "$body" in
		*'"configured":true'*) return 0 ;;
	esac
	return 1
}
