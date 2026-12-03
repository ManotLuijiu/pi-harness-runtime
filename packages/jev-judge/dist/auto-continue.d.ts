/**
 * Auto-Continue Judge - Agent decision making when user is unavailable
 *
 * Uses Jev to decide whether an agent should continue autonomously
 * when waiting for user input that may not come.
 *
 * Scenario: Agent completes 2/5 tasks, asks "Continue?" User asleep.
 * Jev decides: proceed, wait, or proceed with caution.
 */
import { JevJudge } from "./index.js";
import type { JevJudgeConfig } from "./types.js";
import { type OptionRecommendation } from "./recommendation.js";
/**
 * Task tracking state
 */
export interface TaskState {
    completedTasks: string[];
    remainingTasks: string[];
    totalTasks: number;
    waitTimeMinutes: number;
    userResponded: boolean;
    lastUserActivity?: Date;
    sessionStartTime: Date;
    /** The moment the question was asked (the wait is measured from it). */
    questionAskedAt?: Date;
    /** The bounded decision context (question, risk, task state). */
    context?: DecisionContext;
}
/**
 * The typed outcome of a decision.
 *
 * It is not the same shape as a human answer: an autonomous decision is
 * never reported as a user "yes".
 */
export type DecisionOutcome = "approve" | "reject" | "wait" | "proceed_with_caution";
/**
 * The scope of an autonomous decision.
 *
 * A large or expensive job is not done in one step: the decision may limit
 * itself to a canary that is verified before the work scales up. The type
 * mirrors the one of the notification package - the scope travels from the
 * decision to the pending question.
 */
export type DecisionScope = "full_scope" | "canary_first" | "none";
/**
 * The pending question Jev has to decide about.
 *
 * Without it Jev can only see progress, not what the agent asked permission
 * to do.
 */
export interface PendingQuestionContext {
    /** The canonical request ID. */
    requestId: string;
    /** The complete question text. */
    text: string;
    /** The detected kind of the question. */
    kind: "routine" | "approval" | "choice" | "clarification" | "explicit";
    /** The typed ask of the question. */
    askType?: "approval" | "choice" | "clarification" | "explicit_authorization" | "routine";
    /** The concrete alternatives of a choice question. */
    alternatives?: string[];
    /** The complete assistant message the question was detected in. */
    contextText?: string;
    /** The exact action the agent proposes. */
    proposedAction?: string;
    /** What happens when the question is approved. */
    consequence?: string;
    /** Does the action need an explicit human authorization? */
    requiresExplicitAuthorization?: boolean;
    /** Does the action destroy or overwrite something? */
    destructive?: boolean;
    /** Does the action leave the machine (network, mail, deploy)? */
    external?: boolean;
    /** Can the action be undone? */
    reversible?: boolean;
}
/**
 * The bounded context of a decision.
 *
 * Everything is bounded on purpose: an unbounded todo transcript makes the
 * evaluation input large and expensive without making it better.
 */
export interface DecisionContext {
    question?: PendingQuestionContext;
    /** The task the session is working on right now. */
    currentTask?: string;
    /** 0..1 */
    completionRatio?: number;
    totalTasks?: number;
    completedTasks?: number;
    /** What blocks the work. */
    blockers?: string[];
    /** The next relevant tasks. */
    nextTasks?: string[];
    /** The state of the last validation run. */
    validationStatus?: string;
    /** How long the question is already waiting. */
    waitedMinutes?: number;
    /** When the decision has to be made. */
    deadlineMinutes?: number;
    /** When the user was last active. */
    lastUserActivity?: Date;
}
/** How many task titles reach the evaluation. */
export declare const MAX_LISTED_TASKS = 10;
/** How much of the question text reaches the evaluation. */
export declare const MAX_QUESTION_CHARS = 2000;
/**
 * The deterministic part of a decision.
 *
 * Jev proposes an outcome, this function decides what is actually allowed.
 * The rules live in code and not in a prompt: a clarification is never
 * turned into an approval of a guessed interpretation, and an action that
 * needs an explicit human authorization or that cannot be undone is never
 * approved autonomously.
 */
export interface DecisionPolicyResult {
    outcome: DecisionOutcome;
    /** The rule that changed the outcome, when one did. */
    appliedRule?: string;
    reason: string;
}
export interface DecisionPolicyOptions {
    /** The confidence an autonomous approval needs. */
    confidenceThreshold?: number;
    /** The confidence a cautious approval needs (lower than the approval threshold). */
    cautionThreshold?: number;
    /** The confidence of the proposed outcome. */
    confidence?: number;
    /** The option the evaluation selected for a choice question. */
    selectedOption?: string;
    /** The scope the evaluation selected. */
    scope?: DecisionScope;
}
/** The confidence an autonomous approval needs by default. */
export declare const DEFAULT_PROCEED_THRESHOLD = 0.7;
/** The confidence a cautious approval needs by default. */
export declare const DEFAULT_CAUTION_THRESHOLD = 0.5;
/**
 * Is the value a known outcome?
 *
 * The evaluation returns the outcome as a free-text choice: an unknown
 * value is ignored instead of being guessed.
 */
