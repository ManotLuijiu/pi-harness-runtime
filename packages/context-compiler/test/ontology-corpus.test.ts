/**
 * Ontology Pilot - Corpus integrity
 *
 * The corpus is the ground truth of the pilot: the evaluation is only
 * meaningful when the corpus really contains the cases the plan asks for.
 * These tests fail when a case is missing or when a label points at a file
 * that does not exist.
 */

import assert from "node:assert";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { loadCorpus, parseCsv } from "../src/ontology/corpus.js";
import { chunkDocuments, chunkTables } from "../src/ontology/documents.js";
import { selectInputs } from "../src/ontology/pilot.js";

const corpus = loadCorpus();

function table(path: string) {
	const found = corpus.tables.find((t) => t.path === path);
	assert.ok(found, `table ${path} is missing from the corpus`);
	return found;
}

function cell(row: { cells: string[] }, column: string): string {
	const index = table("exports/incidents.csv").header.indexOf(column);
	return index === -1 ? "" : (row.cells[index] ?? "");
}

describe("ontology pilot corpus", () => {
	it("ships the schema with the three entity types and the two relation types", () => {
		for (const type of ["Incident", "Component", "Runbook"]) {
			assert.ok(
				corpus.schemaText.includes(`name: ${type}`),
				`schema is missing the entity type ${type}`,
			);
		}
		for (const relation of ["AFFECTS", "COVERS"]) {
			assert.ok(
				corpus.schemaText.includes(`name: ${relation}`),
				`schema is missing the relation type ${relation}`,
			);
		}
		assert.ok(
			corpus.schemaText.includes("source: Incident, target: Component"),
			"AFFECTS must point from Incident to Component",
		);
		assert.ok(
			corpus.schemaText.includes("source: Component, target: Runbook"),
			"COVERS must point from Component to Runbook",
		);
	});

	it("parses the structured exports with a stable header", () => {
		const incidents = table("exports/incidents.csv");
		assert.deepEqual(incidents.header, [
			"incident_id",
			"summary",
			"severity",
			"component_id",
			"runbook_id",
		]);
		assert.equal(incidents.rows.length, 5);
		for (const row of incidents.rows) {
			assert.equal(row.cells.length, incidents.header.length);
		}
	});

	it("keeps two components with the same display name and different ids", () => {
		const ambiguous = table("exports/components-ambiguous.csv");
		const names = ambiguous.rows.map((row) => row.cells[1]);
		const ids = ambiguous.rows.map((row) => row.cells[0]);
		assert.equal(new Set(names).size, 1, "the two rows must share a name");
		assert.equal(new Set(ids).size, 2, "the two rows must differ in id");
		assert.ok(names[0]?.includes("Checkout API"));
	});

	it("records an alias for the components", () => {
		const components = table("exports/components.csv");
		const aliases = components.rows.map((row) => row.cells[3]);
		assert.ok(aliases.includes("ledger"));
		assert.ok(aliases.includes("notifier"));
	});

	it("ships a revision that removes a relationship", () => {
		const current = table("exports/incidents.csv");
		const revision = table("exports/revisions/incidents.rev2.csv");

		const currentRow = current.rows.find(
			(row) => row.cells[0] === "INC-17" && row.cells.length > 4,
		);
		const revisionRow = revision.rows.find(
			(row) => row.cells[0] === "INC-17" && row.cells.length > 4,
		);
		assert.ok(currentRow && revisionRow);
		assert.equal(currentRow.cells[4], "RB-01");
		assert.equal(revisionRow.cells[4], "", "the revision must drop the runbook");
		assert.equal(revisionRow.cells[3], "CMP-1", "the component link stays");
	});

	it("keeps the incident of the unknown component without a runbook", () => {
		const incidents = table("exports/incidents.csv");
		const row = incidents.rows.find((r) => r.cells[0] === "INC-21");
		assert.ok(row);
		assert.equal(row.cells[3], "CMP-9");
		assert.equal(row.cells[4], "");
	});

	it("has a document for every incident of the export and one document only incident", () => {
		const docs = new Set(corpus.documents.map((doc) => doc.path));
		for (const row of table("exports/incidents.csv").rows) {
			const id = row.cells[0];
			assert.ok(
				docs.has(`docs/incidents/${id}.md`),
				`missing document for ${id}`,
			);
		}
		assert.ok(docs.has("docs/incidents/INC-22.md"));
		assert.ok(
			!table("exports/incidents.csv").rows.some((r) => r.cells[0] === "INC-22"),
			"INC-22 is the document-only incident",
		);
	});

	it("has a document for every runbook of the catalog", () => {
		const docs = new Set(corpus.documents.map((doc) => doc.path));
		for (const row of table("exports/runbooks.csv").rows) {
			const id = row.cells[0];
			assert.ok(docs.has(`docs/runbooks/${id}.md`), `missing runbook ${id}`);
		}
	});

	it("labels twenty questions with the required mix", () => {
		assert.equal(corpus.questions.length, 20);
		const cross = corpus.questions.filter((q) => q.type === "cross");
		const unanswerable = corpus.questions.filter(
			(q) => q.type === "unanswerable",
		);
		assert.ok(cross.length >= 8, "at least eight cross-document questions");
		assert.ok(
			unanswerable.length >= 4,
			"at least four unanswerable questions",
		);
		const ids = corpus.questions.map((q) => q.id);
		assert.equal(new Set(ids).size, ids.length, "question ids are unique");
	});

	it("points every claim at files that exist", () => {
		const known = new Set([
			...corpus.tables.map((t) => t.path),
			...corpus.documents.map((d) => d.path),
		]);
		for (const question of corpus.questions) {
			for (const claim of question.claims) {
				assert.ok(claim.keywords.length > 0, `${question.id} claim without keyword`);
				for (const source of claim.sources) {
					assert.ok(
						known.has(source),
						`${question.id} points at the unknown source ${source}`,
					);
				}
			}
		}
	});

	it("gives every claim a passage that carries all of its keywords", () => {
		const passages = [
			...chunkDocuments(corpus.documents),
			...chunkTables(selectInputs(corpus)),
		];
		for (const question of corpus.questions) {
			for (const claim of question.claims) {
				const carriers = passages.filter(
					(passage) =>
						claim.sources.includes(passage.source) &&
						claim.keywords.every((keyword) =>
							passage.content
								.toLowerCase()
								.includes(keyword.toLowerCase()),
						),
				);
				assert.ok(
					carriers.length > 0,
					`${question.id} claim ${claim.id} has no passage that carries ${claim.keywords.join(", ")}`,
				);
			}
		}
	});

	it("refuses a document that points out of the corpus root", () => {
		const outside = mkdtempSync(join(tmpdir(), "ontology-outside-"));
		const secret = join(outside, "secret.md");
		writeFileSync(secret, "the content of a file outside the corpus\n");
		const root = mkdtempSync(join(tmpdir(), "ontology-root-"));
		mkdirSync(join(root, "docs"), { recursive: true });
		writeFileSync(join(root, "schema.yaml"), "name: Corpus\n");
		writeFileSync(
			join(root, "questions.json"),
			JSON.stringify({ questions: [] }),
		);
		symlinkSync(secret, join(root, "docs", "escape.md"));
		assert.throws(
			() => loadCorpus(root),
			/points outside the corpus root/,
			"a corpus that reads a file outside its root must be refused",
		);
	});

	it("guards every unanswerable question with a forbidden pattern and a marker", () => {
		for (const question of corpus.questions.filter(
			(q) => q.type === "unanswerable",
		)) {
			assert.ok(
				(question.forbiddenPatterns ?? []).length > 0,
				`${question.id} has no forbidden pattern`,
			);
			assert.ok(
				(question.unknownMarkers ?? []).length > 0,
				`${question.id} has no unknown marker`,
			);
		}
	});
});

describe("csv parsing", () => {
	it("keeps the line number of every row", () => {
		const { rows } = parseCsv("a,b\n1,2\n3,4\n");
		assert.equal(rows[0]?.line, 2);
		assert.equal(rows[1]?.line, 3);
	});

	it("reads a quoted cell with a comma", () => {
		const { rows } = parseCsv('a,b\n"x, y",2\n');
		assert.equal(rows[0]?.cells[0], "x, y");
	});

	it("does not confuse the empty cell of a row with a missing row", () => {
		const incidents = table("exports/incidents.csv");
		const row = incidents.rows.find((r) => r.cells[0] === "INC-21");
		assert.equal(cell(row!, "runbook_id"), "");
	});
});
