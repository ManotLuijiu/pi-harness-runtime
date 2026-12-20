/**
 * Ontology Pilot - Model answerer
 *
 * The answer model of the pilot. Both arms use the same model, the same
 * prompt and the same settings, so the only difference between them is the
 * context.
 *
 * The credential never leaves the machine: it is read from the key file or
 * from the agent store, and it is never written into an artifact.
 */
import { type AnswerRequest, type AnswerResult, type ContextBlock } from "./answer.js";
/** The settings of the answer model. */
export interface ModelSettings {
    /** The base URL of the Anthropic-compatible endpoint. */
    baseUrl: string;
    /** The model that answers. */
    model: string;
    /** The largest number of tokens of an answer. */
    maxTokens: number;
    /** The temperature of the answer. */
    temperature: number;
    /** The price of an input token, in dollars. */
    inputCostPerToken: number;
    /** The price of an output token, in dollars. */
    outputCostPerToken: number;
}
/** The default settings of the pilot. */
export declare const DEFAULT_MODEL_SETTINGS: ModelSettings;
/**
 * Read the API key of the answer model.
 *
 * The key file of the harness comes first, the agent store is the fallback.
 */
export declare function readModelKey(): string | undefined;
/** The largest block of context that the model receives, in characters. */
export declare const MAX_BLOCK_CHARACTERS: number;
/** The largest context that the model receives, in characters. */
export declare const MAX_CONTEXT_CHARACTERS: number;
/**
 * Check the context before it leaves the machine.
 *
 * The loader of the corpus already keeps the corpus inside its root, and the
 * hosted model must not receive more than the declared limits.
 */
export declare function checkContext(blocks: ContextBlock[]): void;
/**
 * Build an answerer that calls the model.
 *
 * The caller gets the same model, the same prompt and the same settings in
 * both arms.
 */
export declare function modelAnswerer(settings?: ModelSettings): (request: AnswerRequest) => Promise<AnswerResult>;
//# sourceMappingURL=answer-model.d.ts.map