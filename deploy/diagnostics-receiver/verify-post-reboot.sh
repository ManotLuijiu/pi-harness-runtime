#!/bin/sh
# The acceptance of the receiver after a REAL reboot.
#
# It reads and it reports. It starts nothing, it stops nothing, it sends no
# signal, it writes nothing into the deployment and it never manufactures a
# boot log.
#
# The simulator (verify-reboot.sh) proves what can be proved WITHOUT a
# reboot: the entry of the crontab names the start script of the deployment,
# the command of the entry works in the environment of a cron job and a
# second invocation does not start a second receiver. This script proves the
# other half - what only a real reboot can show - and it never replaces the
# simulator.
#
# Two modes:
#
#   record  - the identity and the time of the host BEFORE the reboot. The
#             facts are printed as key=value lines, and they are the baseline
#             that the acceptance compares with. Nothing is written unless
#             the operator asks for a file with --out, and a file of the
#             deployment is never a target of that write.
#
#   verify  - the acceptance AFTER the boot. It reads the recorded baseline
#             and compares it with the state of the host now.
#
# The acceptance demands:
#
#   - a CHANGED kernel boot id: the proof that the host really booted,
#   - an AUTHENTICATED answer of the health route of the receiver,
#   - the EXACT identity and the ownership of the receiver process,
#   - a receiver that STARTED AFTER the boot and inside the window of the
#     cron job, so a receiver that was started by hand does not pass. The
#     quantity that decides is the number of the seconds since the boot at
#     which the process started, not the age of the process, and an early
#     start beside a matching entry of the crontab is CONSISTENT with a
#     startup by the cron job without proving who launched the process,
#   - the cron startup evidence: the entry is present and it did not change,
#   - the CONTINUITY of the durable data of the receiver.
#
# The boot log is REPORTED and never decides: the existence of a file is not
# a proof, and an empty log may not prove a failure when the command of the
# cron job produces no output.
#
# The credential is read from the key file and is never printed.
set -u

DIR=$(cd "$(dirname "$0")" && pwd)
# shellcheck source=lib.sh
. "$DIR/lib.sh"

# The durable data of the receiver: the local copy of the accepted batches,
# the outbox, the metadata index and the derived incidents.
LOG_ROOT=${LOG_ROOT:-${HOME:-/home/frappe}/.pi-harness-runtime/logs}
INBOUND_DIR=${INBOUND_DIR:-$LOG_ROOT/inbound}
OUTBOX_DIR=${OUTBOX_DIR:-$LOG_ROOT/outbox}
INDEX_DIR=${INDEX_DIR:-$LOG_ROOT/index}
INCIDENT_DIR=${INCIDENT_DIR:-$LOG_ROOT/incidents}
# The log of the boot of the cron job. It is read, never written.
BOOT_LOG=${BOOT_LOG:-$DEPLOY/boot.log}
# The facts of the kernel. The paths can be overridden, so the acceptance is
# exercisable against a temporary home without a boot.
BOOT_ID_FILE=${BOOT_ID_FILE:-/proc/sys/kernel/random/boot_id}
UPTIME_FILE=${UPTIME_FILE:-/proc/uptime}
STAT_FILE=${STAT_FILE:-/proc/stat}
# The ticks of the start of the receiver. The kernel holds them in
# /proc/<pid>/stat. The path of an override is accepted, so the acceptance is
# exercisable against a temporary home without a boot, exactly like the other
# facts of the kernel. The override feeds the TIMING of the acceptance only:
# the identity of the process is always proven by the kernel.
START_TICKS_FILE=${START_TICKS_FILE:-}
# The window in which the receiver has to have started after the boot: the
# entry of the crontab runs at the boot, so a receiver that started later was
# started by hand and not by the cron job.
BOOT_WINDOW_SECONDS=${BOOT_WINDOW_SECONDS:-900}

checks=0
passed=0
failed=0
reported=0

check() {
	# check <name> <expected> <actual>
	#
	# An expected that starts with "at least " is a numeric bound, so the
	# comparison of a count is a comparison of numbers and not of words.
	checks=$((checks + 1))
	case "$2" in
		"at least "*)
			bound=${2#at least }
			case "$3" in
				'' | *[!0-9]*)
					failed=$((failed + 1))
					echo "FAIL  $1  (expected $2, got $3)"
					return 0
					;;
			esac
			if [ "$3" -ge "$bound" ]; then
				passed=$((passed + 1))
				echo "PASS  $1  ($3)"
			else
				failed=$((failed + 1))
				echo "FAIL  $1  (expected $2, got $3)"
			fi
			return 0
			;;
	esac
	if [ "$2" = "$3" ]; then
		passed=$((passed + 1))
		echo "PASS  $1  ($3)"
	else
		failed=$((failed + 1))
		echo "FAIL  $1  (expected $2, got $3)"
	fi
}

