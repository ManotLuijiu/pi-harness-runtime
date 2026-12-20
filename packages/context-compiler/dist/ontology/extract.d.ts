/**
 * Ontology Pilot - Extraction
 *
 * Runs the external Ontology Anything CLI under explicit bounds and turns its
 * `property_graph` output into the facts the pilot validates.
 *
 * The CLI is never discovered implicitly: the path is given by the caller,
 * the arguments are an explicit array, the schema mode is strict, the run is
 * offline, and the contract of the output is checked against the pinned
 * version before anything is admitted.
 */
/** The upstream release the pilot is pinned to. */
export declare const PINNED_CLI: {
    readonly name: "ontology-anything";
    readonly version: "0.1.0";
    readonly contract: "ontology-anything-property-graph";
    readonly contractVersion: "1.2";
};
/** The default location of the pinned binary on this machine. */
export declare const DEFAULT_CLI_PATH = "~/.pi-harness-runtime/pilot/ontology-anything/bin/ontology-anything";
/** The declared limits of one extraction run. */
export interface ExtractionLimits {
    /** Absolute deadline of the whole run, in milliseconds. */
    deadlineMs: number;
    /** Hard cap of the captured output of one CLI call, in bytes. */
    maxOutputBytes: number;
    /** Maximum number of input files of one run. */
    maxFiles: number;
    /** Maximum size of one input file, in bytes. */
    maxFileBytes: number;
    /** Number of CLI calls that run at the same time. The pilot runs one. */
    concurrency: number;
}
export declare const DEFAULT_LIMITS: ExtractionLimits;
/** One provenance entry of the upstream contract. */
export interface GraphProvenance {
    modality?: string;
    char_start?: number;
    char_end?: number;
    evidence?: string;
    verified?: boolean;
    page?: number;
    [key: string]: unknown;
}
/** One entity of the upstream contract. */
export interface GraphEntity {
    id: string;
    type: string;
    properties: Record<string, unknown>;
    confidence?: number;
    status?: string;
    aliases?: string[];
    provenance?: GraphProvenance[];
    lineage?: Record<string, unknown>;
    [key: string]: unknown;
}
/** One relation of the upstream contract. */
export interface GraphRelation {
    id: string;
    type: string;
    source_id?: string;
    target_id?: string;
    properties?: Record<string, unknown>;
    confidence?: number;
    status?: string;
    provenance?: GraphProvenance[];
    lineage?: Record<string, unknown>;
    [key: string]: unknown;
}
/** One `property_graph` document of the upstream contract. */
export interface PropertyGraph {
    meta: Record<string, unknown> & {
        contract?: string;
        contract_version?: string;
    };
    schema?: Record<string, unknown>;
    entities: GraphEntity[];
    relations: GraphRelation[];
    held?: Array<Record<string, unknown>>;
    [key: string]: unknown;
}
/** Why an extraction did not produce facts. */
export type ExtractionFailureCode = "missing_binary" | "version_mismatch" | "contract_mismatch" | "timeout" | "output_too_large" | "malformed_output" | "invalid_input" | "spawn_failed";
/** A failed extraction. */
export interface ExtractionFailure {
    status: "unavailable";
    code: ExtractionFailureCode;
    /** One short line that names the reason. */
    reason: string;
}
/** One extracted graph with the file it came from. */
export interface ExtractedGraph {
    /** Absolute path of the input file. */
    path: string;
    graph: PropertyGraph;
}
/** A successful extraction. */
export interface ExtractionSuccess {
    status: "ok";
    /** One graph per input file, in the order of the inputs. */
    graphs: ExtractedGraph[];
    /** The command that was run, for the report. */
    command: string[];
    durationMs: number;
    /** The version the CLI reported. */
    cliVersion: string;
}
/** The result of an extraction. */
export type ExtractionResult = ExtractionSuccess | ExtractionFailure;
/** What to extract. */
export interface ExtractionRequest {
    /** Absolute path of the CLI binary. */
    cliPath: string;
    /** Absolute path of the schema file. */
    schemaPath: string;
    /** Absolute paths of the input files. */
    inputs: string[];
    /** Root the inputs have to stay under. */
    root?: string;
    limits?: Partial<ExtractionLimits>;
    /** The environment of the CLI call. Nothing else is inherited. */
    env?: Record<string, string>;
}
/** The environment the CLI needs: a path, a home and a locale. */
export declare function minimalEnv(extra?: Record<string, string>): Record<string, string>;
/** Expand a leading `~` in a path. */
export declare function expandHome(path: string): string;
/**
 * Check the inputs before a run starts.
 *
 * Every input has to exist, has to stay under the root and has to stay
 * inside the declared size limit.
 */
export declare function validateInputs(request: ExtractionRequest, limits: ExtractionLimits): {
    ok: true;
    inputs: string[];
} | {
    ok: false;
    reason: string;
};
/** The arguments of one CLI call. */
export declare function buildArgs(input: string, schemaPath: string): string[];
/** Read the version the CLI reports. */
export declare function readCliVersion(cliPath: string, limits: ExtractionLimits, env: Record<string, string>): Promise<{
    ok: true;
    version: string;
} | {
    ok: false;
    reason: string;
}>;
/** Parse one `property_graph` document and check its contract. */
export declare function parseGraph(raw: string): {
    ok: true;
    graph: PropertyGraph;
} | {
    ok: false;
    reason: string;
};
/**
 * Extract the facts of the given files.
 *
 * The run never throws: a missing binary, a version or contract mismatch, a
 * timeout and malformed output are all reported as a short reason.
 */
export declare function extractFacts(request: ExtractionRequest): Promise<ExtractionResult>;
//# sourceMappingURL=extract.d.ts.map