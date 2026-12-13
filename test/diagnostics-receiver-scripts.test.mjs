#!/usr/bin/env node
/**
 * The deployment scripts of the receiver of the target manage a process
 * through its pid, and the pid of a process is not a proof: the kernel
 * reuses the numbers.
 *
 * These tests drive the SHIPPED scripts (deploy/diagnostics-receiver) against
 * a temporary home, so nothing of the machine is touched:
 *
 * 1. an unrelated process survives a stale pid file,
 * 2. a malformed pid is refused without any signal,
 * 3. two concurrent starts leave exactly one receiver,
 * 3b. the lock of a live owner survives a reader that finds it a moment later,
 * 3c. a start never launches a receiver while another start is launching one,
 * 3a. a busy port never gets a second receiver,
 * 4. a genuine receiver is stopped and its files are removed,
 * 5. a listener that answers 404 is not the receiver,
 * 6. a listener that answers 401 is not the receiver,
 * 7. a listener that never answers fails inside the bounded attempt,
 * 8. a port that is already in use fails visibly and leaves nothing behind,
 * 9. the genuine receiver is ready and its state holds the birth identity.
 *
 * The scripts run in a process group of their own, so a wrong signal inside
 * them cannot reach this test.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
	chmodSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import net from "node:net";

const REPO = fileURLToPath(new URL("..", import.meta.url));
const SCRIPTS = join(REPO, "deploy", "diagnostics-receiver");
const TOKEN = "test-credential-of-the-suite";

/**
 * The runner of bun stops a test after five seconds, and a startup that
 * fails waits for its own deadline (eight seconds in these tests).
 */
const TIMEOUT_MS = 45_000;

/**
 * The rounds of the concurrent start: the race lives in the timing of the
 * two starts, so one round can pass by luck.
 */
const CONCURRENT_ROUNDS = Number(process.env.PI_RECEIVER_ROUNDS ?? 6);

/** The fake receiver of the tests: it answers the health route of the real one. */
const FAKE_RECEIVER = `
const mode = process.env.FAKE_MODE ?? "ok";
const token = process.env.FAKE_TOKEN ?? "";
// A receiver that is starting: it runs and its command line holds the entry
// of the deployment, and it takes the port only after a delay. A start that
// runs in that window sees no listener, so the port looks free.
// A receiver that hangs never takes the port at all.
if (mode === "delayed") {
	await new Promise((resolve) => setTimeout(resolve, 3000));
}
if (mode === "late") {
	// A receiver that takes its port very late: every start that asks the
	// port before that moment sees a free port, so two starts that are
	// inside the lock of the launch at the same time both launch.
	await new Promise((resolve) => setTimeout(resolve, 5000));
}
if (mode === "hang") {
	await new Promise(() => {});
}
const json = (body, status) =>
	new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
const server = Bun.serve({
	port: Number(process.env.PORT ?? "0"),
	hostname: "127.0.0.1",
	async fetch(req) {
		if (mode === "stall") {
			return new Promise(() => {});
		}
		const url = new URL(req.url);
		if (url.pathname !== "/api/logs/health" || mode === "notfound") {
			return json({ error: "not found" }, 404);
		}
		const auth = req.headers.get("authorization") ?? "";
		if (mode === "unauthorized" || auth !== \`Bearer \${token}\`) {
			return json({ error: "unauthorized", code: "unauthorized" }, 401);
		}
		return json({ configured: true, outbox: { pending: 0 } }, 200);
	},
});
console.log(\`fake receiver listening on \${server.port}\`);
`;

/**
 * The deployment of the receiver runs its TypeScript entry with bun, so this
 * suite needs bun. Under node the cases fail at once instead of waiting for
 * a receiver that can never answer.
 */
function requireBun() {
	assert.ok(
		process.versions.bun,
		"the deployment of the receiver runs its TypeScript entry with bun, so this suite needs bun",
	);
}

/** A free loopback port. */
function freePort() {
	return new Promise((resolve, reject) => {
		const server = net.createServer();
		server.unref();
		server.on("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const { port } = server.address();
			server.close(() => resolve(port));
		});
	});
}

/**
 * Wait until the health route of a listener answers, or give up.
 *
 * The listener of a case needs a moment before it takes its port, and the
 * case that uses it must not race that moment.
 */
async function waitForTheHealthRoute(port, attempts = 40) {
	for (let i = 0; i < attempts; i++) {
		try {
			const answer = await fetch(`http://127.0.0.1:${port}/api/logs/health`, {
				signal: AbortSignal.timeout(1000),
			});
			if (answer.status === 200) return true;
		} catch {
			/* the listener is not up yet */
		}
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	return false;
}
/** A temporary home with the deployment of the receiver and the credential. */
function makeHome() {
	const home = mkdtempSync(join(tmpdir(), "sd-scripts-"));
	const deploy = join(home, ".pi-harness-runtime", "diagnostics-receiver");
	const keys = join(home, ".pi-harness-runtime", "keys");
	mkdirSync(deploy, { recursive: true });
	mkdirSync(keys, { recursive: true });
	for (const name of ["lib.sh", "start.sh", "stop.sh"]) {
		copyFileSync(join(SCRIPTS, name), join(deploy, name));
		chmodSync(join(deploy, name), 0o755);
	}
	writeFileSync(join(deploy, "receiver.ts"), FAKE_RECEIVER);
	writeFileSync(join(keys, "log-ingest-token.txt"), TOKEN);
	return home;
}

/** The environment of the scripts: the temporary home and the bounds. */
function scriptEnv(home, port, extra = {}) {
	return {
		...process.env,
		HOME: home,
		DEPLOY: join(home, ".pi-harness-runtime", "diagnostics-receiver"),
		KEYS: join(home, ".pi-harness-runtime", "keys"),
		HOST: "127.0.0.1",
		PORT: String(port),
		BUN: process.execPath,
		FAKE_TOKEN: TOKEN,
		REQUEST_TIMEOUT: "2",
		START_TIMEOUT: "8",
		STOP_TIMEOUT: "5",
		...extra,
	};
}

/**
 * The trace of the shell, marked.
 *
 * The scripts of the deployment run under the tracer of the shell, so a
 * failing race names the line that every start took. The tracer writes on the
 * error stream, so every trace line carries a marker of its own: the
 * assertions of the case then read the output of the scripts and never the
 * trace, and the evidence of a failure reads both.
 */
const TRACE_MARK = "@@T@@ ";

/** Is this line of the error stream a line of the trace? */
function isTraceLine(line) {
	return line.startsWith(TRACE_MARK);
}

/**
 * Run a script of the deployment in a process group of its own.
 *
 * The tracer is used when the case asks for it: it changes the timing of the
 * scripts, so it is a property of the case and not of the runner.
 */
function run(script, home, port, extra = {}, timeoutMs = 60_000, trace = false) {
	return new Promise((resolve) => {
		const scriptPath = join(home, ".pi-harness-runtime", "diagnostics-receiver", script);
		const child = spawn(
			"sh",
			trace ? ["-x", scriptPath] : [scriptPath],
			{
				env: trace
					? { ...scriptEnv(home, port, extra), PS4: TRACE_MARK }
					: scriptEnv(home, port, extra),
				detached: true,
				stdio: ["ignore", "pipe", "pipe"],
			},
		);
		let out = "";
		let err = "";
		child.stdout.on("data", (d) => (out += d));
		child.stderr.on("data", (d) => (err += d));
		const timer = setTimeout(() => {
			try {
				process.kill(-child.pid, "SIGKILL");
			} catch {
				/* the group is already gone */
			}
			resolve({ code: null, signal: null, out, err, timedOut: true, pid: child.pid });
		}, timeoutMs);
		child.on("close", (code, signal) => {
			clearTimeout(timer);
			resolve({ code, signal, out, err, timedOut: false, pid: child.pid });
		});
	});
}

/**
 * A PATH in which the launch of the receiver forks.
 *
 * The deployment launches the receiver with setsid, and setsid forks when it
 * is a process group leader: the launched pid is then an intermediate that
 * leaves at once, and the receiver is a grandchild. The CI runner produced
 * that shape, and a pid file that names the intermediate is the root of the
 * duplicate. The stub reproduces it on every machine.
 */
function forkingSetsid(home) {
	const dir = join(home, "bin");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "setsid"), '#!/bin/sh\n"$@" &\nexit 0\n');
	chmodSync(join(dir, "setsid"), 0o755);
	return `${dir}:${process.env.PATH ?? ""}`;
}

