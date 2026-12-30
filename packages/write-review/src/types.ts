/**
 * Write-Review Loop Types
 *
 * State machine for two-agent write-review coordination.
 */

/**
 * Review phases
 */
export type ReviewPhase =
	| "idle"
	| "writing"
	| "pending_review"
	| "reviewing"
	| "approved"
	| "blocked"
	| "changes_requested";

/**
 * Review verdict
 */
export type Verdict = "approved" | "changes_requested" | "blocked";

/**
 * Where a verdict comes from.
 *
 * - `reviewer`: the verdict of the reviewer of another vendor. The code
 *   copies it; neither the code nor the agent changes it.
 * - `released-by-owner-rule`: the owner allowed the code after the third
 *   round of a task. It is never an approval: the reviewer did not
 *   approve the code.
 */
export type VerdictSource = "reviewer" | "released-by-owner-rule";

/**
 * One finding that is still open when the owner allowed the code.
 */
export interface ReleasedFinding {
	/** The id of the finding inside the review. */
	id: string;
	/** How bad the finding is. */
	severity: string;
	/** The words of the finding. */
	summary?: string;
}

/**
 * A release by the rule of the owner.
 *
 * The release names the findings that are open: one issue for each of
 * them, and one message that names them.
 */
export interface OwnerRelease {
	/** The round that was released. */
	round: number;
	/** Why the owner allowed it. */
	reason: string;
	/** The findings that are open. */
	findings: ReleasedFinding[];
	/** When the release was recorded. */
	at: string;
	/** The commit that carries the release, when it is known. */
	commit?: string;
}

export interface PingPongDecisionSnapshot {
	decision: "run_ping_pong" | "suggest_ping_pong" | "handle_inline";
	score: number;
	runThreshold: number;
	suggestThreshold: number;
	reasons: string[];
	request: string;
	taskId?: string;
	createdAt: string;
}

/**
 * Blackboard status record
 */
export interface WriteReviewStatus {
	projectPath: string;
	phase: ReviewPhase;
	writerDone: boolean;
	writerMessage?: string;
	iteration: number;
	verdict?: Verdict;
	verdictMessage?: string;
	/**
	 * Where the verdict comes from.
	 *
	 * A verdict without a source is a verdict of the reviewer: the field
	 * is new, and the old states keep their meaning.
	 */
	verdictSource?: VerdictSource;
	/** The job of the review the verdict comes from. */
	verdictJobId?: string;
	/** The digest of the code the verdict is about. */
	verdictDigest?: string;
	/**
	 * The scope of the review the verdict comes from.
	 *
	 * An approval of a part of the task is not an approval of the
	 * project: the files outside the part were never read. The scope
	 * tells the reader of the gate how far the approval reaches.
	 */
	verdictScope?: string;
	/**
	 * A release by the rule of the owner.
	 *
	 * The release is not a verdict: the reviewer did not approve the
	 * code, the owner allowed it after the third round.
	 */
	release?: OwnerRelease;
	reviewerStarted?: string; // ISO timestamp
	codeFiles?: string[]; // Files written
	changesRequested?: string[]; // Changes needed
	approvedAt?: string; // ISO timestamp
	blockedAt?: string; // ISO timestamp
	mode?: "manual" | "ping_pong";
	pingPong?: PingPongDecisionSnapshot;
	updatedAt: string;
	createdAt: string;
}

/**
 * Review trigger context
 */
export interface ReviewTriggerContext {
	projectPath: string;
	promptFile: string;
	promptContent: string;
	triggerType: "wiki_read" | "manual" | "code_written";
}

/**
 * Extension config
 */
export interface WriteReviewConfig {
	debug?: boolean;
	blackboardDir?: string; // Default: "{project}/.write-review"
	wikiDir?: string; // Default: "{project}/wiki"
	enabled?: boolean;
}

/**
 * Agent roles
 */
export const AGENT_ROLES = {
	WRITER: "writer", // Minimax - reads wiki, writes code
	REVIEWER: "reviewer", // Uses pi-subagents review-loop
	HELPER: "helper", // worker - notes tasks to todo
} as const;

export type AgentRole = (typeof AGENT_ROLES)[keyof typeof AGENT_ROLES];

/**
 * State transition helpers
 */
export function isTerminalPhase(phase: ReviewPhase): boolean {
	return phase === "approved" || phase === "blocked";
}

export function needsReview(phase: ReviewPhase): boolean {
	return phase === "pending_review" || phase === "reviewing";
}

export function canWrite(phase: ReviewPhase): boolean {
	return (
		phase === "idle" || phase === "writing" || phase === "changes_requested"
	);
}
