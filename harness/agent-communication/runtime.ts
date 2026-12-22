/**
 * The runtime of the consultations.
 *
 * The harness asks a worker of another vendor a question and gets its
 * answer. The runtime owns that: it starts the worker, it watches the
 * time, it stops it when the session stops, and it keeps the state of the
 * job so the answer is a fact of the machine and not a moment of a
 * session.
 *
 * The rules of the runtime:
 *
 * - One worker per target, two workers in total. A worker that is
 *   already running is not joined by a second one.
 * - The hop limit is one. A worker may not consult another worker: the
 *   consultation is a question to a foreign model, and a foreign model
 *   that may ask again is a loop. The limit is the seam that holds this
 *   down: today the workers have no route back into the harness (no MCP
 *   servers, no tools), so no caller passes a hop and the check is a
 *   defence in depth, not a wall that is hit every day.
 * - A cancelled job owns its worker until the worker is really gone. The
 *   job is never handed to a second worker while the first one may still
 *   answer.
 * - The answer of a worker is data. It never approves a command, it never
 *   finishes a task of the harness and it never starts another worker.
 */

import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { filteredEnv, runCli, WorkerSpawnError } from "./cli-runner.ts";
import { claudeAdapter } from "./claude.ts";
import { bridgeConfig, bridgeRequested } from "./bridge-config.ts";
import type { BridgeConfig, BridgeIdentity } from "./bridge-config.ts";
import { codexAdapter } from "./codex.ts";
import { resolveBinary, sandboxAvailableAsync, unsandboxedAuthorized } from "./detect.ts";
import { stageWorkspace } from "./staging.ts";
import type { StagedWorkspace } from "./staging.ts";
import { changesSince, snapshotWorkspace } from "./workspace-guard.ts";
import type { JobRecord, JobStore } from "./store.ts";
import type {
	ConsultAdapter,
	ConsultRequest,
	ConsultResult,
	ConsultSender,
	ConsultStatus,
	ConsultTarget,
} from "./types.ts";
import { isConsultTarget } from "./types.ts";

/**
 * The options of the runtime.
 */
export interface AgentCommunicationRuntimeOptions {
	/** The store of the jobs. */
	store: JobStore;
	/** The clock. */
	now?: () => number;
	/** The adapters of the workers. */
	adapters?: Partial<Record<ConsultTarget, ConsultAdapter>>;
	/** How many workers may run at the same time. */
	maxConcurrent?: number;
	/** How many workers of one target may run at the same time. */
	maxPerTarget?: number;
	/** How long a consultation may take. */
	defaultTimeoutMs?: number;
	/** The longest consultation the harness allows. */
	maxTimeoutMs?: number;
	/** How long a tool call waits for the answer. */
	defaultWaitMs?: number;
	/** The log of the runtime. */
	log?: (message: string) => void;
	/** The ids of the jobs, for the tests. */
	ids?: () => string;
	/**
	 * The environment of the workers.
	 *
	 * The environment is filtered before the worker sees it. The default
	 * is the environment of the process.
	 */
	env?: Record<string, string | undefined>;
	/**
	 * Where the copies of the workspace live.
	 *
	 * The worker of a consult works in a copy of the workspace, so it
	 * cannot change the workspace of the user. The copy is thrown away
	 * when the job ends.
	 */
	stagingRoot?: string;
	/**
	 * How long a stopped worker may take to go.
	 *
	 * A worker that ignores the signal is killed after this time. The
	 * slot of the job stays taken until the worker is really gone.
	 */
	killGraceMs?: number;
	/**
	 * The stage of a workspace.
	 *
	 * The default stages the workspace. A caller that does not want a
	 * copy (a test of the runner itself) may say so.
	 */
	stage?: (root: string, jobId: string) => StagedWorkspace;
	/**
	 * Called when a job starts.
	 *
	 * The owner of the job shows it: the row of the status names the
	 * worker that is running.
	 */
	onJobStart?: (job: ConsultJobEvent) => void;
	/**
	 * Called when a job is over.
	 *
	 * The owner of the job removes its row: a row that outlives its job
	 * is a lie about the session.
	 */
	onJobEnd?: (job: ConsultJobEvent) => void;
}

