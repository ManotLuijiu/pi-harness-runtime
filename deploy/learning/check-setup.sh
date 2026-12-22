#!/usr/bin/env bash
# The read-only check of a machine for the reviewed learning workflow.
#
# The check reports what the machine already has and what is missing. It
# never prints a credential value: it reports that a key file exists and
# how it is readable, nothing else. The check changes nothing.
#
#   ./deploy/learning/check-setup.sh
#
# The exit code is 0 when everything that the local workflow needs is
# present and 1 when something is missing, so the script can be used in a
# pipeline of the owner.

set -euo pipefail

KEYS="${PI_HARNESS_KEYS_DIR:-$HOME/.pi-harness-runtime/keys}"
present=0
missing=0

report_ok() {
	present=$((present + 1))
	printf '[ok]      %s\n' "$1"
}

report_missing() {
	missing=$((missing + 1))
	printf '[missing] %s\n' "$1"
	printf '           %s\n' "$2"
}

# A key file: it exists, it is not empty and it is not readable by others.
# An optional file is reported when it is not there: it never fails the
# check. An optional file never fails the check: the exit code of the check
# is about the settings that are missing, and an optional setting that is
# not there is not missing. A file that is there is reported, also when it
# has to be tightened.
key_file() {
	local file="$1"
	local fix="$2"
	local optional="${3:-}"
	local path="$KEYS/$file"
	if [ ! -f "$path" ] || [ ! -s "$path" ]; then
		if [ -n "$optional" ]; then
			printf '[optional] %s\n' "$file (in $KEYS) is not there"
			return
		fi
		if [ ! -f "$path" ]; then
			report_missing "$file (in $KEYS)" "$fix"
		else
			report_missing "$file is empty" "$fix"
		fi
		return
	fi
	local mode
	mode="$(stat -c '%a' "$path" 2>/dev/null || echo '?')"
	case "$mode" in
	400 | 600)
		report_ok "$file exists (mode $mode)"
		;;
	*)
		if [ -n "$optional" ]; then
			printf '[optional] %s has the mode %s\n' "$file" "$mode"
			printf '           %s\n' "chmod 600 $path"
		else
			report_missing "$file has the mode $mode" "chmod 600 $path"
		fi
		;;
	esac
}

# A setting of the graph: the environment variable and the key file are
# two ways to give the same value, and the runtime accepts either one.
# The check accepts either one too: one requirement, one report.
graph_setting() {
	local name="$1"
	local file="$2"
	local fix="$3"
	if [ -n "${!name:-}" ]; then
		report_ok "$name is set"
		return
	fi
	key_file "$file" "$fix"
}

# An environment variable: it is set and it is not empty.
env_var() {
	local name="$1"
	local fix="$2"
	if [ -n "${!name:-}" ]; then
		report_ok "$name is set"
	else
		report_missing "$name is not set" "$fix"
	fi
}

printf 'The keys of the machine: %s\n' "$KEYS"
printf -- '---------------------------------------------------------------\n'

printf 'The trace of the session\n'
env_var PI_SESSION_DIAGNOSTICS \
	"export PI_SESSION_DIAGNOSTICS=local (the default); the server and both modes need the ingest"
if [ -n "${PI_SESSION_DIAGNOSTICS:-}" ] &&
	{ [ "$PI_SESSION_DIAGNOSTICS" = "server" ] || [ "$PI_SESSION_DIAGNOSTICS" = "both" ]; }; then
	env_var PI_LOG_WEBHOOK_URL \
		"export PI_LOG_WEBHOOK_URL=https://logs.example.invalid/api/logs (your own endpoint)"
	key_file log-ingest-token.txt \
		"install -m 600 the ingest token of your server at $KEYS/log-ingest-token.txt"
fi

printf '\nThe shared skill graph\n'
graph_setting OMNIGRAPH_URL omnigraph-url.txt \
	"export OMNIGRAPH_URL=https://graph.example.invalid (your own endpoint) or write omnigraph-url.txt into $KEYS"
graph_setting OMNIGRAPH_SKILLS_TOKEN omnigraph-skills-token.txt \
	"export OMNIGRAPH_SKILLS_TOKEN (the credential of the reader) or write omnigraph-skills-token.txt into $KEYS"
key_file omnigraph-draft-token.txt \
	"export the draft credential of your graph at $KEYS/omnigraph-draft-token.txt (optional)" optional
key_file omnigraph-publisher-token.txt \
	"export the publisher credential of your graph at $KEYS/omnigraph-publisher-token.txt (optional)" optional

printf '\nThe workflow of the learning\n'
env_var PI_LEARNING \
	"export PI_LEARNING=local to turn the workflow on; it is off by default"
key_file omnigraph-write-path.txt \
	"install -m 600 the route of a mutation of your graph at $KEYS/omnigraph-write-path.txt (only for the publisher)"

printf -- '---------------------------------------------------------------\n'
printf '%d present, %d missing\n' "$present" "$missing"
if [ "$missing" -gt 0 ]; then
	printf 'The deployment of the worker and of the publisher is planned; see deploy/learning/manifest.example.json\n'
	exit 1
fi
exit 0
