import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, hostname, tmpdir } from "node:os";
import { delimiter, dirname, join, basename } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import * as autosetup from "../scripts/codex-autosetup.js";
import * as codex from "../scripts/codex.js";
import {
	configFileOf,
	entriesOf,
	installFakeCodex,
	serversOf,
	writeEntries,
} from "./helpers/codex-fake-cli.mjs";

const cli = fileURLToPath(new URL("../scripts/codex.js", import.meta.url));
const autosetupCli = fileURLToPath(new URL("../scripts/codex-autosetup.js", import.meta.url));
const bridge = fileURLToPath(new URL("../packages/agent-bridge/dist/cli.js", import.meta.url));
const entry = {
	name: "pi-harness",
	enabled: true,
	transport: { type: "stdio", command: "node", args: [bridge] },
};

/**
 * The fixture of the manual command.
 *
 * The home of the user, the config home of Codex and the directory of the
 * fake CLI are disposable: the test never touches the configuration of the
 * machine it runs on.
 */
function fixture(t) {
	const home = mkdtempSync(join(tmpdir(), "harness-codex-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const registry = join(home, ".pi-harness-runtime", "plan-handoff", "agents");
	const configHome = join(home, "codex-home");
	const bin = join(home, "bin");
	mkdirSync(registry, { recursive: true });
	mkdirSync(configHome, { recursive: true });
	installFakeCodex(bin);
	const write = (entries) => writeEntries(configHome, entries);

	return {
		home,
		configHome,
		write,
		read: () => readFileSync(configFileOf(configHome), "utf8"),
		run: (...args) => {
			const result = spawnSync("node", [cli, ...args], {
				cwd: home,
				env: {
					...process.env, HOME: home, USERPROFILE: home,
					PATH: bin + delimiter + process.env.PATH, CODEX_HOME: configHome,
				},
				encoding: "utf8",
				timeout: 15_000,
			});
			assert.ifError(result.error);
			assert.equal(result.stderr, "");
			return { status: result.status, output: result.stdout.trim() };
		},
		register: (agentId, options = {}) => {
			writeFileSync(join(registry, agentId + ".json"), JSON.stringify({
				agentId, sessionId: agentId, generation: 1, workspace: home, host: hostname(),
				startedAt: Date.now(), heartbeatAt: Date.now(), ...options,
			}));
		},
	};
}

/**
 * The fixture of the automatic setup.
 *
 * The home of the user, the config home of Codex and the directory of the
 * fake CLI are disposable: the test never touches the configuration of the
 * machine it runs on.
 */
function autosetupFixture(t) {
	const root = mkdtempSync(join(tmpdir(), "harness-codex-autosetup-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));

	const home = join(root, "home");
	const bin = join(root, "bin");
	const emptyBin = join(root, "empty-bin");
	mkdirSync(home, { recursive: true });
	mkdirSync(emptyBin, { recursive: true });
	installFakeCodex(bin);

	/** The configuration of the machine, watched by the fixture. */
	const realConfig = join(homedir(), ".codex", "config.toml");
	const realDigest = () => {
		try {
			return createHash("sha256").update(readFileSync(realConfig)).digest("hex");
		} catch {
			return "absent";
		}
	};
	const before = realDigest();
	t.after(() => {
		assert.equal(
			realDigest(),
			before,
			"the test changed the Codex configuration of the machine",
		);
	});

	/**
	 * A PATH without the fake CLI.
	 *
	 * The directory of Node stays on it, so a child can still be started:
	 * only the Codex CLI is missing.
	 */
	const nodeDirectory = dirname(
		spawnSync("node", ["-p", "process.execPath"], { encoding: "utf8" }).stdout.trim(),
	);
	const pathWithoutCodex = emptyBin + delimiter + nodeDirectory;

	const configHome = join(root, "codex-home");
	mkdirSync(configHome, { recursive: true });

	const baseEnv = {
		PATH: bin + delimiter + process.env.PATH,
		CODEX_HOME: configHome,
		HOME: home,
		USERPROFILE: home,
	};

	const statePath = (key, suffix) =>
		join(autosetup.stateDirectory(home), `${key}${suffix}`);

	return {
		root,
		home,
		bin,
		emptyBin,
		pathWithoutCodex,
		configHome,
		baseEnv,
		entries: (of = configHome) => entriesOf(of),
		servers: (of = configHome) => serversOf(of),
		writeEntries: (entries, of = configHome) => writeEntries(of, entries),
		configText: (of = configHome) => readFileSync(configFileOf(of), "utf8"),
		run: async (options = {}) =>
			await autosetup.autoSetup({
				env: { ...baseEnv, ...(options.env ?? {}) },
				home: options.home ?? home,
			}),
		key: (env = baseEnv, of = home) =>
			autosetup.configHomeKey(autosetup.effectiveConfigHome(env, of)),
		statePath,
		runCli: (options = {}) => {
			const result = spawnSync("node", [autosetupCli], {
				cwd: root,
				env: { ...process.env, ...baseEnv, ...(options.env ?? {}) },
				encoding: "utf8",
				timeout: 30_000,
			});
			assert.ifError(result.error);
			return {
				status: result.status,
				output: result.stdout,
				lines: result.stdout.split("\n").filter((line) => line.length > 0),
			};
		},
	};
}

test("setup preserves existing MCP configuration and is idempotent", (t) => {
	const f = fixture(t);
	const other = { ...entry, name: "other" };
	f.write([other]);
	assert.equal(f.run("setup").status, 0);
	const configured = f.read();
	const servers = serversOf(f.configHome);
	const unchanged = servers.find((server) => server.name === "other");
	const added = servers.find((server) => server.name === "pi-harness");
	assert.equal(unchanged.command, other.transport.command);
	assert.deepEqual(unchanged.args, other.transport.args);
	assert.equal(basename(added.command), "node");
	assert.deepEqual(added.args, [bridge]);
	assert.match(f.run("setup").output, /already registered/);
	assert.equal(f.read(), configured);

	for (const existing of [
		{ ...entry, enabled: false },
		{ ...entry, transport: { type: "stdio", command: "other" } },
	]) {
		f.write([other, existing]);
		const before = f.read();
		assert.equal(f.run("setup").status, 1);
		assert.equal(f.read(), before);
	}
});

test("doctor checks the packaged bridge and distinguishes live routing states", (t) => {
	const f = fixture(t);
	const expectStatus = (status, exitCode = 1) => {
		const result = f.run("doctor", "--json");
		assert.equal(result.status, exitCode, result.output);
		const diagnosis = JSON.parse(result.output);
		assert.equal(diagnosis.status, status);
		return diagnosis;
	};
	expectStatus("bridge-missing");
	f.write([{ ...entry, transport: { ...entry.transport, command: join(f.home, "missing", "node") } }]);
	expectStatus("bridge-unreachable");
	f.write([entry]);
	f.register("remote", { host: "another-machine.invalid" });
	f.register("expired", { heartbeatAt: Date.now() - 120_000 });
	expectStatus("pi-offline");
	f.register("other-worktree", { workspace: join(f.home, "other") });
	expectStatus("workspace-mismatch");
	f.register("local");
	assert.equal(expectStatus("ready", 0).matchingSessions, 1);
	f.register("second-local");
	assert.equal(expectStatus("multiple-sessions").matchingSessions, 2);
});

test("the automatic setup registers the bridge and reports a second run as present", async (t) => {
	const f = autosetupFixture(t);

	const first = await f.run();
	assert.equal(first.outcome, "setup-complete", first.reason);
	const entries = f.entries();
	assert.equal(entries.length, 1);
	assert.equal(entries[0].name, "pi-harness");
	assert.equal(entries[0].enabled, true);
	assert.deepEqual(entries[0].transport.args, [bridge]);

	const configured = f.configText();
	const second = await f.run();
	assert.equal(second.outcome, "already-present", second.reason);
	assert.equal(
		f.configText(),
		configured,
		"the second run wrote to the Codex configuration",
	);
	assert.equal(f.entries().length, 1);
});

test("the automatic setup leaves an entry of somebody else alone", async (t) => {
	const f = autosetupFixture(t);

	for (const existing of [
		{ ...entry, enabled: false },
		{ ...entry, transport: { type: "stdio", command: "somebody-else", args: ["server.js"] } },
	]) {
		f.writeEntries([existing]);
		const before = f.configText();
		const result = await f.run();
		assert.equal(result.outcome, "conflict", result.reason);
		assert.equal(
			f.configText(),
			before,
			"the automatic setup changed an entry that belongs to somebody else",
		);
	}
});

test("the environment opt-out skips the automatic setup", async (t) => {
	const f = autosetupFixture(t);

	const result = await f.run({ env: { PI_HARNESS_CODEX_AUTOSETUP: "0" } });
	assert.equal(result.outcome, "skipped-opt-out", result.reason);
	assert.deepEqual(f.entries(), []);
});

test("the removal of the entry by the user is a durable opt-out", async (t) => {
	const f = autosetupFixture(t);

	const first = await f.run();
	assert.equal(first.outcome, "setup-complete", first.reason);

	// The user removes the entry that the script added.
	f.writeEntries([]);
	const second = await f.run();
	assert.equal(second.outcome, "skipped-opt-out", second.reason);
	assert.deepEqual(f.entries(), [], "the entry was added again after the user removed it");

	const third = await f.run();
	assert.equal(third.outcome, "skipped-opt-out", third.reason);
	assert.deepEqual(f.entries(), []);
});

test("two config homes keep their own state", async (t) => {
	const f = autosetupFixture(t);
	const otherHome = join(f.root, "other-codex-home");
	mkdirSync(otherHome, { recursive: true });

	const first = await f.run();
	assert.equal(first.outcome, "setup-complete", first.reason);
	const second = await f.run({ env: { CODEX_HOME: otherHome } });
	assert.equal(second.outcome, "setup-complete", second.reason);
	assert.equal(f.entries().length, 1);
	assert.equal(f.entries(otherHome).length, 1);

	// The removal of the entry of one config home does not touch the other.
	f.writeEntries([]);
	const third = await f.run();
	assert.equal(third.outcome, "skipped-opt-out", third.reason);
	const fourth = await f.run({ env: { CODEX_HOME: otherHome } });
	assert.equal(fourth.outcome, "already-present", fourth.reason);
	assert.equal(f.entries(otherHome).length, 1);
});

test("a lock that another attempt holds reports the run as locked", async (t) => {
	const f = autosetupFixture(t);
	const key = f.key();
	mkdirSync(autosetup.stateDirectory(f.home), { recursive: true });
	// The lock belongs to a process that runs: it is not stale.
	writeFileSync(
		f.statePath(key, ".lock"),
		JSON.stringify({ pid: process.pid, at: Date.now(), token: "other-attempt" }),
	);

	const result = await f.run();
	assert.equal(result.outcome, "locked", result.reason);
	assert.deepEqual(f.entries(), []);

	// The lock of the attempt that ran is released, so a later run works.
	rmSync(f.statePath(key, ".lock"));
	const second = await f.run();
	assert.equal(second.outcome, "setup-complete", second.reason);
});

test("a Codex CLI that is not on the PATH is skipped", async (t) => {
	const f = autosetupFixture(t);

	const result = await f.run({ env: { PATH: f.pathWithoutCodex } });
	assert.equal(result.outcome, "skipped-no-codex", result.reason);
	assert.deepEqual(f.entries(), []);
});

test("the command line of the automatic setup is quiet and never fails", async (t) => {
	const f = autosetupFixture(t);

	const first = f.runCli();
	assert.equal(first.status, 0);
	// The second line says that the rule for reviews was written.
	assert.equal(first.lines.length, 2);
	assert.equal(first.lines[0], autosetup.ADDED_MESSAGE);
	assert.ok(first.lines[1].includes(join(f.configHome, "AGENTS.md")));
	assert.equal(f.entries().length, 1);

	const second = f.runCli();
	assert.equal(second.status, 0);
	assert.deepEqual(second.lines, []);

	const skipped = f.runCli({ env: { PI_HARNESS_CODEX_AUTOSETUP: "0" } });
	assert.equal(skipped.status, 0);
	assert.deepEqual(skipped.lines, []);

	const withoutCodex = f.runCli({ env: { PATH: f.pathWithoutCodex } });
	assert.equal(withoutCodex.status, 0);
	assert.deepEqual(withoutCodex.lines, []);
});

test("the automatic setup keeps the state of the machine untouched", async (t) => {
	const f = autosetupFixture(t);
	const key = f.key();

	await f.run();
	await f.run({ env: { PI_HARNESS_CODEX_AUTOSETUP: "0" } });

	assert.equal(
		existsSync(join(autosetup.stateDirectory(homedir()), `${key}.json`)),
		false,
		"the automatic setup wrote its state into the home of the machine",
	);
});

test("the effective config home of the automatic setup is the one of the shared module", (t) => {
	const home = mkdtempSync(join(tmpdir(), "harness-codex-home-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const configured = join(home, "codex-home");
	const linked = join(home, "linked-home");
	mkdirSync(configured, { recursive: true });
	symlinkSync(configured, linked);

	for (const env of [
		{},
		{ CODEX_HOME: configured },
		{ CODEX_HOME: linked },
		{ CODEX_HOME: "~/.codex" },
		{ CODEX_HOME: "  " },
	]) {
		assert.equal(
			autosetup.effectiveConfigHome(env, home),
			codex.effectiveConfigHome(env, home),
			`the config home of ${JSON.stringify(env)} is not the one of the shared module`,
		);
	}
	assert.equal(
		autosetup.effectiveConfigHome({ CODEX_HOME: configured }, home),
		configured,
		"the config home of an explicit CODEX_HOME is not the home itself",
	);
});
