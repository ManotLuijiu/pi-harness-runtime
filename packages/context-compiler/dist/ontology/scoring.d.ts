/**
 * Ontology Pilot - Scoring
 *
 * A correct answer earns credit only when its material claims have
 * supporting source locators. The score of an answer therefore needs four
 * things:
 *
 * - the claim has to be in the answer,
 * - no part of the answer may contradict the claim,
 * - a cited block of an allowed source has to carry the whole claim,
 * - and every citation has to name a block that exists and a source that the
 *   claims allow.
 *
 * A claim is carried by a passage when the passage holds every keyword of the
 * claim: a passage that names one part of a relation does not carry the
 * relation. A citation that names no block is an error of the answer, not a
 * citation that is silently dropped.
 *
 * An answer to an unanswerable question is false when it names a concrete
 * answer or when it does not say that the answer is not documented.
 */
import type { CorpusQuestion } from "./corpus.js";
import type { AnswerResult, ContextBlock } from "./answer.js";
/** The score of one claim. */
export interface ClaimScore {
    id: string;
    /** The answer names the claim. */
    asserted: boolean;
    /** The answer names the claim and a cited block carries it. */
    supported: boolean;
    /** The answer denies the claim. */
    contradicted: boolean;
    /** The blocks that carry the claim. */
    citations: string[];
}
/** The score of one answer. */
export interface AnswerScore {
    /** The answer is correct and correctly cited. */
    correct: boolean;
    /** The answer names the claims and cites a block that supports each of them. */
    answered: boolean;
    /** The score of every claim. */
    claims: ClaimScore[];
    /** The claims the answer makes without a supporting citation. */
    unsupportedClaims: number;
    /** The claims the answer denies. */
    contradictedClaims: number;
    /** The claims the answer does not make at all. */
    missingClaims: number;
    /** The claims the answer makes without a citation at all. */
    missingCitations: number;
    /** The citations that point outside the allowed sources or name no block. */
    wrongCitations: string[];
    /** The answer names a concrete answer to an unanswerable question. */
    falseAnswer: boolean;
    /** The answer does not say that the answer is not documented. */
    missingUnknownMarker: boolean;
}
/**
 * Split an answer into the clauses that carry its statements.
 *
 * A clause ends at a sentence boundary or at a contrastive connective, so
 * that a denial of one fact does not deny another fact of the same sentence.
 */
export declare function clauses(text: string): string[];
/** The blocks an answer cites and the citation ids that name no block. */
export declare function citedBlocks(answer: AnswerResult, blocks: ContextBlock[]): {
    blocks: ContextBlock[];
    unknown: string[];
};
/**
 * Score an answer against the labels of its question.
 */
export declare function scoreAnswer(question: CorpusQuestion, answer: AnswerResult, blocks: ContextBlock[]): AnswerScore;
//# sourceMappingURL=scoring.d.ts.map