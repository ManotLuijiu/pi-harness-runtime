/**
 * The feedback of the retrieval of a published skill.
 *
 * The workflow is only useful when the published knowledge is used, and
 * the use is not proven by the success of a task: a task can succeed
 * because the skill was there, or in spite of it. The feedback of this
 * module is therefore an observation, not a conclusion:
 *
 *   - the id and the revision of the skill that was retrieved,
 *   - whether the skill was really invoked,
 *   - the bounded outcome and the bounded correction of the user,
 *   - an opaque id that ties the observations of one retrieval together.
 *
 * The file is an NDJSON document, so a reader with a text editor sees
 * the history of the machine without a database.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RetrievalFeedback } from "./types.ts";

/** The path of the feedback of the machine. */
export function feedbackPath(workspace: string): string {
	return join(workspace, "feedback.ndjson");
}

/**
 * Record one retrieval.
 *
 * The function never throws: a failure of the feedback must not break
 * the work of the agent.
 */
export function recordRetrieval(
	workspace: string,
	feedback: RetrievalFeedback,
): void {
	try {
		mkdirSync(workspace, { recursive: true });
		const file = feedbackPath(workspace);
		const existing = existsSync(file) ? readFileSync(file, "utf8") : "";
		writeFileSync(file, `${existing}${JSON.stringify(feedback)}\n`);
	} catch {
		// The feedback is an observation. A machine that cannot write it
		// keeps working.
	}
}

/** The observations of the machine. */
export function readFeedback(workspace: string): RetrievalFeedback[] {
	const file = feedbackPath(workspace);
	if (!existsSync(file)) return [];
	const records: RetrievalFeedback[] = [];
	for (const line of readFileSync(file, "utf8").split("\n")) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		try {
			records.push(JSON.parse(trimmed) as RetrievalFeedback);
		} catch {
			// A truncated last line is expected after a crash.
		}
	}
	return records;
}

/** What the observations say about one skill. */
export function usageOf(
	workspace: string,
	skillId: string,
): {
	retrieved: number;
	invoked: number;
	corrected: number;
	revisions: string[];
} {
	const records = readFeedback(workspace).filter(
		(record) => record.skillId === skillId,
	);
	return {
		retrieved: records.length,
		invoked: records.filter((record) => record.invoked).length,
		corrected: records.filter((record) => Boolean(record.correction)).length,
		revisions: [...new Set(records.map((record) => record.revision))],
	};
}
