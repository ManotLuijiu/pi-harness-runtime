/**
 * The consultation of a worker of another vendor.
 *
 * The harness asks a CLI worker - Codex or Claude Code - a question and
 * gets its answer. The consultation is read-only: the worker may look at
 * the workspace, but it may not change it.
 *
 * The types of this module are the contract of the consultation. They say
 * what a request is, what a result is and which states a job can be in.
 * The state is a fact of the transport, never a guess: a failure that is
 * not understood stays a failure, and it is not called a quota problem
 * because a quota problem is a common one.
 */

/**
 * The configuration of the reverse bridge.
 */
import type { BridgeConfig } from "./bridge-config.ts";

/**
 * The workers the harness can consult.
 *
 * The vocabulary is closed. A caller names a target of this list, never a
 * binary: a binary name that a caller controls is a command the harness
 * would run without knowing what it does.
 */
export const CONSULT_TARGETS = ["codex", "claude"] as const;

/** A worker the harness can consult. */
export type ConsultTarget = (typeof CONSULT_TARGETS)[number];

/**
 * Is this a target the harness can consult?
 *
 * A target that is not in the vocabulary is refused: nothing runs.
 */
export function isConsultTarget(value: unknown): value is ConsultTarget {
	return (
		typeof value === "string" &&
		(CONSULT_TARGETS as readonly string[]).includes(value)
	);
}

/**
 * The states a consultation can be in.
 *
 * - `queued`: the job waits for a worker.
 * - `running`: a worker is answering.
 * - `completed`: the worker answered.
 * - `failed`: the worker failed and the reason is not understood.
 * - `cancelled`: the human (or the session) stopped the job.
 * - `timed-out`: the worker did not answer in time.
 * - `blocked-approval`: the worker asked for a permission that nobody
 *   answered. The harness never answers it: an approval of a worker is a
 *   decision of the human.
 * - `blocked-auth-or-quota`: the worker cannot run: it is not signed in,
 *   or its allowance is used up.
 */
export type ConsultStatus =
	| "queued"
	| "running"
	| "completed"
	| "failed"
	| "cancelled"
	| "timed-out"
	| "blocked-approval"
	| "blocked-auth-or-quota";

/**
 * The status of a job that is over.
 *
 * A job that is over has one of these states. A job that is running does
 * not have one: it is `running` or `queued`.
 */
export const TERMINAL_CONSULT_STATUSES: ConsultStatus[] = [
	"completed",
	"failed",
	"cancelled",
	"timed-out",
	"blocked-approval",
	"blocked-auth-or-quota",
];

/**
 * Is this a state a job cannot leave?
 */
export function isTerminalConsultStatus(status: ConsultStatus): boolean {
	return TERMINAL_CONSULT_STATUSES.includes(status);
}

/**
 * The sender of a consultation.
 *
 * The sender is the runtime of the harness, never the text of the caller:
 * a worker may not pretend to be another session.
 */
export interface ConsultSender {
	/** The agent that asks. */
	agentId: string;
	/** The session that asks. */
	sessionId: string;
	/** The generation of that session. */
	generation: number;
}

/**
 * A request to a worker.
 */
