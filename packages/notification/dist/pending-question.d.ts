/**
 * Pending Question Controller
 *
 * Manages pending questions that require human response.
 * Supports multiple channels (Telegram, LINE) and Jev evaluation.
 */
import { type DecisionUnit } from "./decision-units.js";
export { extractAlternatives } from "./alternatives.js";
/**
 * Question kinds
 */
export type QuestionKind = "routine" | "approval" | "choice" | "clarification" | "explicit";
/**
 * The typed ask of a detected question.
 *
 * An ask is not the same thing as a question: a question is a sentence, an
 * ask is what the agent wants. The distinction matters after the timeout:
 * an ask of type "choice" can be decided autonomously (the decision names
 * the chosen option), while an ask of type "clarification" or
 * "explicit_authorization" waits for a human.
 *
 * A question the detector cannot interpret is NOT a routine ask: an
 * unrecognized question is a clarification, because the harness does not
 * know what the agent is waiting for and must not guess.
 */
export type AskType = "approval" | "choice" | "clarification" | "explicit_authorization" | "routine";
/**
 * Question states
 */
export type QuestionState = "pending" | "evaluating" | "resolved" | "cancelled" | "expired";
/**
 * The typed outcome of a Jev evaluation.
 *
 * It is deliberately not the same shape as a human answer: an autonomous
 * decision is never reported as a user "yes".
 */
export type JevOutcome = "approve" | "reject" | "wait" | "proceed_with_caution";
/** Who resolved the question. */
export type ResolutionSource = "user" | "jev" | "timeout";
/** The channel a human answer came from. */
export type ResolutionChannel = "telegram" | "line" | "pi";
/**
 * Channel delivery states
 */
export interface ChannelDeliveryState {
    delivered: boolean;
    deliveredAt?: Date;
    error?: string;
}
/**
 * Pending Question
 */
export interface PendingQuestion {
    /** Unique request ID for this question */
    requestId: string;
    /** Session ID */
    sessionId: string;
    /** Workspace path */
    workspacePath: string;
    /** Job ID if associated */
    jobId?: string;
    /** The question text */
    questionText: string;
    /** Question kind */
    kind: QuestionKind;
    /** The typed ask of the question. */
    askType?: AskType;
    /** The concrete alternatives of a choice question. */
    alternatives?: string[];
    /** The complete assistant message the question was detected in. */
    contextText?: string;
    /** The option Jev selected for a choice question. */
    selectedOption?: string;
    /** The scope Jev chose for the selected option. */
    scope?: DecisionScope;
    /** The safe reason code of the last state transition. */
    closedReason?: string;
    /** Does the proposed action need an explicit human authorization? */
    requiresExplicitAuthorization?: boolean;
    /** Can the proposed action destroy or damage something? */
    destructive?: boolean;
    /** Can the proposed action be undone? */
    reversible?: boolean;
    /** Does the proposed action reach the outside world? */
    external?: boolean;
    /** The signals the risk facts were derived from. */
    riskSignals?: string[];
    /**
     * What the question is about.
     *
     * The relevance decides whether the question may be decided automatically:
     * an offer of work that was not asked for waits for an explicit request.
     */
    relevance?: string;
    /**
     * The decision of the bundle that the question is about.
     *
     * A question that carries a decision belongs to that decision: the
     * deadline of the question is the deadline of the decision, and the
     * status of the decisions names it.
     */
    decisionId?: string;
    /** Current state */
    state: QuestionState;
    /** When created */
    createdAt: Date;
    /** When evaluation is due (for Jev) */
    dueAt?: Date;
    /** When resolved */
    resolvedAt?: Date;
    /** Resolution: "yes", "no", "clarification", or undefined */
    resolution?: "yes" | "no" | "clarification";
    /** Who resolved it */
    resolvedBy?: ResolutionSource;
    /**
     * The local decision of the harness.
     *
     * A local decision is neither an answer of the human nor a decision of
     * the judge: nobody was asked and nobody answered. The question is closed
     * with the resolution, and this field names the decision as a local one.
     */
    localDecision?: "no";
    /** The channel a human answer came from. Unset for a Jev resolution. */
    resolvedChannel?: ResolutionChannel;
    /** The Jev outcome, when the decision was autonomous. */
    jevOutcome?: JevOutcome;
    /** The short reason of the Jev decision. */
    jevReason?: string;
    /** Channel delivery states */
    deliveryState: {
        telegram?: ChannelDeliveryState;
        line?: ChannelDeliveryState;
    };
    /** Whether user was notified */
    userNotified: boolean;
    /** For deduplication: last notified question text */
    lastNotifiedQuestion?: string;
    /** State revision for deduplication */
    revision: number;
}
/**
 * Question detection result
 */