export declare function isDecisionOutcome(value: unknown): value is DecisionOutcome;
/**
 * Is the value a known scope?
 *
 * An unknown scope is ignored instead of being guessed: a decision without
 * a scope keeps the default scope of the outcome.
 */
export declare function isDecisionScope(value: unknown): value is DecisionScope;
/**
 * The index of the alternative a criterion name stands for.
 *
 * The criteria of the choice question are named "option_1", "option_2", ...
 * so the picked name maps back to the alternative the agent offered. An
 * unknown name (for example "none_of_these") has no alternative.
 */
export declare function optionIndex(name: string): number;
/**
 * Combine the threshold outcome with the structured outcome of the
 * evaluation.
 *
 * The evaluation may only tighten the decision: a rejection stays a
 * rejection, a wait stays a wait, and an approval never beats the
 * thresholds.
 */
export declare function tightenOutcome(thresholdOutcome: DecisionOutcome, proposed: DecisionOutcome | undefined): DecisionOutcome;
/**
 * Are the risk facts of the proposed action unknown?
 *
 * A question without a kind and without a single known risk fact cannot be
 * judged: the policy waits for the human instead of continuing on a guess.
 */
export declare function hasUnknownRiskFacts(question: PendingQuestionContext): boolean;
export declare function applyDecisionPolicy(proposed: DecisionOutcome, context: DecisionContext | undefined, options?: DecisionPolicyOptions): DecisionPolicyResult;
/**
 * What the runtime does with a Jev outcome.
 *
 * - `continue`: the work resumes with a steer to the agent.
 * - `pause`: the work stops and waits for a human.
 * - `discard`: the decision was stale and must not change anything.
 * - `wait`: the question stays open for a later decision.
 */
export type OutcomeApplication = "continue" | "pause" | "discard" | "wait";
/**
 * Decide what a Jev outcome means for the running work.
 *
 * `requestClosed` tells whether the pending question was still open and
 * could be closed with the Jev decision. A closed question is the only
 * proof that nobody answered in the meantime: when the request was already
 * answered by a human the Jev decision is stale, and a stale decision must
 * never continue the work.
 *
 * The rule is deterministic: only a successfully closed request may continue
 * or pause the work, and a rejection never continues it.
 */
export declare function decideOutcomeApplication(outcome: DecisionOutcome, requestClosed: boolean): OutcomeApplication;
/**
 * The options of a choice, with their recommendation provenance.
 *
 * The preference is a ranking among the options that the source
 * recommends. It says nothing about the eligibility of an option: the
 * policy decides that, and it decides it after the preference.
 */
export interface PreferenceOption {
    /** The alternative the agent offered. */
    alternative: string;
    /** The provenance of the option, when the source has one. */
    recommendation?: OptionRecommendation;
}
/**
 * The result of the preference.
 */
export interface PreferenceResult {
    /** The option the preference selected, when it selected one. */
    option?: string;
    /**
     * The position of the selected option in the ranked array.
     *
     * The position is carried, so the caller never has to find the option
     * again by its text: two alternatives may carry the same text.
     */
    index?: number;
    /** The provenance of the selected option. */
    recommendation?: OptionRecommendation;
    /** The rule that changed the selection. */
    rule?: string;
}
/**
 * The preference of the source, among the options it recommends.
 *
 * The rules are:
 *
 * - An explicit recommendation outweighs a conditional one.
 * - A conditional recommendation counts only when its condition matches
 *   the goal of the request: a suggestion for a goal the request does not
 *   have is not a preference for this request.
 * - An option the source says nothing about is not preferred, but it is
 *   never excluded either: the preference only ranks what the source
 *   recommends.
 * - Two options with the same weight are not resolved by the preference.
 *   The goal of the request decides, and the preference never guesses.
 */
export declare function applyRecommendationPreference(options: PreferenceOption[], goal: string | undefined): PreferenceResult;
/**
 * Auto-Continue decision
 */
