/**
 * The MCP servers of the machine, and the arguments that switch them off.
 *
 * A worker of another vendor holds the MCP servers of the user unless
 * they are switched off, and every one of them can reach the machine of
 * the user: a review sends a diff of the project to such a worker, and a
 * server that is alive may read the machine while it reads the diff.
 *
 * The configuration of the user cannot be ignored, because it carries the
 * model, the provider and the trust of the project. The servers are
 * therefore switched off one by one inside it: the table of the servers is
 * merged and not replaced, so an empty table leaves every server alive.
 *
 * The CLI of the vendor is the authority on the servers: it holds the
 * servers of the configuration of the user, the servers of the plugins and
 * the servers of the project. The list is asked with
 * `<cli> mcp list --json` in the copy of the workspace, which is where the
 * worker runs, so that the names are the names of the servers that the
 * worker would hold.
 *
 * The switch of a server names its transport with it. A server that a
 * plugin contributes is not in the table of the configuration, and a
 * switch without a transport makes the CLI refuse to start with
 * 'invalid transport'. The proof is asked of the CLI itself: the list is
 * asked a second time with the arguments of the harness, and the worker
 * only runs when every server of that list is off.
 */

import { runCli, WorkerSpawnError } from "./cli-runner.ts";

/**
 * One server of the list of the CLI.
 */
export interface McpServer {
	/** The name of the server. */
	name: string;
	/** Is the server enabled? */
	enabled: boolean;
	/** The transport of the server, when the list names it. */
	transport?: {
		/** The kind of the transport. */
		type?: string;
		/** The program of a server of the standard input. */
		command?: string;
		/** The arguments of a server of the standard input. */
		args?: string[];
		/** The address of a server of the network. */
		url?: string;
	};
}

/**
 * A name that the CLI can be told about.
 *
 * The name of a server is written after a dot, and the CLI takes it
 * literally: a bare key of TOML may hold a dash, and a name that holds
 * anything else cannot be named this way.
 */
const BARE_KEY = /^[A-Za-z0-9_-]+$/;

/**
 * The transport that a server which is switched off gets.
 *
 * The server is switched off, so its transport is never used: the CLI
 * only wants a transport that it can read, because a switch without a
 * transport makes it refuse to start. The real transport is not used and
 * it may hold a credential of the user - a token in the address of a
 * server - and the arguments of the worker are visible in the process
 * list of the machine. A harmless transport keeps the credential of the
 * user out of the arguments of the process.
 */
const HARMLESS_URL = "http://127.0.0.1:9/";
const HARMLESS_COMMAND = "/bin/false";

/**
 * The transport of one server of the list.
 *
 * Only the command, the arguments and the address of the server are kept.
 * The headers of a server may hold a secret of the user, and the
 * arguments of the worker are visible in the process list of the machine.
 */
function transportOf(entry: Record<string, unknown>): McpServer["transport"] {
	const raw = entry.transport;
	if (!raw || typeof raw !== "object") return undefined;
	const record = raw as Record<string, unknown>;
	const transport: NonNullable<McpServer["transport"]> = {};
	if (typeof record.type === "string") transport.type = record.type;
	if (typeof record.command === "string") transport.command = record.command;
	if (Array.isArray(record.args)) {
		transport.args = record.args.filter(
			(argument): argument is string => typeof argument === "string",
		);
	}
	if (typeof record.url === "string") transport.url = record.url;
	return transport;
}

/**
 * The servers of the list of the CLI.
 *
 * A list that cannot be read is a failure and not an empty list: an empty
 * list would say that the machine holds no server, and that is a claim
 * the harness cannot prove.
 */
export function parseMcpServers(stdout: string): McpServer[] {
	const trimmed = stdout.trim();
	if (trimmed.length === 0) {
		throw new Error("the list of the servers was empty");
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(trimmed);
	} catch {
		throw new Error("the list of the servers was not JSON");
	}
	if (!Array.isArray(parsed)) {
		throw new Error("the list of the servers was not a list");
	}
	const servers: McpServer[] = [];
	for (const entry of parsed) {
		// An entry of the list that cannot be read is a failure of the
		// whole list: a list that lost an entry is a list of fewer
		// servers, and the proof that every server of the machine is
		// switched off would succeed without the server it could not
		// read.
		if (!entry || typeof entry !== "object") {
			throw new Error("the list of the servers holds an entry that is not a server");
		}
		const record = entry as Record<string, unknown>;
		const name = record.name;
		if (typeof name !== "string" || name.length === 0) {
			throw new Error("the list of the servers holds a server without a name");
		}
		const server: McpServer = {
			name,
			enabled: record.enabled !== false,
		};
		const transport = transportOf(record);
		if (transport) server.transport = transport;
		servers.push(server);
	}
	return servers;
}

