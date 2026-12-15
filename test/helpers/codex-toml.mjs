/**
 * The TOML of the Codex MCP configuration, as the tests need it.
 *
 * The configuration of Codex is a TOML file named `config.toml` in the
 * config home. Every server is a table named `mcp_servers.<name>` that holds
 * a `command`, an `args` list and an optional `enabled` flag.
 *
 * The module implements only the part of TOML that Codex writes for its MCP
 * servers. The structure of the file comes from `scripts/codex.js`, so the
 * fake CLI of the tests and the writer of the production describe the same
 * file: a test that reads the configuration of the fake reads the
 * configuration that Codex itself reads.
 */
import { appendMcpServer, closingBrace, configBlocks, inlineMcpServers } from "../../scripts/codex.js";

/** The name of the configuration file of Codex. */
export const CONFIG_FILE_NAME = "config.toml";

/** The name of the table of a server, as it is written in the file. */
export function serverTableName(name) {
	return /^[A-Za-z0-9_-]+$/.test(name) ? name : JSON.stringify(name);
}

/** The value of a string of TOML, with its quotes. */
function parseString(raw) {
	const quote = raw[0];
	let out = "";
	for (let index = 1; index < raw.length; index++) {
		const character = raw[index];
		if (character === "\\") {
			const next = raw[index + 1] ?? "";
			const escapes = { n: "\n", t: "\t", r: "\r", '"': '"', "'": "'", "\\": "\\" };
			out += escapes[next] ?? next;
			index += 1;
			continue;
		}
		if (character === quote) return out;
		out += character;
	}
	return out;
}

/** The value of a list of strings of TOML. */
function parseList(raw) {
	const inner = raw.slice(1, raw.lastIndexOf("]"));
	const items = [];
	let current = "";
	let quote = null;
	for (const character of inner) {
		if (quote) {
			current += character;
			if (character === "\\") {
				current += quote;
				continue;
			}
			if (character === quote) quote = null;
			continue;
		}
		if (character === '"' || character === "'") {
			quote = character;
			current += character;
			continue;
		}
		if (character === ",") {
			items.push(current);
			current = "";
			continue;
		}
		current += character;
	}
	if (current.trim().length > 0) items.push(current);
	return items
		.map((item) => item.trim())
		.filter((item) => item.length > 0)
		.map((item) => parseString(item));
}

/** The value of a key of a table. */
export function parseValue(raw) {
	const text = raw.trim();
	if (text === "true") return true;
	if (text === "false") return false;
	if (text.startsWith('"') || text.startsWith("'")) return parseString(text);
	if (text.startsWith("[")) return parseList(text);
	return text;
}

/** The keys of a table, as a map of their raw values. */
export function tableValues(lines) {
	const values = new Map();
	for (const line of lines) {
		const match = /^\s*([A-Za-z0-9_-]+|"[^"]*")\s*=\s*(.+?)\s*$/.exec(line);
		if (!match) continue;
		const key = match[1].startsWith('"') ? JSON.parse(match[1]) : match[1];
		values.set(key, match[2]);
	}
	return values;
}

/**
 * The servers of a configuration file.
 *
 * Every server carries its name, its command, its arguments and whether it
 * is enabled. A server without an `enabled` key is enabled.
 */
export function parseServers(text) {
	const servers = [];
	for (const block of configBlocks(text)) {
		if (block.kind !== "table" || block.name === undefined) continue;
		const values = tableValues(block.body);
		const command = values.has("command") ? parseString(values.get("command").trim()) : "";
		const args = values.has("args") ? parseList(values.get("args").trim()) : [];
		const enabled = values.has("enabled") ? parseValue(values.get("enabled")) !== false : true;
		servers.push({ name: block.name, command, args, enabled });
	}
	return servers;
}

/**
 * The entries of a configuration file, in the shape of the Codex CLI.
 *
 * The shape is the one of `codex mcp list --json`: every entry names its
 * server, says whether it is enabled, and carries its transport.
 */
export function listEntries(text) {
	return parseServers(text)
		.map((server) => ({
			name: server.name,
			enabled: server.enabled,
			disabled_reason: null,
			transport: {
				type: "stdio",
				command: server.command,
				args: server.args,
				env: null,
				env_vars: [],
				cwd: null,
			},
			startup_timeout_sec: null,
			tool_timeout_sec: null,
			auth_status: "unsupported",
		}))
		.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
}

/**
 * The table of a server, in the format that Codex writes.
 *
 * The header can be given, so a table that is written with a quoted name
 * keeps that name when the CLI rewrites the table.
 */
