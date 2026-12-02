/**
 * The fallback of a review that nobody answered.
 *
 * The harness asks a human a question and waits five minutes. When the
 * wait is over the question is decided once - by the human, by Jev, or not
 * at all. This module owns the part of that decision that must not depend
 * on the mood of a model: the assessment of what the missing response
 * means.
 *
 * The rules that matter:
 *
 * - Silence is no response, never approval. Nothing here turns an
 *   unanswered question into an approval.
 * - The recommendation is typed: `continue`, `close_candidate` or
 *   `wait_required`. The reason belongs to the result, and a wait names
 *   the blocker, so the reader of the log knows what is missing.
 * - Code enforces the non-negotiable constraints: an explicit denial is
 *   never overridden, a mandatory review is never downgraded to a
 *   courtesy, unknown risk facts never become a low risk, and missing or
 *   failed validation never becomes a success.
 * - Unknown evidence stays unknown. A task list that cannot be read is
 *   not an empty task list, and a ledger that cannot be read is not an
 *   empty ledger.
 * - A general label ("execute", "build", "fix") never establishes risk or
 *   authority. Only the facts of the action do.
 */
/**
 * What the recommendation of the fallback is.
 *
 * - `continue`: the missing response was optional and the work that
 *   remains is already authorized. The work continues, scoped.
 * - `close_candidate`: the work of the request is complete and its
 *   validation passed. The closure of the issue is proposed, with the
 *   evidence; it is never asserted here.
 * - `wait_required`: a human is needed. The blocker says what exactly is
 *   missing.
 */
export type ReviewFallbackRecommendation = "continue" | "close_candidate" | "wait_required";
/**
 * How mandatory the missing review is.
 *
 * - `optional`: a courtesy review. Nobody answered, and the work does not
 *   wait for the answer.
 * - `mandatory`: an explicit completion requirement. The work waits.
 * - `ambiguous`: the requirement is not clear. It waits, because an
 *   unclear requirement is never silently downgraded to an optional one.
 */
export type ReviewObligation = "optional" | "mandatory" | "ambiguous";
/** The obligation of a review and the reason of the classification. */
export interface ReviewObligationResult {
    /** The obligation of the review. */
    obligation: ReviewObligation;
    /** Why the obligation is what it is. */
    reason: string;
    /**
     * Where the obligation comes from.
     *
     * The provenance names the source of the classification: a Todo that
     * declares its obligation, or the text of the request. A reader can
     * tell a declared requirement from a wording that was read.
     */
    provenance?: string;
}
/**
 * A review obligation that a Todo declares.
 *
 * The declaration is typed: the Todo says that its review is optional,
 * mandatory or ambiguous, and the fallback trusts the declaration instead
 * of reading a text. A Todo that declares nothing never gets an obligation
 * invented for it.
 */