/**
 * A PATH in which the lookup of the owner of the port finds nothing.
 *
 * The lookup of the port owner is the first proof of the receiver, but it is
 * not the only one: a machine without the tool has to work as well, so the
 * shadow lets the suite drive the search of the process table.
 */
function shadowSs(home) {
	const dir = join(home, "bin");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "ss"), "#!/bin/sh\nexit 0\n");
	chmodSync(join(dir, "ss"), 0o755);
	return `${dir}:${process.env.PATH ?? ""}`;
}

/**
 * A PATH whose answers about the port and the process table are the answers
 * of an earlier moment.
 *
 * The CI runner asked the port and the process table slowly: the answers it
 * got were the answers of the moment it asked, and the start that asked
 * decided on them long after the receiver of the other start was up and
 * holding the port. A stub that waits for a moment cannot reproduce that
 * shape, because the moment it waits for is the moment the race decides.
 *
 * The stubs below reproduce the shape without a race:
 *
 * - the launcher delays its first probe, so it cannot launch before the
 *   decider has taken the answers of that moment;
 * - the decider takes its answers at that moment, waits for the launcher to
 *   take and to release the lock of the launch, and only then delivers them:
 *   the answers are old, and the launch of the decider happens when the lock
 *   is free;
 * - the search of the process table never finds a receiver of this
 *   deployment, and every start of the case uses that stub, so no stub of
 *   the suite is ever visible to a real search of the process table.
 */
function staleProbes(home, role) {
	const dir = join(home, `bin-${role}`);
	mkdirSync(dir, { recursive: true });
	const state = join(home, `stale-${role}`);
	mkdirSync(state, { recursive: true });
	const curl = ["/usr/bin/curl", "/bin/curl", "/usr/local/bin/curl"].find((candidate) =>
		existsSync(candidate),
	);
	assert.ok(curl, "the case needs a real curl");
	// The table of the processes of the moment before the receiver was
	// launched: it holds no receiver of this deployment.
	writeFileSync(join(dir, "pgrep"), "#!/bin/sh\nexit 1\n");
	chmodSync(join(dir, "pgrep"), 0o755);
	const script =
		role === "decider"
			? `#!/bin/sh
DIR="$PI_STALE_DIR"
count=0
if [ -f "$DIR/count" ]; then count=$(cat "$DIR/count"); fi
count=$((count+1))
printf '%s' "$count" > "$DIR/count"
case "$*" in
*api/logs/health*)
	if [ "$count" -eq 1 ]; then
		out=$(${curl} "$@" 2>/dev/null); status=$?
		${curl} -s -o /dev/null --max-time 2 "http://127.0.0.1:$PORT/" >/dev/null 2>&1
		printf '%s' "$status" > "$DIR/port.status"
		i=0
		while [ $i -lt 600 ]; do
			if [ -d "$PI_STALE_LOCKDIR" ]; then break; fi
			i=$((i+1)); sleep 0.1
		done
		i=0
		while [ $i -lt 600 ]; do
			if [ ! -d "$PI_STALE_LOCKDIR" ]; then break; fi
			i=$((i+1)); sleep 0.1
		done
		printf '%s' "$out"
		exit $status
	fi
	;;
*)
	if [ "$count" -eq 2 ]; then
		status=0
		if [ -f "$DIR/port.status" ]; then status=$(cat "$DIR/port.status"); fi
		exit $status
	fi
	;;
esac
exec ${curl} "$@"
`
			: `#!/bin/sh
if [ ! -f "$PI_STALE_DIR/delayed" ]; then
	: > "$PI_STALE_DIR/delayed"
	sleep 4
fi
exec ${curl} "$@"
`;
	writeFileSync(join(dir, "curl"), script);
	chmodSync(join(dir, "curl"), 0o755);
	return {
		PATH: `${dir}:${process.env.PATH ?? ""}`,
		PI_STALE_DIR: state,
		PI_STALE_LOCKDIR: join(
			home,
			".pi-harness-runtime",
			"diagnostics-receiver",
			".receiver.launch.lock",
		),
	};
}

/** Does the port accept a connection? */
function waitForThePort(port, timeoutMs = 15_000) {
	return new Promise((resolve) => {
		const deadline = Date.now() + timeoutMs;
		const attempt = () => {
			const socket = net.connect(port, "127.0.0.1");
			let settled = false;
			const done = (busy) => {
				if (settled) return;
				settled = true;
				socket.destroy();
				if (busy) {
					resolve(true);
					return;
				}
				if (Date.now() >= deadline) {
					resolve(false);
					return;
				}
				setTimeout(attempt, 100);
			};
			socket.on("connect", () => done(true));
			socket.on("error", () => done(false));
			socket.setTimeout(500, () => done(false));
		};
		attempt();
	});
}

