/**
 * The paths of the langchain loop that live outside the workspace.
 *
 * The loop writes two things that a test must not touch:
 *
 * - the write-review blackboard, which lives in `.write-review/status.json`
 *   of the project, and
 * - the loop-completion file, which the harness extension of the live
 *   session watches and turns into a "Loop completed" message.
 *
 * Both paths are therefore resolved through this module, and both accept an
 * environment override. A test points the override at a temporary
 * directory, and the live state of the machine stays untouched.
 *
 * The override never wins over an explicit argument: a caller that names a
 * directory means it.
 */
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * The project directory that holds `.write-review/`. Defaults to the
 * working directory of the process.
 */
export const BLACKBOARD_PROJECT_DIR_ENV = "PI_WRITE_REVIEW_PROJECT_DIR";

/**
 * The directory that holds the loop-completion files. Defaults to
 * `~/.pi-harness-runtime/loop-completions`.
 */
export const LOOP_COMPLETIONS_DIR_ENV = "PI_LOOP_COMPLETIONS_DIR";

/**
 * The file that holds the quota of the api. Defaults to
 * `~/.pi-harness/quota.json`.
 *
 * The runtime answers os.homedir() with the value it saw when it
 * started, so a test cannot redirect the file by changing the home while
 * it runs: the environment names the file instead.
 */
export const QUOTA_FILE_ENV = "PI_QUOTA_FILE";

/**
 * The directory that holds the planner log. Defaults to
 * `~/.pi-harness-runtime/logs`.
 *
 * The runtime answers os.homedir() with the value it saw when it
 * started, so a test cannot redirect the directory by changing the home
 * while it runs: the environment names the directory instead.
 */
export const PLANNER_LOG_DIR_ENV = "PI_PLANNER_LOG_DIR";

/** A trimmed environment value, or undefined when it carries nothing. */
function envDir(name: string): string | undefined {
	const value = process.env[name]?.trim();
	return value && value.length > 0 ? value : undefined;
}

/**
 * The project directory of the write-review blackboard.
 *
 * An explicit directory wins, then the environment override, then the
 * working directory of the process.
 */
export function blackboardProjectDir(explicit?: string): string {
	if (explicit && explicit.trim().length > 0) return explicit;
	return envDir(BLACKBOARD_PROJECT_DIR_ENV) ?? process.cwd();
}

/**
 * The directory that holds the loop-completion files.
 *
 * An explicit directory wins, then the environment override, then the
 * home directory of the user.
 */
export function loopCompletionsDir(explicit?: string): string {
	if (explicit && explicit.trim().length > 0) return explicit;
	return (
		envDir(LOOP_COMPLETIONS_DIR_ENV) ??
		join(homedir(), ".pi-harness-runtime", "loop-completions")
	);
}
