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
LAUNCH_LOCKDIR=${LAUNCH_LOCKDIR:-$DEPLOY/.receiver.launch.lock}
LOGFILE=${LOGFILE:-$DEPLOY/receiver.log}
# The entry of the receiver, named by the command line of its process.
RECEIVER_ENTRY=${RECEIVER_ENTRY:-$DEPLOY/receiver.ts}
# The credential of the ingest. It is never printed.
TOKENFILE=${TOKENFILE:-$KEYS/log-ingest-token.txt}
# The bounds of the startup: every attempt has a deadline of its own and the
# whole startup has a deadline of its own.
REQUEST_TIMEOUT=${REQUEST_TIMEOUT:-3}
# The timeout of the probe that proves a port free. It is the timeout of the
# readiness probe, because both ask the same listener the same question.
PORT_PROBE_TIMEOUT=${PORT_PROBE_TIMEOUT:-$REQUEST_TIMEOUT}
START_TIMEOUT=${START_TIMEOUT:-60}
# The bound of the polite stop of the receiver.
STOP_TIMEOUT=${STOP_TIMEOUT:-15}
# The bound of the wait for the lock of the deployment: the attempts and the
# pause between them.
LOCK_ATTEMPTS=${LOCK_ATTEMPTS:-30}
LOCK_SLEEP=${LOCK_SLEEP:-1}

# The lock of the deployment, held by the process that owns it.
LOCKED=no

# The lock of the launch, held by the process that owns it.
LAUNCH_LOCKED=no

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