report() {
	# report <name> <value> - a fact that is shown and never decides.
	reported=$((reported + 1))
	echo "INFO  $1  ($2)"
}

# The identity of the boot of the kernel. It changes with every boot.
boot_id() {
	tr -d '[:space:]' <"$BOOT_ID_FILE" 2>/dev/null || true
}

# The seconds since the boot.
uptime_seconds() {
	awk '{printf "%d", $1}' "$UPTIME_FILE" 2>/dev/null || true
}

# The epoch of the boot.
boot_time_epoch() {
	awk '$1 == "btime" {print $2}' "$STAT_FILE" 2>/dev/null || true
}

# The ticks of a second of the kernel.
clk_tck() {
	getconf CLK_TCK 2>/dev/null || echo 100
}

# The ticks of the start of the receiver: the kernel, unless the facts of the
# kernel are overridden for a deterministic test.
receiver_start_ticks() {
	pid=${1:-}
	if [ -n "$START_TICKS_FILE" ] && [ -r "$START_TICKS_FILE" ]; then
		tr -d '[:space:]' <"$START_TICKS_FILE" 2>/dev/null || true
		return 0
	fi
	process_start_time "$pid" 2>/dev/null || true
}

# The seconds since the boot at which the process started.
#
# This is the quantity that the acceptance of the boot needs: the number of
# the seconds between the boot and the start of the process. It is NOT the age
# of the process, which is the number of the seconds between the start of the
# process and now.
process_start_seconds() {
	pid=${1:-}
	ticks=$(receiver_start_ticks "$pid" 2>/dev/null || true)
	[ -n "$ticks" ] || return 1
	# A negative number of ticks is a fact that cannot be true: the kernel
	# counts the ticks since the boot, so they never go below zero. The
	# value is read anyway, so the acceptance can name the impossible fact
	# instead of reporting that it could not read it.
	case "$ticks" in
		'' | *[!0-9-]* | *-*-*)
			return 1
			;;
	esac
	tck=$(clk_tck)
	mag=${ticks#-}
	seconds=$((mag / tck))
	# The shell truncates towards zero, so a small negative number would
	# become zero and an impossible fact would look like a start at the
	# boot. The division rounds down instead.
	if [ $((mag % tck)) -ne 0 ]; then
		seconds=$((seconds + 1))
	fi
	if [ "$mag" != "$ticks" ]; then
		echo $((0 - seconds))
		return 0
	fi
	echo "$seconds"
}

# The age of the process in seconds: the seconds since the boot minus the
# seconds since the boot at which it started.
process_age_seconds() {
	pid=${1:-}
	up=$(uptime_seconds)
	[ -n "$up" ] || return 1
	start=$(process_start_seconds "$pid" 2>/dev/null || true)
	[ -n "$start" ] || return 1
	echo $((up - start))
}

# The pid of the receiver of the deployment, proven by its identity.
proven_receiver_pid() {
	pid=$(receiver_pid 2>/dev/null || true)
	if [ -n "$pid" ] && pid_is_the_receiver "$pid"; then
		echo "$pid"
		return 0
	fi
	return 1
}

# Every process that runs the entry of the deployment, proven by its
# identity. A substring match is not a proof, so the search of the process
# table is only the list of the candidates and the identity decides.
proven_receiver_pids() {
	for pid in $(pgrep -f "$RECEIVER_ENTRY" 2>/dev/null || true); do
		if pid_is_the_receiver_process "$pid"; then
			echo "$pid"
		fi
	done
}

# The entry of the @reboot of the receiver, or nothing.
cron_entry() {
	crontab -l 2>/dev/null | grep '^@reboot' | grep -F "$DEPLOY/start.sh" | head -1
}

# The credential of the ingest. It is read, never printed.
ingest_token() {
	[ -f "$TOKENFILE" ] || return 1
	tr -d '\n' <"$TOKENFILE" 2>/dev/null || true
}

