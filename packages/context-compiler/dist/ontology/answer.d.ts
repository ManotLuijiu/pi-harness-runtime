/**
 * Ontology Pilot - Answering
 *
 * Both arms of the evaluation answer the same question with the same prompt
 * and the same model. The only difference is the context: the raw arm sees
 * the documents, the facts arm sees the documents and the extracted facts.
 */
/** One block of the context the answerer sees. */
export interface ContextBlock {
    /** The id of the block, e.g. `S1`. */
    id: string;
    /** The file the block comes from. */
    source: string;
    /** The text of the block. */
    content: string;
    /** The kind of the candidate the block came from. */
    kind: string;
    /** The trust of the candidate the block came from. */
    trust: string;
    /** The first line of the block in its file. */
    startLine?: number;
    /** The last line of the block in its file. */
    endLine?: number;
}
/** What the answerer gets. */
export interface AnswerRequest {
    question: string;
    blocks: ContextBlock[];
}
/** What the answerer returns. */
export interface AnswerResult {
    /** The answer of the model. */
    text: string;
    /** The ids of the blocks the answer cites. */
    citations: string[];
    /** The model that answered. */
    model: string;
    /** The number of model calls the answer took. */
    calls: number;
    /** The tokens the answer took. */
    inputTokens: number;
    outputTokens: number;
    /** What the answer cost, in dollars. */
    costUsd: number;
    /** How long the answer took. */
    durationMs: number;
}
/** An answerer. */
export type Answerer = (request: AnswerRequest) => Promise<AnswerResult>;
/** The system prompt of the pilot. It is the same for both arms. */
export declare const ANSWER_SYSTEM_PROMPT: string;
/** The instruction of the pilot. It is the same for both arms. */
export declare const ANSWER_INSTRUCTION: string;
/** Build the prompt of a question. */
export declare function buildPrompt(request: AnswerRequest): string;
/** Read the cited block ids out of an answer. */
export declare function parseCitations(text: string): string[];
//# sourceMappingURL=answer.d.ts.map