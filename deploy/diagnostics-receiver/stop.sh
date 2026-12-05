#!/bin/sh
# Stop the receiver of the centralized application logs on the target.
#
# The receiver is a user-level process of the user frappe, so it is stopped
# with its own pid: no root and no signal to anything that the receiver
# does not own.
set -eu

DEPLOY=/home/frappe/.pi-harness-runtime/diagnostics-receiver
PIDFILE="$DEPLOY/receiver.pid"

if [ ! -f "$PIDFILE" ]; then
	echo "the receiver does not run"
	exit 0
fi

PID=$(cat "$PIDFILE")
if ! kill -0 "$PID" 2>/dev/null; then
	rm -f "$PIDFILE"
	echo "the receiver with the pid $PID does not run any more"
	exit 0
fi

kill "$PID"
i=0
while [ "$i" -lt 15 ]; do
	if ! kill -0 "$PID" 2>/dev/null; then
		rm -f "$PIDFILE"
		echo "the receiver with the pid $PID is stopped"
		exit 0
	fi
	i=$((i + 1))
	sleep 1
done

kill -9 "$PID" 2>/dev/null || true
rm -f "$PIDFILE"
echo "the receiver with the pid $PID was killed"