/** Is a process alive? */
function isAlive(pid) {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

/**
 * The state of a process in the kernel: the state letter, the birth
 * identity and whether the process exists at all.
 *
 * The state letter is the third field of /proc/<pid>/stat and the birth
 * identity is the twenty second, the same field that the deployment of the
 * receiver records in its state file.
 */
function processInfo(pid) {
	try {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		// The command of a process can hold spaces and parentheses, so the
		// fields are counted behind the last ')'.
		const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
		return { exists: true, state: rest[0] ?? "", birth: rest[19] ?? "" };
	} catch {
		return { exists: false, state: "", birth: "" };
	}
}

/**
 * Does the process with that pid still run the receiver?
 *
 * The pid of a process is not a proof: the kernel reuses the numbers, and a
 * process that ended can be a zombie for a moment. The deployment proves
 * the identity of the receiver with the birth identity, and the case
 * decides the same way: a zombie is not a running receiver, and a pid that
 * the kernel gave to another program is not the receiver.
 */
function stillRunsTheReceiver(pid, recordedBirth) {
	if (!isAlive(pid)) return false;
	const info = processInfo(pid);
	if (!info.exists) return false;
	if (info.state === "Z") return false;
	if (!recordedBirth || recordedBirth === "unknown") return true;
	return info.birth === recordedBirth;
}

/** The receivers of a deployment that run right now.
 *
 * The rule is the rule of the deployment: the entry of the receiver must be
 * one of the OWN arguments of the process. A process that only mentions the
 * path - the command line of this harness names the scripts of the
 * deployment - is not a receiver, and counting it would hide a duplicate.
 */
function runningReceivers(home) {
	const entry = join(home, ".pi-harness-runtime", "diagnostics-receiver", "receiver.ts");
	const pids = [];
	for (const dir of readdirSync("/proc")) {
		if (!/^\d+$/.test(dir)) continue;
		let raw;
		try {
			raw = readFileSync(join("/proc", dir, "cmdline"));
		} catch {
			continue;
		}
		if (raw.toString("utf8").split("\0").includes(entry)) pids.push(Number(dir));
	}
	return pids;
}

/**
 * The last lines of a text.
 *
 * The trace of the scripts is long: the evidence of a failing race keeps the
 * end of it, which is the part that names the line.
 */
function tail(text, lines = 120) {
	const all = String(text ?? "").split("\n");
	return all.length <= lines ? all.join("\n") : all.slice(-lines).join("\n");
}

/**
 * The messages that the scripts wrote on the error stream.
 *
 * The trace of the shell and the messages of the script share the error
 * stream, so the two have to be told apart. The shell traces a command
 * before it runs it, and the only command of the deployment that writes a
 * message on the error stream is an echo: the message follows the trace of
 * the echo as the lines right after it. An echo whose output is captured by
 * a substitution writes nothing on the error stream, so no line follows it.
 * The unmarked lines that follow another command are the value that the
 * command captured, and they are not messages.
 */
function scriptMessages(err) {
	const lines = String(err ?? "").split("\n");
	// A start that runs without the tracer writes its messages on the error
	// stream alone, so every line of it is a message.
	if (!lines.some((line) => isTraceLine(line))) return lines.join("\n");
	const messages = [];
	let expected = false;
	for (const line of lines) {
		if (isTraceLine(line)) {
			expected = line.startsWith(`${TRACE_MARK}echo `);
			continue;
		}
		if (!expected) continue;
		messages.push(line);
	}
	return messages.join("\n");
}

/**
 * The branch that a start took, in the order it took it.
 *
 * The trace of a start is long, and the reader of a failing race needs the
 * decisions, not every command: the lock of the deployment, the lock of the
 * launch, the readiness and the port before and inside the lock, the search
 * of the process table, the launch and the adoption. The tokens name them.
 */
const BRANCH_FUNCTIONS = new Map([
	["lock_acquire", "LOCK"],
	["launch_lock_acquire", "LLOCK"],
	["launch_lock_release", "LLOCK-REL"],
	["readiness", "READY?"],
	["port_busy", "PORT?"],
	["find_receiver_pid", "FIND"],
	["adopt_receiver", "ADOPT"],
	["port_owner_pid", "PORT-OWNER"],
	["pid_is_the_receiver_process", "PROOF?"],
]);

const BRANCH_VALUES = new Set([
	"LOCKED",
	"LAUNCH_LOCKED",
	"PID",
	"LAUNCHED",
	"RUNNING",
	"ADOPTED",
	"owner",
	"pid",
	"status",
]);

/**
 * The token of a traced command, and the function it belongs to.
 *
 * The token is empty when the command is not a decision of the start, and the
 * function is the one of the last decision, so a value is read in the
 * context of the check that produced it.
 */
function valueToken(fn, name, value) {
	if (name === "status") return `${fn === "PORT?" ? "BUSY" : "READY"}=${value}`;
	if (name === "owner") return fn === "LLOCK" ? `LLOCK=OWNER:${value}` : `UID=${value}`;
	if (name === "pid") return `${fn === "PORT-OWNER" ? "PORT-PID" : "PID-OF"}=${value}`;
	return `${name}=${value}`;
}

function markerToken(cmd, fn) {
	const known = BRANCH_FUNCTIONS.get(cmd.split(" ")[0]);
	if (known) return { fn: known, token: known };
	if (cmd.startsWith("setsid ")) return { fn, token: "LAUNCH" };
	if (cmd.startsWith("kill -0 ")) {
		return { fn, token: `ALIVE?${cmd.slice("kill -0 ".length)}` };
	}
	if (cmd.startsWith("mkdir ")) {
		const target = cmd.slice("mkdir ".length);
		return { fn, token: fn === "LLOCK" ? "LLOCK-MKDIR" : `MKDIR:${target}` };
	}
	if (cmd.startsWith("LAUNCH_LOCKED=")) {
		const held = cmd.slice("LAUNCH_LOCKED=".length) === "yes";
		return { fn, token: `LLOCK=${held ? "TOOK" : "RELEASED"}` };
	}
	const assigned = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(cmd);
	if (!assigned || !BRANCH_VALUES.has(assigned[1])) return { fn, token: "" };
	return { fn, token: valueToken(fn, assigned[1], assigned[2]) };
}

/** The branch that a start took, in the order it took it. */
function branchMarkers(err) {
	const tokens = [];
	let fn = "";
	for (const line of String(err ?? "").split("\n")) {
		if (!isTraceLine(line)) continue;
		const marker = markerToken(line.slice(TRACE_MARK.length).trim(), fn);
		fn = marker.fn;
		if (marker.token) tokens.push(marker.token);
	}
	return tokens.join(" ");
}

/**
 * The text of a file of the deployment, or a marker when it is absent.
 *
 * A failure of a race is only readable when the state of the deployment is
 * named with it: the pid that the deployment recorded, the birth identity it
 * recorded with it and the log of the receiver say what the two starts did.
 */
function textOf(path) {
	try {
		return readFileSync(path, "utf8").trim() || "(empty)";
	} catch {
		return "(absent)";
	}
}

/** The state of a deployment, as the evidence of a failing race. */
/**
 * The real program of a command, outside the directory of the observer.
 *
 * The observer replaces a command of the filesystem by a wrapper, and the
 * wrapper has to call the real program: a wrapper that called itself would
 * loop.
 */
function which(name, excludeDir, path = process.env.PATH ?? "") {
	for (const dir of path.split(":")) {
		if (!dir || dir === excludeDir) continue;
		const candidate = join(dir, name);
		if (existsSync(candidate)) return candidate;
	}
	return null;
}

/**
 * A mkdir that is not exclusive.
 *
 * The lock of the launch is a lock only when the creation of its directory
 * is exclusive. A machine whose mkdir succeeds on a directory that is
 * already there hands the same lock to two starts at once, and the runner
 * of the CI had exactly that mkdir. The shim reproduces that machine, so
 * the case can prove that the lock of the launch survives a mkdir that is
 * not exclusive.
 */
function looseMkdir(home) {
	const dir = join(home, "loose-mkdir");
	mkdirSync(dir, { recursive: true });
	const real = which("mkdir", dir);
	assert.ok(real, "the case needs a real mkdir");
	writeFileSync(
		join(dir, "mkdir"),
		`#!/bin/sh
# A mkdir that is not exclusive: it succeeds on a directory that is already
# there, whatever the order of the two starts that create it.
target=""
for a in "$@"; do
	case "$a" in
		-*) continue ;;
	esac
	target="$a"
	break
done
${real} "$@" 2>/dev/null
status=$?
if [ "$status" -eq 0 ]; then exit 0; fi
if [ -n "$target" ] && [ -d "$target" ]; then exit 0; fi
exit $status
`,
	);
	chmodSync(join(dir, "mkdir"), 0o755);
	return dir;
}
/**
 * An observer of the operations of the filesystem that the starts use.
 *
 * The branch markers name the decisions of a start, but they name no order
 * between the starts and no removal of a lock: the release of a lock and
 * the takeover of the residue of a dead owner are invisible in them, and a
 * race of the locks is decided by exactly those operations.
 *
 * The observer writes every operation into ONE log, with the moment of the
 * operation and the shell that asked for it, so the case can merge the
 * operations of both starts into one order. The observer is a fixture-only
 * instrument: the scripts of the deployment are not changed by it, and the
 * log is a temporary file of the case.
 */
function orderObserver(home, path = process.env.PATH ?? "") {
	const dir = join(home, "observer");
	const log = join(home, "observer.log");
	mkdirSync(dir, { recursive: true });
	writeFileSync(log, "");
	const real = {};
	for (const op of ["mkdir", "rmdir", "rm", "mv"]) {
		// The binary of the operation is the one the child of the case
		// would use: the observer replaces the binary of the PATH of the
		// child, so it has to call the binary that the child would have
		// called without it. An observer that calls another binary would
		// measure a machine that the case does not run on.
		real[op] = which(op, dir, `${dir}:${path}`);
		const binary = real[op];
		assert.ok(binary, `the case needs a real ${op}`);
		assert.ok(real, `the case needs a real ${op}`);
		writeFileSync(
			join(dir, op),
			`#!/bin/sh
# The chain of the shells that led to this operation: the observer is a
# child of the shell that asked for the operation, and a command
# substitution adds a shell between them.
ancestors() {
	CHAIN=""
	p=$PPID
	i=0
	while [ $i -lt 6 ]; do
		[ -n "$p" ] || break
		[ "$p" -gt 1 ] 2>/dev/null || break
		CHAIN="$CHAIN $p"
		IFS= read -r line < "/proc/$p/stat" 2>/dev/null || break
		r=\${line##*') '}
		set -- $r
		p=\${2:-}
		i=$((i+1))
	done
}
LOG="${log}"
REAL="${binary}"
OP="${op}"
ancestors
# The target of the operation is its LAST argument: "mkdir DIR", "rmdir DIR",
# "rm -f FILE" and "rm -rf DIR" all name it last.
TARGET=""
for a in "$@"; do TARGET="$a"; done
# The state of the target BEFORE the operation: an operation that reports
# success on a target that was already there tells that the target of the
# two starts is not the same path, and the inode of the target before the
# operation names the directory that an operation is about to remove.
PRE=0
PREID=-
if [ -n "$TARGET" ] && [ -e "$TARGET" ]; then
	PRE=1
	PREID=$(stat -c '%d:%i' "$TARGET" 2>/dev/null || echo -)
fi
# The directory that holds the target: a tree that was replaced under the
# feet of a start has a new parent, and the inode of the parent names it.
PARENTID=-
if [ -n "$TARGET" ]; then
	PARENT=$(dirname "$TARGET" 2>/dev/null || echo .)
	PARENTID=$(stat -c '%d:%i' "$PARENT" 2>/dev/null || echo -)
fi
"$REAL" "$@"
status=$?
# The identity of the target AFTER the operation: two operations on one
# directory see one inode, two directories never see the same one.
ID=$(stat -c '%d:%i' "$TARGET" 2>/dev/null || echo -)
# The moment of the completion of the operation: two operations that
# finished at different moments never carry the same moment, and the
# order of the moments is the order of the operations.
ts=$(date +%s%N 2>/dev/null || echo 0)
case "$ts" in *[!0-9]*|"") ts=0 ;; esac
printf '%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\n' "$ts" "$CHAIN" "$OP" "$status" "$*" "$PRE" "$ID" "$PREID" "$PARENTID" >> "$LOG"
exit $status
`,
		);
		chmodSync(join(dir, op), 0o755);
	}
	return { dir, log, real };
}

/**
 * The merged order of the operations of both starts.
 *
 * The moments come from `date +%s%N`, so they carry more digits than a
 * number of JavaScript can hold exactly: they are compared as equal-length
 * strings, never as numbers. Every operation names the shell that asked for
 * it through its ancestors, so the operation belongs to the start that owns
 * that shell.
 *
 * Only the operations of the locks are kept, and they are kept short: the
 * runner of the CI keeps the last lines of a failing file, and the race of
 * the locks is decided by these operations alone.
 */
function globalOrder(log, pids, lockPaths = ["lock"], home = "") {
	const events = orderEvents(log, lockPaths, pids);
	// The directory of the deployment is long and the runner of the CI keeps
	// the last lines of a failing file, so the paths are shortened. The
	// directory of the home has to be removed only when it is known: an
	// empty pattern would match every character of every path.
	const homePattern = home
		? new RegExp(`${home.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/?`, "g")
		: null;
	const names = new Map();
	const nameOf = (args) => {
		// A short name for every distinct path of the race: two paths that
		// look the same after the shortening are told apart by their name.
		if (!names.has(args)) names.set(args, `p${names.size + 1}`);
		return names.get(args);
	};
	events.sort((a, b) => (a.key === b.key ? a.index - b.index : a.key < b.key ? -1 : 1));
	const first = events[0]?.key ?? "0";
	return events.map((event) => {
		// The moment of the operation relative to the first one of the race,
		// in milliseconds: the race itself lasts a few milliseconds, and a
		// full moment of nanoseconds would push the operations out of the
		// window that the CI keeps.
		const delta = (BigInt(event.key) - BigInt(first)) / 1000000n;
		const args = event.args
			.replace(homePattern ?? /(?!)/g, "")
			.replace(/\.pi-harness-runtime\/diagnostics-receiver\//g, "");
		// The identity of the target: the name of the path, whether it was
		// there before the operation, the inode it has after it, the inode
		// it had before it and the inode of the directory that holds it.
		// Two operations on one directory share the inode, and the name
		// tells two paths apart that look the same after the shortening.
		const identity = `${nameOf(event.args)}${event.pre ? "" : "+"}${
			event.id === "-" ? "-" : event.id.split(":")[1]
		}/${event.preid === "-" ? "-" : event.preid.split(":")[1]}/${
			event.parentid === "-" ? "-" : event.parentid.split(":")[1]
		}`;
		return `+${delta}ms ${event.owner >= 0 ? `s${event.owner + 1}` : "?"} ${event.op} ${
			event.status === "0" ? "ok" : `fail(${event.status})`
		} ${identity} ${args}`;
	});
}

/**
 * The operations of the observer, parsed.
 *
 * Only the operations of the locks are kept: the runner of the CI keeps the
 * last lines of a failing file, and the race of the locks is decided by
 * these operations alone. The raw log carries the rest.
 */
function orderEvents(log, lockPaths, pids) {
	if (!existsSync(log)) return [];
	const events = [];
	readFileSync(log, "utf8")
		.split("\n")
		.forEach((line, index) => {
			if (!line) return;
			const [ts, chain, op, status, args, pre, id, preid, parentid] = line.split("\t");
			if (!/^\d+$/.test(ts ?? "")) return;
			if (!lockPaths.some((path) => (args ?? "").includes(path))) return;
			const ancestors = (chain ?? "").split(" ").filter(Boolean);
			const owner = pids.findIndex((pid) => ancestors.includes(String(pid)));
			events.push({
				key: ts.padStart(20, "0"),
				index,
				op,
				status,
				args,
				pre: pre === "1",
				id: id || "-",
				preid: preid || "-",
				parentid: parentid || "-",
				owner,
			});
		});
	return events;
}

/**
 * Every operation of the observer, without a filter.
 *
 * The order above keeps only the operations of the locks, because the
 * runner of the CI keeps the last lines of a failing file. The raw log is
 * the evidence that nothing happened outside that filter: a removal that
 * the filter would hide is still in the log.
 */
function rawOrder(log, home = "") {
	if (!existsSync(log)) return [];
	const homePattern = home
		? new RegExp(`${home.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/?`, "g")
		: null;
	return readFileSync(log, "utf8")
		.split("\n")
		.filter((line) => line.length > 0)
		.map((line) => {
			const fields = line.split("\t");
			fields[4] = (fields[4] ?? "").replace(homePattern ?? /(?!)/g, "");
			return fields.join(" ");
		});
}

function evidenceOf(home, results, order = [], raw = [], observer = null) {
	const deploy = join(home, ".pi-harness-runtime", "diagnostics-receiver");
	const lines = results.map(
		(result, index) =>
			`start ${index + 1}: code=${result.code} signal=${result.signal} pid=${result.pid}\nbranch: ${branchMarkers(result.err) || "(none)"}\nmessages: ${scriptMessages(result.err) || "(none)"}`,
	);
	lines.push(`pid file: ${textOf(join(deploy, "receiver.pid"))}`);
	lines.push(`state file: ${textOf(join(deploy, "receiver.state"))}`);
	lines.push(`receiver log: ${tail(textOf(join(deploy, "receiver.log")), 4)}`);
	// The binary of every observed operation: the observer replaces the
	// binary of the PATH of the child, so the evidence has to name the
	// binary that it really called.
	if (observer?.real) {
		const binaries = Object.entries(observer.real)
			.map(([op, binary]) => `${op}=${binary}`)
			.join(" ");
		lines.push(`binaries: ${binaries}`);
	}
	// The merged order comes last: the runner of the CI keeps the last lines
	// of a failing file, so the order has to be the part of the evidence that
	// survives the cut.
	if (order.length > 0) {
		lines.push("order:");
		lines.push(...order);
	}
	// The raw log of the observer comes before the order: it carries every
	// operation, also the ones that the order leaves out.
	if (raw.length > 0) {
		lines.push("raw:");
		lines.push(...raw);
	}
	return lines.join("\n");
}

/** The output of the scripts, without the trace of the shell. */
function outputOf(result) {
	const messages = scriptMessages(result.err);
	return `${result.out}${messages ? `\n${messages}` : ""}`;
}

/** Stop everything the test left behind. */
function cleanup(home) {
	for (const pid of runningReceivers(home)) {
		try {
			process.kill(Number(pid), "SIGKILL");
		} catch {
			/* the process is already gone */
		}
	}
	rmSync(home, { recursive: true, force: true });
}

test("a stale pid file never signals an unrelated process", { timeout: TIMEOUT_MS }, async () => {
	requireBun();
	const home = makeHome();
	try {
		const port = await freePort();
		const victim = spawn("sleep", ["300"], { detached: true, stdio: "ignore" });
		await new Promise((resolve) => setTimeout(resolve, 250));
		const pidFile = join(home, ".pi-harness-runtime", "diagnostics-receiver", "receiver.pid");
		writeFileSync(pidFile, `${victim.pid}\n`);

		const result = await run("stop.sh", home, port);
		assert.equal(result.code, 0, `the stop refused the pid: ${result.err}`);
		assert.match(`${result.out}${result.err}`, /does not belong to the receiver/);
		assert.ok(isAlive(victim.pid), "the unrelated process was signalled");
		assert.ok(!existsSync(pidFile), "the residue was not removed");

		try {
			process.kill(victim.pid, "SIGKILL");
		} catch {
			/* the process is already gone */
		}
	} finally {
		cleanup(home);
	}
});

test("a malformed pid is refused without any signal", { timeout: TIMEOUT_MS }, async () => {
	requireBun();
	for (const value of ["0", "-1", "abc", ""]) {
		const home = makeHome();
		try {
			const port = await freePort();
			const pidFile = join(home, ".pi-harness-runtime", "diagnostics-receiver", "receiver.pid");
			writeFileSync(pidFile, value);

			const result = await run("stop.sh", home, port);
			assert.equal(result.code, 0, `the pid ${JSON.stringify(value)} was not refused: ${result.err}`);
			assert.match(`${result.out}${result.err}`, /no usable pid|does not belong to the receiver/);
			assert.ok(!existsSync(pidFile), "the residue was not removed");
		} finally {
			cleanup(home);
		}
	}
});

test("two concurrent starts leave exactly one receiver", { timeout: 150_000 }, async () => {
	requireBun();
	// The race lives in the timing of the two starts, so the case runs it
	// several times: one round can pass by luck.
	for (let round = 0; round < CONCURRENT_ROUNDS; round++) {
		const home = makeHome();
		try {
			const port = await freePort();
			// An unrelated process: no signal of the deployment may ever
			// reach a process that it could not prove.
			const unrelated = spawn("sleep", ["300"], { detached: true, stdio: "ignore" });
			await new Promise((resolve) => setTimeout(resolve, 150));
			// Every round drives a different proof of the receiver: the
			// owner of the port and the search of the process table, and
			// every other round a launch that forks, which is the shape
			// of the CI runner that produced the duplicate.
			const extra =
				round % 3 === 0
					? { PATH: forkingSetsid(home) }
					: round % 3 === 1
						? { PATH: shadowSs(home) }
						: {};
			// The observer of the operations of the filesystem: the order of
			// the operations of both starts is the evidence of a race of the
			// locks, and the branch markers name no order.
			const observer = orderObserver(home);
			const watched = { ...extra, PATH: `${observer.dir}:${extra.PATH ?? process.env.PATH ?? ""}` };

			const [first, second] = await Promise.all([
				run("start.sh", home, port, watched, 60_000, true),
				run("start.sh", home, port, watched, 60_000, true),
			]);
			const messages = tail(
				`${outputOf(first)}${outputOf(second)}`,
				200,
			);
			const order = globalOrder(observer.log, [first.pid, second.pid], ["lock"], home);
			const raw = rawOrder(observer.log, home);
			// The instrument has to work: an observer that records nothing,
			// or an operation that belongs to no start, would make the order
			// of the evidence a silence instead of an order.
			assert.ok(
				order.length > 0,
				`round ${round}: the observer of the operations of the filesystem recorded nothing`,
			);
			assert.ok(
				order.every((line) => !line.includes(" ? ")),
				`round ${round}: an operation of the filesystem belongs to no start: ${order.join("\n")}`,
			);
			if (process.env.PI_RECEIVER_ORDER_DUMP === "1") {
				console.error(`order of round ${round}:\n${order.join("\n")}`);
			}
			const evidence = evidenceOf(home, [first, second], order, raw);
			assert.match(
				messages,
				/the receiver listens on/,
				`round ${round}: no receiver was started: ${messages}\n${evidence}`,
			);
			assert.match(
				messages,
				/the receiver already runs/,
				`round ${round}: the second start did not see the first: ${messages}\n${evidence}`,
			);
			const running = runningReceivers(home);
			assert.equal(
				running.length,
				1,
				`round ${round}: expected one receiver, found ${running.join(",")}`,
			);
			const log = readFileSync(
				join(home, ".pi-harness-runtime", "diagnostics-receiver", "receiver.log"),
				"utf8",
			);
			assert.ok(
				!log.includes("EADDRINUSE"),
				`round ${round}: a second receiver was launched on a busy port: ${log}`,
			);
			assert.ok(isAlive(unrelated.pid), `round ${round}: an unrelated process was signalled`);

			try {
				process.kill(unrelated.pid, "SIGKILL");
			} catch {
				/* the process is already gone */
			}
		} finally {
			cleanup(home);
		}
	}
});

test("a start that asks the port and the process table late never launches a second receiver", { timeout: 120_000 }, async () => {
	requireBun();
	const home = makeHome();
	try {
		const port = await freePort();
		const deploy = join(home, ".pi-harness-runtime", "diagnostics-receiver");
		// The CI runner asked the port and the process table slowly: the
		// answers it got were the answers of the moment it asked. The start
		// that asked therefore decided that no receiver of this deployment
		// runs and that the port is free - and it decided that when the
		// receiver of the other start was long up and long holding the port.
		//
		// The start that decides has to ask the port and the receiver again
		// before it launches, because the state of the port can change
		// between the question and the launch.
		const [first, second] = await Promise.all([
			run("start.sh", home, port, {
				LOCKDIR: join(home, "lock-first"),
				...staleProbes(home, "launcher"),
			}, 60_000, true),
			run("start.sh", home, port, {
				LOCKDIR: join(home, "lock-second"),
				...staleProbes(home, "decider"),
			}, 60_000, true),
		]);
		const messages = tail(`${outputOf(first)}${outputOf(second)}`, 200);
		const evidence = evidenceOf(home, [first, second]);
		assert.equal(first.code, 0, `the first start failed: ${messages}\n${evidence}`);
		assert.equal(second.code, 0, `the second start failed: ${messages}\n${evidence}`);
		const launches = messages.match(/the receiver listens on/g) ?? [];
		assert.equal(
			launches.length,
			1,
			`expected one launch, found ${launches.length}: ${messages}\n${evidence}`,
		);
		assert.match(
			messages,
			/the receiver already runs/,
			`the second start did not see the first: ${messages}\n${evidence}`,
		);
		const running = runningReceivers(home);
		assert.equal(
			running.length,
			1,
			`expected one receiver, found ${running.join(",")}`,
		);
		const logFile = join(deploy, "receiver.log");
		const log = existsSync(logFile) ? readFileSync(logFile, "utf8") : "";
		assert.ok(
			!log.includes("EADDRINUSE"),
			`a second receiver was launched on a busy port: ${log}`,
		);
	} finally {
		cleanup(home);
	}
});
test("two starts that do not share the lock of the deployment still leave exactly one receiver", { timeout: 120_000 }, async () => {
	requireBun();
	const home = makeHome();
	try {
		const port = await freePort();
		const deploy = join(home, ".pi-harness-runtime", "diagnostics-receiver");
		// The two starts do NOT share the lock of the deployment: the lock of
		// a deployment is a fact of the machine, and a machine that does not
		// hold it (a lock that another user left, a lock that was taken
		// over) lets two starts run at the same time. The receiver that is
		// still binding its port is invisible to both of them, so the lock
		// of the launch is the one fact that keeps the second start from
		// launching a second receiver.
		const observer = orderObserver(home);
		const watched = (lockdir) => ({
			LOCKDIR: lockdir,
			PATH: `${observer.dir}:${forkingSetsid(home)}`,
		});
		const [first, second] = await Promise.all([
			run("start.sh", home, port, watched(join(home, "lock-first")), 60_000, true),
			run("start.sh", home, port, watched(join(home, "lock-second")), 60_000, true),
		]);
		const messages = tail(`${outputOf(first)}${outputOf(second)}`, 200);
		const order = globalOrder(observer.log, [first.pid, second.pid], ["lock"], home);
		const raw = rawOrder(observer.log, home);
		assert.ok(
			order.length > 0,
			`the observer of the operations of the filesystem recorded nothing`,
		);
		assert.ok(
			order.every((line) => !line.includes(" ? ")),
			`an operation of the filesystem belongs to no start: ${order.join("\n")}`,
		);
		if (process.env.PI_RECEIVER_ORDER_DUMP === "1") {
			console.error(`order of the starts without a shared lock:\n${order.join("\n")}`);
		}
		const evidence = evidenceOf(home, [first, second], order, raw);
		assert.match(
			messages,
			/the receiver listens on/,
			`no receiver was started: ${messages}\n${evidence}`,
		);
		assert.match(
			messages,
			/the receiver already runs/,
			`the second start did not see the first: ${messages}\n${evidence}`,
		);
		const running = runningReceivers(home);
		assert.equal(
			running.length,
			1,
			`expected one receiver, found ${running.join(",")}`,
		);
		const logFile = join(deploy, "receiver.log");
		const log = existsSync(logFile) ? readFileSync(logFile, "utf8") : "";
		assert.ok(
			!log.includes("EADDRINUSE"),
			`a second receiver was launched on a busy port: ${log}`,
		);
	} finally {
		cleanup(home);
	}
});

test("a mkdir that is not exclusive never lets two starts launch a second receiver", { timeout: 120_000 }, async () => {
	requireBun();
	const home = makeHome();
	try {
		const port = await freePort();
		// The lock of the launch is a lock only when the creation of its
		// directory is exclusive. The runner of the CI had a mkdir that
		// succeeded on a directory that was already there, so both starts
		// took the same lock, both found the port free and both launched a
		// receiver. The case runs on such a mkdir, with a receiver that
		// takes its port late, so the lock of the launch has to hold anyway.
		const loose = looseMkdir(home);
		const observer = orderObserver(home, `${loose}:${process.env.PATH ?? ""}`);
		const first_probes = staleProbes(home, "one");
		const second_probes = staleProbes(home, "two");
		const watched = (lockdir, probes) => ({
			LOCKDIR: lockdir,
			FAKE_MODE: "late",
			...probes,
			PATH: `${observer.dir}:${loose}:${probes.PATH}`,
		});
		const [first, second] = await Promise.all([
			run("start.sh", home, port, watched(join(home, "lock-first"), first_probes), 60_000, true),
			run("start.sh", home, port, watched(join(home, "lock-second"), second_probes), 60_000, true),
		]);
		const messages = tail(`${outputOf(first)}${outputOf(second)}`, 200);
		const order = globalOrder(observer.log, [first.pid, second.pid], ["lock"], home);
		const raw = rawOrder(observer.log, home);
		const evidence = evidenceOf(home, [first, second], order, raw, observer);
		if (process.env.PI_RECEIVER_ORDER_DUMP === "1") {
			console.error(`order of the starts without an exclusive mkdir:\n${order.join("\n")}`);
		}
		assert.ok(
			order.length > 0,
			`the observer of the operations of the filesystem recorded nothing`,
		);
		assert.match(
			messages,
			/the receiver listens on/,
			`no receiver was started: ${messages}\n${evidence}`,
		);
		assert.match(
			messages,
			/the receiver already runs/,
			`the second start did not see the first: ${messages}\n${evidence}`,
		);
		const running = runningReceivers(home);
		assert.equal(
			running.length,
			1,
			`expected one receiver, found ${running.join(",")}: ${evidence}`,
		);
		const logFile = join(home, ".pi-harness-runtime", "diagnostics-receiver", "receiver.log");
		const log = existsSync(logFile) ? readFileSync(logFile, "utf8") : "";
		assert.ok(
			!log.includes("EADDRINUSE"),
			`a second receiver was launched on a busy port: ${log}\n${evidence}`,
		);
	} finally {
		cleanup(home);
	}
});
test("a receiver that is starting is waited for and never started twice", { timeout: TIMEOUT_MS }, async () => {
	requireBun();
	const home = makeHome();
	try {
		const port = await freePort();
		const deploy = join(home, ".pi-harness-runtime", "diagnostics-receiver");
		// A receiver of this deployment that is starting: it runs, its command
		// line holds the entry of the deployment, and it has not taken the port
		// yet. This is the window of the race of two starts: the port looks
		// free, so a start that does not look at the process table launches a
		// second receiver.
		const starting = spawn(process.execPath, ["run", join(deploy, "receiver.ts")], {
			env: { ...scriptEnv(home, port), FAKE_MODE: "delayed" },
			detached: true,
			stdio: "ignore",
		});
		try {
			await new Promise((resolve) => setTimeout(resolve, 250));
			const before = runningReceivers(home);
			assert.deepEqual(
				before,
				[starting.pid],
				`the receiver that is starting was not found: ${before.join(",")}`,
			);

			const result = await run("start.sh", home, port);
			assert.equal(result.code, 0, `the start refused the receiver that was starting: ${result.err}`);
			assert.match(
				result.out,
				/the receiver already runs/,
				`the start did not adopt the receiver that was starting: ${result.out}${result.err}`,
			);
			const after = runningReceivers(home);
			assert.deepEqual(
				after,
				before,
				`the start started a second receiver: ${after.join(",")}`,
			);
			const logFile = join(deploy, "receiver.log");
			const log = existsSync(logFile) ? readFileSync(logFile, "utf8") : "";
			assert.ok(
				!log.includes("EADDRINUSE"),
				`a second receiver was launched on the port of the first one: ${log}`,
			);
		} finally {
			try {
				process.kill(starting.pid, "SIGKILL");
			} catch {
				/* the process is already gone */
			}
		}
	} finally {
		cleanup(home);
	}
});

test("a start never launches a receiver while another start of the deployment is launching one", { timeout: TIMEOUT_MS }, async () => {
	requireBun();
	const home = makeHome();
	try {
		const port = await freePort();
		const deploy = join(home, ".pi-harness-runtime", "diagnostics-receiver");
		// Another start of this deployment is launching a receiver right now.
		// Its receiver is invisible to every check of this start: it has no
		// pid file, it does not answer yet, the port looks free and the
		// process table does not hold it yet. The lock of the launch is the
		// one fact that the other start leaves behind, so this start has to
		// wait for its receiver instead of launching a second one.
		const owner = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
		const launchLock = join(deploy, ".receiver.launch.lock");
		mkdirSync(launchLock, { recursive: true });
		writeFileSync(join(launchLock, "owner"), `${owner.pid}\n`);
		try {
			const result = await run("start.sh", home, port, { START_TIMEOUT: "4" });
			assert.notEqual(
				result.code,
				0,
				`the start ignored the lock of the launch: ${result.out}${result.err}`,
			);
			assert.match(
				outputOf(result),
				/another start of this deployment is launching a receiver/,
				`the start did not report the lock of the launch: ${result.out}${result.err}`,
			);
			assert.deepEqual(
				runningReceivers(home),
				[],
				"the start launched a receiver while another start was launching one",
			);
			const logFile = join(deploy, "receiver.log");
			const log = existsSync(logFile) ? readFileSync(logFile, "utf8") : "";
			assert.ok(
				!log.includes("EADDRINUSE"),
				`a second receiver was launched on the port of the first one: ${log}`,
			);
			assert.ok(isAlive(owner.pid), "the owner of the lock of the launch was signalled");
			assert.ok(
				existsSync(join(launchLock, "owner")),
				"the lock of the launch of the other start was taken over",
			);
		} finally {
			try {
				process.kill(owner.pid, "SIGKILL");
			} catch {
				/* the process is already gone */
			}
		}
	} finally {
		cleanup(home);
	}
});

test("a receiver that never answers is never started twice and never signalled", { timeout: TIMEOUT_MS }, async () => {
	requireBun();
	const home = makeHome();
	try {
		const port = await freePort();
		const deploy = join(home, ".pi-harness-runtime", "diagnostics-receiver");
		// A receiver of this deployment that runs and never answers: it does
		// not take the port, so the port looks free, and a start that does not
		// look at the process table launches a second receiver.
		const hanging = spawn(process.execPath, ["run", join(deploy, "receiver.ts")], {
			env: { ...scriptEnv(home, port), FAKE_MODE: "hang" },
			detached: true,
			stdio: "ignore",
		});
		try {
			await new Promise((resolve) => setTimeout(resolve, 250));
			const before = runningReceivers(home);
			assert.deepEqual(
				before,
				[hanging.pid],
				`the receiver that never answers was not found: ${before.join(",")}`,
			);

			const result = await run("start.sh", home, port, { START_TIMEOUT: "4" });
			assert.notEqual(
				result.code,
				0,
				`the start accepted a receiver that never answers: ${result.out}${result.err}`,
			);
			assert.match(
				`${result.out}${result.err}`,
				/no second receiver was started/,
				`the start did not report that it started no second receiver: ${result.out}${result.err}`,
			);
			const after = runningReceivers(home);
			assert.deepEqual(
				after,
				before,
				`the start started a second receiver: ${after.join(",")}`,
			);
			assert.ok(isAlive(hanging.pid), "the receiver that never answers was signalled");
			const logFile = join(deploy, "receiver.log");
			const log = existsSync(logFile) ? readFileSync(logFile, "utf8") : "";
			assert.ok(
				!log.includes("EADDRINUSE"),
				`a second receiver was launched on the port of the first one: ${log}`,
			);
		} finally {
			try {
				process.kill(hanging.pid, "SIGKILL");
			} catch {
				/* the process is already gone */
			}
		}
	} finally {
		cleanup(home);
	}
});

test("a busy port never gets a second receiver and the running receiver survives", { timeout: TIMEOUT_MS }, async () => {
	requireBun();
	const home = makeHome();
	try {
		const port = await freePort();
		const deploy = join(home, ".pi-harness-runtime", "diagnostics-receiver");
		// A receiver that holds the port and never answers the health
		// route: the port is busy and the answer of the route does not
		// arrive in time. This is the shape of a slow machine, and it is
		// the shape that let a second start launch a second receiver on a
		// busy port.
		const running = spawn(process.execPath, ["run", join(deploy, "receiver.ts")], {
			env: { ...scriptEnv(home, port), FAKE_MODE: "stall" },
			detached: true,
			stdio: "ignore",
		});
		try {
			assert.ok(
				await waitForThePort(port),
				"the receiver of the fixture never took the port",
			);
			const before = runningReceivers(home);
			assert.equal(before.length, 1, `expected one receiver, found ${before.join(",")}`);

			const result = await run("start.sh", home, port);
			assert.notEqual(result.code, 0, "the start accepted a busy port");
			assert.match(`${result.out}${result.err}`, /did not answer/);
			// No second receiver was launched: the log of the deployment
			// holds no EADDRINUSE. A launch that never happened leaves no
			// log at all, and that is the proof of the strongest kind.
			const logFile = join(
				home,
				".pi-harness-runtime",
				"diagnostics-receiver",
				"receiver.log",
			);
			const log = existsSync(logFile) ? readFileSync(logFile, "utf8") : "";
			assert.ok(
				!log.includes("EADDRINUSE"),
				`a second receiver was launched on a busy port: ${log}`,
			);
			// The receiver that was already running survived the start.
			const after = runningReceivers(home);
			assert.equal(
				after.length,
				1,
				`the start left ${after.length} receivers behind: ${after.join(",")}`,
			);
			assert.deepEqual(after, before, "the receiver was replaced instead of kept");
			assert.ok(isAlive(running.pid), "the receiver that was already running was stopped");
		} finally {
			try {
				process.kill(running.pid, "SIGKILL");
			} catch {
				/* the process is already gone */
			}
		}
	} finally {
		cleanup(home);
	}
});

test("a receiver without a pid file is adopted instead of started twice", { timeout: TIMEOUT_MS }, async () => {
	requireBun();
	const home = makeHome();
	try {
		const port = await freePort();
		const deploy = join(home, ".pi-harness-runtime", "diagnostics-receiver");
		const started = await run("start.sh", home, port);
		assert.equal(started.code, 0, `the receiver did not start: ${started.err}`);
		const running = runningReceivers(home);
		assert.equal(running.length, 1, `expected one receiver, found ${running.join(",")}`);

		// The state of the deployment is lost: the receiver runs and answers,
		// but nothing on the disk names it.
		rmSync(join(deploy, "receiver.pid"), { force: true });
		rmSync(join(deploy, "receiver.state"), { force: true });

		const second = await run("start.sh", home, port, { PATH: shadowSs(home) });
		assert.equal(second.code, 0, `the second start refused the running receiver: ${second.err}`);
		assert.match(second.out, /the receiver already runs/);
		const after = runningReceivers(home);
		assert.equal(
			after.length,
			1,
			`the second start launched a second receiver: ${after.join(",")}`,
		);
		assert.deepEqual(after, running, "the receiver was replaced instead of adopted");
	} finally {
		cleanup(home);
	}
});

test("the lock of a live owner is never taken over and the residue of a dead owner is", { timeout: TIMEOUT_MS }, async () => {
	requireBun();
	const home = makeHome();
	try {
		const deploy = join(home, ".pi-harness-runtime", "diagnostics-receiver");
		const lock = join(deploy, ".receiver.lock");
		mkdirSync(lock, { recursive: true });
		// The owner of the lock lives: the lock is never taken over, not
		// even when it is old, because an owner may hold a lock longer than
		// any age.
		writeFileSync(join(lock, "owner"), `${process.pid}\n`);
		const held = spawnSync("sh", ["-c", `. "${join(deploy, "lib.sh")}"; lock_acquire; status=$?; echo "acquired=$status"`], {
			env: scriptEnv(home, 12345, { LOCK_ATTEMPTS: "2", LOCK_SLEEP: "0" }),
			encoding: "utf8",
		});
		assert.match(held.stdout, /acquired=1/, `the lock of a live owner was taken over: ${held.stdout}${held.stderr}`);
		assert.ok(existsSync(join(lock, "owner")), "the lock of the live owner was removed");

		// The owner of the lock is gone: the residue is taken over.
		const dead = Number(readFileSync("/proc/sys/kernel/pid_max", "utf8").trim()) + 1;
		writeFileSync(join(lock, "owner"), `${dead}\n`);
		const taken = spawnSync("sh", ["-c", `. "${join(deploy, "lib.sh")}"; lock_acquire; status=$?; echo "acquired=$status"`], {
			env: scriptEnv(home, 12345, { LOCK_ATTEMPTS: "2", LOCK_SLEEP: "0" }),
			encoding: "utf8",
		});
		assert.match(taken.stdout, /acquired=0/, `the residue of a dead owner was not taken over: ${taken.stdout}${taken.stderr}`);
	} finally {
		cleanup(home);
	}
});

test("the lock of a live owner survives a reader that finds it a moment later", { timeout: TIMEOUT_MS }, async () => {
	requireBun();
	const home = makeHome();
	try {
		const deploy = join(home, ".pi-harness-runtime", "diagnostics-receiver");
		const lock = join(deploy, ".receiver.lock");
		mkdirSync(lock, { recursive: true });
		// The owner of the lock lives: its pid is in the file of the owner.
		writeFileSync(join(lock, "owner"), `${process.pid}\n`);
		// The owner of the lock writes its pid right after it creates the
		// directory, so a reader can find the file of the owner EMPTY and
		// find the owner ALIVE a moment later. The shim of "cat" reproduces
		// that window: the first read of the owner file is empty and every
		// later read holds a live pid. A reader that decides from two
		// readings takes the lock of a living owner over.
		const bin = join(home, "bin");
		mkdirSync(bin, { recursive: true });
		writeFileSync(
			join(bin, "cat"),
			`#!/bin/sh
for arg in "$@"; do
	case "$arg" in
		*.receiver.lock/owner)
			if [ ! -f "$HOME/.owner-was-read" ]; then
				: >"$HOME/.owner-was-read"
				exit 0
			fi
			echo ${process.pid}
			exit 0
			;;
	esac
done
exec /bin/cat "$@"
`,
		);
		chmodSync(join(bin, "cat"), 0o755);
		const held = spawnSync(
			"sh",
			["-c", `. "${join(deploy, "lib.sh")}"; lock_acquire; status=$?; echo "acquired=$status"`],
			{
				env: scriptEnv(home, 12345, {
					LOCK_ATTEMPTS: "2",
					LOCK_SLEEP: "0",
					PATH: `${bin}:${process.env.PATH ?? ""}`,
				}),
				encoding: "utf8",
			},
		);
		assert.match(
			held.stdout,
			/acquired=1/,
			`the lock of a live owner was taken over: ${held.stdout}${held.stderr}`,
		);
		assert.ok(existsSync(join(lock, "owner")), "the lock of the live owner was removed");
	} finally {
		cleanup(home);
	}
});

test("a genuine receiver is stopped and its files are removed", { timeout: TIMEOUT_MS }, async () => {
	requireBun();
	const home = makeHome();
	try {
		const port = await freePort();
		const deploy = join(home, ".pi-harness-runtime", "diagnostics-receiver");
		const started = await run("start.sh", home, port);
		assert.equal(started.code, 0, `the receiver did not start: ${started.err}`);
		assert.match(started.out, /the receiver listens on/);

		const pid = Number(readFileSync(join(deploy, "receiver.pid"), "utf8").trim());
		assert.ok(Number.isInteger(pid) && pid > 0, "the pid file holds no usable pid");
		assert.ok(isAlive(pid), "the receiver does not run");

		const state = readFileSync(join(deploy, "receiver.state"), "utf8").trim().split(/\s+/);
		assert.equal(state[0], String(pid), "the state does not name the receiver");
		assert.ok(state[1] && state[1] !== "unknown", "the state holds no birth identity");

		const stopped = await run("stop.sh", home, port);
		assert.equal(stopped.code, 0, `the receiver was not stopped: ${stopped.err}`);
		assert.match(stopped.out, /is stopped|was killed/);
		// The receiver is gone when its process is gone. The pid alone does
		// not prove it: the kernel reuses the numbers, and a process that
		// ended can be a zombie for a moment.
		assert.ok(
			!stillRunsTheReceiver(pid, state[1]),
			"the receiver still runs",
		);
		assert.ok(!existsSync(join(deploy, "receiver.pid")), "the pid file was left behind");
		assert.ok(!existsSync(join(deploy, "receiver.state")), "the state was left behind");
	} finally {
		cleanup(home);
	}
});

test("a listener that answers 404 is not the receiver", { timeout: TIMEOUT_MS }, async () => {
	requireBun();
	const home = makeHome();
	try {
		const port = await freePort();
		const deploy = join(home, ".pi-harness-runtime", "diagnostics-receiver");
		const result = await run("start.sh", home, port, { FAKE_MODE: "notfound" });
		assert.notEqual(result.code, 0, "a wrong listener was accepted as the receiver");
		assert.match(result.err, /did not answer/);
		assert.equal(runningReceivers(home).length, 0, "the failed start left a process behind");
		assert.ok(!existsSync(join(deploy, "receiver.pid")), "the failed start left a pid file behind");
	} finally {
		cleanup(home);
	}
});

test("a listener that answers 401 is not the receiver", { timeout: TIMEOUT_MS }, async () => {
	requireBun();
	const home = makeHome();
	try {
		const port = await freePort();
		const result = await run("start.sh", home, port, { FAKE_MODE: "unauthorized" });
		assert.notEqual(result.code, 0, "an unauthorized answer was accepted as the receiver");
		assert.match(result.err, /did not answer/);
		assert.equal(runningReceivers(home).length, 0, "the failed start left a process behind");
	} finally {
		cleanup(home);
	}
});
test("a process that only mentions the receiver is never adopted and never signalled", { timeout: TIMEOUT_MS }, async () => {
	requireBun();
	const home = makeHome();
	try {
		const port = await freePort();
		const deploy = join(home, ".pi-harness-runtime", "diagnostics-receiver");
		const entry = join(deploy, "receiver.ts");
		// A listener that answers the health route of the receiver, but that
		// is not the receiver of this deployment: its command line names
		// another file, so it can never be proven.
		const listenerEntry = join(home, "listener.ts");
		writeFileSync(
			listenerEntry,
			`const server = Bun.serve({
	port: Number(process.env.PORT ?? "0"),
	hostname: "127.0.0.1",
	fetch() {
		return new Response(JSON.stringify({ configured: true }), {
			status: 200,
			headers: { "content-type": "application/json" },
		});
	},
});
`,
		);
		const listener = spawn(process.execPath, ["run", listenerEntry], {
			env: { ...scriptEnv(home, port), PORT: String(port) },
			detached: true,
			stdio: "ignore",
		});
		// A decoy: a process of this user that holds the path of the receiver
		// as one of its arguments, and that is not the receiver. A proof that
		// only looks at the argument takes it for the receiver, and a start
		// that adopts it writes the pid of a process that answers nothing.
		// The process must be one that keeps the argument in its command
		// line and that stays alive: sleep refuses a second argument.
		const decoy = spawn("tail", ["-f", entry], { detached: true, stdio: "ignore" });
		try {
			assert.ok(
				await waitForTheHealthRoute(port),
				"the listener of the case never answered the health route",
			);
			const result = await run("start.sh", home, port);
			assert.notEqual(
				result.code,
				0,
				`a process that only mentions the receiver was adopted: ${result.out}${result.err}`,
			);
			assert.match(
				`${result.out}${result.err}`,
				/could not be proven/,
				`the start did not report that it proved no receiver: ${result.out}${result.err}`,
			);
			assert.ok(
				isAlive(decoy.pid),
				`a process that only mentions the receiver was signalled: ${result.out}${result.err}`,
			);
			assert.ok(
				!existsSync(join(deploy, "receiver.pid")),
				`the failed start left a pid file behind: ${result.out}${result.err}`,
			);
		} finally {
			for (const pid of [listener.pid, decoy.pid]) {
				try {
					process.kill(pid, "SIGKILL");
				} catch {
					/* the process is already gone */
				}
			}
		}
	} finally {
		cleanup(home);
	}
});

test("a listener that never answers fails inside the bounded attempt", { timeout: TIMEOUT_MS }, async () => {
	requireBun();
	const home = makeHome();
	try {
		const port = await freePort();
		const began = Date.now();
		const result = await run("start.sh", home, port, { FAKE_MODE: "stall" }, 40_000);
		const elapsed = Date.now() - began;
		assert.notEqual(result.code, 0, "a hanging listener was accepted as the receiver");
		assert.ok(elapsed < 30_000, `the startup waited ${elapsed}ms`);
		assert.equal(runningReceivers(home).length, 0, "the failed start left a process behind");
	} finally {
		cleanup(home);
	}
});

test("a port that is already in use fails visibly and leaves nothing behind", { timeout: TIMEOUT_MS }, async () => {
	requireBun();
	const home = makeHome();
	try {
		const port = await freePort();
		const blocker = net.createServer();
		await new Promise((resolve) => blocker.listen(port, "127.0.0.1", resolve));
		try {
			const result = await run("start.sh", home, port);
			assert.notEqual(result.code, 0, "the start reported success on a busy port");
			assert.match(`${result.out}${result.err}`, /did not answer/);
			assert.equal(runningReceivers(home).length, 0, "the failed start left a process behind");
		} finally {
			await new Promise((resolve) => blocker.close(resolve));
		}
	} finally {
		cleanup(home);
	}
});

/**
 * A command of the deployment, with its continuation lines.
 *
 * A command of the document is written over several lines, and a name that
 * is only on a continuation line is still part of the command.
 */
function commandOf(deployment, marker) {
	const lines = deployment.split("\n");
	const start = lines.findIndex((line) => line.includes(marker));
	if (start < 0) return "";
	const parts = [lines[start]];
	for (let index = start + 1; index < lines.length; index += 1) {
		const line = lines[index];
		if (!/^\s+\S/.test(line)) break;
		parts.push(line);
	}
	return parts.join(" ");
}

test("the documented deployment carries both scripts of the reboot", () => {
	// The deployment path is the one the operator follows. When it leaves
	// a script behind, the host cannot prove the acceptance it needs: the
	// simulator and the read only acceptance of a real reboot are part of
	// the deployment, not an extra step.
	const readme = readFileSync(join(SCRIPTS, "README.md"), "utf8");
	const start = readme.indexOf("## The deployment");
	assert.ok(start >= 0, "the deployment has no section of its own");
	const end = readme.indexOf("\n## ", start + 1);
	const deployment = readme.slice(start, end < 0 ? undefined : end);
	const copy = commandOf(deployment, "cp ");
	const modes = commandOf(deployment, "chmod 700");
	for (const script of ["verify-reboot.sh", "verify-post-reboot.sh"]) {
		assert.ok(
			copy.includes(script),
			`the deployment does not copy ${script}`,
		);
		assert.ok(
			modes.includes(script),
			`the deployment does not make ${script} executable`,
		);
	}
});