# Is the credential of the ingest there?
credential_present() {
	token=$(ingest_token || true)
	if [ -n "$token" ]; then
		echo yes
	else
		echo no
	fi
}

# The answer of the health route: the status, and the body when the listener
# answered. The status alone would not tell a receiver from another
# listener, so the body is read as well.
health_answer() {
	token=$(ingest_token || true)
	if [ -z "$token" ]; then
		echo "no-credential"
		return 1
	fi
	answer=$(curl -s --max-time 5 -w '\n%{http_code}' \
		-H "Authorization: Bearer $token" \
		"http://$HOST:$PORT/api/logs/health" 2>/dev/null) || true
	if [ -z "$answer" ]; then
		echo "000"
		return 1
	fi
	printf '%s\n' "$answer"
}

# The number of the files of a durable directory, or the word absent.
durable_count() {
	dir=${1:-}
	if [ -z "$dir" ] || [ ! -d "$dir" ]; then
		echo absent
		return 1
	fi
	n=$(find "$dir" -type f 2>/dev/null | wc -l | tr -d ' ')
	echo "${n:-0}"
}

# The state file of the receiver: the pid and the birth identity.
state_file_facts() {
	[ -f "$STATEFILE" ] || { echo none; return 1; }
	awk 'NR==1 {print $1 " " $2}' "$STATEFILE" 2>/dev/null || echo none
}

# The size of the boot log of the cron job.
boot_log_bytes() {
	[ -f "$BOOT_LOG" ] || { echo 0; return 1; }
	wc -c <"$BOOT_LOG" 2>/dev/null | tr -d ' ' || echo 0
}

# The facts of the kernel that this run overrides. An override makes the run a
# test and not an acceptance, so it is named in the output of both modes.
kernel_facts_overridden() {
	overridden=""
	[ "$BOOT_ID_FILE" != "/proc/sys/kernel/random/boot_id" ] && overridden="BOOT_ID_FILE"
	[ "$UPTIME_FILE" != "/proc/uptime" ] && overridden="$overridden UPTIME_FILE"
	[ "$STAT_FILE" != "/proc/stat" ] && overridden="$overridden STAT_FILE"
	[ -n "$START_TICKS_FILE" ] && overridden="$overridden START_TICKS_FILE"
	echo "${overridden# }"
}

# The facts of the host before the reboot.
record_facts() {
	echo "boot_id=$(boot_id)"
	echo "boot_time_epoch=$(boot_time_epoch)"
	echo "uptime_seconds=$(uptime_seconds)"
	echo "crontab_entry=$(cron_entry)"
	pid=$(proven_receiver_pid 2>/dev/null || true)
	if [ -n "$pid" ]; then
		echo "receiver_pid=$pid"
		echo "receiver_start_ticks=$(process_start_time "$pid" 2>/dev/null || echo unknown)"
		echo "receiver_owner=$(process_owner "$pid" 2>/dev/null || echo unknown)"
		echo "receiver_start_seconds_since_boot=$(process_start_seconds "$pid" 2>/dev/null || echo unknown)"
		echo "receiver_age_seconds=$(process_age_seconds "$pid" 2>/dev/null || echo unknown)"
	else
		echo "receiver_pid=none"
		echo "receiver_start_ticks=unknown"
		echo "receiver_owner=unknown"
		echo "receiver_start_seconds_since_boot=unknown"
		echo "receiver_age_seconds=unknown"
	fi
	echo "state_file=$(state_file_facts)"
	echo "durable_inbound=$(durable_count "$INBOUND_DIR")"
	echo "durable_outbox=$(durable_count "$OUTBOX_DIR")"
	echo "durable_index=$(durable_count "$INDEX_DIR")"
	echo "durable_incidents=$(durable_count "$INCIDENT_DIR")"
	echo "boot_log_bytes=$(boot_log_bytes)"
	echo "credential_present=$(credential_present)"
	echo "kernel_facts_overridden=$(kernel_facts_overridden)"
}

# The value of a fact of the baseline.
baseline_value() {
	[ -n "$BASELINE" ] || return 1
	sed -n "s/^$1=//p" "$BASELINE" 2>/dev/null | head -1
}

