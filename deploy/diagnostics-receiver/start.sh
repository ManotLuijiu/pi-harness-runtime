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
trap 'lock_release' EXIT INT TERM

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

cd "$DEPLOY"
PORT="$PORT" HOST="$HOST" LOG_INGEST_TENANT="$LOG_INGEST_TENANT" \
	setsid nohup "$BUN" run "$RECEIVER_ENTRY" >>"$LOGFILE" 2>&1 &
PID=$!
write_pid "$PID"
write_state "$PID"

# The receiver has to be listening before the caller believes it is up.
deadline=$(( $(date +%s) + START_TIMEOUT ))
while [ "$(date +%s)" -lt "$deadline" ]; do
	if readiness; then
		# The answer is the proof of the service; the pid of the file has
		# to be the pid of the process that answered.
		if ! pid_is_the_receiver "$PID"; then
			PID=$(find_receiver_pid)
		fi
		if [ -z "$PID" ] || ! pid_is_the_receiver "$PID"; then
			echo "the receiver answered on $HOST:$PORT but its process could not be proven" >&2
			break
		fi
		write_pid "$PID"
		write_state "$PID"
		echo "the receiver listens on $HOST:$PORT with the pid $PID"
		lock_release
		exit 0
	fi
	sleep 1
done

# The startup failed: only the process that this script started and that is
# proven to be ours is stopped.
if pid_is_the_receiver "$PID"; then
	kill "$PID" 2>/dev/null || true
fi
rm -f "$PIDFILE"
clear_state
echo "the receiver did not answer on $HOST:$PORT within ${START_TIMEOUT}s - the log holds the reason" >&2
tail -5 "$LOGFILE" 2>/dev/null || true
lock_release
exit 1
