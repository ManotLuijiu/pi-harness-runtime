#!/usr/bin/env node
/**
 * The acceptance of the receiver after a REAL reboot is READ-ONLY.
 *
 * deploy/diagnostics-receiver/verify-reboot.sh is a PRE-REBOOT SIMULATOR: it
 * stops the running receiver, it restarts it at the end and it requires the
 * boot log to be ABSENT, so it can never be the acceptance of a real boot.
 * The acceptance of a real boot is deploy/diagnostics-receiver/
 * verify-post-reboot.sh, and these tests hold it to that promise:
 *
 *  1. a boot.log that is present for a genuine new boot PASSES and no start
 *     or stop of the receiver happens at all,
 *  2. a simulated boot without a changed boot id FAILS the acceptance,
 *  3. an absent credential and an invalid credential are reported accurately,
 *  4. an unrelated or reused pid is reported accurately and is never
 *     signalled,
 *  5. a receiver that was started by hand after the boot is reported
 *     accurately,
 *  6. a duplicate receiver is reported accurately,
 *  7. missing evidence is reported accurately,
 *  8. the verifier writes nothing into the deployment,
 *  9. the record of the pre-boot state names the facts and never the
 *     credential,
 * 10. a changed entry of the crontab is reported,
 * 11. durable data that was lost is reported.
 *
 * The tests drive the SHIPPED script against a temporary home, so nothing of
 * the machine is touched. The health route is answered by a fake curl whose
 * answer the case controls, and the receiver process is a real process whose
 * command line holds the entry of the deployment, so the identity of the
 * process is proven the way the deployment proves it.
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

const REPO = fileURLToPath(new URL("..", import.meta.url));
const SCRIPT = join(REPO, "deploy", "diagnostics-receiver", "verify-post-reboot.sh");
const CREDENTIAL = "the-credential-of-the-suite";

/** The ticks of a second of the kernel, the way the deployment reads them. */
const CLK_TCK = Number(
	spawnSync("getconf", ["CLK_TCK"], { encoding: "utf8" }).stdout.trim() || "100",
);

/** The sleep of the machine, used for a process that is not the receiver. */
const SLEEP = existsSync("/bin/sleep") ? "/bin/sleep" : "/usr/bin/sleep";

/** The shell of the machine, copied so that it can be the runtime of a case. */
const SHELL = existsSync("/bin/sh") ? "/bin/sh" : "/usr/bin/sh";

/**
 * The field 22 of /proc/<pid>/stat: the birth identity of the process.
 *
 * The command of a process can hold spaces and parentheses, so the fields are
 * counted behind the last ')'.
 */
function startTicks(pid) {
	const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
	const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
	return rest[19];
}

/** A write of a file, with its directory. */
function writeFile(path, content, mode) {
	mkdirSync(join(path, ".."), { recursive: true });
	writeFileSync(path, content);
	if (mode !== undefined) chmodSync(path, mode);
}

/**
 * The home of a case: the deployment, the keys, the durable data, the facts
 * of the kernel and the fake commands.
 */
