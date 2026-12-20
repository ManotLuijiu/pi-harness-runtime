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

import { createHash } from "node:crypto";

import type {
	ExtractedGraph,
	GraphEntity,
	GraphProvenance,
	GraphRelation,
} from "./extract.js";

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
export function parsePilotSchema(text: string): PilotSchema {
	const entityTypes = new Map<string, PilotEntityType>();
	const relationTypes = new Map<string, PilotRelationType>();

	let section: "entity_types" | "relation_types" | null = null;
	let current: PilotEntityType | null = null;

	for (const rawLine of text.split(/\r?\n/)) {
		const line = rawLine.replace(/\s+$/, "");
		if (line.trim().length === 0 || line.trimStart().startsWith("#")) continue;

		if (/^entity_types:/.test(line)) {
			section = "entity_types";
			current = null;
			continue;
		}
		if (/^relation_types:/.test(line)) {
			section = "relation_types";
			current = null;
			continue;
		}

		const entityName = line.match(/^\s*-\s+name:\s*([A-Za-z_][\w]*)/);
		if (entityName && section === "entity_types") {
			current = { name: entityName[1] ?? "", keys: [] };
			entityTypes.set(current.name, current);
			continue;
		}

		const relation = line.match(
			/^\s*-\s*\{name:\s*([A-Za-z_][\w]*),\s*source:\s*([A-Za-z_][\w]*),\s*target:\s*([A-Za-z_][\w]*)\}/,
		);
		if (relation && section === "relation_types") {
			relationTypes.set(relation[1] ?? "", {
				name: relation[1] ?? "",
				source: relation[2] ?? "",
				target: relation[3] ?? "",
			});
			continue;
		}

		const keys = line.match(/^\s*keys:\s*\[([^\]]*)\]/);
		if (keys && current) {
			current.keys = (keys[1] ?? "")
				.split(",")
				.map((key) => key.trim())
				.filter((key) => key.length > 0);
			continue;
		}
	}
	return { entityTypes, relationTypes };
}

/** Why a fact was excluded. */
export type DiagnosticCode =
	| "unknown_type"
	| "unknown_relation_type"
	| "dangling_endpoint"
	| "unlocated"
	| "held"
	| "superseded"
	| "retracted"
	| "ambiguous_merge"
	| "unknown_status";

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
	seen: { entities: number; relations: number };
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

const RELATION_TYPE_PATTERN = /^[A-Z][A-Z0-9_]*$/;

/** Turn a character range into a line range. */
export function lineRange(
	text: string | undefined,
	charStart: number,
	charEnd: number,
): { startLine: number; endLine: number } {
	if (!text) return { startLine: 0, endLine: 0 };
	const before = text.slice(0, Math.max(0, charStart));
	const startLine = before.split("\n").length;
	const inside = text.slice(Math.max(0, charStart), Math.max(0, charEnd));
	const endLine = startLine + (inside.match(/\n/g)?.length ?? 0);
	return { startLine, endLine };
}

/** The stable id of a fact. */
export function factId(parts: string[]): string {
	const digest = createHash("sha256").update(parts.join("|")).digest("hex");
	return `f_${digest.slice(0, 16)}`;
}

/** The key value of an entity, when the schema declares the key. */
function keyValue(
	entity: GraphEntity,
	entityType: PilotEntityType | undefined,
): { name: string; value: string } | undefined {
	if (!entityType || entityType.keys.length === 0) return undefined;
	for (const key of entityType.keys) {
		const value = entity.properties?.[key];
		if (typeof value === "string" && value.length > 0) {
			return { name: key, value };
		}
	}
	return undefined;
}

/** The key value of a source row, read from the evidence quote. */
function keyValueOfRow(
	evidence: string,
	table: SourceTable | undefined,
	keyName: string,
): string | undefined {
	if (!table?.header) return undefined;
	const index = table.header.indexOf(keyName);
	if (index === -1) return undefined;
	const cells = evidence.split(",").map((cell) => cell.trim());
	const value = cells[index];
	return value && value.length > 0 ? value : undefined;
}