# Does the command line of a process RUN the entry of the receiver?
#
# The proof has two parts, and both are needed.
#
# The first part is the argument: the arguments are separated by the null
# bytes of the kernel, so a shell that merely MENTIONS the path (the command
# line of a harness, of a crontab line, of an editor) holds it inside one
# argument and not as the argument itself. A substring match cannot tell the
# two apart, and the difference decides whether a process is the receiver or
# only a process that talks about it.
#
# The second part is the executable: the process must RUN the entry, so its
# own executable must be the runtime of the deployment or the entry itself.
# Without that part the argument alone is not a proof: the wrapper of the
# launch (setsid, nohup), a shell that names the path and a process that only
# mentions it all hold the entry as one of their arguments, and a start that
# takes such a process for the receiver adopts a process that answers
# nothing.
process_runs_entry() {
	pid=${1:-}
	[ -n "$pid" ] || return 1
	tr '\000' '\n' <"/proc/$pid/cmdline" 2>/dev/null | awk -v entry="$RECEIVER_ENTRY" -v runtime="$BUN" '
		NR == 1 { first = $0 }
		$0 == entry { found = 1 }
		END {
			if (!found) exit 1
			if (first == entry || first == runtime) exit 0
			# The runtime is compared by its base name: the deployment
			# may name it plainly and the kernel may hold the whole
			# path.
			base = first
			sub(/.*\//, "", base)
			rbase = runtime
			sub(/.*\//, "", rbase)
			if (rbase != "" && base == rbase) exit 0
			exit 1
		}'
}

# The proof that a pid belongs to the receiver of THIS deployment.
#
# The process must be alive, belong to this user and run the entry of this
# deployment as one of its own arguments. The proof of the identity does not
# look at the state file: the state records which receiver this deployment
# started, and a receiver that answers the port is a receiver even when the
# state names another process.
pid_is_the_receiver_process() {
	pid=${1:-}
	case "$pid" in
		'' | *[!0-9]*) return 1 ;;
	esac
	[ "$pid" -gt 0 ] || return 1
	kill -0 "$pid" 2>/dev/null || return 1
	owner=$(process_owner "$pid")
	[ -n "$owner" ] || return 1
	[ "$owner" = "$(id -u)" ] || return 1
	process_runs_entry "$pid" || return 1
	return 0
}

# The proof that a pid is the receiver that THIS deployment recorded.
#
# The identity of the process is required and, when the state file holds the
# birth identity, it must match as well: a reused pid has a different one.
pid_is_the_receiver() {
	pid=${1:-}
	pid_is_the_receiver_process "$pid" || return 1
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
#
# The search of the process table is narrowed by the entry and decided by the
# identity: the first match of a plain search can be a process that only
# mentions the path, and such a process is never the receiver.
find_receiver_pid() {
	for pid in $(pgrep -f "$RECEIVER_ENTRY" 2>/dev/null || true); do
		if pid_is_the_receiver_process "$pid"; then
			echo "$pid"
			return 0
		fi
	done
	return 1
}

# The pid of the process that listens on the port, when the system can name
# it. The listener is the process that answered the health route.
port_owner_pid() {
	ss -ltnp 2>/dev/null | grep -E "[:.]${PORT}[[:space:]]" | head -1 |
		sed -n 's/.*pid=\([0-9]\+\).*/\1/p'
}

# The pid of the receiver that answers, when it can be proven.
#
# The owner of the port is the process that answers, so it is the first
# candidate. The identity of the deployment is required in every case: the
# port owner of a socket is not a proof of the identity of the process.
adopt_receiver() {
	pid=$(port_owner_pid || true)
	if [ -n "$pid" ] && pid_is_the_receiver_process "$pid"; then
		echo "$pid"
		return 0
	fi
	pid=$(find_receiver_pid || true)
	if [ -n "$pid" ] && pid_is_the_receiver_process "$pid"; then
		echo "$pid"
		return 0
	fi
	return 1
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
# The creation of a directory is atomic, so mkdir is the lock. The owner of the
# lock writes its pid into it, and the lock is taken over only when that owner
# is gone: a lock that is OLD is not a free lock, because the owner of a lock
# can hold it longer than any age (a startup waits for its own deadline). A
# takeover on the age alone lets a second start overtake a live first start,
# and the second start then launches a second receiver on a busy port.
#
# A lock without an owner (the residue of a crash between the mkdir and the
# write) is taken over when it is old, because nobody can prove that its owner
# lives.
LOCK_OWNER="$LOCKDIR/owner"

# The pid of the owner of the lock, or nothing.
lock_owner_pid() {
	pid=$(cat "$LOCK_OWNER" 2>/dev/null | tr -d '[:space:]' || true)
	case "$pid" in
		'' | *[!0-9]*) return 1 ;;
	esac
	[ "$pid" -gt 0 ] || return 1
	echo "$pid"
}

# Is the owner of the lock still alive?
lock_owner_is_alive() {
	pid=$(lock_owner_pid || true)
	[ -n "$pid" ] || return 1
	kill -0 "$pid" 2>/dev/null || return 1
	return 0
}

lock_acquire() {
	i=0
	while [ "$i" -lt "$LOCK_ATTEMPTS" ]; do
		if mkdir "$LOCKDIR" 2>/dev/null; then
			# The owner is written atomically: a reader can find the file
			# of the owner ABSENT or COMPLETE, never empty and never half
			# written. A pid that was read half way names a stranger, and a
			# stranger is taken for a dead owner.
			owner_tmp="$LOCK_OWNER.tmp.$$"
			printf '%s\n' "$$" >"$owner_tmp" 2>/dev/null || true
			mv -f "$owner_tmp" "$LOCK_OWNER" 2>/dev/null || true
			LOCKED=yes
			return 0
		fi
		# ONE reading of the owner decides. Two readings can disagree: the
		# owner writes its pid right after its mkdir, so a lock whose owner
		# file was empty a moment ago can hold a LIVE owner now. A lock
		# whose owner lives is never taken over, and a lock whose owner is
		# gone is the residue of a crash.
		owner=$(lock_owner_pid || true)
		if [ -n "$owner" ] && kill -0 "$owner" 2>/dev/null; then
			i=$((i + 1))
			sleep "$LOCK_SLEEP"
			continue
		fi
		now=$(date +%s)
		created=$(stat -c %Y "$LOCKDIR" 2>/dev/null || echo "$now")
		if [ -z "$owner" ] && [ "$((now - created))" -le 60 ]; then
			# A lock without an owner is only a residue when it is old:
			# a young one may still be written by its owner.
			i=$((i + 1))
			sleep "$LOCK_SLEEP"
			continue
		fi
		# The owner is gone: the lock is the residue of a crash.
		rm -rf "$LOCKDIR" 2>/dev/null || true
		continue
	done
	echo "another process holds the lock of the deployment: $LOCKDIR" >&2
	return 1
}

# The lock of the launch.
#
# The lock of the deployment serializes the starts of the deployment, but a
# receiver that is still binding its port is invisible to every answer of the
# other start: it has no pid file, it does not answer yet, the port looks
# free and the process table does not hold it yet. A second start that only
# looks at those answers launches a second receiver, and the second receiver
# fails with EADDRINUSE.
#
# The launch therefore takes a lock of its own, and it takes it BEFORE the
# launch. The lock of the launch is held until the receiver is proven, so the
# start that finds it waits for the receiver of its owner instead of starting
# a second one.
LAUNCH_LOCK_OWNER="$LAUNCH_LOCKDIR/owner"

# The pid of the owner of the lock of the launch, or nothing.
launch_lock_owner_pid() {
	pid=$(cat "$LAUNCH_LOCK_OWNER" 2>/dev/null | tr -d '[:space:]' || true)
	case "$pid" in
		'' | *[!0-9]*) return 1 ;;
	esac
	[ "$pid" -gt 0 ] || return 1
	echo "$pid"
}

# The claim of the lock of the launch.
#
# The creation of the directory of the lock is not enough to own it: a mkdir
# that succeeds on a directory that is already there hands the same lock to
# two starts at once, and the runner of the CI had exactly that mkdir. The
# file of the owner is therefore CREATED EXCLUSIVELY: the start that created
# it owns the lock, and the start that did not owns nothing. The pid is
# written with an atomic rename, so a reader finds the file ABSENT, EMPTY or
# COMPLETE - never half written.
launch_lock_claim() {
	if ( set -C; : >"$LAUNCH_LOCK_OWNER" ) 2>/dev/null; then
		owner_tmp="$LAUNCH_LOCK_OWNER.tmp.$$"
		printf '%s\n' "$$" >"$owner_tmp" 2>/dev/null || true
		mv -f "$owner_tmp" "$LAUNCH_LOCK_OWNER" 2>/dev/null || true
		return 0
	fi
	return 1
}

# The lock of the launch, taken before the launch.
#
# The creation of the directory is atomic, so mkdir is the lock. The owner is
# written atomically: a reader finds the file of the owner ABSENT or
# COMPLETE, never empty and never half written. A lock whose owner lives is
# never taken over, and a lock whose owner is gone is the residue of a crash.
launch_lock_acquire() {
	if mkdir "$LAUNCH_LOCKDIR" 2>/dev/null && launch_lock_claim; then
		LAUNCH_LOCKED=yes
		return 0
	fi
	owner=$(launch_lock_owner_pid || true)
	if [ -n "$owner" ] && kill -0 "$owner" 2>/dev/null; then
		# The owner of the lock of the launch is alive: it is launching a
		# receiver of this deployment right now.
		return 1
	fi
	now=$(date +%s)
	created=$(stat -c %Y "$LAUNCH_LOCKDIR" 2>/dev/null || echo "$now")
	if [ -z "$owner" ] && [ "$((now - created))" -le 60 ]; then
		# A lock without an owner is only a residue when it is old: a young
		# one may still be written by its owner.
		return 1
	fi
	# The owner is gone: the lock is the residue of a crash.
	rm -rf "$LAUNCH_LOCKDIR" 2>/dev/null || true
	if mkdir "$LAUNCH_LOCKDIR" 2>/dev/null && launch_lock_claim; then
		LAUNCH_LOCKED=yes
		return 0
	fi
	return 1
}

# The release of the lock of the launch.
launch_lock_release() {
	if [ "$LAUNCH_LOCKED" = yes ]; then
		rm -f "$LAUNCH_LOCK_OWNER" 2>/dev/null || true
		rmdir "$LAUNCH_LOCKDIR" 2>/dev/null || true
		LAUNCH_LOCKED=no
	fi
}

# The release of the lock of the deployment.
lock_release() {
	if [ "$LOCKED" = yes ]; then
		rm -f "$LOCK_OWNER" 2>/dev/null || true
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

# Is the port of the receiver busy?
#
# The answer of the health route is not the only evidence of a running
# receiver: a listener that answers late, answers something else or never
# answers is still a listener, and a second receiver must never be launched
# on a busy port. The kernel refuses a connection to a port that nobody
# listens on, and that refusal is the only proof that the port is free.
#
# The status of curl is the evidence: 7 is the refused connection, every
# other status belongs to a listener that answered or that did not answer in
# time. The safe answer is the busy one, because a port that cannot be
# proven free is never launched on.
port_busy() {
	status=0
	curl -s -o /dev/null --max-time "$PORT_PROBE_TIMEOUT" \
		"http://$HOST:$PORT/" >/dev/null 2>&1 || status=$?
	if [ "$status" -eq 7 ]; then
		return 1
	fi
	return 0
}