function makeHome() {
	const home = mkdtempSync(join(tmpdir(), "post-reboot-"));
	const deploy = join(home, ".pi-harness-runtime", "diagnostics-receiver");
	const keys = join(home, ".pi-harness-runtime", "keys");
	const logs = join(home, ".pi-harness-runtime", "logs");
	const bin = join(home, "bin");
	for (const dir of [deploy, keys, logs, bin]) mkdirSync(dir, { recursive: true });

	// The runtime of the deployment: the identity of a receiver is proven
	// against the executable of its process and against the entry as one of
	// its arguments, so the case needs a runtime of its own. It is a copy of
	// a shell, and the entry of the case is a script it runs: the command
	// line of the process holds the entry exactly like the command line of
	// the real receiver holds it.
	const runtime = join(home, "fake-bun");
	copyFileSync(SHELL, runtime);
	chmodSync(runtime, 0o755);

	// The entry of the deployment: the command line of the process holds it
	// as its own argument. The script sleeps, so the process stays alive.
	const entry = join(deploy, "receiver.ts");
	writeFile(entry, "while :; do sleep 60; done\n");

	// The start and the stop of the deployment: the verifier must never call
	// them, and the marker proves it.
	const marker = join(home, "called-marker");
	writeFile(join(deploy, "start.sh"), `#!/bin/sh\necho start >> "${marker}"\n`, 0o755);
	writeFile(join(deploy, "stop.sh"), `#!/bin/sh\necho stop >> "${marker}"\n`, 0o755);

	// The fake crontab and the fake curl.
	const crontab = join(home, "crontab.txt");
	writeFile(join(bin, "crontab"), `#!/bin/sh\ncat "${crontab}" 2>/dev/null\n`, 0o755);
	const curlStatus = join(home, "curl-status");
	const curlBody = join(home, "curl-body");
	const curlArgs = join(home, "curl-args");
	writeFile(
		join(bin, "curl"),
		`#!/bin/sh\nprintf '%s\\n' "$*" >> "${curlArgs}"\n` +
			`body=$(cat "${curlBody}" 2>/dev/null || true)\n` +
			`status=$(cat "${curlStatus}" 2>/dev/null || echo 000)\n` +
			`printf '%s' "$body"\nprintf '\\n%s' "$status"\n`,
		0o755,
	);

	// The facts of the kernel, replaceable by the case.
	const bootIdFile = join(home, "boot_id");
	const uptimeFile = join(home, "uptime");
	const statFile = join(home, "stat");
	const startTicksFile = join(home, "start_ticks");
	writeFileSync(bootIdFile, "boot-id-of-the-case\n");
	writeFileSync(uptimeFile, "1000 0.00\n");
	writeFileSync(statFile, "btime 1700000000\n");
	writeFileSync(startTicksFile, "0\n");

	// The credential of the ingest.
	writeFileSync(join(keys, "log-ingest-token.txt"), `${CREDENTIAL}\n`);

	// The entry of the @reboot of the deployment.
	const cronEntry = `@reboot ${join(deploy, "start.sh")} >> ${join(deploy, "boot.log")} 2>&1`;
	writeFileSync(crontab, `${cronEntry}\n`);

	const env = {
		...process.env,
		PATH: `${bin}:${process.env.PATH}`,
		DEPLOY: deploy,
		KEYS: keys,
		TOKENFILE: join(keys, "log-ingest-token.txt"),
		PIDFILE: join(deploy, "receiver.pid"),
		STATEFILE: join(deploy, "receiver.state"),
		LOGFILE: join(deploy, "receiver.log"),
		RECEIVER_ENTRY: entry,
		BUN: runtime,
		BOOT_ID_FILE: bootIdFile,
		UPTIME_FILE: uptimeFile,
		STAT_FILE: statFile,
		START_TICKS_FILE: startTicksFile,
		BOOT_LOG: join(deploy, "boot.log"),
		LOG_ROOT: logs,
		INBOUND_DIR: join(logs, "inbound"),
		OUTBOX_DIR: join(logs, "outbox"),
		INDEX_DIR: join(logs, "index"),
		INCIDENT_DIR: join(logs, "incidents"),
		FAKE_CRONTAB: crontab,
		FAKE_CURL_STATUS: curlStatus,
		FAKE_CURL_BODY: curlBody,
		FAKE_CURL_ARGS: curlArgs,
	};

	return {
		home,
		deploy,
		keys,
		logs,
		bin,
		runtime,
		entry,
		marker,
		bootIdFile,
		uptimeFile,
		startTicksFile,
		crontab,
		curlStatus,
		curlBody,
		curlArgs,
		env,
	};
}

/**
 * A receiver of the deployment: a real process whose command line holds the
 * entry of the deployment as its own argument.
 */
function startReceiver(home) {
	const child = spawn(home.runtime, [home.entry, "600"], { stdio: "ignore" });
	return child.pid;
}