/** The status of a fact, when the upstream contract names one. */
function statusOf(record: {
	status?: string;
}): "held" | "superseded" | "retracted" | "unknown_status" | undefined {
	const status = record.status?.toLowerCase();
	if (!status) return undefined;
	if (status === "held") return "held";
	if (status === "superseded") return "superseded";
	if (status === "retracted") return "retracted";
	return "unknown_status";
}

/** The provenance entry that locates a fact. */
function locatedProvenance(
	provenance: GraphProvenance[] | undefined,
): GraphProvenance | undefined {
	if (!provenance || provenance.length === 0) return undefined;
	return provenance.find(
		(entry) =>
			typeof entry.char_start === "number" &&
			typeof entry.char_end === "number" &&
			typeof entry.evidence === "string" &&
			entry.evidence.length > 0,
	);
}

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
export function entityFact(
	entity: GraphEntity,
	sourcePath: string,
	table: SourceTable | undefined,
	schema: PilotSchema,
	heldIds: Set<string>,
): FactOutcome {
	const entityType = schema.entityTypes.get(entity.type);
	if (!entityType) {
		return {
			diagnostic: {
				code: "unknown_type",
				id: entity.id,
				sourcePath,
				message: `entity ${entity.id} has the unknown type ${entity.type}`,
			},
		};
	}

	const status = statusOf(entity);
	if (status) {
		return {
			diagnostic: {
				code: status,
				id: entity.id,
				sourcePath,
				message: `entity ${entity.id} is ${status}`,
			},
		};
	}
	if (heldIds.has(entity.id)) {
		return {
			diagnostic: {
				code: "held",
				id: entity.id,
				sourcePath,
				message: `entity ${entity.id} is held by the extractor`,
			},
		};
	}

	const provenance = locatedProvenance(entity.provenance);
	if (!provenance) {
		return {
			diagnostic: {
				code: "unlocated",
				id: entity.id,
				sourcePath,
				message: `entity ${entity.id} has no source location`,
			},
		};
	}

	const key = keyValue(entity, entityType);
	const merged = (entity.provenance ?? []).filter(
		(entry) => typeof entry.evidence === "string" && entry.evidence.length > 0,
	);
	const ambiguous =
		key !== undefined &&
		merged.length > 1 &&
		merged.some(
			(entry) =>
				keyValueOfRow(entry.evidence ?? "", table, key.name) !== key.value,
		);
	if (ambiguous && key) {
		const rows = merged
			.map(
				(entry) =>
					keyValueOfRow(entry.evidence ?? "", table, key.name) ?? "unknown",
			)
			.join(", ");
		return {
			diagnostic: {
				code: "ambiguous_merge",
				id: entity.id,
				sourcePath,
				message: `entity ${entity.id} merges the rows ${rows} that share the display name ${String(entity.properties?.name ?? "")}; the ids stay distinct`,
			},
		};
	}

	const charStart = provenance.char_start ?? 0;
	const charEnd = provenance.char_end ?? 0;
	const { startLine, endLine } = lineRange(table?.text, charStart, charEnd);

	return {
		fact: {
			id: factId(["entity", entity.type, entity.id]),
			kind: "entity",
			type: entity.type,
			sourcePath,
			charStart,
			charEnd,
			startLine,
			endLine,
			evidence: provenance.evidence ?? "",
			provenance: [
				{
					sourcePath,
					charStart,
					charEnd,
					startLine,
					endLine,
					evidence: provenance.evidence ?? "",
					propertyCount: Object.keys(entity.properties ?? {}).length,
				},
			],
			content: "",
			properties: entity.properties ?? {},
			keyValues: key ? { [key.name]: key.value } : undefined,
			upstreamId: entity.id,
		},
	};
}

/**
 * Check one relation of the graph.
 *
 * The relation is admitted when its type belongs to the schema, when it is
 * current, when it was not held, when both of its ends exist and when it
 * carries a location.
 */