/**
 * What the owner of a job is told.
 */
export interface ConsultJobEvent {
	/** The id of the job. */
	jobId: string;
	/** The worker that was asked. */
	target: ConsultTarget;
	/** The state of the job. */
	status: ConsultStatus;
	/** The session that asked. */
	sessionId: string;
}

/**
 * A request to the runtime.
 */
export interface ConsultInput {
	/** The worker that is asked. */
	target: string;
	/** The question. */
	prompt: string;
	/** The canonical absolute path of the workspace of the worker. */
	workspace: string;
	/** How long the worker may take. */
	timeoutMs?: number;
	/** Who asks. */
	sender: ConsultSender;
	/**
	 * The hop of the request.
	 *
	 * The hop counts the consultations of a consultation. It is one at the
	 * top, and a worker that may consult again would make it two.
	 */
	hop?: number;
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
	 * A review keeps the validated review and not the raw answer of the
	 * worker.
	 */
	persistAnswer?: boolean;
	/**
	 * May the worker address the session through the reverse bridge?
	 *
	 * A review does not need the bridge: the reviewer answers about a
	 * patch and does not address the session that asked.
	 */
	disableBridge?: boolean;
	/**
	 * May the path of the workspace be rewritten in the question?
	 *
	 * The copy of the workspace has another path, and the question of a
	 * worker names the path of the copy. A review binds the exact patch
	 * it sends, so a patch that holds the path of the workspace is sent
	 * as it is.
	 */
	mapWorkspacePaths?: boolean;
}

/**
 * A job that is running right now.
 */
interface RunningJob {
	/** The state of the job. */
	record: JobRecord;
	/** The promise of the result. */
	done: Promise<ConsultResult>;
	/** The stop of the worker. */
	abort: AbortController;
	/**
	 * The copy of the workspace of a running job.
	 *
	 * The copy is found while the job runs: a caller that waits for a
	 * job that does not answer has to be able to take the copy away,
	 * because the copy of the workspace of the user may not stay in the
	 * temporary directory of the machine.
	 */
	stagedPath?: string;
}

/**
 * The longest consultation the harness allows.
 *
 * Ten minutes is long enough for a hard question and short enough that a
 * worker cannot hold a session for ever.
 */
export const DEFAULT_MAX_TIMEOUT_MS = 600_000;

/**
 * The default time of a consultation.
 */
export const DEFAULT_TIMEOUT_MS = 300_000;

/**
 * How many workers may run at the same time.
 */
export const DEFAULT_MAX_CONCURRENT = 2;

/**
 * How many workers of one target may run at the same time.
 */
export const DEFAULT_MAX_PER_TARGET = 1;

/**
 * The hop limit of the consultations.
 */
export const CONSULT_HOP_LIMIT = 1;

/**
 * How many results of finished jobs the memory of a session keeps.
 *
 * The memory holds the answer of a job that does not persist it, so a
 * session that comes back to a job it asked for still finds it.
 */
export const RECENT_RESULTS = 64;

/**
 * The identity of one run of a worker.
 *
 * The name of the worker is the same for every run of it, so the
 * operator reads one sender and the rules of the harness that name a
 * worker keep naming it. The identity of the run is unique, so two runs
 * of the worker never write into the same mailbox identity.
 *
 * @param target The target of the worker.
 * @returns The identity of this run of the worker.
 */
export function bridgeIdentityOf(target: string): BridgeIdentity {
	return {
		agentId: target,
		sessionId: `${target}-${randomUUID().slice(0, 8)}`,
		label: target === "claude" ? "Claude Code" : target,
	};
}

/**
 * The runtime of the consultations.
 */
