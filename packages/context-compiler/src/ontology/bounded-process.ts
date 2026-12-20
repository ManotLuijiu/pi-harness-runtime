/**
 * Ontology Pilot - Bounded process
 *
 * A command that must always return. The deadline is absolute and monotonic,
 * the captured output is bounded, and the cleanup ends only the process group
 * the probe created and reaps it.
 */

import { spawn } from "node:child_process";

/** Bounds of a bounded run. */
export interface BoundedOptions {
	/** Absolute deadline of the run, measured on the monotonic clock. */
	deadlineMs: number;
	/** Hard cap of the captured stdout. */
	maxOutputBytes: number;
	/** Milliseconds between SIGTERM and SIGKILL. */
	graceMs?: number;
	/** Working directory of the child. */
	cwd?: string;
	/** The environment of the child. Nothing is inherited implicitly. */
	env?: Record<string, string>;
}

/** The result of a bounded run. */
export interface BoundedResult {
	exitCode: number | null;
	signal: string | null;
	stdout: string;
	stderr: string;
	/** Bytes that were produced beyond the cap. */
	droppedBytes: number;
	timedOut: boolean;
	truncated: boolean;
	durationMs: number;
}

const DEFAULT_GRACE_MS = 500;

/** Monotonic clock in milliseconds. */
function monotonicNow(): number {
	return Number(process.hrtime.bigint() / 1_000_000n);
}

/**
 * Run a command under an absolute deadline.
 *
 * The child leads its own process group, so the cleanup can end the whole
 * group without touching a process of an unrelated parent. The child is
 * always reaped, and the run always returns.
 */
export function runBounded(
	command: string,
	args: string[],
	options: BoundedOptions,
): Promise<BoundedResult> {
	const startedAt = monotonicNow();
	const deadline = startedAt + options.deadlineMs;
	const maxOutputBytes = options.maxOutputBytes;
	const graceMs = options.graceMs ?? DEFAULT_GRACE_MS;

	return new Promise<BoundedResult>((resolvePromise) => {
		let child;
		try {
			child = spawn(command, args, {
				cwd: options.cwd,
				env: options.env,
				detached: true,
				stdio: ["ignore", "pipe", "pipe"],
			});
		} catch (error) {
			resolvePromise({
				exitCode: null,
				signal: null,
				stdout: "",
				stderr: "",
				droppedBytes: 0,
				timedOut: false,
				truncated: false,
				durationMs: monotonicNow() - startedAt,
			});
			return;
		}

			const stdoutChunks: Buffer[] = [];
			const stderrChunks: Buffer[] = [];
			let droppedBytes = 0;
			let truncated = false;
			let timedOut = false;
			let settled = false;
			let timer: NodeJS.Timeout | undefined;

			/**
			 * Collect the output of a stream.
			 *
			 * The stdout and the stderr are collected apart: a line of the
			 * stderr must never end up in the graph of the CLI.
			 */
			const collect = (
				chunk: Buffer,
				chunks: Buffer[],
				counter: { value: number },
			) => {
				const room = maxOutputBytes - counter.value;
				if (room <= 0) {
					droppedBytes += chunk.length;
					truncated = true;
					return;
				}
				if (chunk.length <= room) {
					counter.value += chunk.length;
					chunks.push(chunk);
					return;
				}
				counter.value += room;
				chunks.push(chunk.subarray(0, room));
				droppedBytes += chunk.length - room;
				truncated = true;
			};

			const stdoutCounter = { value: 0 };
			const stderrCounter = { value: 0 };
			child.stdout?.on("data", (chunk: Buffer) =>
				collect(chunk, stdoutChunks, stdoutCounter),
			);
			child.stderr?.on("data", (chunk: Buffer) =>
				collect(chunk, stderrChunks, stderrCounter),
			);

		const endGroup = (signal: NodeJS.Signals) => {
			if (child.pid === undefined) return;
			try {
				// Negative pid: the process group the child leads.
				process.kill(-child.pid, signal);
			} catch {
				// The group is already gone.
			}
		};

		const finish = (exitCode: number | null, signal: NodeJS.Signals | null) => {
			if (settled) return;
			settled = true;
			if (timer) clearTimeout(timer);
			if (escalate) clearInterval(escalate);
			if (backstop) clearTimeout(backstop);
			resolvePromise({
				exitCode,
				signal,
				stdout: Buffer.concat(stdoutChunks).toString("utf8"),
				stderr: Buffer.concat(stderrChunks).toString("utf8"),
				droppedBytes,
				timedOut,
				truncated,
				durationMs: monotonicNow() - startedAt,
			});
		};

		child.on("error", () => {
			finish(null, null);
		});
		// The exit of the child ends a timed-out run: the streams may still
		// be open, but the process is gone.
		child.on("exit", (code, signal) => {
			if (timedOut) finish(code, signal);
		});
		// The close of the streams ends a run that finished on its own: the
		// output is complete.
		child.on("close", (code, signal) => {
			finish(code, signal);
		});

			let escalate: NodeJS.Timeout | undefined;
			let backstop: NodeJS.Timeout | undefined;

			/**
			 * End the child and wait for the reap.
			 *
			 * The run only returns when the child is gone: the group is ended,
			 * the child is waited for, and a child that ignores the signal is
			 * ended harder after the grace. The backstop keeps the promise
			 * from waiting forever.
			 */
			const endAndReap = () => {
				endGroup("SIGTERM");
				const graceUntil = monotonicNow() + graceMs;
				escalate = setInterval(() => {
					if (settled) {
						clearInterval(escalate);
						return;
					}
					if (monotonicNow() >= graceUntil) {
						clearInterval(escalate);
						endGroup("SIGKILL");
						backstop = setTimeout(() => finish(null, "SIGKILL"), 1_000);
					}
				}, 25);
			};

			const remaining = deadline - monotonicNow();
			if (remaining <= 0) {
				timedOut = true;
				endAndReap();
				return;
			}

			timer = setTimeout(() => {
				timedOut = true;
				endAndReap();
			}, remaining);
	});
}
