/**
 * The alternatives of a choice.
 *
 * The alternatives of a decision are what the decision has to choose
 * between, so they must be concrete: "the current staging state is
 * intended" is an alternative, "is the current staging state intended?" is
 * not.
 *
 * The helper lives in its own module because the extraction of the
 * decision units and the controller of the pending question share it: one
 * implementation, no import cycle.
 */
/** Is the character whitespace? */
export declare function isSpace(character: string | undefined): boolean;
/**
 * Extract the alternatives of a choice question.
 *
 * The result is what the decision has to choose between, so it must be
 * concrete: "the current staging state is intended" is an alternative,
 * "is the current staging state intended?" is not. An empty or unusable
 * half means the question is not a choice after all.
 */
export declare function extractAlternatives(question: string): string[];
//# sourceMappingURL=alternatives.d.ts.map