export class AgentCommunicationRuntime {
	private readonly store: JobStore;
	private readonly now: () => number;
	private readonly adapters: Partial<Record<ConsultTarget, ConsultAdapter>>;
	private readonly maxConcurrent: number;
	private readonly maxPerTarget: number;
	private readonly defaultTimeoutMs: number;
	private readonly maxTimeoutMs: number;
	private readonly defaultWaitMs: number;
	private readonly log: (message: string) => void;
	private readonly ids: () => string;
	/** The environment of the workers, before it is filtered. */
	private readonly envSource: Record<string, string | undefined>;
	/** Where the copies of the workspace live. */
	private readonly stagingRoot: string;
	/** How long a stopped worker may take to go. */
	private readonly killGraceMs?: number;
	/** The stage of a workspace. */
	private readonly stage: (root: string, jobId: string) => StagedWorkspace;
	/** The owner of the rows of the jobs. */
	private readonly onJobStart?: (job: ConsultJobEvent) => void;
	private readonly onJobEnd?: (job: ConsultJobEvent) => void;
	/** The jobs that are running right now. */
	private readonly running = new Map<string, RunningJob>();
	/**
	 * The results of the jobs that finished in this session.
	 *
	 * A job that does not persist its answer has no answer on the disk,
	 * and the session that asked may still read it: the memory of the
	 * session keeps the result of the jobs that finished, for as long as
	 * the session lives.
	 */
	private readonly recent = new Map<string, ConsultResult>();
	/** The environment of the workers, read once. */
	private env?: Record<string, string>;

	constructor(options: AgentCommunicationRuntimeOptions) {
		this.store = options.store;
		this.now = options.now ?? Date.now;
		this.maxConcurrent = options.maxConcurrent ?? DEFAULT_MAX_CONCURRENT;
		this.maxPerTarget = options.maxPerTarget ?? DEFAULT_MAX_PER_TARGET;
		this.defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
		this.maxTimeoutMs = options.maxTimeoutMs ?? DEFAULT_MAX_TIMEOUT_MS;
		this.defaultWaitMs = options.defaultWaitMs ?? this.defaultTimeoutMs;
		this.log = options.log ?? (() => {});
		this.ids = options.ids ?? (() => randomUUID());
		this.envSource = options.env ?? process.env;
		this.stagingRoot =
			options.stagingRoot ?? join(tmpdir(), "pi-agent-consult");
		this.killGraceMs = options.killGraceMs;
		this.stage =
			options.stage ??
			((root: string, jobId: string) =>
				stageWorkspace(root, { stagingRoot: this.stagingRoot, jobId }));
		this.onJobStart = options.onJobStart;
		this.onJobEnd = options.onJobEnd;
		this.adapters = { ...(options.adapters ?? {}) };
	}

	/**
	 * The adapter of a worker.
	 *
	 * The adapter of a worker that is not known is built here: the caller
	 * names the target, and the target decides the binary.
	 */
	private adapterFor(target: ConsultTarget): ConsultAdapter {
		const known = this.adapters[target];
		if (known) return known;
		const base =
			target === "codex"
				? codexAdapter(this.environment())
				: claudeAdapter(this.environment());
		// The binary of the worker is the one of the machine: the path of
		// the override (`CODEX_BIN`, `CLAUDE_BIN`) wins, and the PATH is
		// walked when there is no override.
		const binary = resolveBinary(target, this.envSource);
		const adapter: ConsultAdapter = binary
			? { ...base, binary }
			: base;
		this.adapters[target] = adapter;
		return adapter;
	}

