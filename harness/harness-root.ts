/**
 * The root of the state of the harness.
 *
 * The state of the machine lives outside the repository: the reviews,
 * the queues, the records of the pushes that no reviewer saw. The
 * session and the release script have to name the same directory, or
 * the release does not see the push that waits for the review of
 * Codex.
 *
 * The rules of the root:
 *
 * - An explicit root wins: the caller that knows its own directory
 *   names it.
 * - The environment names it next: `PI_HARNESS_HOME` moves the whole
 *   state of the machine to a directory of its own.
 * - The default is the home of the user: `~/.pi-harness-runtime`.
 */
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * The environment variable that names the root of the state.
 */
export const HARNESS_HOME_ENV = "PI_HARNESS_HOME";

/**
 * The options of the root of the state.
 */
export interface HarnessRootOptions {
	/** The root, when the caller names one. */
	root?: string;
	/** The environment of the process. */
	env?: Record<string, string | undefined>;
	/** The home of the user, for the tests. */
	home?: string;
}

/**
 * The root of the state of the harness.
 *
 * The session and the release script call this function, so the two
 * never read two different directories.
 */
export function harnessRoot(options: HarnessRootOptions = {}): string {
	const explicit = options.root?.trim();
	if (explicit) return explicit;
	const env = options.env ?? process.env;
	const fromEnv = env[HARNESS_HOME_ENV]?.trim();
	if (fromEnv) return fromEnv;
	return join(options.home ?? homedir(), ".pi-harness-runtime");
}
