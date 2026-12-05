#!/bin/sh
# Stop the receiver of the centralized application logs on the target.
#
# The receiver is a user-level process of the user frappe, so it is stopped
# with its own pid: no root and no signal to anything that the receiver does
# not own.
#
# The pid is PROVEN before every signal: the kernel reuses the numbers, so a
# pid file can name the process of another program. A pid that is not proven
# to be the receiver is never signalled - the file is a residue and is
# removed.
set -eu

DIR=$(cd "$(dirname "$0")" && pwd)
# shellcheck source=lib.sh
. "$DIR/lib.sh"

lock_acquire
trap 'lock_release' EXIT INT TERM

if [ ! -f "$PIDFILE" ]; then
	echo "the receiver does not run"
	lock_release
	exit 0
fi

PID=$(receiver_pid || true)
if [ -z "$PID" ]; then
	rm -f "$PIDFILE"
	clear_state
	echo "the pid file holds no usable pid - it was a residue" >&2
	lock_release
	exit 0
fi

if ! pid_is_the_receiver "$PID"; then
	rm -f "$PIDFILE"
	clear_state
	echo "the pid $PID does not belong to the receiver - it was not signalled" >&2
	lock_release
	exit 0
fi

kill "$PID"
i=0
while [ "$i" -lt "$STOP_TIMEOUT" ]; do
	if ! pid_is_the_receiver "$PID"; then
		rm -f "$PIDFILE"
		clear_state
		echo "the receiver with the pid $PID is stopped"
		lock_release
		exit 0
	fi
	i=$((i + 1))
	sleep 1
done

# The receiver ignored the polite signal: the ownership is proven again
# before the hard one.
if pid_is_the_receiver "$PID"; then
	kill -9 "$PID" 2>/dev/null || true
fi
rm -f "$PIDFILE"
clear_state
echo "the receiver with the pid $PID was killed"
