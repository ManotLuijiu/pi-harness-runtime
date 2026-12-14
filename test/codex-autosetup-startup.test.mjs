/**
 * The deferred path of the automatic setup of the Codex bridge.
 *
 * The install hook of the package registers the bridge when the package is
 * installed. The deferred path is the next launch of Pi: the extension
 * starts the same check in the background, and the session never waits for
 * it.
 *
 * The tests drive the scheduler of the fallback with an injected loader and
 * a disposable Codex config home with a fake CLI, so the machine that runs
 * them is never touched.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";

import { createCodexAutosetupScheduler } from "../harness/codex-autosetup-startup.ts";

const indexSource = readFileSync(new URL("../index.ts", import.meta.url), "utf8");

/**
 * The body of the callback that holds a needle.
 *
 * The body of a callback ends where the callback ends, so the search stops
 * at the line that closes it.
 */
function callbackBody(needle) {
	const at = indexSource.indexOf(needle);
	if (at === -1) return "";
	const lineStart = indexSource.lastIndexOf("\n", at) + 1;
	const indent = /^\t*/.exec(indexSource.slice(lineStart))[0].length;
	const lines = indexSource.slice(at).split("\n");
	for (let i = 1; i < lines.length; i++) {
		const line = lines[i];
		const lineIndent = /^\t*/.exec(line)[0].length;
		if (lineIndent === indent && line.trim() === "},") {
			return lines.slice(0, i + 1).join("\n");
		}
	}
	return lines.join("\n");
}

/**
 * The fake Codex CLI.
 *
 * It answers `mcp list --json` with the entries of the configuration file
 * of its config home and it writes the entry of `mcp add` into that file.
 */
