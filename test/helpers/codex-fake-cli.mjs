/**
 * The fake Codex CLI of the repository tests.
 *
 * The fake is a program named `codex` that a test puts on the PATH. It
 * keeps the configuration of Codex in the file that Codex itself uses:
 * `$CODEX_HOME/config.toml`, or `~/.codex/config.toml` when the variable is
 * not set.
 *
 * It answers the commands that the harness uses:
 *
 *   codex mcp list --json          the entries of the configuration, in the
 *                                  shape of the native CLI
 *   codex mcp add NAME -- CMD ...  the entry of that name, written the way
 *                                  the native CLI writes it
 *
 * The TOML of the configuration is read and written by the shared helper
 * `codex-toml.mjs`, so the fake and the assertions of the tests describe
 * the same format.
 *
 * The fake refuses a config home that does not exist, exactly like the
 * native CLI does. A fixture creates the config home before it calls the
 * fake, so the fake never creates one that the native CLI would refuse.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
	CONFIG_FILE_NAME,
	listEntries,
	parseServers,
	serverSection,
	upsertServer,
} from "./codex-toml.mjs";

const ownPath = fileURLToPath(import.meta.url);

/**
 * The config home of the fake.
 *
 * `CODEX_HOME` decides when it is set, and `~/.codex` decides otherwise.
 * The second value of the result says whether the home was named
 * explicitly: the native CLI refuses an explicit home that does not exist,
 * and it accepts a default home that does not exist yet.
 */
export function configHomeOf(env = process.env) {
	const configured = typeof env.CODEX_HOME === "string" ? env.CODEX_HOME.trim() : "";
	if (configured) return { home: canonical(configured), explicit: true };
	return { home: canonical(join(env.HOME ?? homedir(), ".codex")), explicit: false };
}

/**
 * The canonical path of a config home.
 *
 * The native CLI resolves the symlinks of the config home, so the fake
 * resolves them too: both of them then name the same file.
 */
function canonical(path) {
	try {
		return realpathSync(path);
	} catch {
		return path;
	}
}

/** The configuration file of a config home. */
export function configFileOf(configHome) {
	return join(configHome, CONFIG_FILE_NAME);
}

/** The text of the configuration of a config home. */
export function configTextOf(configHome) {
	try {
		return readFileSync(configFileOf(configHome), "utf8");
	} catch {
		return "";
	}
}

/**
 * The servers of a config home.
 *
 * The function reads the file that the fake CLI reads, so an assertion
 * about the configuration is an assertion about what Codex would see.
 */
export function serversOf(configHome) {
	return parseServers(configTextOf(configHome));
}

/**
 * The entries of a config home, in the shape of the native CLI.
 */
export function entriesOf(configHome) {
	return listEntries(configTextOf(configHome));
}

/**
 * Write the configuration of a config home.
 *
 * The servers are written in the format of Codex, one table each. A server
 * without an `enabled` flag is enabled.
 */
export function writeServers(configHome, servers) {
	mkdirSync(configHome, { recursive: true });
	const text = servers.map((server) => serverSection(server.name, server)).join("\n");
	writeFileSync(configFileOf(configHome), text, { mode: 0o600 });
}

/**
 * Write entries of the native shape into a config home.
 *
 * The entries are the shape that `codex mcp list --json` answers with, so
 * a fixture describes a configuration the way a test observes it.
 */
export function writeEntries(configHome, entries) {
	writeServers(
		configHome,
		entries.map((entry) => ({
			name: entry.name,
			command: entry.transport?.command ?? "",
			args: entry.transport?.args ?? [],
			enabled: entry.enabled,
		})),
	);
}

/**
 * Run the fake CLI.
 *
 * The function is the body of the installed program: a test calls it
 * directly when it wants the answer of the CLI without a process.
 */
export function runFakeCodex(argv = [], env = process.env) {
	const [group, action, ...rest] = argv;
	if (group !== "mcp") {
		process.stderr.write("unsupported\n");
		process.exitCode = 2;
		return;
	}
	const { home: configHome, explicit } = configHomeOf(env);
	if (explicit && !existsSync(configHome)) {
		// The native CLI refuses a config home that does not exist.
		process.stderr.write(
			`Error: failed to resolve CODEX_HOME\n\nCaused by:\n    CODEX_HOME points to "${configHome}", but that path does not exist\n`,
		);
		process.exitCode = 1;
		return;
	}
	if (action === "list") {
		const text = configTextOf(configHome);
		if (rest[0] === "--json") {
			process.stdout.write(`${JSON.stringify(listEntries(text), null, 2)}\n`);
			return;
		}
		for (const entry of listEntries(text)) {
			process.stdout.write(
				`${entry.name}   ${entry.transport.command}   ${entry.transport.args.join(" ")}\n`,
			);
		}
		return;
	}
	if (action === "add") {
		const name = rest[0];
		const separator = rest.indexOf("--");
		if (!name || separator < 0) {
			process.stderr.write("unsupported\n");
			process.exitCode = 2;
			return;
		}
		const command = rest[separator + 1];
		const args = rest.slice(separator + 2);
		const next = upsertServer(configTextOf(configHome), name, { command, args });
		// The native CLI creates the default home when it does not exist:
		// only an explicit home that is missing is refused.
		mkdirSync(configHome, { recursive: true });
		writeFileSync(configFileOf(configHome), next, { mode: 0o600 });
		process.stdout.write(`Added global MCP server '${name}'.\n`);
		return;
	}
	process.stderr.write("unsupported\n");
	process.exitCode = 2;
}

/**
 * Install the fake CLI into a directory.
 *
 * The directory is put on the PATH of a test, and the program answers as
 * the Codex CLI answers. The program runs the module of this file with the
 * runtime of the test, so the fake and the test share one implementation.
 */
export function installFakeCodex(directory, { runtime = process.execPath } = {}) {
	mkdirSync(directory, { recursive: true });
	const path = join(directory, "codex");
	writeFileSync(
		path,
		["#!/bin/sh", `exec ${shellQuote(runtime)} ${shellQuote(ownPath)} "$@"`, ""].join("\n"),
	);
	chmodSync(path, 0o755);
	return path;
}

/** A path as the shell reads it. */
function shellQuote(value) {
	return `'${value.replaceAll("'", "'\\''")}'`;
}

/** The body of the installed program. */
function isEntrypoint() {
	try {
		return realpathSync(process.argv[1] ?? "") === realpathSync(ownPath);
	} catch {
		return false;
	}
}

if (isEntrypoint()) {
	runFakeCodex(process.argv.slice(2));
}
