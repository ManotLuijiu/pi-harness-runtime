/**
 * Ontology Pilot - Validation and mapping
 *
 * The graph of the extractor is not trusted. These tests use deterministic
 * fixtures for every case the plan names: a held fact, a superseded fact, a
 * retracted fact, a fact of an unknown type, a fact without a location, an
 * ambiguous merge, a stale fact and a missing input.
 */

import assert from "node:assert";
import { describe, it } from "node:test";

import type { ExtractedGraph, PropertyGraph } from "../src/ontology/extract.js";
import { mapFactsToCandidates } from "../src/ontology/mapping.js";
import {
	parsePilotSchema,
	validateGraphs,
	type PilotSchema,
	type SourceTable,
} from "../src/ontology/validate.js";

const schema: PilotSchema = parsePilotSchema(`
entity_types:
  - name: Incident
    properties:
      incident_id: {type: string, required: true}
    keys: [incident_id]
  - name: Component
    properties:
      component_id: {type: string, required: true}
    keys: [component_id]
relation_types:
  - {name: AFFECTS, source: Incident, target: Component}
`);

const table: SourceTable = {
	path: "exports/incidents.csv",
	header: ["incident_id", "component_id"],
	text: "incident_id,component_id\nINC-17,CMP-1\n",
};

function entity(
	id: string,
	type: string,
	properties: Record<string, unknown>,
	extra: Record<string, unknown> = {},
): Record<string, unknown> {
	return {
		id,
		type,
		properties,
		provenance: [
			{ modality: "text", char_start: 0, char_end: 10, evidence: "INC-17,CMP-1" },
		],
		...extra,
	};
}

function graph(
	entities: Array<Record<string, unknown>>,
	relations: Array<Record<string, unknown>> = [],
	extra: Record<string, unknown> = {},
): PropertyGraph {
	return {
		meta: { contract: "ontology-anything-property-graph", contract_version: "1.2" },
		entities: entities as PropertyGraph["entities"],
		relations: relations as PropertyGraph["relations"],
		...extra,
	} as PropertyGraph;
}

function extracted(path: string, graph: PropertyGraph): ExtractedGraph {
	return { path, graph };
}

const tables = new Map<string, SourceTable>([["/corpus/exports/incidents.csv", table]]);

function validate(graphs: ExtractedGraph[]) {
	return validateGraphs({
		graphs,
		schema,
		tables,
		root: "/corpus",
	});
}

describe("ontology pilot schema", () => {
	it("reads the entity types with their keys", () => {
		assert.equal(schema.entityTypes.size, 2);
		assert.deepEqual(schema.entityTypes.get("Incident")?.keys, ["incident_id"]);
	});

	it("reads the relation types with their ends", () => {
		const relation = schema.relationTypes.get("AFFECTS");
		assert.equal(relation?.source, "Incident");
		assert.equal(relation?.target, "Component");
	});
});

