/**
 * The recommendation provenance of an option.
 *
 * The agent that offers alternatives often says which one it prefers. That
 * statement is evidence, and it is evidence about ONE option: a marker that
 * belongs to another option must never be attributed to this one.
 *
 * The provenance is therefore per option and structured, so the evaluation
 * can weigh it without reading the whole message again.
 */
/** How strongly the source recommends an option. */
export type RecommendationKind = 
/** The source recommends the option without a condition. */
"explicit"
/** The source suggests the option under a condition. */
 | "conditional"
/** The source says nothing about the option. */
 | "none";
/** The recommendation provenance of one option. */
export interface OptionRecommendation {
    /** How strongly the source recommends the option. */
    kind: RecommendationKind;
    /**
     * The condition of a conditional recommendation.
     *
     * The condition is what the source named as the reason of the
     * suggestion ("to preserve the optical size"). It is empty when the
     * source gave none.
     */
    condition?: string;
    /** The wording the provenance was read from. */
    evidence?: string;
}
/**
 * The option the recommendation belongs to.
 *
 * The extractor needs the region of the option in the source, so that a
 * marker of another option is never attributed to this one.
 */
export interface RecommendationOptionInput {
    /** The stable id of the option: `option_1`, `option_2`, ... */
    id: string;
    /** The label of the option, unchanged. */
    label: string;
    /** The tokens that name the option in prose. */
    mentionAnchors: string[];
    /**
     * The region of the option in the source message.
     *
     * The region covers the header of the option and the text that follows
     * it until the next option starts. The region is empty when the option
     * has no header of its own.
     */
    region?: {
        start: number;
        end: number;
    };
}
/** The input of the extractor. */
export interface RecommendationExtractionInput {
    /** The complete assistant message the question was detected in. */
    source: string;
    /** The options, with their region in the source. */
    options: RecommendationOptionInput[];
}
/**
 * Read the recommendation provenance of every option.
 *
 * The rules are:
 *
 * - A marker inside the region of an option is that option's evidence.
 * - A marker in a text that names one option is the evidence of that
 *   option; a marker in a text that names several options is a conditional
 *   statement about each of them, because the wording does not say which
 *   one it recommends.
 * - An explicit recommendation is stronger than a conditional one, so a
 *   later conditional suggestion never overwrites an earlier explicit
 *   recommendation.
 */
export declare function extractOptionRecommendations(input: RecommendationExtractionInput): Map<string, OptionRecommendation>;
/**
 * The preference weight of a provenance.
 *
 * The weight orders the options for the evaluation: an explicit
 * recommendation outweighs a conditional one, and a conditional one
 * outweighs nothing.
 */
export declare function recommendationWeight(recommendation: OptionRecommendation | undefined): number;
/**
 * Does the condition of a recommendation match the goal of the request?
 *
 * A conditional recommendation is only a preference when its condition is
 * the thing the request asked for. The comparison is a bounded overlap of
 * the content words: an empty condition never matches, because a condition
 * that was not read is not a condition.
 */
export declare function conditionMatchesGoal(condition: string | undefined, goal: string | undefined): boolean;
//# sourceMappingURL=recommendation.d.ts.map