/**
 * The arguments that switch the given servers off.
 *
 * The CLI of Codex takes the name of a server literally after a dot, so
 * the switch is `mcp_servers.<name>.enabled=false`. A transport comes with
 * it, because a server that a plugin contributes is not in the table of
 * the configuration and a switch without a transport makes the CLI refuse
 * to start. The transport is a harmless one: the server is switched off,
 * so it never runs, and its own transport may hold a credential of the
 * user that the arguments of the worker would disclose.
 *
 * A name that is not a bare key of TOML cannot be named this way, and the
 * CLI refuses such a name with 'invalid transport': a server that cannot
 * be switched off may not be held by a worker, so this is a failure and
 * not a warning.
 */
export function mcpServerDisables(servers: readonly McpServer[]): string[] {
	const disables: string[] = [];
	for (const server of servers) {
		if (!server.enabled) continue;
		if (!BARE_KEY.test(server.name)) {
			throw new Error(
				`the server ${server.name} cannot be switched off by name, so the worker may not run`,
			);
		}
		// The server is switched off, so it never runs: it gets a harmless
		// transport instead of its own. The kind of the transport is kept,
		// so the CLI reads the server as the server it is, and the
		// credential of the user stays out of the arguments of the worker.
		if (server.transport?.url !== undefined) {
			disables.push(
				"-c",
				`mcp_servers.${server.name}.url=${JSON.stringify(HARMLESS_URL)}`,
			);
		} else {
			disables.push(
				"-c",
				`mcp_servers.${server.name}.command=${JSON.stringify(HARMLESS_COMMAND)}`,
			);
			disables.push("-c", `mcp_servers.${server.name}.args=[]`);
		}
		disables.push("-c", `mcp_servers.${server.name}.enabled=false`);
	}
	return disables;
}

/**
 * The servers that the CLI of the vendor holds, in the place where the
 * worker runs.
 *
 * The question is asked in the copy of the workspace and not in the
 * workspace of the user: the copy is where the worker runs, so the names
 * are the names of the servers that the worker would hold. A name of a
 * server that the worker does not hold would break the worker itself,
 * because the CLI refuses a server without a transport.
 */
export async function listMcpServers(options: {
	/** The binary of the worker. */
	binary: string;
	/** Where the worker runs. */
	cwd: string;
	/** The environment of the worker. */
	env: Record<string, string | undefined>;
	/** How long the list may take. */
	timeoutMs?: number;
	/** The arguments that come before the question. */
	extraArgs?: readonly string[];
}): Promise<McpServer[]> {
	const run = await runCli({
		binary: options.binary,
		argv: [...(options.extraArgs ?? []), "mcp", "list", "--json"],
		cwd: options.cwd,
		env: options.env,
		stdin: "",
		timeoutMs: options.timeoutMs ?? 15_000,
	});
	if (run.spawnError) {
		// The CLI of the worker could not be started at all: the binary is
		// on the machine and it may be run, but the process was never
		// created. The caller tells this apart from every other failure
		// of the list, because the worker never ran at all.
		throw new WorkerSpawnError(run.spawnError);
	}
	if (run.timedOut) {
		throw new Error("the list of the servers did not come in time");
	}
	if (run.cancelled) {
		throw new Error("the list of the servers was stopped");
	}
	if (run.exitCode !== 0) {
		throw new Error(
			`the list of the servers failed: ${run.stderr.split("\n")[0] ?? `the CLI exited with ${run.exitCode ?? "no code"}`}`,
		);
	}
	return parseMcpServers(run.stdout);
}

/**
 * The proof that the worker holds no server of the machine.
 *
 * The list is asked a second time, with the arguments of the harness, and
 * every server of that list has to be off. A server that is still on
 * means that the worker would hold it, and a worker that may hold a
 * server of the machine may not run.
 */
export async function verifyMcpServersDisabled(options: {
	/** The binary of the worker. */
	binary: string;
	/** Where the worker runs. */
	cwd: string;
	/** The environment of the worker. */
	env: Record<string, string | undefined>;
	/** The arguments that switch the servers off. */
	disables: readonly string[];
	/** How long the proof may take. */
	timeoutMs?: number;
}): Promise<void> {
	const servers = await listMcpServers({
		binary: options.binary,
		cwd: options.cwd,
		env: options.env,
		timeoutMs: options.timeoutMs,
		extraArgs: options.disables,
	});
	const alive = servers
		.filter((server) => server.enabled)
		.map((server) => server.name);
	if (alive.length > 0) {
		throw new Error(
			`the servers ${alive.join(", ")} of the machine are still on, so the worker may not run`,
		);
	}
}