describe("ontology pilot validation", () => {
	it("admits a located fact of a known type", () => {
		const result = validate([
			extracted(
				"/corpus/exports/incidents.csv",
				graph([
					entity("incident_1", "Incident", { incident_id: "INC-17" }),
				]),
			),
		]);
		assert.equal(result.facts.length, 1);
		assert.equal(result.diagnostics.length, 0);
		assert.equal(result.facts[0]?.sourcePath, "exports/incidents.csv");
		assert.equal(result.facts[0]?.startLine, 1);
	});

	it("excludes a fact of an unknown type", () => {
		const result = validate([
			extracted(
				"/corpus/exports/incidents.csv",
				graph([entity("x_1", "Widget", { widget_id: "W-1" })]),
			),
		]);
		assert.equal(result.facts.length, 0);
		assert.equal(result.diagnostics[0]?.code, "unknown_type");
	});

	it("excludes a fact without a source location", () => {
		const result = validate([
			extracted(
				"/corpus/exports/incidents.csv",
				graph([
					entity("incident_1", "Incident", { incident_id: "INC-17" }, {
						provenance: [],
					}),
				]),
			),
		]);
		assert.equal(result.facts.length, 0);
		assert.equal(result.diagnostics[0]?.code, "unlocated");
	});

	it("excludes a held fact", () => {
		const result = validate([
			extracted(
				"/corpus/exports/incidents.csv",
				graph([entity("incident_1", "Incident", { incident_id: "INC-17" })], [], {
					held: [{ id: "incident_1", reason: "no exact quote" }],
				}),
			),
		]);
		assert.equal(result.facts.length, 0);
		assert.equal(result.diagnostics[0]?.code, "held");
	});

	it("excludes a superseded fact", () => {
		const result = validate([
			extracted(
				"/corpus/exports/incidents.csv",
				graph([
					entity("incident_1", "Incident", { incident_id: "INC-17" }, {
						status: "superseded",
					}),
				]),
			),
		]);
		assert.equal(result.facts.length, 0);
		assert.equal(result.diagnostics[0]?.code, "superseded");
	});

	it("excludes a retracted fact", () => {
		const result = validate([
			extracted(
				"/corpus/exports/incidents.csv",
				graph([
					entity("incident_1", "Incident", { incident_id: "INC-17" }, {
						status: "retracted",
					}),
				]),
			),
		]);
		assert.equal(result.facts.length, 0);
		assert.equal(result.diagnostics[0]?.code, "retracted");
	});

	it("excludes a relation with an unknown end", () => {
		const result = validate([
			extracted(
				"/corpus/exports/incidents.csv",
				graph(
					[entity("incident_1", "Incident", { incident_id: "INC-17" })],
					[
						{
							id: "rel_1",
							type: "AFFECTS",
							source_id: "incident_1",
							target_id: "component_missing",
							provenance: [
								{
									modality: "text",
									char_start: 0,
									char_end: 10,
									evidence: "INC-17,CMP-1",
								},
							],
						},
					],
				),
			),
		]);
		assert.equal(result.facts.length, 1);
		assert.equal(result.diagnostics[0]?.code, "dangling_endpoint");
	});

	it("excludes a relation of a type the schema does not know", () => {
		const result = validate([
			extracted(
				"/corpus/exports/incidents.csv",
				graph(
					[
						entity("incident_1", "Incident", { incident_id: "INC-17" }),
						entity("component_1", "Component", { component_id: "CMP-1" }),
					],
					[
						{
							id: "rel_1",
							type: "MENTIONS",
							source_id: "incident_1",
							target_id: "component_1",
							provenance: [
								{
									modality: "text",
									char_start: 0,
									char_end: 10,
									evidence: "INC-17,CMP-1",
								},
							],
						},
					],
				),
			),
		]);
		assert.equal(result.facts.length, 2);
		assert.equal(result.diagnostics[0]?.code, "unknown_relation_type");
	});

	it("excludes an entity that was merged from rows with different keys", () => {
		const merged = entity("component_1", "Component", {
			component_id: "CMP-2",
			name: "Checkout API",
		}, {
			provenance: [
				{
					modality: "text",
					char_start: 0,
					char_end: 10,
					evidence: "CMP-1,Checkout API",
				},
				{
					modality: "text",
					char_start: 20,
					char_end: 30,
					evidence: "CMP-2,Checkout API",
				},
			],
		});
		const ambiguousTable: SourceTable = {
			path: "exports/components.csv",
			header: ["component_id", "name"],
			text: "component_id,name\nCMP-1,Checkout API\nCMP-2,Checkout API\n",
		};
		const result = validateGraphs({
			graphs: [
				extracted(
					"/corpus/exports/components.csv",
					graph([merged]),
				),
			],
			schema,
			tables: new Map([
				["/corpus/exports/components.csv", ambiguousTable],
			]),
			root: "/corpus",
		});
		assert.equal(result.facts.length, 0);
		assert.equal(result.diagnostics[0]?.code, "ambiguous_merge");
		assert.match(result.diagnostics[0]?.message ?? "", /CMP-1/);
		assert.match(result.diagnostics[0]?.message ?? "", /CMP-2/);
	});

	it("gives the same ids and the same count on an identical run", () => {
		const graphs = [
			extracted(
				"/corpus/exports/incidents.csv",
				graph([
					entity("incident_1", "Incident", { incident_id: "INC-17" }),
					entity("component_1", "Component", { component_id: "CMP-1" }),
				]),
			),
		];
		const first = validate(graphs);
		const second = validate(graphs);
		assert.deepEqual(
			first.facts.map((fact) => fact.id),
			second.facts.map((fact) => fact.id),
		);
		assert.equal(first.facts.length, second.facts.length);
	});

	it("drops the facts of an input that disappeared", () => {
		const before = validate([
			extracted(
				"/corpus/exports/incidents.csv",
				graph([entity("incident_1", "Incident", { incident_id: "INC-17" })]),
			),
		]);
		const after = validate([]);
		assert.equal(before.facts.length, 1);
		assert.equal(after.facts.length, 0);
	});
});

describe("ontology pilot candidate mapping", () => {
	it("maps a fact onto an optional generated candidate", () => {
		const result = validate([
			extracted(
				"/corpus/exports/incidents.csv",
				graph([entity("incident_1", "Incident", { incident_id: "INC-17" })]),
			),
		]);
		const candidates = mapFactsToCandidates(result.facts);
		assert.equal(candidates.length, 1);
		const candidate = candidates[0];
		assert.equal(candidate?.kind, "okf_concept");
		assert.equal(candidate?.trust, "generated");
		assert.equal(candidate?.required, false);
		assert.equal(candidate?.priority, 0);
		assert.ok(candidate?.id.startsWith("oa-fact-"));
		assert.equal(candidate?.source, "exports/incidents.csv");
		assert.equal(candidate?.filePath, "exports/incidents.csv");
		assert.ok(candidate?.contentHash);
	});

	it("keeps the source and the quoted evidence in the content", () => {
		const result = validate([
			extracted(
				"/corpus/exports/incidents.csv",
				graph([entity("incident_1", "Incident", { incident_id: "INC-17" })]),
			),
		]);
		const candidate = mapFactsToCandidates(result.facts)[0];
		assert.match(candidate?.content ?? "", /exports\/incidents\.csv/);
		assert.match(candidate?.content ?? "", /"INC-17,CMP-1"/);
	});
});