	/**
	 * The arguments of a consultation.
	 *
	 * The strict arguments ask the worker for nothing, and the tools of
	 * the worker need the sandbox of the operating system. A machine
	 * without that sandbox has no boundary for the worker: the copy of
	 * the workspace keeps the work of the project apart, and it does not
	 * stop a command of the worker that names an absolute path. The
	 * consult is refused on such a machine, unless the human asked for
	 * the mode without a sandbox.
	 *
	 * The probe of the sandbox is waited for: a path of the consult is
	 * never chosen because nobody answered yet.
	 */
	private async argvFor(
		adapter: ConsultAdapter,
		request: ConsultRequest,
		cwd: string,
	): Promise<{
		argv: readonly string[];
		note?: string;
		blocked?: string;
		/** The worker could not be started at all. */
		spawnError?: string;
	}> {
		// The reverse bridge lets the worker address a live Pi session. The
		// human asks for it by name, and the workspace of the user is
		// given to the bridge: the worker works in a copy, and the copy is
		// not the workspace of the user.
		const bridge =
			!request.disableBridge && bridgeRequested(this.envSource)
				? bridgeConfig(request.workspace, {
					env: this.envSource,
					identity: bridgeIdentityOf(adapter.target),
				})
				: undefined;
		// The services of the machine are switched off before the worker
		// runs: a worker that may call a server of the user may read the
		// machine of the user, and a review sends it a diff of the
		// project.
		const { prepared, blocked, spawnError } = await this.prepareArgv(
			adapter,
			cwd,
			bridge,
		);
		if (blocked) return { argv: adapter.argv, blocked };
		// The worker could not be started at all: the machine has no
		// boundary to ask about, and no question of approval is open.
		// The worker never ran, so the job fails and says why.
		if (spawnError) return { argv: adapter.argv, spawnError };
		const strictArgv =
			prepared?.argv ??
			(bridge && adapter.bridgeArgv ? adapter.bridgeArgv(bridge) : adapter.argv);
		if (request.mode === "write") {
			return this.writeArgvFor(adapter, strictArgv, prepared?.writeArgv);
		}
		const fallbackArgv = prepared?.fallbackArgv ?? adapter.fallbackArgv;
		if (!fallbackArgv) return { argv: strictArgv };
		// The probe measures the machine with the CLI of the vendor, the
		// one the machine itself has. A stand-in of a test is not asked:
		// the question is about the machine, not about a program that
		// pretends to be the worker.
		const vendorBinary = resolveBinary(adapter.target, this.envSource);
		const sandbox = vendorBinary
			? await sandboxAvailableAsync(vendorBinary, this.envSource)
			: false;
		if (sandbox) return { argv: strictArgv };
		// The machine has no sandbox for the worker. The contained
		// arguments keep the restrictions of the strict ones, so the
		// worker of a consult may not write, but the machine does not
		// hold the worker either: it reads and runs as the user does.
		// The human has to ask for that mode.
		if (!unsandboxedAuthorized(this.envSource)) {
			return {
				argv: strictArgv,
				blocked:
					"the sandbox of the machine cannot start, so the worker would run with the rights of the user; the mode without a sandbox has to be asked for",
			};
		}
		return {
			argv: fallbackArgv,
			note: "the sandbox of the machine cannot start; the worker may not ask for an approval and may not write, but it reads the machine as the user does",
		};
	}

	/**
	 * The arguments of the write lane.
	 *
	 * The write lane is a write that the human asked for: the worker
	 * writes into the copy, and the harness applies the files that the
	 * human named.
	 */
	/**
	 * The arguments of the adapter, with the services of the machine
	 * switched off.
	 *
	 * The adapter asks the CLI of the vendor in the copy of the
	 * workspace, which is where the worker runs, so that the names are
	 * the names of the services that the worker would hold.
	 *
	 * A worker whose services cannot be switched off may not run: the
	 * job is refused instead of being started next to the services of
	 * the machine.
	 */
	private async prepareArgv(
		adapter: ConsultAdapter,
		cwd: string,
		bridge?: BridgeConfig,
	): Promise<{
		prepared?: {
			argv: readonly string[];
			fallbackArgv?: readonly string[];
			writeArgv?: readonly string[];
		};
		blocked?: string;
		/** The worker could not be started at all. */
		spawnError?: string;
	}> {
		if (!adapter.argvFor) return {};
		try {
			const prepared = await adapter.argvFor({
				binary: adapter.binary,
				cwd,
				bridge,
			});
			return { prepared };
		} catch (error) {
			// The worker could not be started: the binary is on the
			// machine, but the process was never created. This is not a
			// question of approval and not a failure of the services of the
			// machine, so the words of the machine are kept.
			if (error instanceof WorkerSpawnError) {
				return { spawnError: error.spawnError };
			}
			return {
				blocked: `the services of the machine could not be switched off for the worker ${adapter.target}, so the worker was not started: ${error instanceof Error ? error.message : String(error)}`,
			};
		}
	}

