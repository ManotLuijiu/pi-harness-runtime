/**
 * Ontology Pilot - Extractive answerer
 *
 * A deterministic answerer for the runs without an answer model. It picks the
 * blocks that share the most words with the question and quotes the lines
 * that carry the answer.
 *
 * The answerer measures how easily the evidence can be sourced, not how well
 * a model reasons. The report says so, and the model answerer is the one
 * that decides the adoption.
 */
import { type AnswerRequest, type AnswerResult } from "./answer.js";
/** The words of a question that carry meaning. */
export declare function keywordsOf(question: string): string[];
/** The answerer. */
export declare function extractiveAnswer(request: AnswerRequest): Promise<AnswerResult>;
//# sourceMappingURL=answer-extractive.d.ts.map