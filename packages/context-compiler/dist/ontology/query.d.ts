/**
 * Ontology Pilot - Relationship lookup
 *
 * The pilot asks one explicit question about the graph: which facts belong
 * to a known incident or component. The lookup starts at the entity of the
 * query and follows at most two edges of the schema, so a bounded set of
 * facts with their original citations reaches the context compiler.
 *
 * A display name that belongs to more than one id is reported as ambiguous:
 * the ids stay distinct and the caller decides.
 */
import type { Fact } from "./validate.js";
/** The index of the validated facts. */
export interface GraphIndex {
    /** The entity facts, by their upstream id. */
    entities: Map<string, Fact>;
    /** The relation facts. */
    relations: Fact[];
    /** The entity ids of a key value, e.g. `INC-17`. */
    byKey: Map<string, string[]>;
    /** The entity ids of a display name, e.g. `Checkout API`. */
    byName: Map<string, string[]>;
}
/** Build the index of the validated facts. */
export declare function buildIndex(facts: Fact[]): GraphIndex;
/** How a query was understood. */
export interface QueryMatch {
    /** The kind of the match. */
    kind: "key" | "name" | "unknown";
    /** The upstream ids of the matched entities. */
    ids: string[];
    /** The key values that matched, e.g. `incident_id:INC-17`. */
    keys: string[];
    /** True when the display name belongs to more than one id. */
    ambiguous: boolean;
    /** The human readable ids of the candidates. */
    candidates: string[];
}
/** Resolve a query against the index. */
export declare function resolveQuery(query: string, index: GraphIndex): QueryMatch;
/** The options of a lookup. */
export interface LookupOptions {
    /** The number of edges the lookup may follow. */
    maxHops?: number;
    /** The largest number of facts the lookup may return. */
    maxFacts?: number;
}
/** The result of a lookup. */
export interface LookupResult {
    /** The facts of the lookup: the entities and the relations. */
    facts: Fact[];
    /** The entities the lookup reached. */
    entities: Fact[];
    /** The number of edges the lookup followed. */
    hops: number;
    /** True when the lookup stopped because it reached the fact limit. */
    truncated: boolean;
}
/**
 * Follow the edges of the schema from the given entities.
 *
 * The lookup never follows more than `maxHops` edges and never returns more
 * than `maxFacts` facts, neither in the facts nor in the entities.
 */
export declare function lookupFacts(startIds: string[], index: GraphIndex, options?: LookupOptions): LookupResult;
//# sourceMappingURL=query.d.ts.map