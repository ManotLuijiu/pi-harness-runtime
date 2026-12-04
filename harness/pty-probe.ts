/**
 * A bounded probe that runs a command and always returns.
 *
 * The probe answers a question about the machine, and the question is
 * answered in bounded time. The rules of the probe:
 *
 * - The deadline is absolute. It is measured on the monotonic clock, and
 *   the output of the command never extends it: a program that repaints
 *   forever still ends at the deadline. A wait per read is not a deadline.
 * - The idle timeout is a second, smaller budget. It ends a command that
 *   stopped producing output, and it never becomes the larger budget.
 * - The captured output is bounded by bytes. The bytes that the bound cut
 *   are counted and reported, so the truncation is never silent.
 * - The exit of the child is checked without blocking, so the probe never
 *   waits for a child that already died.
 * - The cleanup owns the child. It terminates and reaps only the process
 *   group that the probe itself created, and it never uses a name of a
 *   process, a broad pattern, or a negative pid that it did not create.
 * - The termination is a signal to the owned child, never a keystroke.
 *   The quit of an application belongs to the application, and the flow
 *   control of a terminal may swallow a keystroke, so a keystroke is
 *   never the way a probe ends.
 *
 * The probe reports what it proved: the outcome, the exit state, the
 * captured bytes, the truncation, the elapsed time and whether the child
 * was terminated by the probe. A report never claims a termination that
 * the probe cannot prove.
 */

import { spawn as nodeSpawn } from "node:child_process";
import { existsSync } from "node:fs";
import type { ToolBudget } from "./tool-budget.ts";

/**
 * The outcome of a probe.
 */
export type PtyProbeOutcome =
	| "exited"
	| "timeout"
	| "idle-timeout"
	| "spawn-failed";

/**
 * The source that the probe owns: the child and the way to end it.
 */
export interface ProbeSource {
	/** The pid of the owned child. */
	pid: number | undefined;
	/** The output of the child. */
	onOutput(handler: (chunk: Buffer) => void): void;
	/** The end of the child. */
	onExit(handler: (code: number | null, signal: string | null) => void): void;
	/**
	 * Terminate the owned process group with a signal.
	 *
	 * The implementation signals only the group that the probe created.
	 */
	terminate(signal: NodeJS.Signals): void;
}

/**
 * The result of a probe.
 */
export interface PtyProbeResult {
	/** What ended the probe. */
	outcome: PtyProbeOutcome;
	/** The exit code of the child, when it exited on its own. */
	exitCode: number | null;
	/** The signal that ended the child, when a signal ended it. */
	signal: string | null;
	/** The captured output, bounded by the byte budget. */
	output: string;
	/** The number of bytes that were captured. */
	outputBytes: number;
	/** The number of bytes that the byte budget cut. */
	droppedBytes: number;
	/** True when the byte budget cut the output. */
	truncated: boolean;
	/** The elapsed time of the probe, in milliseconds. */
	elapsedMs: number;
	/** True when the deadline of the probe was reached. */
	timedOut: boolean;
	/** True when the probe terminated the child itself. */
	terminated: boolean;
	/** True when the child was reaped. */
	reaped: boolean;
	/** The reason of the outcome, in plain words. */
	reason: string;
	/** The pid of the owned child, for the evidence. */
	pid: number | undefined;
}

/**
 * The options of a probe.
 */
export interface PtyProbeOptions {
	/** The command to run. */
	command: string;
	/** The arguments of the command. */
	args?: string[];
	/** The working directory of the command. */
	cwd?: string;
	/** The environment of the command. */
	env?: Record<string, string>;
	/**
	 * The budget of the probe.
	 *
	 * It carries the absolute deadline, the idle timeout and the byte
	 * budget, so the probe cannot be used without a bound.
	 */
	budget: ToolBudget;
	/**
	 * The graceful window before the escalation, in milliseconds.
	 *
	 * The child gets this time to end by itself after the first signal.
	 */
	graceMs?: number;
	/**
	 * Run the command under a pseudo terminal.
	 *
	 * A program that draws a user interface needs a terminal, and the
	 * default is to give it one when the machine has the tool for it.
	 */
	pty?: boolean;
	/** The monotonic clock, in milliseconds. */
	now?: () => number;
	/** The wait between two observations. */
	wait?: (ms: number) => Promise<void>;
	/** The seam that opens the owned child. */
	open?: (options: PtyProbeOptions) => ProbeSource;
}