export interface ConsultRequest {
	/** The id of the job. */
	jobId: string;
	/** The id that ties the answer to the request. */
	correlationId: string;
	/** The worker that is asked. */
	target: ConsultTarget;
	/** The question. */
	prompt: string;
	/** The canonical absolute path of the workspace of the worker. */
	workspace: string;
	/** How long the worker may take. */
	timeoutMs: number;
	/** When the job was created. */
	startedAt: number;
	/** Who asked. */
	sender: ConsultSender;
	/**
	 * Keep the copy of the workspace.
	 *
	 * A consult throws the copy away. The write lane needs it: the worker
	 * writes into the copy, and the harness applies the named files of the
	 * copy into the workspace itself.
	 */
	keepStaging?: boolean;
	/**
	 * May the worker write into the copy?
	 *
	 * A consult may not write, and the worker of a consult gets the
	 * read-only arguments. The write lane is the other way: the human
	 * named the files, and the worker writes them into the copy.
	 */
	mode?: "read" | "write";
	/**
	 * Keep the answer of the worker in the store?
	 *
	 * A consultation keeps its answer, so a session that comes back can
	 * read it. A review keeps the validated review and not the raw answer
	 * of the worker: the raw answer is the text of another model, and it
	 * does not belong in a durable record.
	 */
	persistAnswer?: boolean;
	/**
	 * May the worker address the session through the reverse bridge?
	 *
	 * The bridge lets a worker talk to a live Pi session. A review does
	 * not need it: the reviewer answers about a patch and does not
	 * address the session that asked.
	 */
	disableBridge?: boolean;
	/**
	 * May the path of the workspace be rewritten in the question?
	 *
	 * The copy of the workspace has another path, and the question of a
	 * worker names the path of the copy. A review binds the exact patch
	 * it sends: a patch that holds the path of the workspace would reach
	 * the reviewer with another text than the one the digest holds, so a
	 * review sends its question as it is.
	 */
	mapWorkspacePaths?: boolean;
}

/**
 * The result of a consultation.
 */
export interface ConsultResult {
	/** The id of the job. */
	jobId: string;
	/** The id that ties the answer to the request. */
	correlationId: string;
	/** The worker that was asked. */
	target: ConsultTarget;
	/** The workspace of the worker. */
	workspace: string;
	/** The state of the job. */
	status: ConsultStatus;
	/**
	 * The answer of the worker.
	 *
	 * The answer is data: it is the text of another model, and it never
	 * approves anything.
	 */
	answer: string;
	/** The exit code of the worker, when it ran. */
	exitCode?: number;
	/**
	 * Was the output of the worker cut off?
	 *
	 * The runner keeps a bound on what the worker writes. An answer that
	 * was cut off is not the answer of the worker: it may hold a whole
	 * payload by chance, and a caller that reads it as a finished answer
	 * is wrong.
	 */
	truncated?: boolean;
	/**
	 * Was the job refused before the worker started?
	 *
	 * A refusal is not a failure: the worker never ran. A workspace that
	 * could not be copied, a worker that is not installed, an empty
	 * question - the job was refused, and the caller says so.
	 */
	refused?: boolean;
	/**
	 * The files of the workspace that the worker changed.
	 *
	 * A consultation may not change the workspace. The harness watches the
	 * tree itself, so a worker that changed something is named and not
	 * trusted.
	 */
	changedFiles?: string[];
	/**
	 * The copy of the workspace, when it was kept.
	 *
	 * The write lane reads the files that the worker wrote from the copy.
	 * A consult has no copy: it is thrown away.
	 */
	stagedPath?: string;
	/**
	 * The files that the worker wrote into the copy.
	 *
	 * The paths are relative to the copy. The write lane names the files
	 * that the worker wrote outside the files it was asked to write, and
	 * it applies nothing then.
	 */
	stagedChanges?: string[];
	/**
	 * A short reason, when there is one.
	 *
	 * The reason is bounded: it is a line for the human, not a log.
	 */
	diagnostic?: string;
	/** How long the worker took. */
	durationMs: number;
	/**
	 * The model that answered, when the worker named it.
	 *
	 * The worker is the CLI of a vendor, and the CLI may name the model
	 * it used. The name is a fact of the reply, and a review records it:
	 * a review of an unknown model is a review of nobody.
	 */
	model?: string;
}

/**
 * The run of a worker, before it is parsed.
 *
 * The runner knows nothing about the worker: it starts a process, feeds it
 * a prompt and collects what it wrote. The adapter knows the worker and
 * reads this.
 */