record_mode() {
	if [ -n "$OUT" ]; then
		case "$OUT" in
			"$DEPLOY" | "$DEPLOY"/*)
				echo "the baseline is not written into the deployment" >&2
				exit 2
				;;
		esac
		dir=$(dirname "$OUT")
		[ -d "$dir" ] || mkdir -p "$dir" 2>/dev/null || true
		if ! record_facts >"$OUT"; then
			echo "the baseline was not written to $OUT" >&2
			exit 1
		fi
		echo "the baseline of the pre-boot state was written to $OUT"
		return 0
	fi
	record_facts
}

verify_mode() {
	if [ -z "$BASELINE" ] || [ ! -r "$BASELINE" ]; then
		check "the pre-boot baseline was read" "readable" "absent"
		report "the missing baseline" "the facts before the boot are needed: record them with this script before the reboot"
		summary
		exit 1
	fi
	check "the pre-boot baseline was read" "readable" "readable"

	# An overridden fact of the kernel is named: the run is then a test of the
	# acceptance and not the acceptance itself.
	report "the facts of the kernel that this run overrides" "$(kernel_facts_overridden || echo none)"

	# The boot really happened.
	base_boot=$(baseline_value boot_id)
	current_boot=$(boot_id)
	report "the boot id of the kernel now" "${current_boot:-unknown}"
	if [ -n "$base_boot" ] && [ "$base_boot" != unknown ] && \
		[ -n "$current_boot" ] && [ "$current_boot" != "$base_boot" ]; then
		check "the boot id of the kernel changed" "changed" "changed"
	else
		check "the boot id of the kernel changed" "changed" "unchanged or unknown"
	fi

	# The receiver answers with the credential of the ingest.
	answer=$(health_answer || true)
	status=$(printf '%s\n' "$answer" | tail -1)
	body=$(printf '%s\n' "$answer" | sed '$d')
	report "the status of the health route" "$status"
	if [ "$status" = "no-credential" ]; then
		check "the ingest credential is present" "present" "absent"
		check "the receiver answers the health route with the credential" "200" "no credential"
	else
		check "the ingest credential is present" "present" "present"
		case "$status" in
			200) check "the receiver answers the health route with the credential" "200" "200" ;;
			401) check "the receiver answers the health route with the credential" "200" "401 (the credential is not accepted)" ;;
			000) check "the receiver answers the health route with the credential" "200" "000 (the receiver did not answer)" ;;
			*) check "the receiver answers the health route with the credential" "200" "$status" ;;
		esac
		case "$body" in
			*'"configured":true'*) check "the health answer is the answer of the receiver" "yes" "yes" ;;
			*) check "the health answer is the answer of the receiver" "yes" "no" ;;
		esac
	fi

	# The identity of the process: the exact entry, the exact executable and
	# the owner of the deployment. A pid alone is not a proof, because the
	# kernel reuses the numbers.
	pid=$(receiver_pid 2>/dev/null || true)
	if [ -z "$pid" ]; then
		check "the pid file holds a pid" "yes" "no"
		check "the process is the proven receiver of the deployment" "yes" "no"
		check "the receiver runs as the owner of the deployment" "$(id -u)" "no process"
	else
		check "the pid file holds a pid" "yes" "yes"
		report "the pid of the receiver" "$pid"
		report "the birth identity of the receiver" "$(process_start_time "$pid" 2>/dev/null || echo unknown)"
		if pid_is_the_receiver "$pid"; then
			check "the process is the proven receiver of the deployment" "yes" "yes"
		else
			check "the process is the proven receiver of the deployment" "yes" "no"
		fi
		owner=$(process_owner "$pid" 2>/dev/null || true)
		check "the receiver runs as the owner of the deployment" "$(id -u)" "${owner:-unknown}"
	fi
	report "the state file of the receiver" "$(state_file_facts)"

	# Exactly one receiver: a second one is a failure of the deployment.
	count=$(proven_receiver_pids | wc -l | tr -d ' ')
	check "exactly one receiver runs" "1" "${count:-0}"

	# The receiver started AFTER the boot: the quantity that decides is the
	# number of the seconds since the boot at which the process started. The
	# age of the process is a different quantity (the seconds since the start
	# of the process) and it is only reported.
	#
	# The bounds of that number are validated against the uptime of the host:
	# a process cannot start before the boot and it cannot start after the
	# uptime of the host.
	#
	# An early start beside a matching entry of the crontab is CONSISTENT with
	# a startup by the cron job, but it does not prove who launched the
	# process: the deployment records no provenance of the startup.
	if [ -n "$pid" ]; then
		start=$(process_start_seconds "$pid" 2>/dev/null || true)
		up=$(uptime_seconds)
		if [ -z "$start" ] || [ -z "$up" ]; then
			check "the receiver started inside the window of the boot" "yes" "unknown"
		else
			report "the seconds since the boot at which the receiver started" "$start"
			report "the age of the receiver in seconds" "$((up - start))"
			if [ "$start" -lt 0 ]; then
				check "the receiver started inside the window of the boot" "yes" \
					"no (it started before the boot, which cannot be)"
			elif [ "$up" -lt 0 ] || [ "$start" -gt "$up" ]; then
				check "the receiver started inside the window of the boot" "yes" \
					"no (the facts are inconsistent: it started $start s after the boot and the uptime of the host is $up s)"
			elif [ "$start" -le "$BOOT_WINDOW_SECONDS" ]; then
				check "the receiver started inside the window of the boot" "yes" "yes"
			else
				check "the receiver started inside the window of the boot" "yes" \
					"no (it started $start s after the boot, the window is $BOOT_WINDOW_SECONDS s)"
			fi
			report "the start of the receiver" \
				"consistent with a startup by the cron job, but it does not prove who started the process"
		fi
	fi

	# The cron startup evidence: the entry is there and it did not change.
	entry=$(cron_entry)
	if [ -z "$entry" ]; then
		check "the crontab names the start script of the deployment" "yes" "no"
	else
		check "the crontab names the start script of the deployment" "yes" "yes"
		base_entry=$(baseline_value crontab_entry)
		if [ -n "$base_entry" ] && [ "$base_entry" != unknown ] && [ "$base_entry" != none ]; then
			check "the entry of the crontab did not change" "$base_entry" "$entry"
		else
			report "the entry of the crontab has no baseline" "not compared"
		fi
	fi
	report "the entry of the crontab" "${entry:-none}"

	# The boot log is reported and never decides: the existence of a file is
	# not a proof, and an empty log may not prove a failure when the command
	# of the cron job produces no output.
	if [ -f "$BOOT_LOG" ]; then
		report "the boot log of the cron job" "present ($(boot_log_bytes) bytes)"
	else
		report "the boot log of the cron job" "absent (the cron job may produce no output)"
	fi

	# The continuity of the durable data: what was there before the boot is
	# still there.
	durable_continuity "inbound" "$INBOUND_DIR"
	durable_continuity "outbox" "$OUTBOX_DIR"
	durable_continuity "index" "$INDEX_DIR"
	durable_continuity "incidents" "$INCIDENT_DIR"

	summary
	[ "$failed" -eq 0 ] || exit 1
}

# The continuity of one durable directory.
#
# The continuity is a comparison with the baseline: what was there before the
# boot is still there. A directory that was empty before the boot may hold
# anything now, so it is reported instead of checked.
durable_continuity() {
	label=${1:-}
	dir=${2:-}
	current=$(durable_count "$dir")
	base=$(baseline_value "durable_$label")
	if [ -z "$base" ] || [ "$base" = absent ] || [ "$base" = unknown ]; then
		report "the durable data of the receiver ($label)" "$current (no baseline to compare with)"
		return 0
	fi
	case "$base" in
		'' | *[!0-9]*)
			report "the durable data of the receiver ($label)" "$current (the baseline is not a number)"
			return 0
			;;
	esac
	check "the durable data of the receiver continues ($label)" "at least $base" "$current"
}

summary() {
	echo "$checks checks ran, $passed passed, $failed failed, $reported reported"
}

usage() {
	echo "usage: verify-post-reboot.sh record [--out <file>]"
	echo "       verify-post-reboot.sh verify --pre-boot <file>"
	echo
	echo "record  the identity and the time of the host before the reboot"
	echo "verify  the acceptance after the boot, against the recorded baseline"
}

MODE=""
BASELINE=""
OUT=""

while [ $# -gt 0 ]; do
	case "$1" in
		record)
			MODE=record
			shift
			;;
		verify)
			MODE=verify
			shift
			;;
		--pre-boot)
			BASELINE=${2:-}
			shift 2 || shift
			;;
		--out)
			OUT=${2:-}
			shift 2 || shift
			;;
		-h | --help)
			usage
			exit 0
			;;
		*)
			echo "unknown argument: $1" >&2
			usage >&2
			exit 2
			;;
	esac
done

case "$MODE" in
	record) record_mode ;;
	verify) verify_mode ;;
	*)
		echo "a mode is needed: record or verify" >&2
		usage >&2
		exit 2
		;;
esac