export interface AutoContinueDecision {
    action: "proceed" | "wait" | "proceed_with_caution" | "reject";
    /** The typed outcome after the policy was applied. */
    outcome: DecisionOutcome;
    probability: number;
    riskLevel: "minimal" | "low" | "medium" | "high" | "critical";
    reasoning: string;
    urgency: "critical" | "high" | "normal" | "low";
    estimatedImpact: "minimal" | "moderate" | "significant" | "major";
    confidence: "high" | "medium" | "low";
    waitRecommendation?: number;
    /** The policy rule that changed the outcome, when one did. */
    policyApplied?: string;
    /** The option the evaluation selected for a choice question. */
    selectedOption?: string;
    /**
     * The position of the selected option in the evaluated alternatives.
     *
     * The position is carried, so the letter of the option is derived from
     * the place of the option and never from the text of its alternative.
     * It is empty when the evaluation selected no option.
     */
    selectedOptionIndex?: number;
    /**
     * The recommendation provenance of the selected option.
     *
     * It is evidence of the preference of the source, not a permission:
     * it never overrode a requirement of the policy.
     */
    optionRecommendation?: OptionRecommendation;
    /**
     * The rule that changed the selection of the decision.
     *
     * It names the rule that made the decision pick another option than
     * the evaluation did. It is empty when the evaluation chose the
     * option itself.
     */
    preferenceApplied?: string;
    /** The scope the evaluation selected. */
    scope?: DecisionScope;
    /**
     * The evaluation failed.
     *
     * A failed evaluation is not a decision: the outcome above is only the
     * fallback of the failure, and the runtime must not record it as a
     * decision of Jev.
     */
    evaluationError?: {
        kind: "provider" | "unknown";
        message: string;
    };
}
/**
 * Auto-Continue Judge configuration
 */
export interface AutoContinueConfig extends JevJudgeConfig {
    /** Minimum probability to auto-proceed (default: 0.7) */
    proceedThreshold?: number;
    /** Minimum probability to proceed with caution (default: 0.5) */
    cautionThreshold?: number;
    /** Maximum wait time before force decision (default: 30 minutes) */
    maxWaitMinutes?: number;
    /** Default action if Jev fails (default: "wait") */
    fallbackAction?: "proceed" | "wait" | "proceed_with_caution";
}
/**
 * Auto-Continue Judge
 *
 * Judges whether an agent should continue autonomously when user is unavailable.
 * Integrates with pi-coding-agent hooks for automatic decision making.
 */
export declare class AutoContinueJudge {
    private jev;
    private config;
    constructor(config: AutoContinueConfig, judge?: JevJudge);
    /**
     * Judge whether to continue or wait
     */
    decide(taskState: TaskState): Promise<AutoContinueDecision>;
    /**
     * The risk of the option the evaluation selected.
     *
     * The option carries its own action, and that action can be riskier than
     * the question that offered it. An option that needs an explicit human
     * authorization is not decided autonomously, whatever the evaluation
     * proposed.
     */
    private applySelectedOptionRisk;
    /**
     * Apply the preference of the source to the selection.
     *
     * The preference never decides: it names the option the source
     * recommends, and the policy judges that option afterwards. A selection
     * the evaluation made itself is kept: the preference only fills a
     * selection that is missing.
     */
    private applyPreference;
    /**
     * Apply the deterministic policy to a proposed decision.
     *
     * The policy is code, not a prompt: it decides what is actually allowed,
     * and it records which rule changed the outcome.
     */
    private applyPolicy;
    /**
     * Quick decision - simple yes/no to proceed
     */
    shouldContinue(taskState: TaskState): Promise<{
        shouldContinue: boolean;
        probability: number;
        confidence: string;
    }>;
    /**
     * Build state for Jev
     */
    private buildState;
    /**
     * Build decision from Jev result
     */
    private buildDecision;
    /**
     * Convert score to risk level
     */
    private scoreToRiskLevel;
    /**
     * Fallback decision when Jev fails
     */
    private fallbackDecision;
}
/**
 * Is the question old enough for an autonomous decision?
 *
 * The threshold belongs to the caller: the judge is only asked once the
 * question waited long enough.
 */
export declare function isEligibleForDecision(waitedMinutes: number, minWaitMinutes: number): boolean;
/**
 * The bounded evaluation input of a decision.
 *
 * It carries the question Jev has to decide about, the risk of the proposed
 * action and the relevant task state - and nothing that grows without a
 * bound.
 */
export declare function buildDecisionState(taskState: TaskState): Record<string, unknown>;
/**
 * Helper: Create task state from todo list
 *
 * The wait is measured from the moment the question was asked. The last
 * activity of the user is only the fallback: a session that coded for twenty
 * minutes and then waited five minutes for an answer must not tell the
 * evaluation that it waited twenty-five minutes.
 */
export declare function createTaskState(completedTasks: string[], remainingTasks: string[], lastUserActivity?: Date, sessionStartTime?: Date, context?: DecisionContext, options?: TaskStateOptions): TaskState;
/**
 * The optional facts of a task state.
 */
export interface TaskStateOptions {
    /**
     * The moment the question was asked.
     *
     * The wait is measured from it, so the countdown, the evaluation and the
     * fallback of the judge see the same time.
     */
    questionAskedAt?: Date;
    /** The clock. The tests drive it. */
    now?: () => number;
}
//# sourceMappingURL=auto-continue.d.ts.map