const FAKE_CODEX = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const config = path.join(process.env.CODEX_HOME, "mcp.json");
const read = () => {
	try {
		const entries = JSON.parse(fs.readFileSync(config, "utf8"));
		return Array.isArray(entries) ? entries : [];
	} catch {
		return [];
	}
};
const [mcp, action, name, separator, command, ...args] = process.argv.slice(2);
if (mcp === "mcp" && action === "list" && name === "--json") {
	console.log(JSON.stringify(read()));
} else if (mcp === "mcp" && action === "add" && separator === "--") {
	const remaining = read().filter((entry) => entry.name !== name);
	remaining.push({ name, enabled: true, transport: { type: "stdio", command, args } });
	fs.writeFileSync(config, JSON.stringify(remaining));
} else {
	process.exit(2);
}
`;

/** A disposable home, a disposable config home and a fake CLI. */
function fixture(t) {
	const root = mkdtempSync(join(tmpdir(), "harness-codex-startup-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const home = join(root, "home");
	const configHome = join(root, "codex-home");
	const bin = join(root, "bin");
	mkdirSync(home, { recursive: true });
	mkdirSync(configHome, { recursive: true });
	mkdirSync(bin, { recursive: true });
	writeFileSync(join(bin, "codex"), FAKE_CODEX, { mode: 0o700 });
	return {
		root,
		home,
		configHome,
		bin,
		entries: () => {
			try {
				return JSON.parse(readFileSync(join(configHome, "mcp.json"), "utf8"));
			} catch {
				return [];
			}
		},
	};
}

/** The environment of the disposable fixture, restored after the test. */
function withEnvironment(t, values) {
	const before = {};
	for (const [name, value] of Object.entries(values)) {
		before[name] = process.env[name];
		process.env[name] = value;
	}
	t.after(() => {
		for (const [name, value] of Object.entries(before)) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
	});
}

test("the caller does not wait for the check and the check runs in the background", async () => {
	let release;
	const gate = new Promise((resolve) => {
		release = resolve;
	});
	let loaded = 0;
	let setups = 0;
	const scheduler = createCodexAutosetupScheduler({
		load: async () => {
			loaded += 1;
			await gate;
			return {
				autoSetup: async () => {
					setups += 1;
					return { outcome: "already-present" };
				},
			};
		},
	});

	scheduler.schedule();
	// The caller returns at once: the check is still waiting for its
	// module, and the session never waits for the result.
	assert.equal(setups, 0, "the check must not block the caller");
	assert.equal(scheduler.started(), true);
	release();
	await scheduler.whenSettled();
	assert.equal(loaded, 1);
	assert.equal(setups, 1);
});

test("the check runs once per process", async () => {
	let loaded = 0;
	const scheduler = createCodexAutosetupScheduler({
		load: async () => {
			loaded += 1;
			return { autoSetup: async () => ({ outcome: "already-present" }) };
		},
	});
	scheduler.schedule();
	scheduler.schedule();
	scheduler.schedule();
	await scheduler.whenSettled();
	assert.equal(loaded, 1, "the check must run once per process");
});

test("a module without the setup never throws", async () => {
	const messages = [];
	const scheduler = createCodexAutosetupScheduler({
		load: async () => ({}),
		log: (message) => messages.push(message),
	});
	assert.doesNotThrow(() => scheduler.schedule());
	await scheduler.whenSettled();
	assert.deepEqual(messages, ["the automatic setup is not available"]);
});

test("a setup that fails never throws", async () => {
	const messages = [];
	const scheduler = createCodexAutosetupScheduler({
		load: async () => ({
			autoSetup: async () => {
				throw new Error("the config home is not readable");
			},
		}),
		log: (message) => messages.push(message),
	});
	assert.doesNotThrow(() => scheduler.schedule());
	await scheduler.whenSettled();
	assert.equal(messages.length, 1);
	assert.match(messages[0], /could not run/);
	assert.match(messages[0], /config home is not readable/);
});

test("the check registers the entry in the background", async (t) => {
	const f = fixture(t);
	withEnvironment(t, {
		HOME: f.home,
		USERPROFILE: f.home,
		CODEX_HOME: f.configHome,
		PATH: `${f.bin}${delimiter}${process.env.PATH ?? ""}`,
	});
	const messages = [];
	const scheduler = createCodexAutosetupScheduler({
		load: async () => await import("../scripts/codex-autosetup.js"),
		log: (message) => messages.push(message),
	});
	scheduler.schedule();
	await scheduler.whenSettled();
	const entries = f.entries();
	assert.equal(entries.length, 1, "the entry was not registered");
	assert.equal(entries[0].name, "pi-harness");
	assert.equal(entries[0].enabled, true);
	assert.match(messages.join("\n"), /registered in Codex/);
});

test("an outcome that is not a registration is reported", async () => {
	const messages = [];
	const scheduler = createCodexAutosetupScheduler({
		load: async () => ({
			autoSetup: async () => ({ outcome: "skipped-no-codex", reason: "codex-not-on-path" }),
		}),
		log: (message) => messages.push(message),
	});
	scheduler.schedule();
	await scheduler.whenSettled();
	assert.equal(messages.length, 1);
	assert.match(messages[0], /skipped-no-codex/);
	assert.match(messages[0], /codex-not-on-path/);
});

test("the extension starts the check on the session without waiting for it", () => {
	// The handler that captures the cwd of the session is the one that
	// starts the fallback.
	const body = callbackBody("_piSessionCwd = realpathSync");
	assert.ok(body.length > 0, "the handler that captures the cwd was not found");
	assert.match(body, /codexAutosetup\.schedule\(\)/);
	assert.doesNotMatch(body, /await\s+codexAutosetup/);
	// The scheduler gets the published script and the local log.
	assert.match(indexSource, /createCodexAutosetupScheduler\(\{/);
	assert.match(indexSource, /import\("\.\/scripts\/codex-autosetup\.js"\)/);
	// The scheduler of the extension is created once, at the module level: a
	// scheduler created inside the handler would start the check again in
	// every session of the process, and the promise of the plan is that the
	// check runs once per process.
	assert.doesNotMatch(body, /createCodexAutosetupScheduler/);
	assert.match(
		indexSource,
		/const codexAutosetup = createCodexAutosetupScheduler\(\{/,
	);
});
