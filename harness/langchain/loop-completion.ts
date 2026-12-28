/**
 * The loop-completion file of a finished loop.
 *
 * The harness extension of the live session watches the directory of these
 * files and turns every one of them into a "Loop completed" message. A
 * test that writes there messages the owner about a task that never ran,
 * so the directory is resolved through `runtime-paths.ts` and a test run
 * points it at a temporary directory.
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { loopCompletionsDir } from "./runtime-paths.js";

/**
 * The completion of one finished loop.
 */
export interface LoopCompletion {
	/** The task the loop ran for. */
	taskId: string;
	/** The request the task carried. */
	request: string;
	/** The verdict of the review of the loop. */
	verdict: string;
	/** How many iterations the loop ran. */
	iterations: number;
}

/**
 * The name of the file of a completion.
 *
 * The id of the task is the name, with every character that is not safe in
 * a file name replaced.
 */
export function loopCompletionFileName(taskId: string): string {
	return `${taskId.replace(/[^a-zA-Z0-9_-]/g, "_")}.json`;
}

/**
 * Write the completion of a loop.
 *
 * The write is best effort: a loop that cannot write its completion is
 * still a loop that ran.
 *
 * @param completion The completion of the loop.
 * @param directory The directory to write into. Defaults to the resolved
 *   loop-completion directory.
 * @returns The path of the file, or undefined when the write failed.
 */
export function writeLoopCompletion(
	completion: LoopCompletion,
	directory?: string,
): string | undefined {
	const dir = directory ?? loopCompletionsDir();
	try {
		if (!existsSync(dir)) {
			mkdirSync(dir, { recursive: true });
		}
		const payload = JSON.stringify({
			taskId: completion.taskId,
			request: completion.request,
			verdict: completion.verdict,
			iterations: completion.iterations,
			finishedAt: new Date().toISOString(),
		});
		const path = join(dir, loopCompletionFileName(completion.taskId));
		writeFileSync(path, payload, "utf8");
		return path;
	} catch (err) {
		// Best-effort: never fail the loop over a notification write
		console.warn(`[daemon] Failed to write loop completion: ${err}`);
		return undefined;
	}
}
