/**
 * The adapter of Claude Code.
 *
 * Claude Code is asked one question and answers it. The consultation is
 * read-only: the worker only gets the tools that read (`Read`, `Glob`,
 * `Grep`), it may not prompt anybody (`--permission-prompts none`), and it
 * may not call the MCP servers of the machine (`--strict-mcp-config`), so
 * it cannot consult the harness again.
 *
 * The flags are the ones of the installed version of Claude Code
 * (2.1.319). They are read from `claude --help` and not from an article
 * about it: a flag that a version does not know is an error, and an error
 * is a failure of the consultation.
 */

import { classifyWorkerFailure, firstLine } from "./diagnose.ts";
import { claudeBridgeArgs, type BridgeConfig } from "./bridge-config.ts";
import type {
	ConsultAdapter,
	ConsultStatus,
	WorkerRun,
} from "./types.ts";

/**
 * The name of the worker.
 */
export const CLAUDE_TARGET = "claude" as const;

/**
 * The binary of the worker.
 *
 * The name is a constant: the caller names the target, never a binary.
 */
export const CLAUDE_BINARY = "claude";

/**
 * The arguments that every launch of Claude Code shares.
 *
 * The two launches differ in the MCP servers they know: the consultation
 * knows none, the bridge knows one. Every other argument is the same, so
 * the shared list keeps the launches from drifting apart: a flag that one
 * launch has and the other does not is a flag that one of them gets
 * wrong.
 */
const CLAUDE_SHARED_ARGV = [
	"-p",
	"--output-format",
	"json",
	// Nobody answers a prompt of the worker: a permission that is not
	// given is a permission that is refused.
	"--permission-mode",
	"dontAsk",
	"--permission-prompts",
	"none",
	// The tools of the worker are the ones that read. It may look, and it
	// may not change.
	"--tools",
	"Read,Glob,Grep",
] as const;

/**
 * The arguments of one consultation.
 *
 * The prompt is read from stdin, so it is never in the process list of the
 * machine.
 */
export const CLAUDE_ARGV = [
	...CLAUDE_SHARED_ARGV,
	// The MCP servers of the machine are off: the worker may not call the
	// harness again.
	"--strict-mcp-config",
] as const;

/**
 * The MCP tools of the bridge that a worker of the bridge may call.
 *
 * The launch of the bridge asks nobody: a permission that is not given
 * beforehand is a permission that is refused. Without a list of the tools
 * of the bridge, the worker sees them and may not call them, so the
 * message it was sent to send never leaves the box.
 *
 * The list names the send and the result of it, and nothing else. The
 * board of the harness and the cancellation of a work item stay closed: a
 * worker that sends a message has no reason to read the board of the
 * harness or to cancel the work of another worker.
 */
export const CLAUDE_BRIDGE_TOOLS = [
	"mcp__pi_bridge__agent_send",
	"mcp__pi_bridge__agent_result",
] as const;

/**
 * The answer of Claude Code.
 *
 * The result of the worker is one JSON object. The answer is its `result`
 * field. A result that reports an error is a failure, and the reason is
 * read from what the worker wrote.
 */
function answerFromResult(stdout: string): {
	answer: string;
	failed: boolean;
	text: string;
	model?: string;
} {
	const trimmed = stdout.trim();
	if (trimmed.length === 0) {
		return { answer: "", failed: true, text: "" };
	}
	try {
		const parsed = JSON.parse(trimmed) as Record<string, unknown>;
		const answer =
			typeof parsed.result === "string" ? parsed.result.trim() : "";
		const failed =
			parsed.is_error === true ||
			(typeof parsed.subtype === "string" && parsed.subtype !== "success");
		const errorText = errorTextOf(parsed, failed);
		// The worker names the model it used when it names one. The name is
		// a fact of the reply, and a review records it.
		const model =
			typeof parsed.model === "string" && parsed.model.length > 0
				? parsed.model
				: undefined;
		return { answer, failed, text: errorText, model };
	} catch {
		return { answer: "", failed: true, text: trimmed };
	}
}

/**
 * The text of the failure of a result.
 *
 * The worker writes its reason in the result: the sign-in of a CLI that
 * is not signed in is the field `result`, and the field `error` of the
 * newer results.
 */
function errorTextOf(
	parsed: Record<string, unknown>,
	failed: boolean,
): string {
	if (typeof parsed.error === "string") return parsed.error;
	if (failed && typeof parsed.result === "string") return parsed.result;
	return "";
}

/**
 * Read the answer of Claude Code.
 */
export function readClaudeAnswer(run: WorkerRun): {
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
			diagnostic: `claude could not be started: ${run.spawnError}`,
		};
	}
	if (run.timedOut) {
		return {
			status: "timed-out",
			answer: "",
			diagnostic: "claude did not answer in time",
		};
	}
	if (run.cancelled) {
		return {
			status: "cancelled",
			answer: "",
			diagnostic: "claude was stopped on purpose",
		};
	}
	const result = answerFromResult(run.stdout);
	if (!result.failed && result.answer.length > 0) {
		return { status: "completed", answer: result.answer, model: result.model };
	}
	// The worker wrote something that is not an answer: the reason is in
	// what it wrote. A reason that is understood is named: a worker that
	// is not signed in says so, and the exit code alone hides it.
	const failure = classifyWorkerFailure(`${result.text}\n${run.stderr}`);
	if (failure.status !== "failed") {
		return { status: failure.status, answer: "", diagnostic: failure.diagnostic };
	}
	return {
		status: "failed",
		answer: "",
		diagnostic: firstLine(run.stderr, `claude exited with ${run.exitCode ?? "no code"}`),
	};
}

/**
 * The arguments of a consultation with the reverse bridge.
 *
 * The MCP servers of the machine are off by the other arguments
 * (`--strict-mcp-config`), and the bridge is the one server that is
 * there. The human asks for the bridge by name, with
 * `PI_AGENT_COMMUNICATION_BRIDGE=1`.
 */
export function claudeBridgeArgv(config: BridgeConfig): string[] {
	return [
		...CLAUDE_SHARED_ARGV,
		...claudeBridgeArgs(config),
		// The tools of the bridge are allowed by name: the worker may send
		// a message and read the result of it, and may call nothing else.
		"--allowedTools",
		CLAUDE_BRIDGE_TOOLS.join(","),
		"--strict-mcp-config",
	];
}

/**
 * The adapter of Claude Code.
 */
export function claudeAdapter(
	env: Record<string, string>,
	bridge?: BridgeConfig,
): ConsultAdapter {
	return {
		target: CLAUDE_TARGET,
		binary: CLAUDE_BINARY,
		argv: bridge ? claudeBridgeArgv(bridge) : CLAUDE_ARGV,
		bridgeArgv: claudeBridgeArgv,
		env,
		read: readClaudeAnswer,
	};
}
