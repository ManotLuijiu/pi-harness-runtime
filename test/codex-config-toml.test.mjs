/**
 * The regressions of the configuration of Codex.
 *
 * The corpus is the byte-level evidence of the native CLI: every case holds
 * a configuration and the file that `codex mcp add` wrote for it. The writer
 * of the harness and the fake CLI of the tests are both checked against it,
 * so neither of them guesses the format of Codex.
 *
 * The cases that name the behaviour of the format are written out here as
 * well, because a reader of the repository has to see the bytes without
 * running the corpus.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import * as codex from "../scripts/codex.js";
import { listEntries, upsertServer } from "./helpers/codex-toml.mjs";

const corpus = JSON.parse(
	readFileSync(new URL("./fixtures/codex-native-toml.json", import.meta.url), "utf8"),
);
const command = "node";
const args = ["/tmp/b.js"];

/** A configuration file in a directory that the test removes again. */
function configFile(t, text) {
	const directory = mkdtempSync(join(tmpdir(), "harness-codex-config-"));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const path = join(directory, "config.toml");
	if (text !== undefined) writeFileSync(path, text);
	return path;
}

test("the writer writes a new server the way the native CLI writes it", () => {
	for (const entry of corpus.corpus.filter((item) => item.name.startsWith("append-"))) {
		assert.equal(
			codex.appendMcpServer(entry.input, entry.server, command, args),
			entry.output,
			`the writer did not write the server of the case ${entry.name} the way Codex writes it`,
		);
	}
});

test("the fake CLI writes a server the way the native CLI writes it", () => {
	for (const entry of corpus.corpus) {
		assert.equal(
			upsertServer(entry.input, entry.server, { command, args }),
			entry.output,
			`the fake CLI did not write the server of the case ${entry.name} the way Codex writes it`,
		);
	}
});

test("the entries of a configuration have the shape of the native CLI", () => {
	const configuration = [
		"[mcp_servers.zeta]",
		'command = "bash"',
		'args = ["z.sh"]',
		"",
		"[mcp_servers.alpha]",
		'command = "node"',
		'args = ["/tmp/a.js"]',
		"enabled = false",
		"",
	].join("\n");
	assert.deepEqual(listEntries(configuration), corpus.nativeList);
});

test("a new server is written at the end of the group of the servers", () => {
	const configuration = [
		"[mcp_servers.one]",
		'command = "node"',
		'args = ["a.js"]',
		"",
		"# a comment of another table",
		"[other]",
		"x = 1",
		"",
	].join("\n");
	const written = codex.appendMcpServer(configuration, "two", command, args);
	assert.equal(
		written,
		[
			"[mcp_servers.one]",
			'command = "node"',
			'args = ["a.js"]',
			"",
			"[mcp_servers.two]",
			'command = "node"',
			'args = ["/tmp/b.js"]',
			"",
			"# a comment of another table",
			"[other]",
			"x = 1",
			"",
		].join("\n"),
		"the new server was not written at the end of the group of the servers",
	);
});

test("the trivia that ends the file stays after a new server", () => {
	const configuration = [
		"[mcp_servers.one]",
		'command = "node"',
		'args = ["a.js"]',
		"",
		"# a trailing comment",
		"",
	].join("\n");
	const written = codex.appendMcpServer(configuration, "two", command, args);
	assert.equal(
		written,
		[
			"[mcp_servers.one]",
			'command = "node"',
			'args = ["a.js"]',
			"",
			"[mcp_servers.two]",
			'command = "node"',
			'args = ["/tmp/b.js"]',
			"",
			"# a trailing comment",
			"",
		].join("\n"),
		"the trailing trivia of the file did not stay after the new server",
	);
});

test("a server that is written with dotted keys becomes a table", () => {
	const configuration = [
		'mcp_servers.two.command = "bash"',
		'mcp_servers.two.args = ["z.sh"]',
		"",
	].join("\n");
	assert.equal(
		upsertServer(configuration, "two", { command, args }),
		["[mcp_servers.two]", `command = "${command}"`, `args = ["/tmp/b.js"]`, ""].join("\n"),
		"the dotted keys of the server did not become a table",
	);
});

test("the servers of an inline table are written in place", () => {
	const configuration = 'mcp_servers = { two = { command = "bash", args = ["z.sh"] } }\n';
	assert.equal(
		upsertServer(configuration, "two", { command, args }),
		'mcp_servers = { two = { command = "node", args = ["/tmp/b.js"] } }\n',
		"the entry of the inline table was not rewritten in place",
	);
	assert.equal(
		codex.appendMcpServer(configuration, "three", command, args),
		'mcp_servers = { two = { command = "bash", args = ["z.sh"] } , three = { command = "node", args = ["/tmp/b.js"] } }\n',
		"the new server was not written into the inline table",
	);
	assert.equal(
		codex.hasMcpServer(configuration, "two"),
		true,
		"a server of an inline table was not seen",
	);
});

test("an entry that is already there stays byte-identical", (t) => {
	const configuration = [
		"[mcp_servers.pi-harness]",
		'command = "somebody-else"',
		'args = ["server.js"]',
		"enabled = false",
		"",
		"[mcp_servers.other]",
		'command = "node"',
		'args = ["other.js"]',
		"",
	].join("\n");
	const path = configFile(t, configuration);
	const result = codex.addMcpServerIfAbsent(path, "pi-harness", { command, args });
	assert.equal(result.added, false);
	assert.equal(result.reason, codex.WRITE_REASONS.entryPresent);
	assert.equal(readFileSync(path, "utf8"), configuration, "the configuration was rewritten");
});

test("a configuration that changed is not written over", (t) => {
	const path = configFile(t, "model = \"x\"\n");
	const expected = readFileSync(path, "utf8");
	const concurrent = "model = \"y\"\n";
	writeFileSync(path, concurrent);
	const result = codex.writeConfigIfUnchanged(path, expected, "[mcp_servers.pi-harness]\n");
	assert.equal(result.written, false);
	assert.equal(result.reason, codex.WRITE_REASONS.configChanged);
	assert.equal(readFileSync(path, "utf8"), concurrent, "the concurrent change was written over");
});

test("a server of the configuration is found in every form of TOML", () => {
	for (const configuration of [
		"[mcp_servers.pi-harness]\n",
		'[mcp_servers."pi-harness"]\n',
		"[mcp_servers.'pi-harness']\n",
		"mcp_servers.pi-harness.command = \"node\"\n",
		'mcp_servers = { pi-harness = { command = "node", args = [] } }\n',
	]) {
		assert.equal(
			codex.hasMcpServer(configuration, "pi-harness"),
			true,
			`the server was not seen in ${JSON.stringify(configuration)}`,
		);
	}
	assert.equal(codex.hasMcpServer("[mcp_servers.other]\n", "pi-harness"), false);
});