export interface WorkerRun {
	/** What the worker wrote to stdout. */
	stdout: string;
	/** What the worker wrote to stderr. */
	stderr: string;
	/** The exit code of the worker, when it ran. */
	exitCode?: number;
	/** The signal that ended the worker, when a signal did. */
	signal?: string;
	/** Did the worker run out of time? */
	timedOut: boolean;
	/** Was the worker stopped on purpose? */
	cancelled: boolean;
	/** Did the worker even start? */
	spawnError?: string;
	/** Was the output cut off? */
	truncated: boolean;
	/** How long the worker took. */
	durationMs: number;
}

/**
 * The reader of one worker.
 *
 * The adapter names the worker: its binary, its flags and the way its
 * answer is read. The runner and the runtime are the same for every
 * worker.
 */
export interface ConsultAdapter {
	/** The worker this adapter is for. */
	readonly target: ConsultTarget;
	/** The binary of the worker. */
	readonly binary: string;
	/**
	 * The arguments of one consultation.
	 *
	 * The prompt goes to stdin, so it is never an argument: an argument
	 * is visible in the process list of the machine.
	 */
	readonly argv: readonly string[];
	/**
	 * The arguments of a consultation on a machine without a sandbox.
	 *
	 * The strict arguments ask the worker for nothing, and the tools of
	 * the worker need the sandbox of the operating system. A machine that
	 * cannot start that sandbox would make the worker blind with the
	 * strict arguments; the contained arguments let the worker work.
	 *
	 * The contained arguments keep the restrictions of the strict ones.
	 * A path of the consult that weakens the approvals is a path that
	 * lets the worker write, and a consult may not write.
	 */
	readonly fallbackArgv?: readonly string[];
	/**
	 * The arguments of a consultation that may write into the copy.
	 *
	 * The write lane is a write that the human asked for, so the worker
	 * needs to write into the copy of the workspace. The scope of the
	 * write is the copy and the files that the human named: the harness
	 * checks the files that the worker touched.
	 */
	readonly writeArgv?: readonly string[];
	/**
	 * The arguments of a consultation with the reverse bridge.
	 *
	 * The reverse bridge lets the worker address a live Pi session. The
	 * human asks for it by name, and the arguments of the worker carry
	 * the server of the bridge.
	 */
	readonly bridgeArgv?: (config: BridgeConfig) => readonly string[];
	/**
	 * The arguments of one consultation, when the worker has to be asked
	 * about the machine first.
	 *
	 * Some workers hold the services of the machine of the user unless
	 * they are switched off, and the adapter has to ask the CLI of the
	 * vendor which of them are enabled. The question is asked in the copy
	 * of the workspace, which is where the worker runs, so that the names
	 * are the names of the services that the worker would hold. The answer
	 * holds every variant of the arguments.
	 *
	 * The adapter throws when the question cannot be answered: a worker
	 * that may hold the services of the machine may not run.
	 */
	readonly argvFor?: (options: {
		/** The binary of the worker, when the machine holds it. */
		binary?: string;
		/** The copy of the workspace, where the worker runs. */
		cwd: string;
		/** The bridge of the consultation, when the human asked for it. */
		bridge?: BridgeConfig;
	}) => Promise<{
		argv: readonly string[];
		fallbackArgv?: readonly string[];
		writeArgv?: readonly string[];
	}>;
	/**
	 * The environment of the worker.
	 *
	 * The environment is filtered: the worker is the user's own CLI, so
	 * it needs its own session, and it does not need the credentials of
	 * the harness.
	 */
	readonly env: Readonly<Record<string, string>>;
	/**
	 * Read the answer of the worker.
	 *
	 * The reader decides the state of the job: an answer that cannot be
	 * read is a failure, and a failure that is not understood stays a
	 * failure.
	 */
	readonly read: (run: WorkerRun) => {
		status: ConsultStatus;
		answer: string;
		diagnostic?: string;
		/** The model that answered, when the worker named it. */
		model?: string;
	};
}
