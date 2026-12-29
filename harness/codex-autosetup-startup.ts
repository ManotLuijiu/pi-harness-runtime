/**
 * The automatic setup of the Codex bridge on the next launch of Pi.
 *
 * The install hook of the package registers the bridge when the package is
 * installed. A machine whose Codex was missing at that moment is covered by
 * the next launch of Pi: this module runs the same check in the background,
 * once per process, and the session never waits for it.
 *
 * The check runs in a child process. The script of the automatic setup calls
 * the Codex CLI, and the CLI is slow enough to freeze the session: the
 * commands run on the main thread of Pi when the script is loaded into it.
 * A child process keeps the main thread free, and the child is bounded by a
 * timeout, so a hanging Codex CLI cannot outlive the check.
 *
 * The module owns the behavior of the fallback, so it can be tested without
 * the extension: the caller injects the runner of the check (or the loader of
 * the module, for a caller that wants the check in its own process) and the
 * sink of the local log. The extension only decides when the check starts.
 *
 * The check never fails the session. The script itself exits with 0 in
 * every case, and a failure of the check is only written to the local log.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";

/** The outcome that the automatic setup reports. */
export interface CodexAutosetupOutcome {
	outcome?: string;
	reason?: string;
	/** A line for the user, when the setup changed a file of the user. */
	message?: string;
}

/** The part of the automatic setup that the fallback uses. */
export interface CodexAutosetupModule {
	autoSetup?: () => Promise<CodexAutosetupOutcome>;
}

export interface CodexAutosetupSchedulerOptions {
	/**
	 * The runner of the check.
	 *
	 * The runner owns the work. The default runs the published script in a
	 * child process, which keeps the main thread of Pi free.
	 */
	run?: () => Promise<CodexAutosetupOutcome>;
	/**
	 * The loader of the automatic setup.
	 *
	 * The caller owns the import of the published script: the script is
	 * JavaScript, and the loader keeps this module independent of the
	 * layout of the package. A test may load something else, and the
	 * fallback behaves the same.
	 *
	 * A caller that injects a loader runs the Codex commands in its own
	 * process, so the main thread waits for them. The runner is the safe
	 * default.
	 */
	load?: () => Promise<unknown>;
	/** The local log of the outcome. The default writes nothing. */
	log?: (message: string) => void;
	/** Shows a line to the user. The default shows nothing. */
	notify?: (message: string) => void;
}

export interface CodexAutosetupScheduler {
	/** Start the check in the background. The caller never waits for it. */
	schedule(): void;
	/** The work of the check, for a caller that wants to wait for it. */
	whenSettled(): Promise<void>;
	/** Whether the check was already started in this process. */
	started(): boolean;
}

export interface CodexAutosetupChildRunnerOptions {
	/** The script of the automatic setup. The default is the published script. */
	scriptPath?: string;
	/** The executable that runs the script. The default is the current runtime. */
	command?: string;
	/** The bound of the child. The default is 15 seconds. */
	timeoutMs?: number;
	/** The environment of the child. The default is the environment of the process. */
	env?: Record<string, string | undefined>;
}

/** The bound of the child that runs the check. */
export const DEFAULT_CHILD_TIMEOUT_MS = 15_000;

/** The most that the output of the child may add up to. */
const CHILD_OUTPUT_LIMIT = 64 * 1024;

/**
 * The script of the automatic setup, next to this module.
 *
 * The path is resolved from the module itself, so it is the script of the
 * installed package in a run of Pi and the script of the checkout in a run
 * of the tests.
 */
function defaultScriptPath(): string {
	return fileURLToPath(new URL("../scripts/codex-autosetup.js", import.meta.url));
}

/**
 * The description of an error, in one line and bounded.
 *
 * The log of the harness is local, but the message of an error can be long
 * and can carry a stack, so only the first line of it is kept.
 */
function describeError(error: unknown): string {
	const message = error instanceof Error ? error.message : String(error);
	const line = message.split("\n")[0]?.trim() ?? "";
	return line.length > 200 ? `${line.slice(0, 200)}...` : line;
}

/**
 * The outcome that the child printed.
 *
 * The script prints one line of JSON. The output of the child is never
 * trusted beyond that line, and a line that is not the expected JSON is a
 * failure of the check rather than a crash of the session.
 */
