/**
 * The setup of the bridge for interactive Claude Code.
 *
 * The headless consultation carries its own MCP configuration: the
 * bridge is the one server that is there, and the file of the
 * consultation names it. An interactive Claude Code reads its servers
 * from the configuration of the project, so the setup of the bridge for
 * an interactive session is a registration: the packaged entrypoint of
 * the bridge is named as an MCP server, and the entries that are
 * already there stay.
 *
 * Two ways of the setup, both of them honest about what they change:
 *
 * - The project-local registration (the .mcp.json of the project): the
 *   sessions of the project find the bridge by themselves, and Claude
 *   Code asks the human to approve the project-scoped server when the
 *   session starts.
 * - The temporary launcher (a --mcp-config file that is written for the
 *   launch): nothing of the project changes, and the file names the
 *   canonical workspace of the project.
 *
 * The rules:
 *
 * - The entries that are already there survive. A registration replaces
 *   the entry of the bridge and nothing else.
 * - A file that cannot be read is never written over. A setup that
 *   cannot be done says why.
 * - The configuration of the bridge carries the allowlisted values only
 *   (see bridge-config.ts): the environment of the machine never
 *   travels into it.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bridgeConfig, type BridgeIdentity } from "./bridge-config.ts";

/**
 * The name of the MCP server of the bridge.
 */
export const BRIDGE_SERVER_NAME = "pi_bridge";

/**
 * The name of the project-local MCP configuration of Claude Code.
 */
export const CLAUDE_PROJECT_MCP_FILE = ".mcp.json";

/**
 * The sender of the bridge of Claude Code.
 *
 * The name of the worker is the same for every run of it, so the rules
 * that name a worker keep naming it, and the operator reads a trusted
 * name. The identity of the run is not here: the bridge names it after
 * itself, so every session of Claude Code is its own sender.
 */
export const CLAUDE_BRIDGE_SENDER = {
	agentId: "claude",
	label: "Claude Code",
} as const;

/**
 * The options of the setup.
 */
export interface ClaudeSetupOptions {
	/** The command that starts the bridge. */
	command?: string;
	/** The path of the packaged entrypoint of the bridge. */
	serverPath?: string;
	/** The identity of this run of the worker. */
	identity?: Partial<BridgeIdentity>;
	/** The path of the file that is written. */
	file?: string;
}

/**
 * The entry of the bridge as an MCP server.
 *
 * @param workspace The canonical workspace of the project.
 * @param options The options of the setup.
 * @returns The entry of the bridge.
 */
export function claudeMcpEntry(
	workspace: string,
	options: ClaudeSetupOptions = {},
): { command: string; args: string[]; env: Record<string, string> } {
	const config = bridgeConfig(workspace, {
		command: options.command,
		serverPath: options.serverPath,
		identity: options.identity ?? CLAUDE_BRIDGE_SENDER,
	});
	return { command: config.command, args: config.args, env: config.env };
}

/**
 * The result of a setup.
 */
export interface ClaudeSetupResult {
	/** The path of the file that was written. */
	path: string;
	/** The name of the server that was registered. */
	server: string;
	/** The names of the servers that were already there and survived. */
	kept: string[];
	/** The text the operator reads. */
	text: string;
}

/**
 * Is the failure the absence of the file?
 *
 * Only the absence of the file means "the project has no configuration
 * of its own". Every other failure means the file is there and cannot
 * be read, and such a file is never written over.
 */
function isMissingFile(error: unknown): boolean {
	return (
		typeof error === "object" &&
		error !== null &&
		(error as { code?: unknown }).code === "ENOENT"
	);
}

/**
 * The MCP configuration of a project.
 *
 * @param path The path of the file.
 * @returns The whole document of the configuration, or null when the
 *   file is not there. The document is returned whole so the keys that
 *   sit beside "mcpServers" survive a registration.
 * @throws When the file is there and cannot be read as a configuration.
 */
function readProjectMcp(path: string): Record<string, unknown> | null {
	let raw: string;
	try {
		raw = readFileSync(path, "utf8");
	} catch (error) {
		if (isMissingFile(error)) {
			// The file is not there: a project without a configuration of
			// its own is a project that gets one.
			return null;
		}
		// The file is there and cannot be read: a file that cannot be
		// read is never written over.
		throw new Error(
			`the MCP configuration of the project (${path}) could not be read and was not changed`,
		);
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		throw new Error(
			`the MCP configuration of the project (${path}) is not valid JSON and was not changed`,
		);
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		throw new Error(
			`the MCP configuration of the project (${path}) is not an object and was not changed`,
		);
	}
	const document = parsed as Record<string, unknown>;
	const servers = document.mcpServers;
	if (
		servers !== undefined &&
		(typeof servers !== "object" ||
			servers === null ||
			Array.isArray(servers))
	) {
		throw new Error(
			`the MCP configuration of the project (${path}) does not name its servers as an object and was not changed`,
		);
	}
	return document;
}

/**
 * Register the bridge as an MCP server of the project.
 *
 * The entries that are already there survive: the entry of the bridge
 * is the only one that is written.
 *
 * @param workspace The canonical workspace of the project.
 * @param options The options of the setup.
 * @returns The result of the setup.
 * @throws When the configuration of the project cannot be read.
 */
export function registerClaudeProjectMcpEntry(
	workspace: string,
	options: ClaudeSetupOptions = {},
): ClaudeSetupResult {
	const path = options.file ?? join(workspace, CLAUDE_PROJECT_MCP_FILE);
	const existing = readProjectMcp(path) ?? {};
	const servers = {
		...((existing.mcpServers as Record<string, unknown> | undefined) ?? {}),
	};
	const kept = Object.keys(servers).filter((name) => name !== BRIDGE_SERVER_NAME);
	servers[BRIDGE_SERVER_NAME] = claudeMcpEntry(workspace, options);
	const document = {
		...existing,
		mcpServers: servers,
	};
	writeFileSync(path, `${JSON.stringify(document, null, 2)}\n`, "utf8");
	return {
		path,
		server: BRIDGE_SERVER_NAME,
		kept,
		text: [
			`[AGENT] the bridge of Claude Code is registered in ${path}`,
			`the servers that were already there and survive: ${
				kept.length > 0 ? kept.join(", ") : "none"
			}`,
			"Claude Code asks the human to approve the project-scoped server when the session starts.",
		].join("\n"),
	};
}

/**
 * Write the MCP configuration of a launch of Claude Code.
 *
 * Nothing of the project changes: the file is written for the launch
 * and the launch names it.
 *
 * @param workspace The canonical workspace of the project.
 * @param options The options of the setup.
 * @returns The result of the setup.
 */
export function writeClaudeMcpConfigFile(
	workspace: string,
	options: ClaudeSetupOptions = {},
): ClaudeSetupResult {
	const path =
		options.file ??
		join(tmpdir(), `pi-claude-mcp-${process.pid}-${Date.now()}.json`);
	const document = {
		mcpServers: {
			[BRIDGE_SERVER_NAME]: claudeMcpEntry(workspace, options),
		},
	};
	writeFileSync(path, `${JSON.stringify(document, null, 2)}\n`, "utf8");
	return {
		path,
		server: BRIDGE_SERVER_NAME,
		kept: [],
		text: [
			`[AGENT] the MCP configuration of a launch of Claude Code is written in ${path}`,
			`the launch: claude --mcp-config ${path}`,
			"nothing of the project changed: the file belongs to the launch.",
		].join("\n"),
	};
}