	private async writeArgvFor(
		adapter: ConsultAdapter,
		strictArgv: readonly string[],
		preparedWriteArgv?: readonly string[],
	): Promise<{ argv: readonly string[]; note?: string; blocked?: string }> {
		const writeArgv = preparedWriteArgv ?? adapter.writeArgv;
		if (!writeArgv) {
			return {
				argv: strictArgv,
				blocked: `the worker ${adapter.target} may not write into the copy of the workspace`,
			};
		}
		// The worker of a write has write rights, so the machine has to
		// hold it: without the sandbox of the operating system the worker
		// runs with the rights of the user, and the copy of the workspace
		// is no boundary for it. The read path asks the same question and
		// holds the same gate.
		const vendorBinary = resolveBinary(adapter.target, this.envSource);
		const sandbox = vendorBinary
			? await sandboxAvailableAsync(vendorBinary, this.envSource)
			: false;
		if (!sandbox && !unsandboxedAuthorized(this.envSource)) {
			return {
				argv: strictArgv,
				blocked:
					"the sandbox of the machine cannot start, so the worker of the write would run with the rights of the user and may write outside of the copy of the workspace; the mode without a sandbox has to be asked for",
			};
		}
		return {
			argv: writeArgv,
			note: sandbox
				? "the worker writes into the copy of the workspace; the harness applies the files that the human named"
				: "the worker writes into the copy of the workspace; the harness applies the files that the human named; the sandbox of the machine cannot start, so the worker runs with the rights of the user",
		};
	}

	/**
	 * The environment of the workers.
	 *
	 * The environment is filtered: the worker is the user's own CLI and it
	 * needs its own session, and it does not need the credentials of the
	 * harness.
	 */
	private environment(): Record<string, string> {
		if (!this.env) this.env = filteredEnv(this.envSource);
		return this.env;
	}

	/**
	 * Start a consultation.
	 *
	 * The job is started and the id is returned at once: a long question
	 * does not have to hold the caller, and the answer is waited for with
	 * `wait()`.
	 */
	start(input: ConsultInput): ConsultResult {
		const target = input.target;
		if (!isConsultTarget(target)) {
			return this.refuse(input, "failed", `unknown target "${String(target)}"`);
		}
		const prompt = (input.prompt ?? "").trim();
		if (prompt.length === 0) {
			return this.refuse(input, "failed", "the question is empty");
		}
		const workspace = (input.workspace ?? "").trim();
		if (!workspace.startsWith("/")) {
			return this.refuse(
				input,
				"failed",
				"the workspace must be an absolute path",
			);
		}
		const hop = input.hop ?? 0;
		if (hop >= CONSULT_HOP_LIMIT) {
			return this.refuse(
				input,
				"failed",
				"a worker may not consult another worker",
			);
		}
		// The worker has to be on the machine before a question is asked:
		// a missing binary is a fact of the machine, and it is named
		// before the job exists.
		if (!resolveBinary(target, this.envSource)) {
			return this.refuse(
				input,
				"failed",
				`${target} is not installed: no runnable ${target} binary was found on the PATH, and ${target.toUpperCase()}_BIN does not point at one`,
			);
		}
		const runningOfTarget = [...this.running.values()].filter(
			(job) => job.record.target === target,
		).length;
		if (runningOfTarget >= this.maxPerTarget) {
			return this.refuse(input, "failed", `a ${target} worker is already running`);
		}
		if (this.running.size >= this.maxConcurrent) {
			return this.refuse(input, "failed", "every worker slot is taken");
		}
		const timeoutMs = Math.min(
			Math.max(1, input.timeoutMs ?? this.defaultTimeoutMs),
			this.maxTimeoutMs,
		);
		const jobId = this.ids();
		const correlationId = this.ids();
		const request: ConsultRequest = {
			jobId,
			correlationId,
			target,
			prompt,
			workspace,
			timeoutMs,
			startedAt: this.now(),
			sender: input.sender,
			keepStaging: input.keepStaging,
			mode: input.mode ?? "read",
			persistAnswer: input.persistAnswer,
			disableBridge: input.disableBridge,
			mapWorkspacePaths: input.mapWorkspacePaths,
		};
		const abort = new AbortController();
		const record: JobRecord = {
			jobId,
			correlationId,
			target,
			workspace,
			status: "running",
			startedAt: request.startedAt,
			sender: input.sender,
			timeoutMs,
		};
		const job: RunningJob = {
			record,
			done: Promise.resolve({
				jobId,
				correlationId,
				target,
				workspace,
				status: "running",
				answer: "",
				durationMs: 0,
			}),
			abort,
		};
		this.running.set(jobId, job);
		this.store.write(record);
		this.onJobStart?.({
			jobId,
			target,
			status: "running",
			sessionId: input.sender.sessionId,
		});
		job.done = this.run(request, job);
		return {
			jobId,
			correlationId,
			target,
			workspace,
			status: "running",
			answer: "",
			durationMs: 0,
		};
	}