export function serverSection(name, { command, args = [], enabled }, header) {
	const lines = [
		header ?? `[mcp_servers.${serverTableName(name)}]`,
		`command = ${JSON.stringify(command)}`,
		`args = [${args.map((value) => JSON.stringify(value)).join(", ")}]`,
	];
	if (enabled === false) lines.push("enabled = false");
	return `${lines.join("\n")}\n`;
}

/**
 * The configuration with the server of that name, as the native CLI writes it.
 *
 * A server of the same name is replaced where it is: the table keeps its
 * place among the other servers, the keys that the CLI does not write are
 * dropped, and the trivia before the table goes with it. A server that is
 * absent is written where Codex writes a new table: at the end of the group
 * of the servers, separated by one blank line.
 */
export function upsertServer(text, name, server) {
	const block = configBlocks(text).find((entry) => entry.kind === "table" && entry.name === name);
	if (block) return replaceServer(text, block, name, server);
	const inline = inlineMcpServers(text);
	if (inline?.names.includes(name)) {
		const replaced = replaceInlineServer(text, inline, name, server);
		if (replaced !== undefined) return replaced;
	}
	const dotted = dottedServerRun(text, name);
	if (dotted) return replaceDottedServer(text, dotted, name, server);
	return appendMcpServer(text, name, server.command, server.args);
}

/**
 * The configuration with the server of that name, written in an inline table.
 *
 * The inline table holds the servers of Codex in one line. The CLI rewrites
 * the entry of the server in place, so the table keeps its place and its
 * shape.
 */
function replaceInlineServer(text, inline, name, server) {
	const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const inner = text.slice(inline.start + 1, inline.end);
	const match = new RegExp(
		`(?:^|[{,])\\s*(?:${escaped}|"${escaped}"|'${escaped}')\\s*=\\s*\\{`,
	).exec(inner);
	if (!match) return undefined;
	const open = match.index + match[0].length - 1;
	const close = closingBrace(inner, open);
	if (close < 0) return undefined;
	const body = ` command = ${JSON.stringify(server.command)}, args = [${renderArgs(server.args)}] `;
	return `${text.slice(0, inline.start + 1)}${inner.slice(0, open + 1)}${body}${inner.slice(close)}${text.slice(inline.end)}`;
}

/** The arguments of a server, as they are written in a list. */
function renderArgs(args) {
	return (args ?? []).map((value) => JSON.stringify(value)).join(", ");
}

/**
 * The configuration with the server of that name, written in place.
 *
 * The table keeps its header and its place, its body becomes the body that
 * the CLI writes, and the trivia that stands right before the table is
 * dropped: the CLI writes one blank line before a table that follows other
 * content.
 */
function replaceServer(text, block, name, server) {
	const prefix = text.slice(0, block.triviaStart);
	const suffix = text.slice(block.bodyEnd);
	const head = prefix.length === 0 ? "" : prefix.endsWith("\n") ? prefix : `${prefix}\n`;
	const section = serverSection(name, server, block.header);
	return `${head}${head.length === 0 ? "" : "\n"}${section}${suffix}`;
}

/**
 * The lines of a server that is written with dotted keys.
 *
 * The dotted form is another way to write the same server in TOML, and the
 * CLI rewrites it into the table form.
 */
function dottedServerRun(text, name) {
	const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const pattern = new RegExp(`^\\s*mcp_servers\\.(?:${escaped}|"${escaped}"|'${escaped}')\\s*\\.`);
	const lines = text.split("\n");
	const found = [];
	for (const [index, line] of lines.entries()) {
		if (pattern.test(line)) found.push(index);
		else if (found.length > 0) break;
	}
	if (found.length === 0) return undefined;
	const start = found[0];
	const end = found[found.length - 1];
	let offset = 0;
	for (let index = 0; index < start; index++) offset += lines[index].length + 1;
	const length = lines.slice(start, end + 1).reduce((total, line) => total + line.length + 1, 0);
	return { start: offset, end: offset + length };
}

/** The configuration with the dotted keys of a server, written as a table. */
function replaceDottedServer(text, run, name, server) {
	const prefix = text.slice(0, run.start);
	const suffix = text.slice(run.end);
	const head = prefix.length === 0 ? "" : prefix.endsWith("\n") ? prefix : `${prefix}\n`;
	const section = serverSection(name, server);
	return `${head}${head.length === 0 ? "" : "\n"}${section}${suffix}`;
}