/**
 * The facts of the kernel, written for the case.
 *
 * The uptime of the host and the seconds since the boot at which the
 * receiver started are two views of the same moment, so they are written
 * together: the age of the receiver is the uptime minus the start.
 *
 * The second number is the quantity that the acceptance of the boot decides.
 * The age of the process is a different quantity, and a case that used the
 * age as the moment of the start would accept a receiver that was started by
 * hand a day after the boot.
 */
function writeBootFacts(home, uptimeSeconds, startedAfterBootSeconds) {
	writeFileSync(home.uptimeFile, `${uptimeSeconds} 0.00\n`);
	writeFileSync(
		home.startTicksFile,
		`${Math.round(startedAfterBootSeconds * CLK_TCK)}\n`,
	);
}

/** The state and the pid file of a receiver of the case. */
function writeReceiverFiles(home, pid) {
	writeFileSync(join(home.deploy, "receiver.pid"), `${pid}\n`);
	writeFileSync(join(home.deploy, "receiver.state"), `${pid} ${startTicks(pid)}\n`);
}

/** The durable data of the case: a number of files in a directory. */
function writeDurable(dir, count) {
	mkdirSync(dir, { recursive: true });
	for (let i = 0; i < count; i++) writeFileSync(join(dir, `batch-${i}.json`), "{}\n");
}

/** The run of the verifier. */
function run(home, args) {
	const result = spawnSync("sh", [SCRIPT, ...args], {
		env: home.env,
		encoding: "utf8",
	});
	return { code: result.status, out: result.stdout ?? "", err: result.stderr ?? "" };
}

/** The cleanup of a case: the processes of the case and its home. */
function cleanup(home, pids) {
	for (const pid of pids) {
		try {
			process.kill(pid, "SIGKILL");
		} catch {
			/* the process is already gone */
		}
	}
	rmSync(home.home, { recursive: true, force: true });
}