	/**
	 * Run the worker of a job.
	 */
	private async run(
		request: ConsultRequest,
		job: RunningJob,
	): Promise<ConsultResult> {
		try {
			return await this.runWorker(request, job);
		} catch (error) {
			// The promise of a job never rejects: a job that fails is a
			// job that is over, and the caller reads its state.
			const diagnostic = `the worker failed: ${
				error instanceof Error ? error.message : String(error)
			}`;
			this.store.write({
				jobId: request.jobId,
				correlationId: request.correlationId,
				target: request.target,
				workspace: request.workspace,
				status: "failed",
				diagnostic,
				startedAt: request.startedAt,
				finishedAt: this.now(),
				sender: request.sender,
				timeoutMs: request.timeoutMs,
			});
			this.running.delete(request.jobId);
			this.onJobEnd?.({
				jobId: request.jobId,
				target: request.target,
				status: "failed",
				sessionId: request.sender.sessionId,
			});
			return {
				jobId: request.jobId,
				correlationId: request.correlationId,
				target: request.target,
				workspace: request.workspace,
				status: "failed",
				answer: "",
				diagnostic,
				// The copy of the workspace may still be there: the
				// caller that owns it has to find it.
				stagedPath: job.stagedPath,
				durationMs: 0,
			};
		}
	}

