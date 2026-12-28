/**
 * The decision units of a message.
 *
 * A message that mixes a decision with the rest of the work holds more
 * than one decision: "say the word and I repair the receiver race" beside
 * "commit them or leave them in the index" beside a blocker that waits for
 * the owner. The controller of the pending question reads one question at a
 * time, so it never sees the other decisions of such a message, and the
 * risk and the authorization of the whole message fall over every unit.
 *
 * This module extracts the units of a message separately. Every unit owns
 * its own span, its own concrete action, its own alternatives, its own
 * local context and its own kind, so that the authorization and the risk
 * of a unit are decided on the action of that unit and not on a sentence
 * of another one.
 *
 * The extraction is bounded: the text that is read is capped, the number
 * of the units is capped, and every scan is linear.
 */
/** The kind of a decision unit. */
export type DecisionUnitKind = "choice" | "approval" | "clarification";
/** A decision of a message, with everything that belongs to it. */
export interface DecisionUnit {
    /**
     * The stable id of the unit.
     *
     * The id is derived from the text of the unit, so the same decision
     * keeps its id across a reload and across the turns of a session. The
     * session and the request generation scope it further.
     */
    id: string;
    /** The kind of the decision. */
    kind: DecisionUnitKind;
    /** The sentence that carries the decision. */
    text: string;
    /** The span of the sentence in the message. */
    span: {
        start: number;
        end: number;
    };
    /**
     * The concrete action the unit is about.
     *
     * An action is never empty: a unit without an action is not a
     * decision, it is a remark.
     */
    action: string;
    /** The explicit alternatives of the unit (a choice has two). */
    alternatives: string[];
    /** The local context of the unit: the section it lives in. */
    context: string;
    /** The heading of the section the unit lives in. */
    section?: string;
    /** Did the unit carry a question mark? */
    explicit: boolean;
    /**
     * The recommendation that belongs to the unit.
     *
     * A recommendation is a suggestion, not an authorization: the
     * authorization of a unit is decided on the action and on the rules
     * that cover it, never on a recommendation.
     */
    recommendation?: string;
    /** The conditions under which the recommendation holds. */
    conditions?: string[];
    /** The generation of the request the unit belongs to. */
    requestGeneration?: number;
    /** The Todo items the unit is about. */
    relatedTodoIds?: number[];
    /** The durable issues the unit is about. */
    relatedIssueIds?: string[];
    /**
     * The grounding of the action.
     *
     * "grounded" means that the action names its own target. "ambiguous"
     * means that the action uses a reference ("them") and the files of the
     * section may resolve it. "unresolved" means that an ambiguous
     * reference has no file to resolve it: the uncertainty is preserved
     * instead of a guess.
     */
    grounding?: "grounded" | "ambiguous" | "unresolved";
    /** The files of the section that may resolve an ambiguous reference. */
    contextFiles?: string[];
}
/** The bounds of the extraction. */
export interface DecisionUnitOptions {
    /** The longest text that is read. */
    maxTextLength?: number;
    /** The most units that are returned. */
    limit?: number;
}
/**
 * A question that the agent asks itself and not the human.
 *
 * A report carries such questions as asides ("the test files (do they prove
 * the behaviour?)") and as list items that it answers on the same line ("- Is
 * it a defect? The guard says so."). Nobody can answer them, so a wait for the
 * answer would hold the work for nothing.
 *
 * The rule is narrow on purpose: a question that speaks to the reader, and a
 * question in a script that the rule cannot read, always count as real.
 *
 * @param text the message
 * @param start where the sentence of the question starts
 * @param end the position of its question mark
 */
export declare function isRhetoricalQuestion(text: string, start: number, end: number): boolean;
/**
 * The decision units of a message.
 *
 * The units come back in the order of the message, each one with its own
 * span, its own action, its own alternatives and its own local context.
 * A message without a decision yields no unit: the outcome of a message
 * that asks nothing is a real outcome and not a failure.
 */
export declare function extractDecisionUnits(text: string, options?: DecisionUnitOptions): DecisionUnit[];
/**
 * The decision units that carry a concrete action choice.
 *
 * A choice is the decision that a model may take without the owner: the
 * alternatives are known, so the decision is a selection and not a
 * question.
 */
export declare function choiceUnits(units: readonly DecisionUnit[]): DecisionUnit[];
//# sourceMappingURL=decision-units.d.ts.map