export interface DeclaredReviewObligation {
    /** The declared obligation. */
    obligation: ReviewObligation;
    /** Where the declaration is (the Todo that declares it). */
    source: string;
}
/** The risk facts of the action the question is about. */
export interface ReviewRiskFacts {
    /** Are the facts known? An unknown fact is never a benign fact. */
    known: boolean;
    /** Does the action need an explicit approval? */
    requiresExplicitAuthorization: boolean;
    /** Does the action destroy something? */
    destructive: boolean;
    /** Can the action be undone? */
    reversible: boolean;
    /** Does the action reach outside the repository? */
    external: boolean;
    /** Does the action touch sensitive data? */
    sensitive: boolean;
}
/** The state of the work of the request. */
export interface ReviewWorkFacts {
    /** Is the task list readable? */
    available: boolean;
    /** The state of the work: complete, unfinished or unknown. */
    state: "complete" | "unfinished" | "unknown";
    /** How many Todos of the request are still open. */
    openTodos: number;
    /** How many Todos of the request are done. */
    doneTodos: number;
}
/** The state of the validation of the work. */
export interface ReviewValidationFacts {
    /** Is the ledger readable? */
    available: boolean;
    /** The state of the final tier. */
    state: "passed" | "pending" | "failed" | "unknown";
    /** Is the missing validation itself authorized work? */
    missingIsAuthorized: boolean;
    /**
     * How many Todos of the request could not be read.
     *
     * An unreadable state is not an empty state: it keeps the aggregate
     * from being a passed one.
     */
    unreadable?: number;
    /**
     * Is the plan of the validation itself defective?
     *
     * A plan that requires a final tier and declares none, and a plan
     * that declares a large job without a measured pilot, are defects of
     * the plan. They keep the aggregate from being a passed one.
     */
    planIncomplete?: boolean;
    /** Why the plan is defective, in plain words. */
    planIncompleteReasons?: string[];
}
/** How the request for the review was delivered. */
export type ReviewDeliveryOutcome = "delivered" | "failed" | "unreachable" | "unknown";
/** Everything the assessment needs to know. */
export interface ReviewFallbackFacts {
    /** The request the review belongs to. */
    requestId: string;
    /** The bd issue of the request, when it is known. */
    issueId?: string;
    /** The text of the question that waits for the answer. */
    questionText?: string;
    /** The texts that ask for the review (the question and the Todos). */
    reviewTexts: readonly string[];
    /**
     * The instruction of the request, when the runtime knows it.
     *
     * The instruction is read apart from the texts of the Todos: the
     * words of the human outrank the wording of a task list, so the
     * provenance of a requirement names the source that stated it.
     */
    requestInstruction?: string;
    /**
     * The obligation that a Todo of the request declares.
     *
     * A declaration is trusted: it names the requirement of the review
     * with its provenance, and it wins over a reading of a text.
     */
    reviewObligation?: DeclaredReviewObligation;
    /** The risk facts of the action. */
    risk: ReviewRiskFacts;
    /** The state of the work of the request. */
    work: ReviewWorkFacts;
    /** The state of the validation of the work. */
    validation: ReviewValidationFacts;
    /** Is the remaining work of the request authorized? */
    authorized: boolean;
    /** Did the human refuse the action? */
    explicitDenial?: boolean;
    /**
     * Is the work of the request paused?
     *
     * A paused work is not resumed by the fallback: the pause is a
     * decision of the human, and the fallback does not undo it.
     */
    paused?: boolean;
    /** How the request for the review was delivered. */
    delivery?: ReviewDeliveryOutcome;
    /** How many minutes the human had to answer. */
    waitedMinutes?: number;
}
/** The evidence a closure carries. */
export interface ReviewClosureEvidence {
    /** The issue the closure belongs to. */
    issueId?: string;
    /** How many Todos of the request are done. */
    doneTodos: number;
    /** How many Todos of the request are still open. */
    openTodos: number;
    /** The state of the validation of the work. */
    validationState: ReviewValidationFacts["state"];
    /** The note that names the unanswered review. */
    note: string;
}
/** The result of the assessment. */
export interface ReviewFallbackAssessment {
    /** What the fallback recommends. */
    recommendation: ReviewFallbackRecommendation;
    /** Why, in words. */
    reason: string;
    /** What is missing, when the recommendation waits. */
    blocker?: string;
    /** A stable name of the blocker, for the log and the status. */
    blockerKey?: string;
    /** The obligation of the missing review. */
    obligation: ReviewObligation;
    /** The evidence a closure would carry. */
    evidence: ReviewClosureEvidence;
}
/**
 * Who has to answer.
 *
 * The rule of the plan: both parties are only required when an explicit
 * rule requires both. A review of one party does not wait for the other.
 */
export type ReviewResponder = "owner" | "reviewer" | "both" | "unknown";
/**
 * Classify the obligation of a missing review.
 *
 * The texts are the question and the Todos of the request: a Todo that
 * says "keep the issue open until the owner and Codex review" states a
 * requirement, while a Todo that says "review the change when you have a
 * moment" asks for a courtesy. The instruction of the request is read
 * apart from them and keeps its own provenance.
 *
 * An unclear text is ambiguous, and an ambiguous requirement waits.
 */
export declare function classifyReviewObligation(texts: readonly string[], declared?: DeclaredReviewObligation, instruction?: string): ReviewObligationResult;
/**
 * Who has to answer the review.
 *
 * Both parties are only required when the text names both of them.
 */
export declare function classifyReviewResponder(texts: readonly string[]): ReviewResponder;
/**
 * The note that a closure carries.
 *
 * The closure says that the review was asked for and that nobody
 * answered: the reader of the issue must see that the review is missing
 * and that it was not a blocker.
 */
export declare function unansweredReviewNote(input: {
    waitedMinutes?: number;
    responder?: ReviewResponder;
}): string;
/**
 * Assess an unanswered review.
 *
 * The rules are enforced here, not by the model: a denial wins, a
 * requirement waits, an unknown fact waits, and a closure needs complete
 * work, a passed validation and a known issue.
 */
export declare function assessReviewFallback(facts: ReviewFallbackFacts): ReviewFallbackAssessment;
/**
 * The steer of a continuation.
 *
 * The steer continues the work of the request and names the action that
 * stays blocked: the question was not answered, so its action is not
 * authorized either.
 */
export declare function reviewContinuationSteer(input: {
    assessment: ReviewFallbackAssessment;
    questionText?: string;
    openTodos: number;
}): string;
/**
 * The steer of a proposed closure.
 *
 * The steer asks for the reconciliation first: the Todos, the validation
 * ledger, the blockers of the issue and its acceptance criteria. The
 * closure happens only when all of them hold, and only for the issue of
 * this request.
 */
export declare function reviewClosureSteer(input: {
    assessment: ReviewFallbackAssessment;
    questionText?: string;
}): string;
/**
 * The status of a recommendation, for the row of the session.
 *
 * The row names the recommendation and what happened to it: a failure is
 * a failure, never a completion.
 */
export declare function reviewFallbackStatusLabel(input: {
    recommendation: ReviewFallbackRecommendation;
    application: "dispatched" | "applied" | "blocked" | "failed";
    reason?: string;
}): string;
//# sourceMappingURL=review-fallback.d.ts.map