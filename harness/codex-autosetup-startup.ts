/**
 * The automatic setup of the Codex bridge on the next launch of Pi.
 *
 * The install hook of the package registers the bridge when the package is
 * installed. A machine whose Codex was missing at that moment is covered by
 * the next launch of Pi: this module runs the same check in the background,
 * once per process, and the session never waits for it.
 *
 * The module owns the behavior of the fallback, so it can be tested without
 * the extension: the caller injects the loader of the automatic setup and
 * the sink of the local log. The extension only decides when the check
 * starts.
 *
 * The check never fails the session. The script itself exits with 0 in
 * every case, and a failure of the check is only written to the local log.
 */

/** The outcome that the automatic setup reports. */
export interface CodexAutosetupOutcome {
	outcome?: string;
	reason?: string;
}

/** The part of the automatic setup that the fallback uses. */
export interface CodexAutosetupModule {
	autoSetup?: () => Promise<CodexAutosetupOutcome>;
}

export interface CodexAutosetupSchedulerOptions {
	/**
	 * The loader of the automatic setup.
	 *
	 * The caller owns the import of the published script: the script is
	 * JavaScript, and the loader keeps this module independent of the
	 * layout of the package. A test may load something else, and the
	 * fallback behaves the same.
	 */
	load: () => Promise<unknown>;
	/** The local log of the outcome. The default writes nothing. */
	log?: (message: string) => void;
}

export interface CodexAutosetupScheduler {
	/** Start the check in the background. The caller never waits for it. */
	schedule(): void;
	/** The work of the check, for a caller that wants to wait for it. */
	whenSettled(): Promise<void>;
	/** Whether the check was already started in this process. */
	started(): boolean;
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
 * The scheduler of the automatic setup.
 *
 * The scheduler keeps the flag of the process: the check starts once, and a
 * later launch of a session in the same process does not start it again.
 */
export function createCodexAutosetupScheduler(
	options: CodexAutosetupSchedulerOptions,
): CodexAutosetupScheduler {
	const load = options.load;
	const log = options.log ?? (() => {});
	let started = false;
	let settled: Promise<void> = Promise.resolve();

	async function run(): Promise<void> {
		try {
			// SAFETY: the loader returns the module of the automatic setup,
			// and the interface names the one function that the fallback calls.
			const module = (await load()) as CodexAutosetupModule;
			if (typeof module?.autoSetup !== "function") {
				log("the automatic setup is not available");
				return;
			}
			const result = await module.autoSetup();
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
