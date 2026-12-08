#!/bin/sh
# Start the receiver of the centralized application logs on the target.
#
# It runs as the user frappe: the target has no root access for a service,
# so the receiver is a user-level process that the crontab brings back
# after a reboot.
#
# The script starts the receiver and then waits for a REAL answer: the health
# route of the receiver answers 401 without the credential, so the readiness
# sends the credential of the key file, requires the status 200 and the body
# of the receiver. Every attempt has a deadline of its own and the whole
# startup has a deadline of its own, so a listener that never answers can
# never hold the script.
#
# A pid file that names a process that is not the receiver is a residue: the
# kernel reuses the numbers. Such a file is removed, and the process it
# names is never signalled.
set -eu

DIR=$(cd "$(dirname "$0")" && pwd)
# shellcheck source=lib.sh
. "$DIR/lib.sh"

# The credential of the ingest. It is read, never printed.
TOKEN=""
if [ -f "$TOKENFILE" ]; then
	TOKEN=$(tr -d '\n' <"$TOKENFILE" 2>/dev/null || true)
fi
if [ -z "$TOKEN" ]; then
	echo "no ingest credential in $TOKENFILE - the receiver refuses every write" >&2
	exit 1
fi

lock_acquire
trap 'launch_lock_release; lock_release' EXIT INT TERM

# Adopt the receiver that answers, or fail visibly.
#
# The receiver that answers is the receiver of this deployment only when its
# process can be proven: a listener whose process cannot be proven is never
# adopted, and it is never signalled either.
adopt_the_running_receiver() {
	ADOPTED=$(adopt_receiver || true)
	if [ -z "$ADOPTED" ]; then
		echo "the receiver answers on $HOST:$PORT but its process could not be proven - no second receiver was started and no process was signalled" >&2
		lock_release
		exit 1
	fi
	write_pid "$ADOPTED"
	write_state "$ADOPTED"
	echo "the receiver already runs with the pid $ADOPTED"
	lock_release
	exit 0
}

# A pid that is not proven to be the receiver is not the receiver.
if [ -f "$PIDFILE" ]; then
	PID=$(receiver_pid || true)
	if [ -n "$PID" ] && pid_is_the_receiver "$PID"; then
		echo "the receiver already runs with the pid $PID"
		lock_release
		exit 0
	fi
	rm -f "$PIDFILE"
	clear_state
fi

# A receiver that ANSWERS is running, even when its pid cannot be read from
# the pid file. A second start never launches a second receiver on a busy
# port, and it never signals a process that it cannot prove: the port owner
# of a socket is not a proof of the identity of the process.
#
# The readiness above is the same question that the startup asks later: a
# listener that answers something else (a 404, a 401) is not the receiver of
# this deployment, so the launch continues and fails visibly.
if readiness; then
	adopt_the_running_receiver
fi

# The port is BUSY: a listener holds it. The readiness above did not prove
# that the port is free, only that the listener did not answer in time (or
# answered something else), and a second receiver must never be launched on
# a busy port: it would fail with EADDRINUSE, and the failure of the start
# would stop the receiver that was already running.
#
# The start waits inside its own deadline for the listener to prove itself as
# the receiver, and it fails visibly when it never does. The receiver that
# answers in the meantime is adopted, never replaced.
if port_busy; then
	deadline=$(( $(date +%s) + START_TIMEOUT ))
	while [ "$(date +%s)" -lt "$deadline" ]; do
		if readiness; then
			adopt_the_running_receiver
		fi
		sleep 1
	done
	echo "the receiver did not answer on $HOST:$PORT within ${START_TIMEOUT}s and the port is busy - no second receiver was started and no process was signalled" >&2
	lock_release
	exit 1
fi

# A receiver of THIS deployment can run BEFORE it takes the port: the start
# that launched it needs a moment to bind it, and the port looks free in that
# window. A start that only looks at the port launches a second receiver, and
# the second receiver fails with EADDRINUSE.
#
# The process table is therefore asked before every launch: a process of this
# user whose command line holds the entry of the deployment is the receiver of
# this deployment. The start waits inside its own deadline for it to answer,
# and it never launches a second receiver and never signals a process it
# cannot prove.
RUNNING=$(find_receiver_pid || true)
if [ -n "$RUNNING" ]; then
	deadline=$(( $(date +%s) + START_TIMEOUT ))
	while [ "$(date +%s)" -lt "$deadline" ]; do
		if readiness; then
			adopt_the_running_receiver
		fi
		sleep 1
	done
	echo "a receiver of this deployment runs with the pid $RUNNING but it did not answer on $HOST:$PORT within ${START_TIMEOUT}s - no second receiver was started and no process was signalled" >&2
	lock_release
	exit 1
