/**
 * Ontology Pilot - Validation
 *
 * The upstream graph is not trusted. Every fact is checked against the
 * pilot schema before it may become a context candidate:
 *
 * - the type has to be a type of the schema,
 * - the endpoints of a relation have to exist,
 * - the fact has to carry a source location and a quote,
 * - a held, superseded or retracted fact stays out,
 * - a fact that was merged from several source rows with different keys is
 *   ambiguous and stays out as well.
 *
 * A fact that several files describe keeps the richest description and every
 * place it was seen, so a stub of an incident export never hides the record
 * of a catalogue.
 *
 * The diagnostics stay local: they name what was excluded and why.
 */
import type { ExtractedGraph, GraphEntity, GraphRelation } from "./extract.js";
/** One entity type of the pilot schema. */
export interface PilotEntityType {
    name: string;
    /** The property that holds the identity of the entity. */
    keys: string[];
}
/** One relation type of the pilot schema. */
export interface PilotRelationType {
    name: string;
    source: string;
    target: string;
}
/** The parsed pilot schema. */
export interface PilotSchema {
    entityTypes: Map<string, PilotEntityType>;
    relationTypes: Map<string, PilotRelationType>;
}
/**
 * Parse the subset of YAML the pilot schema uses.
 *
 * The supported shape is the one of `pilot/ontology-anything/corpus/schema.yaml`:
 * entity types with properties and a key list, and relation types with a
 * source and a target.
 */
export declare function parsePilotSchema(text: string): PilotSchema;
/** Why a fact was excluded. */
export type DiagnosticCode = "unknown_type" | "unknown_relation_type" | "dangling_endpoint" | "unlocated" | "held" | "superseded" | "retracted" | "ambiguous_merge" | "unknown_status";
/** One excluded fact. */
export interface Diagnostic {
    code: DiagnosticCode;
    /** The upstream id of the fact. */
    id: string;
    /** The file the fact came from. */
    sourcePath: string;
    message: string;
}
/** One place a fact was seen. */
export interface FactSource {
    /** The path of the file, relative to the corpus root. */
    sourcePath: string;
    /** The character range of the source row. */
    charStart: number;
    charEnd: number;
    /** The line range of the source row. */
    startLine: number;
    endLine: number;
    /** The quoted source text. */
    evidence: string;
    /** How many properties the record of this place had. */
    propertyCount: number;
}
/** One admitted fact. */
export interface Fact {
    /** The stable id of the fact inside the pilot. */
    id: string;
    kind: "entity" | "relation";
    /** The entity or relation type. */
    type: string;
    /** The path of the source file, relative to the corpus root. */
    sourcePath: string;
    /** The character range of the source row. */
    charStart: number;
    charEnd: number;
    /** The line range of the source row. */
    startLine: number;
    endLine: number;
    /** The quoted source text. */
    evidence: string;
    /** Every place the fact was seen. */
    provenance: FactSource[];
    /** The rendered fact. */
    content: string;
    /** The properties of an entity fact. */
    properties?: Record<string, unknown>;
    /** The key values of the entity, by key name. */
    keyValues?: Record<string, string>;
    /** The upstream entity ids of a relation fact. */
    sourceId?: string;
    targetId?: string;
    /** The upstream id of the entity or relation. */
    upstreamId: string;
}
/** The result of a validation. */
export interface ValidationResult {
    facts: Fact[];
    diagnostics: Diagnostic[];
    /** The number of entities and relations that were seen. */
    seen: {
        entities: number;
        relations: number;
    };
}
/** What the validator needs to know about a source file. */
export interface SourceTable {
    /** The path of the file, relative to the corpus root. */
    path: string;
    /** The header of the table, when the file is a table. */
    header?: string[];
    /** The text of the file, used to turn character ranges into line ranges. */
    text?: string;
}
/** The input of a validation. */
export interface ValidationInput {
    graphs: ExtractedGraph[];
    schema: PilotSchema;
    /** The source files, addressed by their absolute path. */
    tables: Map<string, SourceTable>;
    /** The corpus root, used to make the source paths relative. */
    root?: string;
}
/** Turn a character range into a line range. */
export declare function lineRange(text: string | undefined, charStart: number, charEnd: number): {
    startLine: number;
    endLine: number;
};
/** The stable id of a fact. */
export declare function factId(parts: string[]): string;
/** The outcome of the check of one fact. */
export interface FactOutcome {
    fact?: Fact;
    diagnostic?: Diagnostic;
}
/**
 * Check one entity of the graph.
 *
 * The entity is admitted when its type belongs to the schema, when it is
 * current, when it was not held and when it carries a location. An entity
 * that was merged from rows with different keys is ambiguous and stays out.
 */
export declare function entityFact(entity: GraphEntity, sourcePath: string, table: SourceTable | undefined, schema: PilotSchema, heldIds: Set<string>): FactOutcome;
/**
 * Check one relation of the graph.
 *
 * The relation is admitted when its type belongs to the schema, when it is
 * current, when it was not held, when both of its ends exist and when it
 * carries a location.
 */
export declare function relationFact(relation: GraphRelation, sourcePath: string, table: SourceTable | undefined, schema: PilotSchema, heldIds: Set<string>, entities: Map<string, {
    entity: GraphEntity;
    sourcePath: string;
}>): FactOutcome;
/**
 * Merge a fact of another file into the fact that is already known.
 *
 * The richer record wins, so a stub of an incident export never hides the
 * record of a catalogue. Every place the fact was seen is kept.
 */
export declare function mergeFact(existing: Fact, incoming: Fact): Fact;
/** The label of an entity: its key value, its name or its id. */
export declare function endpointLabel(entity: GraphEntity | undefined): string;
/** The path of a file relative to the corpus root. */
export declare function relativePath(root: string | undefined, path: string): string;
/** Render an entity fact. */
export declare function renderEntity(fact: Fact): string;
/** Render a relation fact. */
export declare function renderRelation(fact: Fact): string;
/**
 * Validate the extracted graphs.
 *
 * The facts of every graph are checked on their own, and the entities of all
 * graphs are known to each other, so a relation may point to an entity of
 * another file.
 */
export declare function validateGraphs(input: ValidationInput): ValidationResult;
//# sourceMappingURL=validate.d.ts.map