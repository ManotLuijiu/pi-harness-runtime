/**
 * The adapter of Codex.
 *
 * Codex is asked one question and answers it. The consultation is
 * read-only: the sandbox of the worker is `read-only`, so it may look at
 * the workspace and it may not change it.
 *
 * The flags are the ones of the installed version of Codex (0.167.0). They
 * are read from `codex exec --help` and not from an article about it:
 * a flag that a version does not know is an error, and an error is a
 * failure of the consultation.
 *
 * The MCP servers of the worker are switched off (`mcp_servers={}`): a
 * worker that may call the harness again would consult itself, and the
 * harness owns the hop limit of that recursion.
 */

import { classifyWorkerFailure, firstLine } from "./diagnose.ts";
import { codexBridgeArgs, type BridgeConfig } from "./bridge-config.ts";
import {
	listMcpServers,
	mcpServerDisables,
	verifyMcpServersDisabled,
} from "./mcp-servers.ts";
import type {
	ConsultAdapter,
	ConsultStatus,
	WorkerRun,
} from "./types.ts";

/**
 * The name of the worker.
 */
export const CODEX_TARGET = "codex" as const;

/**
 * The binary of the worker.
 *
 * The name is a constant: the caller names the target, never a binary.
 */
export const CODEX_BINARY = "codex";

/**
 * The arguments of one consultation.
 *
 * The prompt is read from stdin (`-`), so it is never in the process list
 * of the machine.
 */
export const CODEX_ARGV = [
	"exec",
	"--sandbox",
	"read-only",
	"--skip-git-repo-check",
	// The worker may not ask for anything. A measured leak showed that
	// the write of the worker was approved by the automatic reviewer of
	// the user, whatever the sandbox said: the sandbox governs the shell
	// of the worker, and the patch tool of the worker is not the shell.
	// With the approval policy "never" the write is refused by the
	// read-only sandbox, and the reviewer "user" means that nobody
	// answers for the worker in a run without a human.
	"-c",
	'approval_policy="never"',
	"-c",
	'approvals_reviewer="user"',
	// The hooks of the user do not run for the worker.
	"-c",
	"features.hooks=false",
	// The MCP servers of the worker are switched off by the adapter, one
	// by one: the worker may not call the harness again, and a server of
	// the user may reach the machine of the user. The configuration of
	// the user is not ignored, because it carries the model, the provider
	// and the trust of the project, and without it the worker cannot
	// read anything in this machine.
	"--json",
	"-",
] as const;

/**
 * The arguments of the consult of Codex when the machine has no sandbox.
 *
 * The tools of the worker need the sandbox of the operating system, and
 * a container does not always give the rights that the sandbox needs. On
 * such a machine the strict arguments make the worker blind: it cannot
 * read anything. The contained arguments let the worker work.
 *
 * The contained arguments keep the restrictions of the strict ones. The
 * review of the implementation found the opposite: the fallback left the
 * approval policy and the reviewer of the user out, so the automatic
 * reviewer of the user answered for the worker and a write was approved
 * that the read-only sandbox had refused. No path of the consult may
 * weaken the approvals: a path that cannot hold them is a path that is
 * refused.
 *
 * The copy of the workspace is not a boundary of the machine. It keeps
 * the work of the project out of the reach of the worker, and it does
 * not stop a command of the worker that names an absolute path. The
 * harness measures the tree itself, so a change is named and not hidden,
 * and the description of the job says what really holds.
 */
export const CODEX_ARGV_CONTAINED = [
	"exec",
	"--sandbox",
	"read-only",
	"--skip-git-repo-check",
	// The worker may not ask for anything, on this path as on the strict
	// one: the approval policy "never" and the reviewer "user" mean that
	// nobody answers for the worker and no write is approved.
	"-c",
	'approval_policy="never"',
	"-c",
	'approvals_reviewer="user"',
	// The hooks of the user do not run for the worker.
	"-c",
	"features.hooks=false",
	// The MCP servers of the worker are switched off by the adapter, one
	// by one: the worker may not call the harness again.
	"--json",
	"-",
] as const;

/**
 * The arguments of the write lane of Codex.
 *
 * The write lane is a write that the human asked for: the human named
 * the files, and the harness applies them. The worker needs to write
 * into the copy of the workspace, so the sandbox of the worker is
 * `workspace-write`.
 *
 * The approvals of the write lane are the automatic ones, because there
 * is no human at the keyboard of the worker: the model asks, and the
 * automatic reviewer answers. The scope of that write is the copy of the
 * workspace and the files that the human named: the harness checks the
 * files that the worker touched and refuses the lane when the worker
 * touched another one.
 */
export const CODEX_ARGV_WRITE = [
	"exec",
	"--sandbox",
	"workspace-write",
	"--skip-git-repo-check",
	// The model asks and the automatic reviewer answers: there is no
	// human at the keyboard of the worker.
	"-c",
	'approval_policy="on-request"',
	"-c",
	'approvals_reviewer="auto_review"',
	// The hooks of the user do not run for the worker.
	"-c",
	"features.hooks=false",
	// The MCP servers of the worker are switched off by the adapter, one
	// by one: the worker may not call the harness again.
	"--json",
	"-",
] as const;

/**
 * The arguments of one consultation, with the servers of the machine
 * switched off.
 *
 * The disables go before the tail of the arguments, which holds the
 * format of the answer and the question of the worker.
 */
export function codexArgv(
	base: readonly string[],
	disables: readonly string[],
): string[] {
	const at = base.indexOf("--json");
	if (at === -1) return [...base, ...disables];
	return [...base.slice(0, at), ...disables, ...base.slice(at)];
}

