/**
 * The declaration of the contract of the review status of a release
 * candidate.
 *
 * The contract itself is plain JavaScript, so that the runner scripts
 * of the workflows can read it without a build step. This declaration
 * is what the TypeScript publisher sees.
 */

/** The payload of a status. */
export interface ReviewStatusPayload {
	/** The version of the payload. */
	schema: 1;
	/** The commit the status is about. */
	sha: string;
	/** The digest of the code the status is about. */
	digest: string | null;
	/** The verdict of the status. */
	verdict: string;
	/** Where the verdict comes from. */
	source: string;
	/** The job of the review the verdict comes from. */
	jobId: string | null;
	/** The task the verdict belongs to. */
	taskId: string | null;
	/** The scope of the verdict. */
	scope: string | null;
	/** The files the verdict is about. */
	files: string[];
	/** When the status was written. */
	at: string;
	/** Why the status refuses, when it refuses. */
	reason: string | null;
	/** The pushes that wait for the review of Codex. */
	waitingUnreviewed: number;
	/** The releases of the owner that wait for the review of Codex. */
	waitingOwnerReleases: number;
}

/** What a reader knows about one artifact of a candidate. */
export interface ReviewStatusEvaluation {
	/** Whether the artifact clears the candidate. */
	approved: boolean;
	/** Why it clears the candidate, or why it does not. */
	reason: string;
	/** The payload of the artifact, when it could be read. */
	payload: ReviewStatusPayload | null;
}

/** What a reader knows about the release of a candidate. */
export interface ReleaseClearance {
	/** Whether the candidate may be released. */
	cleared: boolean;
	/** Who cleared the candidate. */
	source: string | null;
	/** The reasons of the reading. */
	reasons: string[];
	/** The payload of the approval, when there is one. */
	payload: ReviewStatusPayload | null;
}

/** The name of the artifact that carries the approval of the reviewer. */
export declare const REVIEW_STATUS_CHECK: string;
/** The marker of the runs this harness writes. */
export declare const REVIEW_STATUS_EXTERNAL_ID: string;
/** The name of the artifact that carries the release by the rule of the owner. */
export declare const OWNER_RULE_CHECK: string;
/** The marker of the runs that carry the release by the rule of the owner. */
export declare const OWNER_RULE_EXTERNAL_ID: string;
/** The version of the payload of a status. */
export declare const REVIEW_STATUS_SCHEMA: number;

/** Write a payload into the run. */
export declare function encodeReviewStatus(
	payload: Partial<ReviewStatusPayload> & { sha: string },
): string;

/** Read a payload from the run. */
export declare function decodeReviewStatus(text: unknown): ReviewStatusPayload | null;

/** Read the approval of the reviewer of a candidate. */
export declare function evaluateReviewStatus(options: {
	checkRuns: unknown;
	sha: string;
}): ReviewStatusEvaluation;

/** Read the release by the rule of the owner of a candidate. */
export declare function evaluateOwnerRuleStatus(options: {
	checkRuns: unknown;
	sha: string;
}): ReviewStatusEvaluation;

/** Read whether a candidate may be released. */
export declare function evaluateReleaseClearance(options: {
	checkRuns: unknown;
	sha: string;
}): ReleaseClearance;
