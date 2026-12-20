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
/** Build the index of the validated facts. */
export function buildIndex(facts) {
    const entities = new Map();
    const relations = [];
    const byKey = new Map();
    const byName = new Map();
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
/** Resolve a query against the index. */
export function resolveQuery(query, index) {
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
function label(id, index) {
    const fact = index.entities.get(id);
    if (!fact)
        return id;
    const key = Object.values(fact.keyValues ?? {})[0];
    const name = fact.properties?.name;
    const parts = [key, name && name !== key ? `(${name})` : ""].filter((part) => typeof part === "string" && part.length > 0);
    return parts.length > 0 ? parts.join(" ") : id;
}
/**
 * Follow the edges of the schema from the given entities.
 *
 * The lookup never follows more than `maxHops` edges and never returns more
 * than `maxFacts` facts, neither in the facts nor in the entities.
 */
export function lookupFacts(startIds, index, options = {}) {
    const maxHops = Math.min(Math.max(options.maxHops ?? 2, 0), 2);
    const maxFacts = options.maxFacts ?? 64;
    const entityFacts = [];
    const relationFacts = [];
    const visited = new Set(startIds);
    let frontier = [...startIds];
    let hops = 0;
    for (const id of startIds) {
        const fact = index.entities.get(id);
        if (fact)
            entityFacts.push(fact);
    }
    while (frontier.length > 0 && hops < maxHops) {
        const next = [];
        for (const relation of index.relations) {
            const sourceId = relation.sourceId ?? "";
            const targetId = relation.targetId ?? "";
            const fromFrontier = frontier.includes(sourceId) || frontier.includes(targetId);
            if (!fromFrontier)
                continue;
            if (!relationFacts.includes(relation))
                relationFacts.push(relation);
            const other = frontier.includes(sourceId) ? targetId : sourceId;
            if (!visited.has(other)) {
                visited.add(other);
                next.push(other);
                const fact = index.entities.get(other);
                if (fact)
                    entityFacts.push(fact);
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
//# sourceMappingURL=query.js.map