/**
 * Ontology Pilot - Runner
 *
 * The pilot runs end to end: it reads the corpus, extracts the facts with
 * the pinned CLI, validates them, maps them onto context candidates, follows
 * one explicit relationship query and hands everything to the context
 * compiler.
 *
 * When the extraction is not available the reason is reported and the
 * raw-document run still works.
 */
import { type CompiledContextOutput } from "../compiler.js";
import type { ContextCandidate } from "../types.js";
import { type Corpus, type CorpusTable } from "./corpus.js";
import { type ExtractionLimits } from "./extract.js";
import { type QueryMatch } from "./query.js";
import { type Diagnostic, type Fact } from "./validate.js";
/** The options of a pilot run. */
export interface PilotOptions {
    /** The path of the pinned CLI. */
    cliPath: string;
    /** The root of the corpus. */
    corpusRoot?: string;
    /** The revision of the exports, e.g. `rev2`. */
    revision?: string;
    /** The entity the lookup starts at, an id or a display name. */
    query?: string;
    /** The token budget of the compilation. */
    maximumTokens?: number;
    /** The limits of the extraction. */
    limits?: Partial<ExtractionLimits>;
    /** Run without the extraction, with the raw documents only. */
    rawOnly?: boolean;
    /** The file that holds the fact ids of the last run. */
    statePath?: string;
}
/** The result of a pilot run. */
export interface PilotResult {
    /** `ok` when the extraction worked, `unavailable` when it did not. */
    status: "ok" | "unavailable";
    /** The reason of an unavailable extraction. */
    reason?: string;
    /** The code of an unavailable extraction. */
    code?: string;
    /** The facts that were admitted. */
    facts: Fact[];
    /** The facts that were excluded, with the reason. */
    diagnostics: Diagnostic[];
    /** The result of the relationship lookup. */
    lookup?: {
        match: QueryMatch;
        hops: number;
        factIds: string[];
    };
    /** The candidates that were handed to the compiler. */
    candidates: ContextCandidate[];
    /** The compiled context. */
    compiled?: CompiledContextOutput;
    /** The facts of the last run that are not in this run. */
    removedFacts: string[];
    /** The facts that are new in this run. */
    addedFacts: string[];
    /** How long the steps took. */
    timings: {
        extractionMs: number;
        compileMs: number;
    };
    /** The command that was run, for the report. */
    command?: string[];
    /** The corpus that was used. */
    corpusRoot: string;
}
/** The default place of the state file of the pilot. */
export declare function defaultStatePath(): string;
/**
 * Select the exports of a run.
 *
 * Every table of `exports/` is used, except the revisions. A revision
 * replaces the table of the same base name.
 */
export declare function selectInputs(corpus: Corpus, revision?: string): CorpusTable[];
/** Run the pilot. */
export declare function runPilot(options: PilotOptions): Promise<PilotResult>;
//# sourceMappingURL=pilot.d.ts.map