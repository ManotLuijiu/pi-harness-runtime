#!/bin/sh
# Start the receiver of the centralized application logs on the target.
#
# It runs as the user frappe: the target has no root access for a service,
# so the receiver is a user-level process that the crontab brings back
# after a reboot.
set -eu

DEPLOY=/home/frappe/.pi-harness-runtime/diagnostics-receiver
PORT=${PORT:-18099}
HOST=${HOST:-127.0.0.1}
LOG_INGEST_TENANT=${LOG_INGEST_TENANT:-frappe-target}
PIDFILE="$DEPLOY/receiver.pid"
LOGFILE="$DEPLOY/receiver.log"
BUN=/home/frappe/.bun/bin/bun

if [ -f "$PIDFILE" ]; then
	PID=$(cat "$PIDFILE")
	if kill -0 "$PID" 2>/dev/null; then
		echo "the receiver already runs with the pid $PID"
		exit 0
	fi
	rm -f "$PIDFILE"
fi

cd "$DEPLOY"
PORT="$PORT" HOST="$HOST" LOG_INGEST_TENANT="$LOG_INGEST_TENANT" \
	setsid nohup "$BUN" run "$DEPLOY/receiver.ts" >>"$LOGFILE" 2>&1 &
PID=$!
echo "$PID" >"$PIDFILE"

# The receiver has to be listening before the caller believes it is up.
i=0
while [ "$i" -lt 30 ]; do
	if "$BUN" -e "await fetch('http://$HOST:$PORT/api/logs/health');process.exit(0)" \
		>/dev/null 2>&1; then
		echo "the receiver listens on $HOST:$PORT with the pid $PID"
		exit 0
	fi
	i=$((i + 1))
	sleep 1
done

echo "the receiver did not answer on $HOST:$PORT after 30s - the log holds the reason"
tail -5 "$LOGFILE" 2>/dev/null || true
exit 1
