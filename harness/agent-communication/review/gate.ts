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
import { resolveProjectRoot } from "../../../packages/write-review/dist/index.js";
import { codeDigestOfPaths } from "../../code-digest.ts";
import type { ReleaseRecord } from "./rounds.ts";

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
	/**
	 * The scope of the review the verdict comes from.
	 *
	 * An approval of a part of the task is not an approval of the
	 * project: the files outside the part were never read. The scope
	 * tells the reader of the gate how far the approval reaches.
	 */
	scope?: string;
	/**
	 * The files the review read.
	 *
	 * The build of the project is a build of these files, so the gate
	 * names them and the reader of the gate can tell whether the code
	 * of the build is still the code of the approval.
	 */
	files?: string[];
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
 *
 * The verdict is written to the project of the gate reader: the reader
 * looks for the gate in the root of the repository, so a verdict that is
 * written somewhere else is a verdict that the reader never sees.
 *
 * The digest of the approval is the digest of the files the review read.
 * It is the digest of the code, not the fingerprint of the review
 * input, so that the reader of the gate can compute the digest of the
 * same files and tell whether the code of the build is still the code
 * of the approval.
 */
export function writeVerdictToGate(
	projectPath: string,
	verdict: Verdict,
	meta: GateVerdict,
): void {
	const root = resolveProjectRoot(projectPath);
	const blackboard = blackboardOf(root);
	const files = meta.files;
	const digest = files
		? codeDigestOfPaths(root, files)
		: meta.digest;
	blackboard.setVerdict(verdict, meta.message, {
		source: "reviewer",
		jobId: meta.jobId,
		digest,
		...(meta.scope ? { scope: meta.scope } : {}),
		...(files ? { files: [...files] } : {}),
	});
}

/**
 * Write the verdict of a reviewer into the gate of the project.
 *
 * This is the path of the production: the registration of the harness
 * and the tests of the gate use this one writer, so a scope or a digest
 * that is lost on the way is lost everywhere and never only in a test.
 *
 * The scope of the review travels with the verdict: an approval of a
 * part of the task is not an approval of the whole task.
 */
export function writeReviewVerdictToGate(
	projectPath: string,
	verdict: Verdict,
	meta: {
		jobId: string;
		digest: string;
		message?: string;
		scopeId?: string;
		files?: string[];
	},
): void {
	writeVerdictToGate(projectPath, verdict, {
		jobId: meta.jobId,
		digest: meta.digest,
		...(meta.message !== undefined ? { message: meta.message } : {}),
		...(meta.scopeId ? { scope: meta.scopeId } : {}),
		...(meta.files ? { files: [...meta.files] } : {}),
	});
}

/**
 * The shape of the gate for a release by the rule of the owner.
 *
 * The record of the rounds is the record of the harness: it holds the
 * fields of the reviewer and the number of the round. The gate holds the
 * shape of the write review: the round, the reason, the findings that are
 * open and the time of the release.
 *
 * The words of a finding become its summary, and the time of the record
 * becomes the time of the gate.
 */
export function ownerReleaseOf(record: ReleaseRecord): OwnerRelease {
	return {
		round: record.round,
		reason: record.reason,
		findings: record.findings.map((finding) => ({
			id: finding.id,
			severity: finding.severity,
			...(finding.evidence ? { summary: finding.evidence } : {}),
		})),
		at: new Date(record.at).toISOString(),
		...(record.commit ? { commit: record.commit } : {}),
		// The release names the task, the code and the branch, so that a
		// reader of the gate knows which code it covers and where it may
		// go.
		taskId: record.taskId,
		digest: record.digest,
		branch: record.branch,
	};
}

/**
 * Record a release by the rule of the owner in the gate of a project.
 *
 * The release is never a verdict: the phase of the review stays what the
 * reviewer left it at.
 */
export function writeOwnerReleaseToGate(projectPath: string, release: OwnerRelease): void {
	const root = resolveProjectRoot(projectPath);
	const blackboard = blackboardOf(root);
	blackboard.recordOwnerRelease(release);
}
