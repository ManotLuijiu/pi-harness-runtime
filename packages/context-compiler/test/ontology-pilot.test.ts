/**
 * Ontology Pilot - Runner and lookup
 *
 * The runner has to work without the extraction (the raw-document run), it
 * has to report why an extraction is not available, and it has to drop the
 * facts of a relation that a newer revision removed.
 */

import assert from "node:assert";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { PINNED_CLI } from "../src/ontology/extract.js";
import { runPilot, selectInputs } from "../src/ontology/pilot.js";
import { buildIndex, lookupFacts, resolveQuery } from "../src/ontology/query.js";
import type { Fact } from "../src/ontology/validate.js";

const workspace = mkdtempSync(join(tmpdir(), "ontology-pilot-runner-"));

function graphJson(withRelation: boolean): string {
	const relations = withRelation
		? [
				{
					id: "rel_2",
					type: "COVERS",
					source_id: "component_1",
					target_id: "runbook_1",
					provenance: [
						{ modality: "text", char_start: 0, char_end: 10, evidence: "INC-17,CMP-1,RB-01" },
					],
				},
			]
		: [];
	return JSON.stringify({
		meta: {
			contract: PINNED_CLI.contract,
			contract_version: PINNED_CLI.contractVersion,
		},
		schema: {},
		entities: [
			{
				id: "incident_1",
				type: "Incident",
				properties: { incident_id: "INC-17", summary: "Checkout API latency spike" },
				provenance: [
					{ modality: "text", char_start: 0, char_end: 10, evidence: "INC-17,CMP-1,RB-01" },
				],
			},
			{
				id: "component_1",
				type: "Component",
				properties: { component_id: "CMP-1" },
				provenance: [
					{ modality: "text", char_start: 0, char_end: 10, evidence: "INC-17,CMP-1,RB-01" },
				],
			},
			{
				id: "runbook_1",
				type: "Runbook",
				properties: { runbook_id: "RB-01", title: "Checkout API degradation runbook" },
				provenance: [
					{ modality: "text", char_start: 0, char_end: 10, evidence: "INC-17,CMP-1,RB-01" },
				],
			},
		],
		relations: [
			{
				id: "rel_1",
				type: "AFFECTS",
				source_id: "incident_1",
				target_id: "component_1",
				provenance: [
					{ modality: "text", char_start: 0, char_end: 10, evidence: "INC-17,CMP-1,RB-01" },
				],
			},
			...relations,
		],
	});
}

const fakeCli = join(workspace, "fake-cli.sh");
writeFileSync(
	fakeCli,
	`#!/bin/sh
if [ "$1" = "--version" ]; then echo "ontology-anything ${PINNED_CLI.version}"; exit 0; fi
if echo "$2" | grep -q "incidents"; then
  if echo "$2" | grep -q "rev2"; then
    cat <<'JSON'
${graphJson(false)}
JSON
  else
    cat <<'JSON'
${graphJson(true)}
JSON
  fi
else
  cat <<'JSON'
${JSON.stringify({
		meta: {
			contract: PINNED_CLI.contract,
			contract_version: PINNED_CLI.contractVersion,
		},
		schema: {},
		entities: [],
		relations: [],
	})}
JSON
fi
`,
	{ mode: 0o755 },
);

function fact(partial: Partial<Fact> & Pick<Fact, "id" | "kind" | "type">): Fact {
	return {
		sourcePath: "exports/incidents.csv",
		charStart: 0,
		charEnd: 10,
		startLine: 1,
		endLine: 1,
		evidence: "INC-17,CMP-1",
		content: "",
		upstreamId: partial.id,
		...partial,
	} as Fact;
}

describe("ontology pilot lookup", () => {
	const facts: Fact[] = [
		fact({
			id: "e_incident",
			kind: "entity",
			type: "Incident",
			properties: { name: "INC-17" },
			keyValues: { incident_id: "INC-17" },
		}),
		fact({
			id: "e_component_1",
			kind: "entity",
			type: "Component",
			properties: { name: "Checkout API" },
			keyValues: { component_id: "CMP-1" },
		}),
		fact({
			id: "e_component_2",
			kind: "entity",
			type: "Component",
			properties: { name: "Checkout API" },
			keyValues: { component_id: "CMP-2" },
		}),
		fact({
			id: "e_runbook",
			kind: "entity",
			type: "Runbook",
			properties: { name: "RB-01" },
			keyValues: { runbook_id: "RB-01" },
		}),
		fact({
			id: "r_affects",
			kind: "relation",
			type: "AFFECTS",
			sourceId: "e_incident",
			targetId: "e_component_1",
		}),
		fact({
			id: "r_covers",
			kind: "relation",
			type: "COVERS",
			sourceId: "e_component_1",
			targetId: "e_runbook",
		}),
	];

	it("resolves an incident id", () => {
		const index = buildIndex(facts);
		const match = resolveQuery("INC-17", index);
		assert.equal(match.kind, "key");
		assert.deepEqual(match.ids, ["e_incident"]);
		assert.equal(match.ambiguous, false);
	});

	it("reports a display name that belongs to two ids as ambiguous", () => {
		const index = buildIndex(facts);
		const match = resolveQuery("Checkout API", index);
		assert.equal(match.kind, "name");
		assert.equal(match.ambiguous, true);
		assert.equal(match.ids.length, 2);
	});

	it("follows at most two edges", () => {
		const index = buildIndex(facts);
		const result = lookupFacts(["e_incident"], index, { maxHops: 2 });
		assert.ok(result.hops <= 2);
		const types = result.facts.map((f) => f.type).sort();
		assert.deepEqual(types, ["AFFECTS", "COVERS", "Component", "Incident", "Runbook"]);
	});

	it("stops at the fact limit", () => {
		const index = buildIndex(facts);
		const result = lookupFacts(["e_incident"], index, { maxHops: 2, maxFacts: 2 });
		assert.equal(result.facts.length, 2);
		assert.equal(result.truncated, true);
	});
	it("bounds the entities by the same limit", () => {
		const index = buildIndex(facts);
		const result = lookupFacts(["e_incident"], index, { maxHops: 2, maxFacts: 2 });
		assert.equal(result.entities.length, 2);
	});
});

