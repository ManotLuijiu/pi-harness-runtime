/**
 * Review Integration
 *
 * Uses pi-subagents review-loop for multi-round code review.
 */
import type { ReviewLaunchFailure, ReviewLaunchKind, ReviewLaunchSuccess, ReviewProfile } from "../../multi-phase-review/dist/index.js";
import type { WriteReviewStatus } from "./types.js";
/**
 * Review round result
 */
export interface ReviewResult {
    verdict: "approved" | "changes_requested" | "blocked";
    iteration: number;
    message: string;
    changesNeeded?: string[];
    issues?: ReviewIssue[];
}
/**
 * Issue found during review
 */
export interface ReviewIssue {
    severity: "blocker" | "major" | "minor" | "suggestion";
    type: "correctness" | "security" | "performance" | "style" | "test" | "docs";
    location: string;
    description: string;
    suggestion?: string;
}
/**
 * The request of a dispatch, as the boundary of the review states it.
 */
export interface ReviewDispatchRequest {
    /**
     * The kind of launch: a direct launch, a resume, or one child of a
     * composite.
     */
    kind?: ReviewLaunchKind;
    /** The timeout the caller asked for, in milliseconds. */
    requestedTimeoutMs?: number;
    /**
     * The timeout the effective profile of the reviewer declares, in
     * milliseconds.
     */
    profileTimeoutMs?: number;
    /** The profiles of the launch, when the caller has them. */
    profiles?: ReviewProfile[];
    /** The name of the reviewer, when the caller has profiles. */
    agentName?: string;
    /** The timeout the configuration of the run declares, in milliseconds. */
    configTimeoutMs?: number;
    /**
     * The absolute deadline a resume inherits, in milliseconds since the
     * epoch.
     */
    absoluteDeadlineAt?: number;
    /**
     * Whether the channel of the launch can carry a deadline of its own.
     *
     * A child of a composite that is not scripted cannot, so the default
     * of the guard is `false` for a composite child.
     */
    channelCarriesDeadline?: boolean;
    /** The current time, in milliseconds since the epoch. */
    now?: number;
    /** The bound of a launch that names none, in milliseconds. */
    defaultTimeoutMs?: number;
    /**
     * The distance between the checkpoint and the deadline, in
     * milliseconds.
     */
    checkpointBeforeDeadlineMs?: number;
}
/**
 * The dispatch that carries a positive, finite deadline.
 */
export interface ReviewDispatchSuccess {
    ok: true;
    /** The launch, as the guard resolved it. */
    launch: ReviewLaunchSuccess;
    /** The instruction that names the effective deadline to the reviewer. */
    instruction: string;
}
/**
 * The dispatch that was refused.
 */
export interface ReviewDispatchFailure {
    ok: false;
    /** The kind of launch that was refused. */
    kind: ReviewLaunchKind;
    /** Why the launch was refused. */
    failure: ReviewLaunchFailure;
    /** What the caller has to repair before the dispatch. */
    message: string;
}
/** The result of the guard at the dispatch boundary. */
export type ReviewDispatchResult = ReviewDispatchSuccess | ReviewDispatchFailure;
/**
 * Resolve the dispatch of a review before it starts.
 *
 * The guard of the shared package decides the bound; this function only
 * turns its answer into the shape of the dispatch boundary. A refused
 * dispatch is never dispatched: the caller reports the gap.
 */
export declare function resolveReviewDispatch(request?: ReviewDispatchRequest): ReviewDispatchResult;
/**
 * The request of a composite dispatch: the run itself and every child.
 */
export interface CompositeReviewDispatchRequest {
    /** The launch of the composite run. */
    composite?: ReviewDispatchRequest;
    /** The launch of every child of the composite. */
    children: ReviewDispatchRequest[];
}
/**
 * A composite dispatch whose run and whose children are all bounded.
 */
export interface CompositeReviewDispatchSuccess {
    ok: true;
    /** The dispatch of the composite run. */
    composite: ReviewDispatchSuccess;
    /** The dispatch of every child, each bounded on its own. */
    children: ReviewDispatchSuccess[];
}
/**
 * The result of a composite dispatch.
 *
 * A composite is only dispatched when the run and every one of its children
 * are bounded, so the result is either the whole dispatch or the gap that
 * stopped it.
 */
export type CompositeReviewDispatchResult = CompositeReviewDispatchSuccess | ReviewDispatchFailure;
/**
 * Resolve the dispatch of a composite review.
 *
 * The bound of the composite does not bound its children: every child is
 * resolved on its own, and a child whose channel cannot carry a deadline
 * falls back to the profile of the reviewer or to the configuration of the
 * run. A child that has neither is a configuration gap, and the gap is
 * reported before the dispatch.
 */
export declare function resolveCompositeReviewDispatch(request: CompositeReviewDispatchRequest): CompositeReviewDispatchResult;
/**
 * Build review task for pi-subagents
 *
 * The task carries the resolved launch: the effective deadline of the
 * reviewer, the checkpoint that comes before it, and the options that the
 * launch has to use. A task is only built from a dispatch that the guard
 * accepted, so the prompt never describes an unbounded review.
 */
export declare function buildReviewTask(status: WriteReviewStatus, projectPath: string, dispatch: ReviewDispatchSuccess): string;
/**
 * Parse verdict from review output
 */
export declare function parseVerdict(output: string): {
    verdict: "approved" | "changes_requested" | "blocked";
    message: string;
    changes?: string[];
} | null;
/**
 * Review angles for parallel review
 */
export declare const REVIEW_ANGLES: {
    name: string;
    description: string;
}[];
/**
 * Build parallel review prompt
 *
 * The composite and every one of its children are named with their own
 * deadline. The bound of the composite does not bound its children, so a
 * child that cannot carry a deadline is a configuration gap that is
 * reported before the dispatch.
 */
export declare function buildParallelReviewPrompt(codeFiles: string[], projectPath: string, dispatch: CompositeReviewDispatchSuccess): string;
/**
 * Format review summary for blackboard
 */
export declare function formatReviewSummary(result: ReviewResult): string;
//# sourceMappingURL=review.d.ts.map