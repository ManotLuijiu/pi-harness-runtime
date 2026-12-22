/**
 * The configuration of the reverse bridge for a worker.
 *
 * The bridge is a MCP server that a worker of another vendor starts: it
 * may then address a live Pi session. The bridge is not a part of every
 * consultation: the human asks for it by name, with
 * `PI_AGENT_COMMUNICATION_BRIDGE=1`.
 *
 * The worker runs in a copy of the workspace, so the copy is not the
 * workspace of the user. The bridge is told the workspace of the user, so
 * the routing of a message looks for the sessions of the right project.
 */

import { join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The configuration of the bridge for one worker.
 */
export interface BridgeConfig {
	/** The program that starts the server. */
	command: string;
	/** The arguments of the program. */
	args: string[];
	/** The environment of the server. */
	env: Record<string, string>;
}

/**
 * Has the human asked for the bridge?
 */
export function bridgeRequested(
	env: Record<string, string | undefined> = process.env,
): boolean {
	const raw = env.PI_AGENT_COMMUNICATION_BRIDGE ?? "";
	return raw.trim() === "1" || raw.trim().toLowerCase() === "true";
}

/**
 * The path of the server of the bridge.
 *
 * The server is the compiled program of the package: a worker starts it
 * with node, and the program speaks MCP over stdio.
 */
export function bridgeServerPath(): string {
	const root = join(fileURLToPath(import.meta.url), "..", "..", "..");
	return join(root, "packages", "agent-bridge", "dist", "cli.js");
}

/**
 * The names of the environment that the bridge of a worker may carry.
 *
 * The bridge is started by a worker of another vendor, and its
 * configuration is written into the command line of that worker: every
 * value of it is visible to the machine and to every process that reads
 * the list of the processes. The list names the values the bridge needs
 * to route a message to the right session - the workspace of the user,
 * the identity of the sender and the places of the harness - and nothing
 * else. A credential of the machine never travels this way.
 */
export const BRIDGE_ENV_NAMES = [
	"PI_AGENT_BRIDGE_WORKSPACE",
	"PI_AGENT_BRIDGE_HOST",
	"PI_AGENT_BRIDGE_AGENT_ID",
	"PI_AGENT_BRIDGE_SESSION_ID",
	"PI_AGENT_BRIDGE_LABEL",
	"PI_AGENT_BRIDGE_REGISTRY_DIR",
	"PI_AGENT_BRIDGE_MAILBOX_DIR",
	"PI_AGENT_BRIDGE_REPLY_DIR",
] as const;

/**
 * The identity of the sender of the bridge.
 */
export interface BridgeIdentity {
	/** The name of the worker, the same for every run of it. */
	agentId: string;
	/** The identity of this run of the worker. */
	sessionId: string;
	/** The name of the worker, as the operator reads it. */
	label: string;
}

/**
 * The configuration of the bridge for a worker of a workspace.
 */
export function bridgeConfig(
	workspace: string,
	options: {
		command?: string;
		serverPath?: string;
		env?: Record<string, string | undefined>;
		/** The identity of this run of the worker. */
		identity?: Partial<BridgeIdentity>;
	} = {},
): BridgeConfig {
	const env: Record<string, string> = {};
	// Only the values the bridge needs travel: the configuration of the
	// bridge is written into the command line of the worker, and the
	// environment of the machine does not belong there.
	for (const name of BRIDGE_ENV_NAMES) {
		const value = options.env?.[name];
		if (typeof value === "string" && value.length > 0) env[name] = value;
	}
	// The workspace of the user is the canonical one: the worker runs in a
	// copy of the workspace, and the copy is not the workspace of the
	// user.
	env.PI_AGENT_BRIDGE_WORKSPACE = workspace;
	// The identity of this run of the worker: two runs are two senders,
	// so the mailbox of one run never holds the messages of the other.
	if (options.identity?.agentId) {
		env.PI_AGENT_BRIDGE_AGENT_ID = options.identity.agentId;
	}
	if (options.identity?.sessionId) {
		env.PI_AGENT_BRIDGE_SESSION_ID = options.identity.sessionId;
	}
	if (options.identity?.label) {
		env.PI_AGENT_BRIDGE_LABEL = options.identity.label;
	}
	return {
		command: options.command ?? process.execPath,
		args: [options.serverPath ?? bridgeServerPath()],
		env,
	};
}

/**
 * The arguments of Codex that add the bridge.
 *
 * The MCP servers of the worker are switched off by the other arguments,
 * and the bridge is the one server that is switched on.
 */
export function codexBridgeArgs(config: BridgeConfig): string[] {
	const args = ["-c", "mcp_servers.pi_bridge"];
	args.push(
		"-c",
		`mcp_servers.pi_bridge.command=${JSON.stringify(config.command)}`,
	);
	args.push(
		"-c",
		`mcp_servers.pi_bridge.args=${JSON.stringify(config.args)}`,
	);
	args.push(
		"-c",
		`mcp_servers.pi_bridge.env=${JSON.stringify(config.env)}`,
	);
	return args;
}

/**
 * The arguments of Claude Code that add the bridge.
 *
 * Claude Code reads its MCP servers from a JSON configuration, and the
 * bridge is the only one that is there.
 */
export function claudeBridgeArgs(config: BridgeConfig): string[] {
	const servers = {
		pi_bridge: {
			command: config.command,
			args: config.args,
			env: config.env,
		},
	};
	return ["--mcp-config", JSON.stringify({ mcpServers: servers })];
}
