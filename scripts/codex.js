#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { canonicalizePath, expandHome, matchingRegistrations } from "../packages/plan-handoff/dist/index.js";
import { applyReviewRule, inspectReviewRule, replaceRuleFile, ruleWrittenMessage } from "./codex-review-rule.js";

export const serverName = "pi-harness";
export const bridgePath = fileURLToPath(new URL("../packages/agent-bridge/dist/cli.js", import.meta.url));
const usage = "Usage: harness-codex setup | harness-codex doctor [--json]";
export const processLimits = { encoding: "utf8", timeout: 5_000, maxBuffer: 2 * 1024 * 1024, killSignal: "SIGKILL" };

/**
 * The command that runs the bridge.
 *
 * The name of the runtime is used when the process runs under Bun, and the
 * path of the runtime otherwise, so the entry points at a node that exists.
 */
function nodeCommand() {
	return process.versions.bun ? "node" : process.execPath;
}

/**
 * The registration of the bundled bridge in Codex.
 *
 * The function is the one path every caller uses: the manual setup of
 * `harness-codex setup` and the automatic setup of the published script
 * add the same entry with the same write, so an entry written by one
 * is recognised by the other.
 *
 * The write adds the entry only when it is still absent. The native
 * command `codex mcp add` replaces an entry of the same name, so it is
 * not used here: an entry that exists is left alone, and a configuration
 * that changed between the check and the write is never written over.
 */
export function addRegistration(env = process.env, home = homedir()) {
	const configFile = configFilePath(effectiveConfigHome(env, home));
	return addMcpServerIfAbsent(configFile, serverName, {
		command: nodeCommand(),
		args: [bridgePath],
	});
}

/** The name of the file that holds the configuration of Codex. */
export const CONFIG_FILE_NAME = "config.toml";

/** The reasons of a write of the configuration. */
export const WRITE_REASONS = {
	entryRegistered: "entry-registered",
	entryPresent: "entry-present",
	configChanged: "config-changed",
	configNotWritten: "config-not-written",
};

/**
 * The expansion of a path that starts at the home of the user.
 *
 * The name differs from the shared helper of the plan handoff, which is
 * imported by this module under the same name.
 */
function expandHomePath(path, home = homedir()) {
	if (path === "~") return home;
	if (path.startsWith("~/")) return join(home, path.slice(2));
	return path;
}

function canonical(path) {
	try {
		return realpathSync(path);
	} catch {
		return path;
	}
}

/**
 * The effective Codex config home of the current account.
 *
 * `CODEX_HOME` decides when it is set, and `~/.codex` decides otherwise.
 * The canonical form is the identity of the config home: two config homes
 * never share the durable state.
 */
export function effectiveConfigHome(env = process.env, home = homedir()) {
	const configured = typeof env.CODEX_HOME === "string" ? env.CODEX_HOME.trim() : "";
	const raw = configured ? expandHomePath(configured, home) : join(home, ".codex");
	return canonical(resolve(raw));
}

/** The file that holds the configuration of one config home. */
export function configFilePath(configHome) {
	return join(configHome, CONFIG_FILE_NAME);
}

/**
 * The configuration of Codex, as it is on disk.
 *
 * A configuration that does not exist is an empty configuration: Codex
 * creates it when it writes.
 */
export function readConfigText(path) {
	try {
		return readFileSync(path, "utf8");
	} catch {
		return "";
	}
}

/**
 * Whether the configuration already holds a server of that name.
 *
 * The table of the server is the normal form. The quoted forms and the
 * dotted keys are the other ways to write the same thing in TOML, and a
 * server that is written in one of them exists too.
 */
export function hasMcpServer(text, name) {
	const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const table = new RegExp(
		`^\\s*\\[mcp_servers\\.(?:${escaped}|"${escaped}"|'${escaped}')\\]\\s*$`,
		"m",
	);
	const dotted = new RegExp(
		`^\\s*mcp_servers\\.(?:${escaped}|"${escaped}"|'${escaped}')\\s*\\.`,
		"m",
	);
	if (table.test(text) || dotted.test(text)) return true;
	return inlineMcpServers(text)?.names.includes(name) ?? false;
}

/**
 * The inline table of the servers, when the configuration holds one.
 *
 * `mcp_servers = { ... }` is another way to write the servers of Codex. A
 * configuration that uses it cannot get a table of a server: the name
 * `mcp_servers` would be defined twice and the file would not be TOML
 * anymore. The function returns the span of the table and the names of the
 * servers in it, so a server that is written there is never written twice.
 */
