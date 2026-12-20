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
export function buildIndex(facts: Fact[]): GraphIndex {
	const entities = new Map<string, Fact>();
	const relations: Fact[] = [];
	const byKey = new Map<string, string[]>();
	const byName = new Map<string, string[]>();

	for (const fact of facts) {
		if (fact.kind === "relation") {
			relations.push(fact);
			continue;
		}
		entities.set(fact.upstreamId, fact);
		for (const [name, value] of Object.entries(fact.keyValues ?? {})) {
			const bucket = byKey.get(`${name}:${value}`) ?? [];
			bucket.push(fact.upstreamId);
			byKey.set(`${name}:${value}`, bucket);
		}
		const displayName = fact.properties?.name;
		if (typeof displayName === "string" && displayName.length > 0) {
			const bucket = byName.get(displayName) ?? [];
			bucket.push(fact.upstreamId);
			byName.set(displayName, bucket);
		}
	}

	return { entities, relations, byKey, byName };
}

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
export function resolveQuery(query: string, index: GraphIndex): QueryMatch {
	const trimmed = query.trim();
	const keyMatch = index.byKey.get(`incident_id:${trimmed}`);
	if (keyMatch) {
		return {
			kind: "key",
			ids: keyMatch,
			keys: [`incident_id:${trimmed}`],
			ambiguous: false,
			candidates: keyMatch.map((id) => label(id, index)),
		};
	}

	const nameMatch = index.byName.get(trimmed);
	if (nameMatch && nameMatch.length > 0) {
		const candidates = nameMatch.map((id) => label(id, index));
		const distinct = new Set(candidates);
		return {
			kind: "name",
			ids: nameMatch,
			keys: [],
			ambiguous: distinct.size > 1,
			candidates: [...distinct],
		};
	}

	// A component or runbook key is matched as well.
	for (const [key, ids] of index.byKey) {
		const [name, value] = key.split(":");
		if (value === trimmed && name !== "incident_id") {
			return {
				kind: "key",
				ids,
				keys: [key],
				ambiguous: false,
				candidates: ids.map((id) => label(id, index)),
			};
		}
	}

	return {
		kind: "unknown",
		ids: [],
		keys: [],
		ambiguous: false,
		candidates: [],
	};
}

function label(id: string, index: GraphIndex): string {
	const fact = index.entities.get(id);
	if (!fact) return id;
	const key = Object.values(fact.keyValues ?? {})[0];
	const name = fact.properties?.name;
	const parts = [key, name && name !== key ? `(${name})` : ""].filter(
		(part): part is string => typeof part === "string" && part.length > 0,
	);
	return parts.length > 0 ? parts.join(" ") : id;
}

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
export function lookupFacts(
	startIds: string[],
	index: GraphIndex,
	options: LookupOptions = {},
): LookupResult {
	const maxHops = Math.min(Math.max(options.maxHops ?? 2, 0), 2);
	const maxFacts = options.maxFacts ?? 64;

	const entityFacts: Fact[] = [];
	const relationFacts: Fact[] = [];
	const visited = new Set<string>(startIds);

	let frontier = [...startIds];
	let hops = 0;

	for (const id of startIds) {
		const fact = index.entities.get(id);
		if (fact) entityFacts.push(fact);
	}

	while (frontier.length > 0 && hops < maxHops) {
		const next: string[] = [];
		for (const relation of index.relations) {
			const sourceId = relation.sourceId ?? "";
			const targetId = relation.targetId ?? "";
			const fromFrontier = frontier.includes(sourceId) || frontier.includes(targetId);
			if (!fromFrontier) continue;
			if (!relationFacts.includes(relation)) relationFacts.push(relation);
			const other = frontier.includes(sourceId) ? targetId : sourceId;
			if (!visited.has(other)) {
				visited.add(other);
				next.push(other);
				const fact = index.entities.get(other);
				if (fact) entityFacts.push(fact);
			}
		}
		frontier = next;
		hops++;
	}

	const facts = [...entityFacts, ...relationFacts];
	const truncated = facts.length > maxFacts;
	return {
		facts: truncated ? facts.slice(0, maxFacts) : facts,
		entities: entityFacts.slice(0, maxFacts),
		hops,
		truncated,
	};
}