/**
 * The default graceful window, in milliseconds.
 */
export const DEFAULT_GRACE_MS = 2_000;

/**
 * The longest wait between two observations, in milliseconds.
 */
const MAX_WAIT_MS = 100;

/**
 * The monotonic clock of the machine.
 */
function monotonicNow(): number {
	// The monotonic clock does not move with the wall clock, so a change
	// of the system time cannot extend or shorten the deadline.
	return Number(process.hrtime.bigint() / 1_000_000n);
}

/**
 * The default wait between two observations.
 */
function defaultWait(ms: number): Promise<void> {
	return new Promise((resolve) => {
		const handle = setTimeout(resolve, Math.max(0, Math.min(ms, MAX_WAIT_MS)));
		// The wait of the probe must not keep the process of the harness
		// alive on its own.
		if (typeof handle.unref === "function") handle.unref();
	});
}

/**
 * Whether the machine has the tool that allocates a pseudo terminal.
 */
function hasScript(): boolean {
	return existsSync("/usr/bin/script") || existsSync("/bin/script");
}

/**
 * The child that the probe owns.
 */
class ChildSource implements ProbeSource {
	readonly pid: number | undefined;
	private readonly child: ReturnType<typeof nodeSpawn>;
	private readonly outputHandlers: ((chunk: Buffer) => void)[] = [];
	private readonly exitHandlers: ((code: number | null, signal: string | null) => void)[] = [];
	private exited = false;

	constructor(child: ReturnType<typeof nodeSpawn>) {
		this.child = child;
		this.pid = child.pid;
		child.stdout?.on("data", (chunk: Buffer) => {
			for (const handler of this.outputHandlers) handler(chunk);
		});
		child.stderr?.on("data", (chunk: Buffer) => {
			for (const handler of this.outputHandlers) handler(chunk);
		});
		child.on("exit", (code, signal) => {
			this.exited = true;
			for (const handler of this.exitHandlers) handler(code, signal);
		});
		child.on("error", () => {
			if (this.exited) return;
			this.exited = true;
			for (const handler of this.exitHandlers) handler(null, null);
		});
	}

	onOutput(handler: (chunk: Buffer) => void): void {
		this.outputHandlers.push(handler);
	}

	onExit(handler: (code: number | null, signal: string | null) => void): void {
		this.exitHandlers.push(handler);
	}

	/**
	 * The owned process group of the child.
	 *
	 * The child is spawned detached, so it leads its own process group and
	 * the group is the group of the pid that the probe created. The
	 * ownership is checked before every signal: a group that the probe
	 * did not create is never signalled.
	 */
	terminate(signal: NodeJS.Signals): void {
		const pid = this.child.pid;
		if (!pid || pid <= 1) return;
		try {
			process.kill(-pid, signal);
		} catch {
			// The group is gone already, or the child never had one. The
			// child itself is the fallback, and it is the child of the
			// probe.
			try {
				this.child.kill(signal);
			} catch {
				// The child is gone.
			}
		}
	}
}

/**
 * The default seam that opens the owned child.
 */
function defaultOpen(options: PtyProbeOptions): ProbeSource {
	const usePty = options.pty !== false && hasScript();
	// The command of the probe is a command line, so it runs in a shell.
	// With a pseudo terminal the shell is the tool that allocates it.
	const command = usePty ? "script" : "/bin/sh";
	const args = usePty
		? ["-qefc", options.command, "/dev/null"]
		: ["-c", options.command];
	const child = nodeSpawn(command, args, {
		cwd: options.cwd,
		env: options.env ? { ...process.env, ...options.env } : process.env,
		// The child leads its own process group, so the cleanup of the
		// probe can end the child and everything it started, and nothing
		// else.
		detached: true,
		stdio: ["ignore", "pipe", "pipe"],
	});
	return new ChildSource(child);
}

/**
 * Run a bounded probe.
 *
 * The probe always returns: a command that hangs, a command that floods
 * the output and a command that cannot be started all end in a result
 * that says what happened.
 */
