#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { hostname } from "node:os";
import { basename, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { canonicalizePath, expandHome, matchingRegistrations } from "../packages/plan-handoff/dist/index.js";

export const serverName = "pi-harness";
export const bridgePath = fileURLToPath(new URL("../packages/agent-bridge/dist/cli.js", import.meta.url));
const usage = "Usage: harness-codex setup | harness-codex doctor [--json]";
export const processLimits = { encoding: "utf8", timeout: 5_000, maxBuffer: 2 * 1024 * 1024, killSignal: "SIGKILL" };

/**
 * The registration of the bundled bridge in Codex.
 *
 * The function is the one path every caller uses: the manual setup of
 * `harness-codex setup` and the automatic setup of the published script
 * add the same entry with the same command, so an entry written by one
 * is recognised by the other.
 */
export function addRegistration(env) {
	const node = process.versions.bun ? "node" : process.execPath;
	const result = spawnSync("codex", ["mcp", "add", serverName, "--", node, bridgePath], limitsFor(env));
	return result.status === 0;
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
	if (!addRegistration()) {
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
	const result = run(action);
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