/**
 * The arguments that switch the servers of the machine off.
 *
 * The CLI of the vendor is the authority on the servers, and the list is
 * asked in the copy of the workspace, which is where the worker runs: the
 * names are then the names of the servers that the worker would hold. A
 * name that the worker does not hold would break the worker itself, so
 * the list is not collected anywhere else.
 *
 * The promise is proved by the CLI itself: the list is asked a second
 * time with the arguments of the harness, and the worker only runs when
 * every server of that list is off.
 *
 * A machine without the CLI of the worker holds no server of the worker:
 * the consultation fails later, on the worker itself.
 */
async function codexMcpDisables(
	options: { binary?: string; cwd: string },
	env: Record<string, string | undefined>,
): Promise<string[]> {
	if (!options.binary) return [];
	const servers = await listMcpServers({
		binary: options.binary,
		cwd: options.cwd,
		env,
	});
	const disables = mcpServerDisables(servers);
	await verifyMcpServersDisabled({
		binary: options.binary,
		cwd: options.cwd,
		env,
		disables,
	});
	return disables;
}

/**
 * The events of Codex that carry the answer.
 *
 * The format of the events changed over the versions of Codex, and both
 * shapes are read: an item of type `agent_message` and a message of type
 * `agent_message`. An event that carries neither is not the answer.
 */
function answerFromEvents(stdout: string): { answer: string; model?: string } {
	const parts: string[] = [];
	let model: string | undefined;
	for (const line of stdout.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed.startsWith("{")) continue;
		let event: Record<string, unknown>;
		try {
			event = JSON.parse(trimmed) as Record<string, unknown>;
		} catch {
			continue;
		}
		// The worker names the model it used in its events. The name is a
		// fact of the reply: a review records it, so a reader knows which
		// model answered.
		if (!model && typeof event.model === "string" && event.model.length > 0) {
			model = event.model;
		}
		const item = event.item as Record<string, unknown> | undefined;
		if (item) {
			if (!model && typeof item.model === "string" && item.model.length > 0) {
				model = item.model;
			}
			if (item.type === "agent_message" && typeof item.text === "string") {
				parts.push(item.text);
				continue;
			}
		}
		const msg = event.msg as Record<string, unknown> | undefined;
		if (msg) {
			if (!model && typeof msg.model === "string" && msg.model.length > 0) {
				model = msg.model;
			}
			if (msg.type === "agent_message" && typeof msg.message === "string") {
				parts.push(msg.message);
			}
		}
	}
	return { answer: parts.join("\n").trim(), model };
}

/**
 * Read the answer of Codex.
 */
export function readCodexAnswer(run: WorkerRun): {
	status: ConsultStatus;
	answer: string;
	diagnostic?: string;
	/** The model that answered, when the worker named it. */
	model?: string;
} {
	if (run.spawnError) {
		return {
			status: "failed",
			answer: "",
			diagnostic: `codex could not be started: ${run.spawnError}`,
		};
	}
	if (run.timedOut) {
		return {
			status: "timed-out",
			answer: "",
			diagnostic: "codex did not answer in time",
		};
	}
	if (run.cancelled) {
		return {
			status: "cancelled",
			answer: "",
			diagnostic: "codex was stopped on purpose",
		};
	}
	const events = answerFromEvents(run.stdout);
	if (run.exitCode === 0 && events.answer.length > 0) {
		return { status: "completed", answer: events.answer, model: events.model };
	}
	// The worker wrote something that is not an answer: the reason is in
	// what it wrote. A reason that is understood is named: a worker that
	// is not signed in says so, and the exit code alone hides it.
	const failure = classifyWorkerFailure(`${run.stderr}\n${run.stdout}`);
	if (failure.status !== "failed") {
		return { status: failure.status, answer: "", diagnostic: failure.diagnostic };
	}
	return {
		status: "failed",
		answer: "",
		diagnostic: firstLine(run.stderr, `codex exited with ${run.exitCode ?? "no code"}`),
	};
}

/**
 * The arguments of a consultation with the reverse bridge.
 *
 * The MCP servers of the worker are switched off by the other arguments,
 * and the bridge is the one server that is switched on. The human asks
 * for the bridge by name, with `PI_AGENT_COMMUNICATION_BRIDGE=1`.
 */
export function codexBridgeArgv(config: BridgeConfig): string[] {
	return [
		"exec",
		"--sandbox",
		"read-only",
		"--skip-git-repo-check",
		"-c",
		'approval_policy="never"',
		"-c",
		'approvals_reviewer="user"',
		"-c",
		"features.hooks=false",
		...codexBridgeArgs(config),
		"--json",
		"-",
	];
}

/**
 * The adapter of Codex.
 */
export function codexAdapter(
	env: Record<string, string>,
	bridge?: BridgeConfig,
): ConsultAdapter {
	return {
		target: CODEX_TARGET,
		binary: CODEX_BINARY,
		argv: bridge ? codexBridgeArgv(bridge) : CODEX_ARGV,
		fallbackArgv: CODEX_ARGV_CONTAINED,
		writeArgv: CODEX_ARGV_WRITE,
		bridgeArgv: codexBridgeArgv,
		// The servers of the machine are switched off before the worker
		// runs: a worker that may call a server of the user may read the
		// machine of the user, and the review sends it a diff.
		argvFor: async (options) => {
			const disables = await codexMcpDisables(options, env);
			const strictBase = options.bridge
				? codexBridgeArgv(options.bridge)
				: CODEX_ARGV;
			return {
				argv: codexArgv(strictBase, disables),
				fallbackArgv: codexArgv(CODEX_ARGV_CONTAINED, disables),
				writeArgv: codexArgv(CODEX_ARGV_WRITE, disables),
			};
		},
		env,
		read: readCodexAnswer,
	};
}