describe("ontology pilot runner", () => {
	it("runs with the raw documents only", async () => {
		const result = await runPilot({
			cliPath: fakeCli,
			rawOnly: true,
			statePath: join(workspace, "state-raw.json"),
		});
		assert.equal(result.status, "ok");
		assert.equal(result.facts.length, 0);
		assert.ok(result.compiled);
		assert.ok((result.compiled?.items.length ?? 0) > 0);
		assert.equal(
			result.compiled?.items.every((item) => item.kind === "source_file"),
			true,
		);
	});

	it("reports why the extraction is not available and still compiles", async () => {
		const result = await runPilot({
			cliPath: join(workspace, "missing-cli"),
			statePath: join(workspace, "state-missing.json"),
		});
		assert.equal(result.status, "unavailable");
		assert.equal(result.code, "missing_binary");
		assert.ok(result.compiled);
	});
	it("keeps the state of the last run when the extraction is not available", async () => {
		const statePath = join(workspace, "state-kept.json");
		const before = await runPilot({
			cliPath: fakeCli,
			query: "INC-17",
			statePath,
		});
		assert.ok(before.facts.length > 0);
		const after = await runPilot({
			cliPath: join(workspace, "missing-cli"),
			query: "INC-17",
			statePath,
		});
		assert.equal(after.status, "unavailable");
		assert.equal(after.addedFacts.length, 0);
		assert.equal(after.removedFacts.length, 0);
		const state = JSON.parse(readFileSync(statePath, "utf8")) as {
			factIds: string[];
		};
		assert.equal(state.factIds.length, before.facts.length);
	});

	it("admits the facts of the extraction and puts them into the context", async () => {
		const result = await runPilot({
			cliPath: fakeCli,
			query: "INC-17",
			statePath: join(workspace, "state-ok.json"),
		});
		assert.equal(result.status, "ok");
		assert.equal(result.facts.length, 5);
		const generated = result.compiled?.items.filter(
			(item) => item.trust === "generated",
		);
		assert.ok((generated?.length ?? 0) > 0);
		assert.equal(
			result.compiled?.items.some((item) => item.id.startsWith("oa-fact-")),
			true,
		);
		assert.equal(result.lookup?.hops, 2);
	});

	it("removes the facts of a relation that the revision removed", async () => {
		const statePath = join(workspace, "state-revision.json");
		const before = await runPilot({
			cliPath: fakeCli,
			query: "INC-17",
			statePath,
		});
		assert.equal(before.facts.length, 5);
		const after = await runPilot({
			cliPath: fakeCli,
			query: "INC-17",
			revision: "rev2",
			statePath,
		});
		assert.equal(after.facts.length, 4);
		assert.equal(after.removedFacts.length, 1);
		assert.equal(after.addedFacts.length, 0);
		const state = JSON.parse(readFileSync(statePath, "utf8")) as {
			factIds: string[];
		};
		assert.equal(state.factIds.length, 4);
	});
});

describe("ontology pilot input selection", () => {
	it("replaces the table of a revision", async () => {
		const result = await runPilot({
			cliPath: fakeCli,
			rawOnly: true,
			statePath: join(workspace, "state-select.json"),
		});
		void result;
		const { loadCorpus } = await import("../src/ontology/corpus.js");
		const corpus = loadCorpus();
		const plain = selectInputs(corpus);
		const revised = selectInputs(corpus, "rev2");
		assert.ok(plain.some((table) => table.path === "exports/incidents.csv"));
		assert.ok(
			revised.some((table) =>
				table.path.includes("revisions/incidents.rev2.csv"),
			),
		);
		assert.equal(plain.length, revised.length);
	});
});