test("a boot log of a genuine new boot passes and no start or stop happens", () => {
	const home = makeHome();
	const pid = startReceiver(home);
	try {
		writeReceiverFiles(home, pid);
		writeBootFacts(home, 30, 30);
		writeDurable(join(home.logs, "outbox"), 2);
		writeDurable(join(home.logs, "index"), 1);
		const baseline = join(home.home, "pre-boot.txt");
		const recorded = run(home, ["record", "--out", baseline]);
		assert.equal(recorded.code, 0, recorded.err);

		// The boot happened: the boot id of the kernel changed and the cron
		// job wrote its log.
		writeFileSync(home.bootIdFile, "boot-id-of-the-second-boot\n");
		writeFileSync(join(home.deploy, "boot.log"), "the receiver listens on 127.0.0.1:18099\n");
		writeBootFacts(home, 40, 30);
		writeFileSync(home.curlStatus, "200\n");
		writeFileSync(home.curlBody, '{"configured":true,"outbox":{"pending":0}}\n');

		const verified = run(home, ["verify", "--pre-boot", baseline]);
		assert.equal(verified.code, 0, verified.out + verified.err);
		assert.match(verified.out, /PASS {2}the boot id of the kernel changed {2}\(changed\)/);
		assert.match(verified.out, /PASS {2}the receiver answers the health route with the credential {2}\(200\)/);
		assert.match(verified.out, /PASS {2}the process is the proven receiver of the deployment {2}\(yes\)/);
		assert.match(verified.out, /PASS {2}the receiver started inside the window of the boot {2}\(yes\)/);
		assert.match(verified.out, /PASS {2}exactly one receiver runs {2}\(1\)/);
		assert.match(verified.out, /INFO {2}the boot log of the cron job {2}\(present/);

		// The verifier never called the start or the stop of the deployment.
		assert.equal(existsSync(home.marker), false, "the verifier called a start or a stop");
	} finally {
		cleanup(home, [pid]);
	}
});

test("a simulated boot without a changed boot id fails the acceptance", () => {
	const home = makeHome();
	const pid = startReceiver(home);
	try {
		writeReceiverFiles(home, pid);
		writeBootFacts(home, 30, 30);
		const baseline = join(home.home, "pre-boot.txt");
		assert.equal(run(home, ["record", "--out", baseline]).code, 0);
		writeFileSync(home.curlStatus, "200\n");
		writeFileSync(home.curlBody, '{"configured":true}\n');

		// The boot id did not change: the host never really booted.
		const verified = run(home, ["verify", "--pre-boot", baseline]);
		assert.equal(verified.code, 1);
		assert.match(verified.out, /FAIL {2}the boot id of the kernel changed {2}\(expected changed, got unchanged or unknown\)/);
	} finally {
		cleanup(home, [pid]);
	}
});

test("an absent credential is reported accurately", () => {
	const home = makeHome();
	const pid = startReceiver(home);
	try {
		writeReceiverFiles(home, pid);
		writeBootFacts(home, 30, 30);
		const baseline = join(home.home, "pre-boot.txt");
		assert.equal(run(home, ["record", "--out", baseline]).code, 0);
		writeFileSync(home.bootIdFile, "boot-id-of-the-second-boot\n");
		rmSync(join(home.keys, "log-ingest-token.txt"));

		const verified = run(home, ["verify", "--pre-boot", baseline]);
		assert.equal(verified.code, 1);
		assert.match(verified.out, /FAIL {2}the ingest credential is present {2}\(expected present, got absent\)/);
		assert.match(verified.out, /FAIL {2}the receiver answers the health route with the credential {2}\(expected 200, got no credential\)/);
	} finally {
		cleanup(home, [pid]);
	}
});

test("an invalid credential is reported accurately", () => {
	const home = makeHome();
	const pid = startReceiver(home);
	try {
		writeReceiverFiles(home, pid);
		writeBootFacts(home, 30, 30);
		const baseline = join(home.home, "pre-boot.txt");
		assert.equal(run(home, ["record", "--out", baseline]).code, 0);
		writeFileSync(home.bootIdFile, "boot-id-of-the-second-boot\n");
		writeFileSync(home.curlStatus, "401\n");
		writeFileSync(home.curlBody, '{"error":"unauthorized"}\n');

		const verified = run(home, ["verify", "--pre-boot", baseline]);
		assert.equal(verified.code, 1);
		assert.match(verified.out, /PASS {2}the ingest credential is present {2}\(present\)/);
		assert.match(
			verified.out,
			/FAIL {2}the receiver answers the health route with the credential {2}\(expected 200, got 401 \(the credential is not accepted\)\)/,
		);
	} finally {
		cleanup(home, [pid]);
	}
});

test("an unrelated pid is reported accurately and is never signalled", () => {
	const home = makeHome();
	const unrelated = spawn(SLEEP, ["600"], { stdio: "ignore" });
	const pid = startReceiver(home);
	try {
		// The pid file names a process that is not the receiver: the kernel
		// reuses the numbers.
		writeFileSync(join(home.deploy, "receiver.pid"), `${unrelated.pid}\n`);
		writeBootFacts(home, 30, 30);
		const baseline = join(home.home, "pre-boot.txt");
		assert.equal(run(home, ["record", "--out", baseline]).code, 0);
		writeFileSync(home.bootIdFile, "boot-id-of-the-second-boot\n");
		writeFileSync(home.curlStatus, "200\n");
		writeFileSync(home.curlBody, '{"configured":true}\n');

		const verified = run(home, ["verify", "--pre-boot", baseline]);
		assert.equal(verified.code, 1);
		assert.match(
			verified.out,
			/FAIL {2}the process is the proven receiver of the deployment {2}\(expected yes, got no\)/,
		);
		// The process of another program was never signalled.
		assert.doesNotThrow(() => process.kill(unrelated.pid, 0));
	} finally {
		cleanup(home, [pid, unrelated.pid]);
	}
});

test("a receiver that was started by hand after the boot is reported accurately", () => {
	const home = makeHome();
	const pid = startReceiver(home);
	try {
		writeReceiverFiles(home, pid);
		writeBootFacts(home, 30, 30);
		const baseline = join(home.home, "pre-boot.txt");
		assert.equal(run(home, ["record", "--out", baseline]).code, 0);
		writeFileSync(home.bootIdFile, "boot-id-of-the-second-boot\n");
		writeFileSync(home.curlStatus, "200\n");
		writeFileSync(home.curlBody, '{"configured":true}\n');

		// The receiver was started twelve days after the boot: it was not the
		// cron job that started it.
		writeBootFacts(home, 12 * 24 * 60 * 60, 12 * 24 * 60 * 60 - 60);
		const verified = run(home, ["verify", "--pre-boot", baseline]);
		assert.equal(verified.code, 1);
		assert.match(
			verified.out,
			/FAIL {2}the receiver started inside the window of the boot {2}\(expected yes, got no \(it started \d+ s after the boot/,
		);
		assert.match(verified.out, /INFO {2}the age of the receiver in seconds {2}\(\d+\)/);
	} finally {
		cleanup(home, [pid]);
	}
});

test("a receiver that started right after the boot is accepted when the check runs much later", () => {
	const home = makeHome();
	const pid = startReceiver(home);
	try {
		writeReceiverFiles(home, pid);
		writeBootFacts(home, 30, 30);
		const baseline = join(home.home, "pre-boot.txt");
		assert.equal(run(home, ["record", "--out", baseline]).code, 0);
		writeFileSync(home.bootIdFile, "boot-id-of-the-second-boot\n");
		writeFileSync(home.curlStatus, "200\n");
		writeFileSync(home.curlBody, '{"configured":true}\n');

		// The host has been up for twelve days and the receiver started 30
		// seconds after the boot. The start was timely, so the age of the
		// process (twelve days) may not refuse a healthy receiver.
		writeBootFacts(home, 12 * 24 * 60 * 60, 30);
		const verified = run(home, ["verify", "--pre-boot", baseline]);
		assert.equal(verified.code, 0, verified.out + verified.err);
		assert.match(
			verified.out,
			/PASS {2}the receiver started inside the window of the boot {2}\(yes\)/,
		);
		assert.match(
			verified.out,
			/INFO {2}the seconds since the boot at which the receiver started {2}\(30\)/,
		);
		assert.match(verified.out, /INFO {2}the age of the receiver in seconds {2}\(1036770\)/);
	} finally {
		cleanup(home, [pid]);
	}
});

test("a receiver that was started by hand on a long-running host is refused", () => {
	const home = makeHome();
	const pid = startReceiver(home);
	try {
		writeReceiverFiles(home, pid);
		writeBootFacts(home, 30, 30);
		const baseline = join(home.home, "pre-boot.txt");
		assert.equal(run(home, ["record", "--out", baseline]).code, 0);
		writeFileSync(home.bootIdFile, "boot-id-of-the-second-boot\n");
		writeFileSync(home.curlStatus, "200\n");
		writeFileSync(home.curlBody, '{"configured":true}\n');

		// The host has been up for a day and the receiver started 86370
		// seconds after the boot: the start was late, so the age of the
		// process (30 seconds) may not accept it.
		writeBootFacts(home, 86400, 86370);
		const verified = run(home, ["verify", "--pre-boot", baseline]);
		assert.equal(verified.code, 1, verified.out);
		assert.match(
			verified.out,
			/FAIL {2}the receiver started inside the window of the boot {2}\(expected yes, got no \(it started 86370 s after the boot/,
		);
		assert.match(verified.out, /INFO {2}the age of the receiver in seconds {2}\(30\)/);
	} finally {
		cleanup(home, [pid]);
	}
});

test("facts that disagree with the uptime of the host are refused", () => {
	const home = makeHome();
	const pid = startReceiver(home);
	try {
		writeReceiverFiles(home, pid);
		writeBootFacts(home, 30, 30);
		const baseline = join(home.home, "pre-boot.txt");
		assert.equal(run(home, ["record", "--out", baseline]).code, 0);
		writeFileSync(home.bootIdFile, "boot-id-of-the-second-boot\n");
		writeFileSync(home.curlStatus, "200\n");
		writeFileSync(home.curlBody, '{"configured":true}\n');

		// The receiver cannot have started after the uptime of the host: the
		// facts are inconsistent, so the acceptance refuses them.
		writeBootFacts(home, 100, 500);
		const verified = run(home, ["verify", "--pre-boot", baseline]);
		assert.equal(verified.code, 1, verified.out);
		assert.match(
			verified.out,
			/FAIL {2}the receiver started inside the window of the boot {2}\(expected yes, got no \(the facts are inconsistent/,
		);
	} finally {
		cleanup(home, [pid]);
	}
});

test("a receiver that started before the boot is refused", () => {
	const home = makeHome();
	const pid = startReceiver(home);
	try {
		writeReceiverFiles(home, pid);
		writeBootFacts(home, 30, 30);
		const baseline = join(home.home, "pre-boot.txt");
		assert.equal(run(home, ["record", "--out", baseline]).code, 0);
		writeFileSync(home.bootIdFile, "boot-id-of-the-second-boot\n");
		writeFileSync(home.curlStatus, "200\n");
		writeFileSync(home.curlBody, '{"configured":true}\n');

		// A process cannot have started before the boot of the kernel, so
		// such a number of seconds is a fact that cannot be true.
		writeBootFacts(home, 30, -5);
		const verified = run(home, ["verify", "--pre-boot", baseline]);
		assert.equal(verified.code, 1, verified.out);
		assert.match(
			verified.out,
			/FAIL {2}the receiver started inside the window of the boot {2}\(expected yes, got no \(it started before the boot/,
		);
	} finally {
		cleanup(home, [pid]);
	}
});

test("a duplicate receiver is reported accurately", () => {
	const home = makeHome();
	const first = startReceiver(home);
	const second = startReceiver(home);
	try {
		writeReceiverFiles(home, first);
		writeBootFacts(home, 30, 30);
		const baseline = join(home.home, "pre-boot.txt");
		assert.equal(run(home, ["record", "--out", baseline]).code, 0);
		writeFileSync(home.bootIdFile, "boot-id-of-the-second-boot\n");
		writeFileSync(home.curlStatus, "200\n");
		writeFileSync(home.curlBody, '{"configured":true}\n');

		const verified = run(home, ["verify", "--pre-boot", baseline]);
		assert.equal(verified.code, 1);
		assert.match(verified.out, /FAIL {2}exactly one receiver runs {2}\(expected 1, got 2\)/);
	} finally {
		cleanup(home, [first, second]);
	}
});

test("missing evidence is reported accurately", () => {
	const home = makeHome();
	const pid = startReceiver(home);
	try {
		writeReceiverFiles(home, pid);
		writeBootFacts(home, 30, 30);
		writeFileSync(home.curlStatus, "200\n");
		writeFileSync(home.curlBody, '{"configured":true}\n');

		// The baseline of the pre-boot state is missing.
		const withoutBaseline = run(home, ["verify"]);
		assert.equal(withoutBaseline.code, 1);
		assert.match(
			withoutBaseline.out,
			/FAIL {2}the pre-boot baseline was read {2}\(expected readable, got absent\)/,
		);

		// The boot log is missing: it is reported, and it never decides.
		const baseline = join(home.home, "pre-boot.txt");
		assert.equal(run(home, ["record", "--out", baseline]).code, 0);
		writeFileSync(home.bootIdFile, "boot-id-of-the-second-boot\n");
		const verified = run(home, ["verify", "--pre-boot", baseline]);
		assert.equal(verified.code, 0, verified.out + verified.err);
		assert.match(
			verified.out,
			/INFO {2}the boot log of the cron job {2}\(absent \(the cron job may produce no output\)\)/,
		);
	} finally {
		cleanup(home, [pid]);
	}
});

test("the verifier writes nothing into the deployment", () => {
	const home = makeHome();
	const pid = startReceiver(home);
	try {
		writeReceiverFiles(home, pid);
		writeBootFacts(home, 30, 30);
		const before = readdirSync(home.deploy).sort();
		const baseline = join(home.home, "pre-boot.txt");
		assert.equal(run(home, ["record", "--out", baseline]).code, 0);
		writeFileSync(home.bootIdFile, "boot-id-of-the-second-boot\n");
		writeFileSync(home.curlStatus, "200\n");
		writeFileSync(home.curlBody, '{"configured":true}\n');
		const verified = run(home, ["verify", "--pre-boot", baseline]);
		assert.equal(verified.code, 0, verified.out + verified.err);
		assert.deepEqual(readdirSync(home.deploy).sort(), before);

		// The baseline of the pre-boot state is never written into the
		// deployment either.
		const refused = run(home, ["record", "--out", join(home.deploy, "pre-boot.txt")]);
		assert.equal(refused.code, 2);
		assert.deepEqual(readdirSync(home.deploy).sort(), before);
	} finally {
		cleanup(home, [pid]);
	}
});

test("the record names the facts of the pre-boot state and never the credential", () => {
	const home = makeHome();
	const pid = startReceiver(home);
	try {
		writeReceiverFiles(home, pid);
		writeBootFacts(home, 30, 30);
		writeDurable(join(home.logs, "outbox"), 3);
		const recorded = run(home, ["record"]);
		assert.equal(recorded.code, 0, recorded.err);
		assert.match(recorded.out, /^boot_id=boot-id-of-the-case$/m);
		assert.match(recorded.out, new RegExp(`^receiver_pid=${pid}$`, "m"));
		assert.match(recorded.out, /^durable_outbox=3$/m);
		assert.match(recorded.out, /^credential_present=yes$/m);
		assert.equal(recorded.out.includes(CREDENTIAL), false, "the record holds the credential");
	} finally {
		cleanup(home, [pid]);
	}
});

test("a changed entry of the crontab is reported", () => {
	const home = makeHome();
	const pid = startReceiver(home);
	try {
		writeReceiverFiles(home, pid);
		writeBootFacts(home, 30, 30);
		const baseline = join(home.home, "pre-boot.txt");
		assert.equal(run(home, ["record", "--out", baseline]).code, 0);
		writeFileSync(home.bootIdFile, "boot-id-of-the-second-boot\n");
		writeFileSync(home.curlStatus, "200\n");
		writeFileSync(home.curlBody, '{"configured":true}\n');
		writeFileSync(home.crontab, `@reboot ${join(home.deploy, "other.sh")} >> ${join(home.deploy, "boot.log")} 2>&1\n`);

		const verified = run(home, ["verify", "--pre-boot", baseline]);
		assert.equal(verified.code, 1);
		assert.match(
			verified.out,
			/FAIL {2}the crontab names the start script of the deployment {2}\(expected yes, got no\)/,
		);
	} finally {
		cleanup(home, [pid]);
	}
});

test("durable data that was lost is reported", () => {
	const home = makeHome();
	const pid = startReceiver(home);
	try {
		writeReceiverFiles(home, pid);
		writeBootFacts(home, 30, 30);
		writeDurable(join(home.logs, "outbox"), 3);
		const baseline = join(home.home, "pre-boot.txt");
		assert.equal(run(home, ["record", "--out", baseline]).code, 0);
		writeFileSync(home.bootIdFile, "boot-id-of-the-second-boot\n");
		writeFileSync(home.curlStatus, "200\n");
		writeFileSync(home.curlBody, '{"configured":true}\n');
		rmSync(join(home.logs, "outbox"), { recursive: true, force: true });

		const verified = run(home, ["verify", "--pre-boot", baseline]);
		assert.equal(verified.code, 1);
		assert.match(
			verified.out,
			/FAIL {2}the durable data of the receiver continues \(outbox\) {2}\(expected at least 3, got absent\)/,
		);
	} finally {
		cleanup(home, [pid]);
	}
});