export interface DetectionResult {
    detected: boolean;
    questionText?: string;
    kind?: QuestionKind;
    isRoutine?: boolean;
    /** The typed ask of the detected question. */
    askType?: AskType;
    /** The concrete alternatives of a choice question. */
    alternatives?: string[];
    /** The complete assistant message the question was detected in. */
    contextText?: string;
}
/**
 * The decisions of a message.
 *
 * A message may hold more than one decision: an ask without a question
 * mark, a choice between two concrete actions and a blocker that waits for
 * the owner. The decisions come back one by one, so that a blocked one
 * never hides an eligible one.
 */
export interface DetectedDecisions {
    /** The units of the message. */
    units: DecisionUnit[];
    /** The complete assistant message the decisions were detected in. */
    contextText: string;
}
/**
 * The scope of an autonomous decision.
 *
 * A large or expensive job is not done in one step: the decision may
 * limit itself to a canary that is verified before the work scales up.
 */
export type DecisionScope = "full_scope" | "canary_first" | "none";
/**
 * The structured resolution of an autonomous decision.
 *
 * It is the answer to the question the agent asked: the selected option,
 * the scope and the reasoning. It is never a human answer.
 */
export interface JevResolution {
    /** The option Jev selected for a choice question. */
    selectedOption?: string;
    /** The scope Jev chose. */
    scope?: DecisionScope;
    /** The reasoning of the decision. */
    reasoning?: string;
}
/**
 * Does the message ask for an explicit human authorization?
 *
 * An ask of this kind is never decided autonomously: only the human may
 * authorize it.
 */
export declare function hasExplicitAuthorizationWording(text: string): boolean;
/**
 * The reason codes of the classifier of a temporary deletion.
 */
export declare const TEMPORARY_DELETION_REASONS: {
    /** The question does not ask for a permission. */
    readonly notAPermissionRequest: "not-a-permission-request";
    /** The question does not ask for a deletion. */
    readonly notADeletion: "not-a-deletion";
    /** The question reserves the decision for the human. */
    readonly explicitAuthorization: "explicit-authorization";
    /** The question names a serious operation. */
    readonly seriousOperation: "serious-operation";
    /** The question names no path under the temporary directory. */
    readonly noTemporaryPath: "no-temporary-path";
    /** The question names a path outside the temporary directory. */
    readonly pathOutsideTemporary: "path-outside-temporary-directory";
    /** The question names an operation the harness does not read. */
    readonly unknownOperation: "unknown-operation";
};
/**
 * The verdict of the classifier of a temporary deletion.
 */
export interface TemporaryDeletionRequest {
    /** Does the question ask for the deletion of a path under /tmp? */
    applies: boolean;
    /** Why the request does not qualify, when it does not. */
    reason: string;
}
/**
 * Classify a narrowly scoped deletion of a temporary path.
 *
 * The harness refuses the deletion of a temporary path on its own: the
 * answer is always "No", so neither the judge nor the human is asked. The
 * classifier is deliberately narrow:
 *
 * - the question asks for a permission ("May I …?") and for a deletion,
 * - it names at least one path under the temporary directory,
 * - it names no other path, and
 * - every other word is a filler word.
 *
 * A cleanup that is ambiguous ("clean up /tmp"), a path outside the
 * temporary directory, a mixed operation and an explicit request for an
 * authorization all wait for the human.
 */
export declare function classifyTemporaryDeletionRequest(questionText: string): TemporaryDeletionRequest;
/**
 * The typed ask of a question kind.
 */
export declare function askTypeForKind(kind: QuestionKind): AskType;
/**
 * The typed ask of a detected question.
 *
 * A choice keeps its type: the agent offers concrete alternatives, and a
 * decision may pick one of them. An ask that the message explicitly
 * reserves for the human stays an explicit authorization, also when the
 * message offers alternatives: the reservation of the human wins over the
 * kind of the question.
 */