export function inlineMcpServers(text) {
	const lines = text.split("\n");
	const kinds = scanConfigLines(lines);
	let offset = 0;
	for (const [index, line] of lines.entries()) {
		const start = offset;
		offset += line.length + 1;
		if (kinds[index] !== "text") continue;
		const match = /^\s*mcp_servers\s*=\s*\{/.exec(line);
		if (!match) continue;
		const open = start + match[0].length - 1;
		const close = closingBrace(text, open);
		if (close < 0) continue;
		return { start: open, end: close, names: inlineTableNames(text.slice(open + 1, close)) };
	}
	return undefined;
}

/** The offset of the brace that closes the one at the given offset. */
export function closingBrace(text, open) {
	let depth = 0;
	for (let index = open; index < text.length; index++) {
		const character = text[index];
		if (character === '"' || character === "'") {
			index = closingQuote(text, index);
			continue;
		}
		if (character === "#") {
			while (index < text.length && text[index] !== "\n") index++;
			continue;
		}
		if (character === "{" || character === "[") depth++;
		else if (character === "}" || character === "]") {
			depth--;
			if (depth === 0) return index;
		}
	}
	return -1;
}

/** The offset of the quote that closes the one at the given offset. */
function closingQuote(text, index) {
	const quote = text[index];
	index += 1;
	while (index < text.length) {
		if (text[index] === "\\") {
			index += 2;
			continue;
		}
		if (text[index] === quote) return index;
		index += 1;
	}
	return index;
}

/** The names of the servers of an inline table. */
function inlineTableNames(inner) {
	const names = [];
	for (const match of inner.matchAll(/(?:^|[{,])\s*([A-Za-z0-9_-]+|"[^"]*"|'[^']*')\s*=/g)) {
		const key = match[1];
		names.push(key.startsWith('"') ? JSON.parse(key) : key.startsWith("'") ? key.slice(1, -1) : key);
	}
	return names;
}

/**
 * The table of a server, in the format that Codex writes.
 *
 * The name is a bare key when it can be one, and a quoted key otherwise.
 */
export function mcpServerSection(name, command, args) {
	const key = /^[A-Za-z0-9_-]+$/.test(name) ? name : JSON.stringify(name);
	const rendered = (args ?? []).map((value) => JSON.stringify(value)).join(", ");
	return `[mcp_servers.${key}]\ncommand = ${JSON.stringify(command)}\nargs = [${rendered}]\n`;
}

/** The arguments of a server, as they are written in a list. */
function renderArgs(args) {
	return (args ?? []).map((value) => JSON.stringify(value)).join(", ");
}

/** The header of a table of a configuration file of Codex. */
const TABLE_HEADER = /^\s*\[([^\[\]]+)\]\s*(?:#.*)?$/;

/**
 * The name of the server of a table, or undefined for another table.
 *
 * The bare form and the quoted form name the same server, so a table that
 * is written with quotes is the table of that server.
 */
export function serverNameOfTable(header) {
	const match = /^\s*\[\s*mcp_servers\.(.+?)\s*\]\s*$/.exec(header ?? "");
	if (!match) return undefined;
	const key = match[1];
	if (key.startsWith('"') && key.endsWith('"')) {
		try {
			return JSON.parse(key);
		} catch {
			return undefined;
		}
	}
	if (key.startsWith("'") && key.endsWith("'")) return key.slice(1, -1);
	return key;
}

/**
 * The kind of every line of a configuration file.
 *
 * The kinds are read with the state of the parser of TOML: a line inside a
 * multi-line array or a multi-line string belongs to that construct, so it
 * is never read as a table header and never ends a table.
 */
function scanConfigLines(lines) {
	const kinds = [];
	const state = { depth: 0, multiline: null };
	for (const line of lines) {
		let kind = "text";
		if (state.depth === 0 && !state.multiline) {
			const trimmed = line.trim();
			if (trimmed.length === 0) kind = "blank";
			else if (trimmed.startsWith("#")) kind = "comment";
			else if (TABLE_HEADER.test(line)) kind = "header";
		}
		kinds.push(kind);
		scanConfigLine(line, state);
	}
	return kinds;
}

/** The state of the parser of TOML after a line. */
function scanConfigLine(line, state) {
	for (let index = 0; index < line.length; index++) {
		const character = line[index];
		if (state.multiline) {
			if (line.startsWith(state.multiline, index)) {
				index += state.multiline.length - 1;
				state.multiline = null;
			}
			continue;
		}
		if (state.depth === 0 && (character === '"' || character === "'")) {
			index = skipConfigString(line, index, character, state);
			continue;
		}
		if (character === "#") break;
		if (character === "[" || character === "{") state.depth += 1;
		else if (character === "]" || character === "}") state.depth = Math.max(0, state.depth - 1);
	}
}

/** The index of the end of a string of TOML, and the state after it. */
function skipConfigString(line, index, quote, state) {
	const triple = quote.repeat(3);
	if (line.startsWith(triple, index)) {
		state.multiline = triple;
		return index + triple.length - 1;
	}
	index += 1;
	while (index < line.length) {
		if (line[index] === "\\") {
			index += 2;
			continue;
		}
		if (line[index] === quote) break;
		index += 1;
	}
	return index;
}

/**
 * The blocks of a configuration file of Codex.
 *
 * A block is a table with the lines that belong to it, or the lines that
 * come before the first table. A line that follows a header belongs to that
 * table, exactly as TOML reads it, so a key that is written after a table
 * of a server is a key of that server.
 *
 * Every block knows where its content ends and where the trivia before it
 * starts. The trivia is the blank lines and the comment lines, and it
 * belongs to the block that follows it.
 */
export function configBlocks(text) {
	const lines = text.split("\n");
	const kinds = scanConfigLines(lines);
	const offsets = [];
	let offset = 0;
	for (const line of lines) {
		offsets.push(offset);
		offset += line.length + 1;
	}
	const blocks = [
		{ kind: "root", header: null, name: undefined, headerStart: 0, headerEnd: 0, triviaStart: 0, bodyEnd: 0, body: [] },
	];
	let current = blocks[0];
	let triviaStart = 0;
	for (let index = 0; index < lines.length; index++) {
		const kind = kinds[index];
		const start = offsets[index];
		const end = Math.min(start + lines[index].length + 1, text.length);
		if (kind === "header") {
			const header = lines[index].trim();
			current = {
				kind: "table",
				header,
				name: serverNameOfTable(header),
				headerStart: start,
				headerEnd: end,
				triviaStart,
				bodyEnd: end,
				body: [],
			};
			blocks.push(current);
			triviaStart = end;
			continue;
		}
		if (kind === "blank" || kind === "comment") continue;
		current.bodyEnd = end;
		current.body.push(lines[index]);
		triviaStart = end;
	}
	return blocks;
}

/**
 * The configuration with a new server, in the place where Codex writes it.
 *
 * The new table is written at the end of the group of the tables of the
 * servers, or at the end of the file when there is no such group. One
 * blank line separates it from the content that precedes it, and the
 * trivia that ends the file stays after it.
 */
export function appendMcpServer(text, name, command, args) {
	const section = mcpServerSection(name, command, args);
	if (text.length === 0) return section;
	const inline = inlineMcpServers(text);
	if (inline) {
		if (inline.names.includes(name)) return text;
		// The servers live in an inline table: a table of a server would
		// define the name `mcp_servers` a second time, so the server is
		// written into the inline table, the way Codex writes it.
		const entry = `${name} = { command = ${JSON.stringify(command)}, args = [${renderArgs(args)}] } `;
		const insertion = inline.names.length > 0 ? `, ${entry}` : entry;
		return `${text.slice(0, inline.end)}${insertion}${text.slice(inline.end)}`;
	}
	const blocks = configBlocks(text);
	let anchor = 0;
	for (const block of blocks) {
		if (block.kind === "table" && block.name !== undefined) anchor = block.bodyEnd;
	}
	if (anchor === 0) {
		for (const block of blocks) anchor = Math.max(anchor, block.bodyEnd);
	}
	const prefix = text.slice(0, anchor);
	const suffix = text.slice(anchor);
	const head = prefix.length === 0 ? "" : prefix.endsWith("\n") ? prefix : `${prefix}\n`;
	return `${head}${head.length === 0 ? "" : "\n"}${section}${suffix}`;
}

/**
 * Replace the configuration only when it still holds the text that was read.
 *
 * The check is a comparison of the whole file: a change of the configuration
 * that arrived after the read is detected, and the file is left alone. The
 * temporary file is written before the second read, so the window between
 * the comparison and the replacement holds nothing but the rename itself.
 */
export function writeConfigIfUnchanged(path, expected, next) {
	const current = readConfigText(path);
	if (current !== expected) return { written: false, reason: WRITE_REASONS.configChanged };
	const temporary = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
	try {
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(temporary, next, { mode: modeOf(path) });
		if (readConfigText(path) !== expected) {
			rmSync(temporary, { force: true });
			return { written: false, reason: WRITE_REASONS.configChanged };
		}
		renameSync(temporary, path);
		return { written: true };
	} catch {
		try {
			rmSync(temporary, { force: true });
		} catch {
			// The residue of the temporary file is harmless.
		}
		return { written: false, reason: WRITE_REASONS.configNotWritten };
	}
}

/** The mode of a file, or the mode of a directory when it does not exist. */
function modeOf(path) {
	try {
		return statSync(path).mode & 0o777;
	} catch {
		return 0o600;
	}
}

/**
 * Add the server only when it is still absent.
 *
 * The function never replaces a table that it finds: an entry that exists
 * is reported and left alone, and a configuration that changed in the
 * meantime is never written over.
 */
export function addMcpServerIfAbsent(configFile, name, transport) {
	const expected = readConfigText(configFile);
	if (hasMcpServer(expected, name)) {
		return { added: false, reason: WRITE_REASONS.entryPresent };
	}
	const next = appendMcpServer(expected, name, transport.command, transport.args);
	const written = writeConfigIfUnchanged(configFile, expected, next);
	if (!written.written) return { added: false, reason: written.reason };
	return { added: true, reason: WRITE_REASONS.entryRegistered };
}

/**
 * The limits of the Codex CLI, with the environment of the caller.
 *
 * The environment is optional: without it the child inherits the
 * environment of the process, exactly as before. With it, the child sees
 * the environment that the caller was given, so the config home and the
 * PATH of the caller are the ones the CLI uses.
 */
function limitsFor(env) {
	return env ? { ...processLimits, env: { ...process.env, ...env } } : processLimits;
}

export function readRegistration(env) {
	const result = spawnSync("codex", ["mcp", "list", "--json"], limitsFor(env));
	if (result.error?.code === "ENOENT") {
		return { status: "codex-missing", message: "Codex CLI was not found on PATH." };
	}
	if (result.status === 0) {
		try {
			const entries = JSON.parse(result.stdout);
			if (Array.isArray(entries) && entries.every((entry) => typeof entry?.name === "string")) {
				return { entry: entries.find((entry) => entry.name === serverName) };
			}
		} catch {
			// Report the inspection failure without exposing Codex configuration.
		}
	}
	return { status: "codex-config-unreadable", message: "Could not inspect Codex MCP settings with codex mcp list --json." };
}

export function isInstalledBridge(transport) {
	if (transport?.type !== "stdio" || typeof transport.command !== "string") return false;
	if (!["node", "node.exe", "nodejs"].includes(basename(transport.command))) return false;
	const args = transport.args;
	return Array.isArray(args) && args.length === 1 && typeof args[0] === "string" &&
		isAbsolute(args[0]) && canonicalizePath(args[0]) === canonicalizePath(bridgePath);
}

function setup(entry) {
	if (entry) {
		return { status: "already-configured", message: "The Pi bridge is already registered in Codex." };
	}
	const result = addRegistration();
	if (!result.added) {
		// The entry appeared between the check and the write, or the
		// configuration changed. The CLI is the authority: it reads the
		// configuration that Codex itself uses.
		const current = readRegistration();
		if (!current.status && current.entry && isInstalledBridge(current.entry.transport)) {
			return { status: "already-configured", message: "The Pi bridge is already registered in Codex." };
		}
		return { status: "setup-failed", message: "Codex did not confirm registration. Run harness-codex doctor to check its current settings." };
	}
	const confirmed = readRegistration();
	if (confirmed.status || !confirmed.entry || !isInstalledBridge(confirmed.entry.transport)) {
		return { status: "setup-failed", message: "Codex did not confirm registration. Run harness-codex doctor to check its current settings." };
	}
	return { status: "configured", message: "Registered the Pi bridge in Codex. Open a new Codex session to load it." };
}

function readLiveAgents(transport, cwd, env) {
	const requests = [
		{ id: 1, method: "initialize", params: {
			protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "harness-codex", version: "1" },
		} },
		{ method: "notifications/initialized" },
		{ id: 2, method: "tools/call", params: { name: "agent_list", arguments: {} } },
	];
	const input = requests.map((request) => JSON.stringify({ jsonrpc: "2.0", ...request })).join("\n") + "\n";
	const result = spawnSync(transport.command, transport.args, { ...processLimits, cwd, env, input });
	if (result.status !== 0) return undefined;
	try {
		const responses = result.stdout.trim().split("\n").map((line) => JSON.parse(line));
		const server = responses.find((response) => response.id === 1)?.result?.serverInfo?.name;
		const list = responses.find((response) => response.id === 2)?.result;
		if (server !== "pi-agent-bridge" || !list || list.isError) return undefined;
		const { agents } = JSON.parse(list.content[0].text);
		if (Array.isArray(agents) && agents.every((agent) =>
			typeof agent?.host === "string" && typeof agent.workspace === "string")) {
			return agents;
		}
	} catch {
		// The bridge's output is never printed, including invalid replies.
	}
	return undefined;
}

function doctor(transport) {
	const cwd = transport.cwd ?? process.cwd();
	const env = { ...process.env };
	// Codex only forwards custom bridge variables when requested by its MCP config.
	for (const name of Object.keys(env)) {
		if (name.startsWith("PI_AGENT_BRIDGE_") && !transport.env_vars?.includes(name)) delete env[name];
	}
	Object.assign(env, transport.env);
	const workspace = canonicalizePath(resolve(cwd, expandHome(env.PI_AGENT_BRIDGE_WORKSPACE ?? ".")));
	const agents = readLiveAgents(transport, cwd, env);
	if (!agents) {
		return { status: "bridge-unreachable", message: "The registered MCP bridge did not answer agent_list. Check its Node executable and working directory." };
	}
	const host = env.PI_AGENT_BRIDGE_HOST ?? hostname();
	const local = agents.filter((agent) => agent.host === host);
	const matches = matchingRegistrations(workspace, local, host).length;
	const details = { workspace, matchingSessions: matches, localSessions: local.length };
	if (local.length === 0) {
		return { ...details, status: "pi-offline", message: "No live Pi registration is visible on this machine. Open Pi with the harness loaded." };
	}
	if (matches === 0) {
		return { ...details, status: "workspace-mismatch", message: "Pi is live in another worktree. Open Pi and Codex from the same worktree directory." };
	}
	if (matches > 1) {
		return { ...details, status: "multiple-sessions", message: "More than one Pi session matches this worktree. Select a recipient explicitly." };
	}
	return { ...details, status: "ready", message: "The MCP bridge found one live Pi session in this worktree." };
}

function run(action) {
	if (!existsSync(bridgePath)) {
		return { status: "bridge-files-missing", message: "The installed package is missing its MCP bridge. Reinstall pi-harness-runtime." };
	}
	const config = readRegistration();
	if (config.status) return config;
	const { entry } = config;
	if (entry && !isInstalledBridge(entry.transport)) {
		return { status: "bridge-conflict", message: "The Codex MCP entry pi-harness points to a different command or installation. Review it with codex mcp get pi-harness." };
	}
	if (entry && entry.enabled !== true) {
		return { status: "bridge-disabled", message: "The Pi bridge entry is disabled in Codex. Review it with codex mcp get pi-harness." };
	}
	if (action === "setup") return setup(entry);
	if (!entry) {
		return { status: "bridge-missing", message: "The Pi bridge is missing from Codex. Run harness-codex setup." };
	}
	return doctor(entry.transport);
}

/**
 * Add the rule for reviews to the result of a command.
 *
 * The setup writes the rule when the bridge is registered, also after the
 * user removed it: running the command is asking for it. The doctor only
 * reads. The rule never changes the status of the command.
 */
function withReviewRule(action, result) {
	const configHome = effectiveConfigHome();
	if (action === "doctor") {
		const reviewRule = inspectReviewRule({ configHome });
		return { ...result, reviewRule, message: `${result.message}\n${reviewRule.message}` };
	}
	if (!["configured", "already-configured"].includes(result.status)) return result;
	const rule = applyReviewRule({
		configHome,
		force: true,
		// The entry is read again right before the write, as in the
		// automatic setup.
		write: (path, expected, next) =>
			replaceRuleFile(path, expected, next, () => {
				const { entry } = readRegistration();
				return entry?.enabled === true && isInstalledBridge(entry.transport);
			}),
	});
	const message = rule.status === "written"
		? ruleWrittenMessage(rule.path)
		: inspectReviewRule({ configHome }).message;
	return { ...result, message: `${result.message}\n${message}` };
}

function main(args) {
	const [action, flag] = args;
	if (args.length === 0 || (args.length === 1 && ["--help", "-h"].includes(action))) {
		console.log(usage);
		return;
	}
	const json = action === "doctor" && flag === "--json" && args.length === 2;
	if (!json && (args.length !== 1 || !["setup", "doctor"].includes(action))) {
		console.error(usage);
		process.exitCode = 2;
		return;
	}
	const result = withReviewRule(action, run(action));
	console.log(json ? JSON.stringify(result) : result.message);
	if (!["ready", "configured", "already-configured"].includes(result.status)) process.exitCode = 1;
}

function isEntrypoint() {
	try {
		return realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
	} catch {
		return false;
	}
}

if (isEntrypoint()) {
	main(process.argv.slice(2));
}