	/**
	 * Run the worker of a job and read its answer.
	 */
	private async runWorker(
		request: ConsultRequest,
		job: RunningJob,
	): Promise<ConsultResult> {
		const adapter = this.adapterFor(request.target);
		// The worker works in a copy of the workspace: the flags of a CLI
		// are the promise of a CLI, and a measured leak showed that the
		// promise does not hold on every machine. The copy is thrown away
		// when the job ends, so a consultation cannot change the workspace
		// of the user.
		const staged = this.stage(request.workspace, request.jobId);
		if (!staged.copied) {
			// The copy of the workspace could not be made. The worker
			// would then work in the workspace of the user, and a worker
			// may not change it. The job is refused instead: a
			// consultation that cannot keep its promise is not run.
			staged.dispose();
			return this.finish(request, {
				jobId: request.jobId,
				correlationId: request.correlationId,
				target: request.target,
				workspace: request.workspace,
				status: "failed",
				answer: "",
				diagnostic:
					"the workspace could not be copied, so the worker was not started",
				durationMs: this.now() - request.startedAt,
				changedFiles: [],
				// The worker never ran: the job was refused.
				refused: true,
			});
		}
		// The copy of a running job is found by the caller that waits for
		// it: the copy has to go when the job ends, whoever ends it.
		job.stagedPath = staged.path;
		// The picture of the workspace is taken before the worker starts:
		// a consultation may look, and it may not change.
		const before = snapshotWorkspace(request.workspace);
		// The picture of the copy is taken as well: the write lane needs to
		// know what the worker wrote into the copy.
		const stagedBefore = snapshotWorkspace(staged.path);
		let run: Awaited<ReturnType<typeof runCli>>;
		let read: ReturnType<ConsultAdapter["read"]>;
		let note: string | undefined;
		try {
			// The arguments are read inside the block that throws the copy
			// away: a probe that fails must not leave a copy of the
			// project of the user in the temporary directory.
			const argv = await this.argvFor(adapter, request, staged.path);
			note = argv.note;
			if (argv.spawnError) {
				// The worker could not be started at all: the binary is on
				// the machine, but the process was never created. This is
				// not a question of approval: the worker failed to start,
				// and the job says so with the words of the machine.
				return this.finish(request, {
					jobId: request.jobId,
					correlationId: request.correlationId,
					target: request.target,
					workspace: request.workspace,
					status: "failed",
					answer: "",
					diagnostic: `${adapter.target} could not be started: ${argv.spawnError}`,
					durationMs: this.now() - request.startedAt,
					changedFiles: [],
				});
			}
			if (argv.blocked) {
				// The worker was never started: the machine has no boundary
				// for it and the human did not ask for that mode.
				return this.finish(request, {
					jobId: request.jobId,
					correlationId: request.correlationId,
					target: request.target,
					workspace: request.workspace,
					status: "blocked-approval",
					answer: "",
					diagnostic: argv.blocked,
					durationMs: this.now() - request.startedAt,
					changedFiles: [],
					// The worker never ran: the job was refused.
					refused: true,
				});
			}
			run = await runCli({
				binary: adapter.binary,
				argv: argv.argv,
				cwd: staged.path,
				stdin:
					request.mapWorkspacePaths === false
						? request.prompt
						: staged.mapPrompt(request.prompt),
				timeoutMs: request.timeoutMs,
				signal: job.abort.signal,
				env: adapter.env,
				now: this.now,
				killGraceMs: this.killGraceMs,
			});
			read = adapter.read(run);
		} finally {
			// The write lane needs the copy of the workspace: the worker
			// wrote into it, and the harness applies the named files of it.
			if (!request.keepStaging) staged.dispose();
		}
		const changedFiles = changesSince(request.workspace, before);
		// The changes of the copy are only measured while the copy is
		// there: a consult throws the copy away, and a copy that is gone
		// would report every file of it as removed.
		const stagedChanges = request.keepStaging
			? changesSince(staged.path, stagedBefore)
			: [];
		const changedNote =
			changedFiles.length > 0
				? `the worker changed ${changedFiles.length} file(s) of the workspace: ${changedFiles.slice(0, 5).join(", ")}`
				: undefined;
		const diagnostic = [read.diagnostic, note, changedNote]
			.filter((part): part is string => typeof part === "string" && part.length > 0)
			.join("; ");
		const result: ConsultResult = {
			jobId: request.jobId,
			correlationId: request.correlationId,
			target: request.target,
			workspace: request.workspace,
			status: read.status,
			answer: staged.mapAnswer(read.answer),
			model: read.model,
			diagnostic,
			exitCode: run.exitCode,
			// The runner knows when it cut the output of the worker off:
			// an answer that was cut off is not the answer of the worker.
			truncated: run.truncated,
			durationMs: run.durationMs,
			changedFiles,
			stagedPath: request.keepStaging ? staged.path : undefined,
			stagedChanges,
		};
		return this.finish(request, result);
	}

	/**
	 * The end of a job.
	 *
	 * The state that goes to the disk names the job and its answer. The
	 * question of the user is not written: a job that is recovered needs
	 * to know what it is, and the question is the content of the user.
	 */
	private finish(
		request: ConsultRequest,
		result: ConsultResult,
	): ConsultResult {
		this.store.write({
			jobId: request.jobId,
			correlationId: request.correlationId,
			target: request.target,
			workspace: request.workspace,
			status: result.status,
			// The answer of a job that does not keep it is not written to the
			// disk: a review keeps its validated review and not the raw text
			// of another model.
			answer: request.persistAnswer === false ? "" : result.answer,
			diagnostic: result.diagnostic,
			exitCode: result.exitCode,
			truncated: result.truncated,
			refused: result.refused,
			durationMs: result.durationMs,
			changedFiles: result.changedFiles,
			startedAt: request.startedAt,
			finishedAt: this.now(),
			sender: request.sender,
			timeoutMs: request.timeoutMs,
		});
		this.running.delete(request.jobId);
		this.remember(result);
		this.onJobEnd?.({
			jobId: request.jobId,
			target: request.target,
			status: result.status,
			sessionId: request.sender.sessionId,
		});
		this.log(
			`[agent] ${request.target} ${result.status} in ${result.durationMs}ms (${request.jobId})`,
		);
		return result;
	}