export function relationFact(
	relation: GraphRelation,
	sourcePath: string,
	table: SourceTable | undefined,
	schema: PilotSchema,
	heldIds: Set<string>,
	entities: Map<string, { entity: GraphEntity; sourcePath: string }>,
): FactOutcome {
	const relationType = schema.relationTypes.get(relation.type);
	if (!relationType || !RELATION_TYPE_PATTERN.test(relation.type)) {
		return {
			diagnostic: {
				code: "unknown_relation_type",
				id: relation.id,
				sourcePath,
				message: relationType
					? `relation ${relation.id} does not use the schema type ${relationType.name}`
					: `relation ${relation.id} has the unknown type ${relation.type}`,
			},
		};
	}

	const status = statusOf(relation);
	if (status) {
		return {
			diagnostic: {
				code: status,
				id: relation.id,
				sourcePath,
				message: `relation ${relation.id} is ${status}`,
			},
		};
	}
	if (heldIds.has(relation.id)) {
		return {
			diagnostic: {
				code: "held",
				id: relation.id,
				sourcePath,
				message: `relation ${relation.id} is held by the extractor`,
			},
		};
	}

	const sourceId = relation.source_id;
	const targetId = relation.target_id;
	if (
		!sourceId ||
		!targetId ||
		!entities.has(sourceId) ||
		!entities.has(targetId)
	) {
		return {
			diagnostic: {
				code: "dangling_endpoint",
				id: relation.id,
				sourcePath,
				message: `relation ${relation.id} does not point at two known entities`,
			},
		};
	}

	const provenance = locatedProvenance(relation.provenance);
	if (!provenance) {
		return {
			diagnostic: {
				code: "unlocated",
				id: relation.id,
				sourcePath,
				message: `relation ${relation.id} has no source location`,
			},
		};
	}

	const charStart = provenance.char_start ?? 0;
	const charEnd = provenance.char_end ?? 0;
	const { startLine, endLine } = lineRange(table?.text, charStart, charEnd);

	return {
		fact: {
			id: factId(["relation", relation.type, relation.id]),
			kind: "relation",
			type: relation.type,
			sourcePath,
			charStart,
			charEnd,
			startLine,
			endLine,
			evidence: provenance.evidence ?? "",
			provenance: [
				{
					sourcePath,
					charStart,
					charEnd,
					startLine,
					endLine,
					evidence: provenance.evidence ?? "",
					propertyCount: Object.keys(relation.properties ?? {}).length,
				},
			],
			content: "",
			sourceId,
			targetId,
			upstreamId: relation.id,
		},
	};
}

/**
 * Merge a fact of another file into the fact that is already known.
 *
 * The richer record wins, so a stub of an incident export never hides the
 * record of a catalogue. Every place the fact was seen is kept.
 */
export function mergeFact(existing: Fact, incoming: Fact): Fact {
	const properties = { ...(incoming.properties ?? {}), ...(existing.properties ?? {}) };
	const merged: Fact = {
		...existing,
		properties,
		provenance: [...existing.provenance, ...incoming.provenance],
	};

	const best = [...merged.provenance].sort(
		(a, b) => b.propertyCount - a.propertyCount,
	)[0];
	if (best && best.propertyCount > (merged.provenance[0]?.propertyCount ?? 0)) {
		merged.sourcePath = best.sourcePath;
		merged.charStart = best.charStart;
		merged.charEnd = best.charEnd;
		merged.startLine = best.startLine;
		merged.endLine = best.endLine;
		merged.evidence = best.evidence;
	}
	return merged;
}

/** The label of an entity: its key value, its name or its id. */
export function endpointLabel(entity: GraphEntity | undefined): string {
	if (!entity) return "unknown";
	const key =
		entity.properties?.incident_id ??
		entity.properties?.component_id ??
		entity.properties?.runbook_id;
	if (typeof key === "string" && key.length > 0) return key;
	const name = entity.properties?.name;
	if (typeof name === "string" && name.length > 0) return name;
	return entity.id;
}

/** The path of a file relative to the corpus root. */
export function relativePath(root: string | undefined, path: string): string {
	if (!root) return path;
	const normalized = path.split("\\").join("/");
	const prefix = root.split("\\").join("/").replace(/\/$/, "");
	if (normalized.startsWith(`${prefix}/`)) {
		return normalized.slice(prefix.length + 1);
	}
	return normalized;
}

