/**
 * The gate of the write review.
 *
 * The gate is the blackboard of the write review: the file
 * `.write-review/status.json` of the project. It holds the verdict of
 * the reviewer, and the code of the build waits for it.
 *
 * The verdict of the reviewer is copied into the gate by the code, never
 * by the agent. The agent has no tool that writes a verdict, and the only
 * writer of the gate is the runtime of the reviews, when a review
 * finished, carried a payload and was not stale.
 *
 * A release by the rule of the owner is not a verdict: the reviewer did
 * not approve the code, the owner allowed it after the third round. It
 * is recorded beside the verdict and never as one.
 */

import { WriteReviewBlackboard } from "../../../packages/write-review/dist/index.js";
import type { OwnerRelease, Verdict } from "../../../packages/write-review/dist/index.js";

/**
 * What the gate learns about a verdict.
 */
export interface GateVerdict {
	/** The job of the review the verdict comes from. */
	jobId: string;
	/** The digest of the code the verdict is about. */
	digest: string;
	/** The words of the reviewer. */
	message?: string;
}

/**
 * The blackboard of a project, ready to take a verdict.
 *
 * A project without a review session gets one: the verdict of the
 * reviewer is a fact of the project, and a gate that has no session
 * cannot hold it.
 */
function blackboardOf(projectPath: string): WriteReviewBlackboard {
	const blackboard = new WriteReviewBlackboard(projectPath);
	if (!blackboard.load()) blackboard.init();
	return blackboard;
}

/**
 * Write the verdict of the reviewer to the gate of a project.
 *
 * The verdict is copied: the gate records where it comes from, so that a
 * reader knows that it is the verdict of the reviewer and not a decision
 * of the agent.
 */
export function writeVerdictToGate(
	projectPath: string,
	verdict: Verdict,
	meta: GateVerdict,
): void {
	const blackboard = blackboardOf(projectPath);
	blackboard.setVerdict(verdict, meta.message, {
		source: "reviewer",
		jobId: meta.jobId,
		digest: meta.digest,
	});
}

/**
 * Record a release by the rule of the owner in the gate of a project.
 *
 * The release is never a verdict: the phase of the review stays what the
 * reviewer left it at.
 */
export function writeOwnerReleaseToGate(projectPath: string, release: OwnerRelease): void {
	const blackboard = blackboardOf(projectPath);
	blackboard.recordOwnerRelease(release);
}