export async function runPtyProbe(
	options: PtyProbeOptions,
): Promise<PtyProbeResult> {
	const clock = options.now ?? monotonicNow;
	const wait = options.wait ?? defaultWait;
	const graceMs = options.graceMs ?? DEFAULT_GRACE_MS;
	const startedAt = clock();
	const deadline = startedAt + options.budget.deadlineMs;
	const maxOutputBytes = options.budget.maxOutputBytes;
	const idleTimeoutMs = options.budget.idleTimeoutMs;

	let source: ProbeSource;
	try {
		source = (options.open ?? defaultOpen)(options);
	} catch (error) {
		return {
			outcome: "spawn-failed",
			exitCode: null,
			signal: null,
			output: "",
			outputBytes: 0,
			droppedBytes: 0,
			truncated: false,
			elapsedMs: Math.max(0, clock() - startedAt),
			timedOut: false,
			terminated: false,
			reaped: false,
			reason: `the command could not be started: ${error instanceof Error ? error.message : String(error)}`,
			pid: undefined,
		};
	}

	const chunks: Buffer[] = [];
	let capturedBytes = 0;
	let droppedBytes = 0;
	let truncated = false;
	let lastOutputAt = clock();
	let exitCode: number | null = null;
	let exitSignal: string | null = null;
	let exited = false;
	let wake: (() => void) | undefined;

	source.onOutput((chunk) => {
		lastOutputAt = clock();
		const room = maxOutputBytes - capturedBytes;
		if (room <= 0) {
			droppedBytes += chunk.length;
			truncated = true;
			return;
		}
		if (chunk.length <= room) {
			capturedBytes += chunk.length;
			chunks.push(chunk);
			return;
		}
		capturedBytes += room;
		chunks.push(chunk.subarray(0, room));
		droppedBytes += chunk.length - room;
		truncated = true;
	});
	source.onExit((code, signal) => {
		exited = true;
		exitCode = code;
		exitSignal = signal;
		wake?.();
	});

	const waitFor = (ms: number): Promise<void> => {
		let resolveWake: (() => void) | undefined;
		const woken = new Promise<void>((resolve) => {
			resolveWake = resolve;
		});
		wake = () => resolveWake?.();
		return Promise.race([wait(ms), woken]);
	};

	let outcome: PtyProbeOutcome = "exited";
	let timedOut = false;
	let terminated = false;
	try {
		while (true) {
			const now = clock();
			if (exited) {
				outcome = "exited";
				break;
			}
			if (now >= deadline) {
				outcome = "timeout";
				timedOut = true;
				break;
			}
			const idleRemaining =
				idleTimeoutMs === undefined
					? Number.POSITIVE_INFINITY
					: lastOutputAt + idleTimeoutMs - now;
			if (idleRemaining <= 0) {
				outcome = "idle-timeout";
				break;
			}
			const untilDeadline = deadline - now;
			const next = Math.min(untilDeadline, idleRemaining);
			await waitFor(Math.max(0, Math.min(next, MAX_WAIT_MS)));
		}
	} finally {
		// The cleanup owns the child: it ends the process group that the
		// probe created, and it reaps it. The child of an unrelated
		// process is never touched.
		if (!exited) {
			terminated = true;
			source.terminate("SIGTERM");
			const gracefulUntil = clock() + graceMs;
			while (!exited && clock() < gracefulUntil) {
				await waitFor(Math.min(50, gracefulUntil - clock()));
			}
			if (!exited) {
				source.terminate("SIGKILL");
				const hardUntil = clock() + graceMs;
				while (!exited && clock() < hardUntil) {
					await waitFor(Math.min(50, hardUntil - clock()));
				}
			}
		}
	}

	return {
		outcome,
		exitCode,
		signal: exitSignal,
		output: Buffer.concat(chunks).toString("utf8"),
		outputBytes: capturedBytes,
		droppedBytes,
		truncated,
		elapsedMs: Math.max(0, clock() - startedAt),
		timedOut,
		terminated,
		reaped: exited,
		reason: reasonFor(outcome, truncated, droppedBytes),
		pid: source.pid,
	};
}

/**
 * The reason of an outcome, in plain words.
 */
function reasonFor(
	outcome: PtyProbeOutcome,
	truncated: boolean,
	droppedBytes: number,
): string {
	if (outcome === "timeout") {
		return "the deadline of the probe was reached and the command was ended by the probe";
	}
	if (outcome === "idle-timeout") {
		return "the command stopped producing output and the idle timeout ended the probe";
	}
	if (outcome === "spawn-failed") {
		return "the command could not be started";
	}
	if (truncated) {
		return `the command ended and the byte budget cut ${droppedBytes} bytes of its output`;
	}
	return "the command ended on its own";
}
