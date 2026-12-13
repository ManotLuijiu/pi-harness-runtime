import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../scripts/codex.js", import.meta.url));
const bridge = fileURLToPath(new URL("../packages/agent-bridge/dist/cli.js", import.meta.url));
const entry = {
	name: "pi-harness",
	enabled: true,
	transport: { type: "stdio", command: "node", args: [bridge] },
};

function fixture(t) {
	const home = mkdtempSync(join(tmpdir(), "harness-codex-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const registry = join(home, ".pi-harness-runtime", "plan-handoff", "agents");
	mkdirSync(registry, { recursive: true });
	const config = join(home, "mcp.json");
	const write = (entries) => writeFileSync(config, JSON.stringify(entries));
	write([]);
	writeFileSync(join(home, "codex"), `#!/usr/bin/env node
const fs = require("node:fs");
const config = process.env.TEST_MCP_CONFIG;
const entries = JSON.parse(fs.readFileSync(config, "utf8"));
const [mcp, action, name, separator, command, ...args] = process.argv.slice(2);
if (mcp === "mcp" && action === "list" && name === "--json") {
	console.log(JSON.stringify(entries));
} else if (mcp === "mcp" && action === "add" && separator === "--") {
	const remaining = entries.filter((entry) => entry.name !== name);
	remaining.push({ name, enabled: true, transport: { type: "stdio", command, args } });
	fs.writeFileSync(config, JSON.stringify(remaining));
} else {
	process.exit(2);
}
`, { mode: 0o700 });

	return {
		home,
		write,
		read: () => readFileSync(config, "utf8"),
		run: (...args) => {
			const result = spawnSync("node", [cli, ...args], {
				cwd: home,
				env: {
					...process.env, HOME: home, USERPROFILE: home,
					PATH: home + delimiter + process.env.PATH, TEST_MCP_CONFIG: config,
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

test("setup preserves existing MCP configuration and is idempotent", (t) => {
	const f = fixture(t);
	const other = { ...entry, name: "other" };
	f.write([other]);
	assert.equal(f.run("setup").status, 0);
	const configured = f.read();
	const [unchanged, added] = JSON.parse(configured);
	assert.deepEqual(unchanged, other);
	assert.equal(added.name, entry.name);
	assert.deepEqual(added.transport.args, [bridge]);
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