fi

cd "$DEPLOY"

# The lock of the launch is taken BEFORE the launch.
#
# A receiver that is still binding its port is invisible to every check
# above: it has no pid file, it does not answer yet, the port looks free and
# the process table does not hold it yet. A second start that only looks at
# those answers launches a second receiver, and the second receiver fails
# with EADDRINUSE.
#
# The lock of the launch closes that window: a start that finds it held by a
# living owner waits for the receiver of that owner instead of launching a
# second one. The lock is held until the receiver is proven.
if ! launch_lock_acquire; then
	deadline=$(( $(date +%s) + START_TIMEOUT ))
	while [ "$(date +%s)" -lt "$deadline" ]; do
		if readiness; then
			adopt_the_running_receiver
		fi
		sleep 1
	done
	echo "another start of this deployment is launching a receiver - no second receiver was started and no process was signalled" >&2
	lock_release
	exit 1
fi

# The lock of the launch is held, but the answer of the checks above is old:
# they ran BEFORE the lock was taken, and a start that finished its own launch
# in the meantime has already released that lock while its receiver is
# holding the port. A start that launches on that old answer starts a second
# receiver on a busy port, and the second receiver fails with EADDRINUSE.
#
# So the receiver and the port are asked again, INSIDE the lock, right before
# the launch: a receiver that answers now is the receiver of the other start,
# and a busy port never gets a launch.
if readiness; then
	adopt_the_running_receiver
fi
if port_busy; then
	deadline=$(( $(date +%s) + START_TIMEOUT ))
	while [ "$(date +%s)" -lt "$deadline" ]; do
		if readiness; then
			adopt_the_running_receiver
		fi
		sleep 1
	done
	echo "the port of $HOST:$PORT is busy and no receiver of this deployment answers on it - no second receiver was started and no process was signalled" >&2
	launch_lock_release
	lock_release
	exit 1
fi

PORT="$PORT" HOST="$HOST" LOG_INGEST_TENANT="$LOG_INGEST_TENANT" \
	setsid nohup "$BUN" run "$RECEIVER_ENTRY" >>"$LOGFILE" 2>&1 &
LAUNCHED=$!

# The receiver has to be listening before the caller believes it is up.
deadline=$(( $(date +%s) + START_TIMEOUT ))
while [ "$(date +%s)" -lt "$deadline" ]; do
	if readiness; then
		# The answer is the proof of the service. The pid of the launch is
		# not the pid of the receiver: setsid forks when it is a process
		# group leader, so the launched pid can be an intermediate that is
		# already gone. The pid of the receiver is therefore resolved from
		# the process itself, and it is the receiver of THIS deployment.
		PID=""
		if pid_is_the_receiver_process "$LAUNCHED"; then
			PID=$LAUNCHED
		else
			PID=$(adopt_receiver || true)
		fi
		if [ -z "$PID" ] || ! pid_is_the_receiver_process "$PID"; then
			echo "the receiver answered on $HOST:$PORT but its process could not be proven" >&2
			break
		fi
		write_pid "$PID"
		write_state "$PID"
		echo "the receiver listens on $HOST:$PORT with the pid $PID"
		launch_lock_release
		lock_release
		exit 0
	fi
	sleep 1
done

# The startup failed. The receiver that this start launched is stopped, but
# only when its process is proven: the busy check above proved that the port
# was free before the launch, so a receiver of this deployment that runs now
# is the one of this start. An unproven process is never signalled.
STOPPED=""
if pid_is_the_receiver_process "$LAUNCHED"; then
	STOPPED=$LAUNCHED
else
	STOPPED=$(find_receiver_pid || true)
fi
if [ -n "$STOPPED" ] && pid_is_the_receiver_process "$STOPPED"; then
	kill "$STOPPED" 2>/dev/null || true
fi
rm -f "$PIDFILE"
clear_state
echo "the receiver did not answer on $HOST:$PORT within ${START_TIMEOUT}s - the log holds the reason" >&2
tail -5 "$LOGFILE" 2>/dev/null || true
launch_lock_release
lock_release
exit 1
