/**
 * Ontology Pilot - Evaluation
 *
 * The same twenty questions are answered twice: once with the raw documents
 * and once with the raw documents plus the extracted facts. Both arms use
 * the same answer model, the same prompt, the same settings and the same
 * total context budget.
 *
 * The adoption threshold of the plan: at least three more correctly cited
 * answers out of twenty, with no increase in unsupported claims and no
 * increase in false answers to the unanswerable questions.
 */
import { type Answerer, type ContextBlock } from "./answer.js";
import { type CorpusQuestion } from "./corpus.js";
/** The arms of the evaluation. */
export type Arm = "raw" | "facts";
/** The cited block of an answer, with the place it comes from. */
export interface CitedLocation {
    /** The id of the block. */
    id: string;
    /** The source of the block, empty when the id names no block. */
    source?: string;
    /** The first line of the block in its source. */
    startLine?: number;
    /** The last line of the block in its source. */
    endLine?: number;
    /** The text of the block, so that a reviewer can judge the citation. */
    excerpt?: string;
}
/** One repetition of one question. */
export interface Repetition {
    /** The answer of the model. */
    answer: string;
    /** The blocks the answer cited, with their place in the source. */
    citations: CitedLocation[];
    /** The answer was correct and correctly cited. */
    correct: boolean;
    /** The answer named the claims and cited a block that supports them. */
    answered: boolean;
    /** The claims of the answer without a source. */
    unsupportedClaims: number;
    /** The claims of the answer that a passage denies. */
    contradictedClaims: number;
    /** The citations that name no block or a source the claims do not allow. */
    wrongCitations: string[];
    /** The answer names a concrete answer to an unanswerable question. */
    falseAnswer: boolean;
    /** The tokens of the context of the question. */
    contextTokens: number;
    /** The cost of the call. */
    costUsd: number;
}
/** The outcome of one question in one arm. */
export interface QuestionOutcome {
    id: string;
    type: CorpusQuestion["type"];
    prompt: string;
    correct: boolean;
    /** The answer named the claims and cited a block that supports them. */
    answered: boolean;
    /** How many of the repetitions were correct. */
    correctRuns: number;
    /** How many of the repetitions were answered. */
    answeredRuns: number;
    /** How many repetitions the arm answered. */
    runs: number;
    /** The model calls of the question. */
    calls: number;
    unsupportedClaims: number;
    /** The claims the answer denied. */
    contradictedClaims: number;
    /** The claims the answer did not make. */
    missingClaims: number;
    missingCitations: number;
    wrongCitations: string[];
    falseAnswer: boolean;
    citations: string[];
    answer: string;
    /** Every repetition of the question, with its answer and its citations. */
    repetitions: Repetition[];
    contextTokens: number;
    inputTokens: number;
    outputTokens: number;
    costUsd: number;
    durationMs: number;
}
/** The result of one arm. */
export interface ArmResult {
    arm: Arm;
    outcomes: QuestionOutcome[];
    /** The answers that were correct and correctly cited. */
    correctlyCited: number;
    /** The answers that named the claims and cited a block that supports them. */
    answered: number;
    /** The correctly cited answers of every repetition. */
    perRepetition: number[];
    /** How many repetitions the arm answered. */
    repetitions: number;
    /** The counts by question type. */
    byType: Record<string, {
        total: number;
        correct: number;
    }>;
    /** The claims that were asserted without a supporting citation. */
    unsupportedClaims: number;
    /** The claims that the answers denied. */
    contradictedClaims: number;
    /** The claims that the answers did not make. */
    missingClaims: number;
    /** The claims that were asserted without any citation. */
    missingCitations: number;
    /** The citations that pointed outside the allowed sources. */
    wrongCitations: number;
    /** The false answers to the unanswerable questions. */
    falseAnswers: number;
    /** The tokens of the context of all questions. */
    contextTokens: number;
    /** The model calls of the arm. */
    modelCalls: number;
    /** The cost of the arm, in dollars. */
    costUsd: number;
    /** How long the arm took. */
    durationMs: number;
}
/** Why a question was lost in the facts arm. */
export interface Miss {
    id: string;
    /** The question the arm got wrong. */
    prompt: string;
    /** Where the loss came from. */
    cause: "extraction" | "selection" | "generation";
}
/** The result of the evaluation. */
export interface EvaluationResult {
    raw: ArmResult;
    facts: ArmResult;
    /** The threshold of the plan and whether the run reached it. */
    threshold: {
        requiredGain: number;
        gain: number;
        unsupportedOk: boolean;
        falseAnswersOk: boolean;
        passed: boolean;
        /** The reasons why the run cannot decide. */
        inconclusive: string[];
    };
    /** The recommendation of the run. */
    recommendation: "adopt" | "keep_experimental" | "inconclusive";
    /** The questions the facts arm lost. */
    misses: Miss[];
    /** What the extraction did. */
    extraction: {
        status: string;
        reason?: string;
        durationMs: number;
        facts: number;
        diagnostics: number;
    };
    /** The answerer of the run. */
    answerer: string;
    /** The prompt both arms used. */
    systemPrompt: string;
    /** The questions with their labels, so that the artifact is enough to review. */
    questions: CorpusQuestion[];
}
/** The options of an evaluation. */
export interface EvaluationOptions {
    /** The path of the pinned CLI. */
    cliPath: string;
    /** The root of the corpus. */
    corpusRoot?: string;
    /** The token budget of both arms. */
    maximumTokens?: number;
    /** The answerer of both arms. */
    answerer?: Answerer;
    /** The revision of the exports. */
    revision?: string;
    /** The file that holds the fact ids of the last run. */
    statePath?: string;
    /** How many times every arm answers every question. */
    repetitions?: number;
}
/** The result of one arm and the context of every question. */
export interface ArmRun {
    result: ArmResult;
    /** The blocks of every question, by question id. */
    blocksByQuestion: Map<string, ContextBlock[]>;
}
/** Run the evaluation of the pilot. */
export declare function runEvaluation(options: EvaluationOptions): Promise<EvaluationResult>;
//# sourceMappingURL=evaluate.d.ts.map