export declare function computeAskType(kind: QuestionKind, explicitAuthorization: boolean): AskType;
/**
 * Jev evaluation result
 */
export interface JevDecision {
    action: "continue" | "wait" | "clarify" | "stop";
    reason: string;
    eligible: boolean;
    metadata?: Record<string, unknown>;
}
/**
 * Pending Question Controller
 */
export declare class PendingQuestionController {
    private questions;
    private currentQuestion;
    /**
     * The decision units of the last message that was read.
     *
     * The units are the decisions of a message beside the single question
     * that the controller keeps: a mixed handoff holds several decisions and
     * the first one of them is not the whole message.
     */
    private decisionUnits;
    private jevDecisionCallback?;
    private userAnswerCallback?;
    private config;
    constructor(config?: {
        evaluationDelayMs?: number;
        jevEnabled?: boolean;
    });
    /**
     * Set callback for Jev decisions
     */
    onJevDecision(callback: (question: PendingQuestion, decision: JevDecision) => void): void;
    /**
     * Set callback for user answers
     */
    onUserAnswer(callback: (question: PendingQuestion, answer: string) => void): void;
    /**
     * Generate unique request ID
     */
    private generateRequestId;
    /**
     * The decisions of a message, one by one.
     *
     * The single question of the controller is the first decision of the
     * message. This method returns every decision of the message, so that
     * a mixed handoff is not lost: an ask without a question mark, a choice
     * between two concrete actions and a blocker of the owner are three
     * decisions, and the third one must not hide the first two.
     *
     * The units are kept for the caller: they are the bundle that the
     * scheduling of the decisions works on.
     */
    detectDecisions(text: string, options?: {
        sessionId?: string;
        workspacePath?: string;
        jobId?: string;
        /** The complete assistant message the decisions were detected in. */
        contextText?: string;
    }): DetectedDecisions;
    /**
     * The decision units of the last message that was read.
     *
     * The list is empty when no message was read yet, and it is empty when
     * the last message asked nothing: a message without a decision is a
     * real outcome and not a failure.
     */
    getDecisionUnits(): readonly DecisionUnit[];
    /**
     * Detect if text contains a question requiring response
     *
     * The complete assistant message is kept as the context of the question:
     * the sentence that carries the question often leaves out what the agent
     * is really waiting for ("I need your OK before ..."). The risk facts and
     * the decision are derived from the whole message, not from the sentence
     * alone.
     */
    detectQuestion(text: string, options?: {
        sessionId?: string;
        workspacePath?: string;
        jobId?: string;
        /** The complete assistant message the question was detected in. */
        contextText?: string;
    }): DetectionResult;
    /**
     * Check for approval patterns in text without question mark
     * Only triggers if the text is short and looks like a question (no example: prefix)
     */
    private checkApprovalPatterns;
    /**
     * Check if question is quoted or in code block
     */
    private isQuotedOrCode;
    /**
     * Determine question kind
     */
    private determineKind;
    /**
     * Check if it's a routine continuation question
     */
    private isRoutineContinuation;
    /**
     * Create a new pending question
     */
    createQuestion(params: {
        text: string;
        sessionId: string;
        workspacePath: string;
        jobId?: string;
        kind: QuestionKind;
        /** The typed ask of the question. */
        askType?: AskType;
        /** The concrete alternatives of a choice question. */
        alternatives?: string[];
        /** The complete assistant message the question was detected in. */
        contextText?: string;
        /** The deterministic risk facts of the proposed action. */
        risk?: {
            requiresExplicitAuthorization?: boolean;
            destructive?: boolean;
            reversible?: boolean;
            external?: boolean;
            signals?: string[];
        };
        /** What the question is about. */
        relevance?: string;
        /**
         * The deadline of the question.
         *
         * A question that carries a decision waits for the deadline of that
         * decision: the window of the owner is the window of the decision and
         * not a new one.
         */
        dueAt?: Date;
        /** The decision of the bundle that the question is about. */
        decisionId?: string;
    }): PendingQuestion;
    /**
     * Get current pending question
     */
    getCurrentQuestion(): PendingQuestion | null;
    /**
     * Check if there's a pending question
     */
    hasPendingQuestion(): boolean;
    /**
     * Update delivery state for a channel
     */
    updateDeliveryState(channel: "telegram" | "line", delivered: boolean, error?: string): void;
    /**
     * Resolve the current question
     * @param params Resolution parameters including optional requestId to validate
     * @returns true if resolved, false if rejected (no question or ID mismatch)
     */
    resolve(params: {
        resolution: "yes" | "no" | "clarification";
        by: ResolutionSource;
        /** Optional requestId to validate (first-answer-wins) */
        requestId?: string;
        /** The channel a human answer came from. */
        channel?: ResolutionChannel;
        /**
         * Notify the callback of the user answer.
         *
         * A question that is not a question of the work - a proposal of the
         * backlog, for example - is answered by the human without becoming an
         * answer of the request: the callback would clear the wait of the
         * request and steer an answer into the conversation.
         */
        notifyUser?: boolean;
    }): boolean;
    /**
     * Resolve a question with an autonomous Jev decision.
     *
     * The question is closed with `resolvedBy: "jev"`, the outcome is recorded
     * and the Jev callback is notified. No user answer is dispatched: nobody
     * clicked anything.
     *
     * @returns true if the question was closed, false when it was stale or
     *   already answered by a human.
     */
    resolveByJev(requestId: string, outcome: JevOutcome, reason?: string, resolution?: JevResolution): boolean;
    /**
     * Expire the pending question when the decision deadline is reached.
     *
     * The deadline is a terminal path: the question is closed with the safe
     * reason code, the buttons of that request become stale, and the wait
     * state is cleared. A question that is left open here looks like a
     * request that is still waiting - forever.
     *
     * @returns true if the question was expired, false when it was already
     *   answered by a human or closed by a decision.
     */
    expireByTimeout(requestId: string, reason?: string): boolean;
    /**
     * The state of the current question.
     */
    getState(): QuestionState | undefined;
    /**
     * Apply an approval action from a channel to the current question.
     *
     * The action names are the shared callback actions, so Telegram and LINE
     * use the same values and the same resolver. A stale request ID, a
     * duplicate click or a wrong session leaves the running wait untouched.
     */
    applyApproval(action: string, requestId: string, channel: ResolutionChannel, options?: {
        /**
         * Notify the callback of the user answer.
         *
         * A question that is not a question of the work of the request - a
         * proposal of the backlog - is answered without an answer of the
         * request: the callback would clear the wait of the request and steer
         * an answer into the conversation.
         */
        notifyUser?: boolean;
    }): {
        applied: boolean;
        resolution?: "yes" | "no";
        reason?: string;
    };
    /**
     * Close the question with a local decision of the harness.
     *
     * A local decision is not an answer of the human and not a decision of
     * the judge: nobody was asked and nobody answered. The question is closed
     * with the resolution and with the reason code of the local rule, and
     * neither callback is notified - the caller decides what the agent is
     * told.
     *
     * The guards of the other resolutions hold: a stale request ID, a
     * question that was answered already and a question that was closed are
     * refused.
     *
     * @returns true when the question was closed, false when it was stale.
     */
    resolveLocally(requestId: string, resolution: "no", reason: string): boolean;
    /**
     * Is the request ID still actionable?
     *
     * A button of a closed question is stale: it must not resolve another
     * question and it must not clear a running wait.
     */
    isActionable(requestId: string): boolean;
    /**
     * Cancel the current question (e.g., on session switch)
     */
    cancel(reason?: string): void;
    /**
     * Start Jev evaluation
     */
    startEvaluation(): void;
    /**
     * Get pending question by request ID
     */
    getQuestion(requestId: string): PendingQuestion | undefined;
    /**
     * Get all questions
     */
    getAllQuestions(): PendingQuestion[];
    /**
     * Clean up old resolved questions
     */
    cleanup(maxAgeMs?: number): void;
    /**
     * Check if question is answered
     */
    isResolved(): boolean;
    /**
     * Get resolution
     */
    getResolution(): PendingQuestion["resolution"] | undefined;
    /**
     * Check if should suppress completion
     */
    shouldSuppressCompletion(): boolean;
}
export declare function getPendingQuestionController(): PendingQuestionController;
export declare function createPendingQuestionController(config?: {
    evaluationDelayMs?: number;
    jevEnabled?: boolean;
}): PendingQuestionController;
//# sourceMappingURL=pending-question.d.ts.map