/** Render an entity fact. */
export function renderEntity(fact: Fact): string {
	const properties = Object.entries(fact.properties ?? {})
		.filter(([key]) => key !== "name")
		.map(([key, value]) => `${key}=${String(value)}`)
		.join(", ");
	const name = fact.properties?.name;
	const head = name ? `${fact.type} ${String(name)}` : fact.type;
	const lines = [head];
	if (properties.length > 0) lines.push(`properties: ${properties}`);
	lines.push(...renderSources(fact));
	return lines.join("\n");
}

/** Render a relation fact. */
export function renderRelation(fact: Fact): string {
	const lines = [
		`${fact.type}: ${fact.sourceId ?? "unknown"} -> ${fact.targetId ?? "unknown"}`,
		...renderSources(fact),
	];
	return lines.join("\n");
}

/** Render the places of a fact. */
function renderSources(fact: Fact): string[] {
	const lines: string[] = [];
	for (const source of fact.provenance) {
		lines.push(
			`source: ${source.sourcePath}#chars ${source.charStart}-${source.charEnd}`,
		);
	}
	const evidence = fact.provenance
		.map((source) => `"${source.evidence.replace(/"/g, '\\"')}"`)
		.join(" | ");
	if (evidence.length > 0) lines.push(`evidence: ${evidence}`);
	return lines;
}

/**
 * Validate the extracted graphs.
 *
 * The facts of every graph are checked on their own, and the entities of all
 * graphs are known to each other, so a relation may point to an entity of
 * another file.
 */
export function validateGraphs(input: ValidationInput): ValidationResult {
	const byId = new Map<string, Fact>();
	const diagnostics: Diagnostic[] = [];
	const entities = new Map<string, { entity: GraphEntity; sourcePath: string }>();

	let entityCount = 0;
	let relationCount = 0;

	for (const extracted of input.graphs) {
		const sourcePath = relativePath(input.root, extracted.path);
		for (const entity of extracted.graph.entities ?? []) {
			entityCount++;
			entities.set(entity.id, { entity, sourcePath });
		}
	}

	// The held facts of the upstream contract are never admitted.
	const heldIds = new Set<string>();
	for (const extracted of input.graphs) {
		for (const held of extracted.graph.held ?? []) {
			const id = held.id;
			if (typeof id === "string") heldIds.add(id);
		}
	}

	for (const extracted of input.graphs) {
		const sourcePath = relativePath(input.root, extracted.path);
		const table = input.tables.get(extracted.path);

		for (const entity of extracted.graph.entities ?? []) {
			const outcome = entityFact(
				entity,
				sourcePath,
				table,
				input.schema,
				heldIds,
			);
			if (outcome.diagnostic) diagnostics.push(outcome.diagnostic);
			if (!outcome.fact) continue;
			const existing = byId.get(outcome.fact.id);
			byId.set(
				outcome.fact.id,
				existing ? mergeFact(existing, outcome.fact) : outcome.fact,
			);
		}

		for (const relation of extracted.graph.relations ?? []) {
			relationCount++;
			const outcome = relationFact(
				relation,
				sourcePath,
				table,
				input.schema,
				heldIds,
				entities,
			);
			if (outcome.diagnostic) diagnostics.push(outcome.diagnostic);
			if (!outcome.fact) continue;
			const existing = byId.get(outcome.fact.id);
			byId.set(
				outcome.fact.id,
				existing ? mergeFact(existing, outcome.fact) : outcome.fact,
			);
		}
	}

	const facts = [...byId.values()].map((fact) => ({
		...fact,
		content:
			fact.kind === "entity" ? renderEntity(fact) : renderRelation(fact),
	}));
	facts.sort((a, b) => a.id.localeCompare(b.id));
	diagnostics.sort((a, b) =>
		`${a.code}:${a.id}`.localeCompare(`${b.code}:${b.id}`),
	);

	return {
		facts,
		diagnostics,
		seen: { entities: entityCount, relations: relationCount },
	};
}