function parseOutcome(output: string): CodexAutosetupOutcome {
	const line = output
		.split("\n")
		.map((entry) => entry.trim())
		.find((entry) => entry.startsWith("{"));
	if (!line) return { outcome: "failed", reason: "no-output" };
	try {
		const parsed = JSON.parse(line) as { outcome?: unknown; reason?: unknown; message?: unknown };
		if (typeof parsed?.outcome === "string") {
			return {
				outcome: parsed.outcome,
				reason: typeof parsed.reason === "string" ? parsed.reason : undefined,
				message: typeof parsed.message === "string" ? parsed.message : undefined,
			};
		}
	} catch {
		// The output of the child is not the expected JSON.
	}
	return { outcome: "failed", reason: "no-output" };
}

/**
 * The runner of the check in a child process.
 *
 * The runner spawns the published script with an asynchronous spawn, so the
 * main thread of Pi keeps serving the session while the Codex commands run.
 * The child is bounded by a timeout and is killed when the bound is reached,
 * and the promise of the runner always settles.
 */
export function createCodexAutosetupChildRunner(
	options: CodexAutosetupChildRunnerOptions = {},
): () => Promise<CodexAutosetupOutcome> {
	const scriptPath = options.scriptPath ?? defaultScriptPath();
	const command = options.command ?? process.execPath;
	const timeoutMs = options.timeoutMs ?? DEFAULT_CHILD_TIMEOUT_MS;
	const env = options.env ?? process.env;
	return () =>
		new Promise<CodexAutosetupOutcome>((resolve) => {
			let settled = false;
			let output = "";
			const finish = (outcome: CodexAutosetupOutcome): void => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				resolve(outcome);
			};
			let child: ChildProcess;
			try {
				child = spawn(command, [scriptPath, "--json"], {
					env,
					stdio: ["ignore", "pipe", "pipe"],
				});
			} catch {
				resolve({ outcome: "failed", reason: "spawn-failed" });
				return;
			}
			const timer = setTimeout(() => {
				try {
					child.kill("SIGKILL");
				} catch {
					// The child is gone already.
				}
				finish({ outcome: "failed", reason: "timed-out" });
			}, timeoutMs);
			child.stdout?.on("data", (chunk: Buffer | string) => {
				if (output.length < CHILD_OUTPUT_LIMIT) output += String(chunk);
			});
			// The error output of the child is drained and never read: a pipe
			// that nobody reads would block the child.
			child.stderr?.resume();
			child.on("error", () => finish({ outcome: "failed", reason: "spawn-failed" }));
			child.on("close", () => finish(parseOutcome(output)));
		});
}

/**
 * The scheduler of the automatic setup.
 *
 * The scheduler keeps the flag of the process: the check starts once, and a
 * later launch of a session in the same process does not start it again.
 */
export function createCodexAutosetupScheduler(
	options: CodexAutosetupSchedulerOptions,
): CodexAutosetupScheduler {
	const log = options.log ?? (() => {});
	let started = false;
	let settled: Promise<void> = Promise.resolve();

	// The runner of the child is created once: the check of the process
	// runs once, and the runner of it is bound to it.
	const childRunner = createCodexAutosetupChildRunner();

	async function check(): Promise<CodexAutosetupOutcome | undefined> {
		if (options.run) return options.run();
		if (!options.load) return childRunner();
		// SAFETY: the loader returns the module of the automatic setup,
		// and the interface names the one function that the fallback calls.
		const module = (await options.load()) as CodexAutosetupModule;
		if (typeof module?.autoSetup !== "function") {
			log("the automatic setup is not available");
			// The outcome was already reported: the caller logs nothing else.
			return undefined;
		}
		return module.autoSetup();
	}

	async function run(): Promise<void> {
		try {
			const result = await check();
			if (!result) return;
			if (result.message) {
				log(result.message);
				options.notify?.(result.message);
			}
			if (result?.outcome === "setup-complete") {
				log("the Pi bridge was registered in Codex; a new Codex session will load it");
				return;
			}
			if (result?.outcome !== "already-present") {
				log(`outcome: ${result?.outcome ?? "unknown"} ${result?.reason ?? ""}`.trim());
			}
		} catch (error) {
			log(`the automatic setup could not run: ${describeError(error)}`);
		}
	}

	return {
		schedule(): void {
			if (started) return;
			started = true;
			settled = run().catch(() => {
				// The work of the check never rejects: a failure of the
				// optional bridge must not reach the session.
			});
		},
		whenSettled(): Promise<void> {
			return settled;
		},
		started(): boolean {
			return started;
		},
	};
}