	/**
	 * Keep the result of a job in the memory of the session.
	 *
	 * The memory is bounded: the oldest results go when the session has
	 * more of them than it needs.
	 */
	private remember(result: ConsultResult): void {
		this.recent.delete(result.jobId);
		this.recent.set(result.jobId, result);
		while (this.recent.size > RECENT_RESULTS) {
			const oldest = this.recent.keys().next();
			if (oldest.done) break;
			this.recent.delete(oldest.value);
		}
	}

	/**
	 * The result of a job.
	 */
	status(jobId: string): ConsultResult | undefined {
		const running = this.running.get(jobId);
		if (running) {
			return {
				jobId: running.record.jobId,
				correlationId: running.record.correlationId,
				target: running.record.target,
				workspace: running.record.workspace,
				status: "running",
				answer: "",
				durationMs: 0,
			};
		}
		// The result of a job that finished in this session is in the
		// memory: it holds the answer of a job that does not persist it.
		const recent = this.recent.get(jobId);
		if (recent) return recent;
		const record = this.store.read(jobId);
		if (!record) return undefined;
		return {
			jobId: record.jobId,
			correlationId: record.correlationId,
			target: record.target,
			workspace: record.workspace,
			status: record.status,
			answer: record.answer ?? "",
			diagnostic: record.diagnostic,
			exitCode: record.exitCode,
			truncated: record.truncated,
			refused: record.refused,
			durationMs: record.durationMs ?? 0,
			changedFiles: record.changedFiles,
		};
	}

	/**
	 * Stop a job.
	 *
	 * The job keeps its worker until the worker is gone: the answer of a
	 * stopped worker never arrives.
	 */
	async cancel(jobId: string): Promise<boolean> {
		const job = this.running.get(jobId);
		if (!job) return false;
		job.abort.abort();
		await job.done.catch(() => undefined);
		return true;
	}

	/**
	 * The copy of the workspace of a job that still runs.
	 *
	 * The copy of a job that ended is on its result. A job that is still
	 * running has no result yet, so the path is read here.
	 */
	stagedPath(jobId: string): string | undefined {
		return this.running.get(jobId)?.stagedPath;
	}

	/**
	 * Wait for the answer of a job.
	 *
	 * The wait is bounded: a job that does not answer in time leaves the
	 * caller with the id of the job and the state it is in.
	 */
	async wait(
		jobId: string,
		waitMs?: number,
	): Promise<ConsultResult | undefined> {
		const job = this.running.get(jobId);
		if (!job) return this.status(jobId);
		const bound = waitMs ?? this.defaultWaitMs;
		const timeout = new Promise<undefined>((resolve) => {
			const timer = setTimeout(() => resolve(undefined), bound);
			timer.unref?.();
		});
		const result = await Promise.race([job.done, timeout]).catch(() => undefined);
		return result ?? this.status(jobId);
	}

	/**
	 * Stop every job of the session.
	 *
	 * A session that stops leaves no worker behind: a worker that runs on
	 * answers a question nobody asks any more.
	 */
	async stop(): Promise<void> {
		for (const jobId of [...this.running.keys()]) {
			await this.cancel(jobId);
		}
	}

	/**
	 * A refusal: a job that never ran.
	 */
	private refuse(
		input: ConsultInput,
		status: ConsultStatus,
		diagnostic: string,
	): ConsultResult {
		return {
			jobId: this.ids(),
			correlationId: this.ids(),
			target: isConsultTarget(input.target) ? input.target : "codex",
			workspace: input.workspace ?? "",
			status,
			answer: "",
			diagnostic,
			durationMs: 0,
			// The worker never ran: the caller says so.
			refused: true,
		};
	}
}
