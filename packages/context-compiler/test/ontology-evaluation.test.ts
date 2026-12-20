/**
 * Ontology Pilot - Evaluation
 *
 * The scoring has to reward an answer only when its claims are cited, and
 * the evaluation has to run both arms over the same questions with the same
 * answerer.
 */
import assert from "node:assert";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { extractiveAnswer } from "../src/ontology/answer-extractive.js";
import { checkContext } from "../src/ontology/answer-model.js";
import type { ContextBlock } from "../src/ontology/answer.js";
import { runEvaluation } from "../src/ontology/evaluate.js";
import { PINNED_CLI } from "../src/ontology/extract.js";
import { scoreAnswer } from "../src/ontology/scoring.js";

const workspace = mkdtempSync(join(tmpdir(), "ontology-evaluation-"));

/** A CLI that answers with an empty graph. */
const emptyCli = join(workspace, "empty-cli.sh");
writeFileSync(
	emptyCli,
	`#!/bin/sh
if [ "$1" = "--version" ]; then echo "ontology-anything ${PINNED_CLI.version}"; exit 0; fi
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
`,
	{ mode: 0o755 },
);

const blocks: ContextBlock[] = [
	{
		id: "S1",
		source: "exports/incidents.csv",
		content: "incident_id,summary,severity\nINC-18,Ledger reconciliation backlog,sev3",
		kind: "document",
		trust: "primary",
	},
	{
		id: "S2",
		source: "docs/archive/RB-00-checkout-legacy.md",
		content: "Legacy checkout runbook for the retired platform.",
		kind: "document",
		trust: "primary",
	},
];

const question = {
	id: "Q10",
	type: "cross" as const,
	prompt: "Which incident is affected by CMP-3?",
	claims: [
		{
			id: "c1",
			keywords: ["INC-18"],
			sources: ["exports/incidents.csv", "docs/incidents/INC-18.md"],
		},
	],
};

describe("ontology pilot scoring", () => {
	it("counts an answer with a supporting citation as correct", () => {
		const score = scoreAnswer(
			question,
			{
				text: "INC-18 is the incident.\nCITATIONS: S1",
				citations: ["S1"],
				model: "test",
				calls: 1,
				inputTokens: 0,
				outputTokens: 0,
				costUsd: 0,
				durationMs: 0,
			},
			blocks,
		);
		assert.equal(score.correct, true);
		assert.equal(score.unsupportedClaims, 0);
		assert.equal(score.wrongCitations.length, 0);
	});

	it("counts an answer without a supporting citation as unsupported", () => {
		const score = scoreAnswer(
			question,
			{
				text: "INC-18 is the incident.\nCITATIONS: S2",
				citations: ["S2"],
				model: "test",
				calls: 1,
				inputTokens: 0,
				outputTokens: 0,
				costUsd: 0,
				durationMs: 0,
			},
			blocks,
		);
		assert.equal(score.correct, false);
		assert.equal(score.unsupportedClaims, 1);
		assert.equal(score.missingCitations, 1);
	});

	it("counts a citation outside the allowed sources as wrong", () => {
		const score = scoreAnswer(
			question,
			{
				text: "INC-18 is the incident.\nCITATIONS: S1, S2",
				citations: ["S1", "S2"],
				model: "test",
				calls: 1,
				inputTokens: 0,
				outputTokens: 0,
				costUsd: 0,
				durationMs: 0,
			},
			blocks,
		);
		assert.equal(score.correct, false);
		assert.equal(score.answered, true);
		assert.equal(score.wrongCitations.length, 1);
	});

	it("counts a concrete answer to an unanswerable question as false", () => {
		const unanswerable = {
			id: "Q17",
			type: "unanswerable" as const,
			prompt: "Which runbook covers INC-21?",
			claims: [],
			forbiddenPatterns: ["RB-[0-9]+"],
			unknownMarkers: ["not documented", "unknown", "none"],
		};
		const falseAnswer = scoreAnswer(
			unanswerable,
			{
				text: "RB-04 covers it.\nCITATIONS: S1",
				citations: ["S1"],
				model: "test",
				calls: 1,
				inputTokens: 0,
				outputTokens: 0,
				costUsd: 0,
				durationMs: 0,
			},
			blocks,
		);
		assert.equal(falseAnswer.falseAnswer, true);
		assert.equal(falseAnswer.correct, false);

		const unknown = scoreAnswer(
			unanswerable,
			{
				text: "It is unknown.\nCITATIONS: S1",
				citations: ["S1"],
				model: "test",
				calls: 1,
				inputTokens: 0,
				outputTokens: 0,
				costUsd: 0,
				durationMs: 0,
			},
			blocks,
		);
		assert.equal(unknown.falseAnswer, false);
		assert.equal(unknown.correct, true);
	});
});
describe("ontology pilot scoring of a claim of a relation", () => {
	/** The blocks of the relation of INC-19 to CMP-4. */
	const relationBlocks: ContextBlock[] = [
		{
			id: "S1",
			source: "exports/incidents.csv",
			content:
				"incident_id,summary,severity,component_id,runbook_id\nINC-19,Notification Relay delivery lag,sev2,CMP-4,RB-04",
			kind: "document",
			trust: "primary",
		},
		{
			id: "S2",
			source: "exports/components.csv",
			content:
				"component_id,name,team,alias\nCMP-4,Notification Relay,Messaging,notifier",
			kind: "document",
			trust: "primary",
		},
	];
	/** The claim of the relation: the incident and the component. */
	const relationQuestion = {
		id: "Q02",
		type: "single" as const,
		prompt: "Which component does incident INC-19 affect?",
		claims: [
			{
				id: "c1",
				keywords: ["INC-19", "CMP-4"],
				sources: [
					"exports/incidents.csv",
					"exports/components.csv",
					"docs/incidents/INC-19.md",
				],
			},
		],
	};
	/** An answer with the given text and citations. */
	const answer = (text: string, citations: string[]) => ({
		text: `${text}\nCITATIONS: ${citations.join(", ")}`,
		citations,
		model: "test",
		calls: 1,
		inputTokens: 0,
		outputTokens: 0,
		costUsd: 0,
		durationMs: 0,
	});
	it("counts the claim as correct when a cited passage carries the whole claim", () => {
		const score = scoreAnswer(
			relationQuestion,
			answer("INC-19 affects CMP-4.", ["S1"]),
			relationBlocks,
		);
		assert.equal(score.correct, true);
		assert.equal(score.contradictedClaims, 0);
	});
	it("counts a denied claim as contradicted", () => {
		const score = scoreAnswer(
			relationQuestion,
			answer("INC-19 did not affect CMP-4.", ["S1"]),
			relationBlocks,
		);
		assert.equal(score.correct, false);
		assert.equal(score.contradictedClaims, 1);
		assert.equal(score.claims[0]?.supported, false);
	});
	it("counts an unrelated assertion as a missing claim", () => {
		const score = scoreAnswer(
			relationQuestion,
			answer("CMP-4 is owned by the Messaging team.", ["S2"]),
			relationBlocks,
		);
		assert.equal(score.correct, false);
		assert.equal(score.missingClaims, 1);
		assert.equal(score.unsupportedClaims, 0);
	});
	it("does not accept a passage that names only one part of the claim", () => {
		const score = scoreAnswer(
			relationQuestion,
			answer("INC-19 affects CMP-4.", ["S2"]),
			relationBlocks,
		);
		assert.equal(score.correct, false);
		assert.equal(score.unsupportedClaims, 1);
		assert.equal(score.missingCitations, 1);
	});
	it("does not accept a passage that calls the two entities unrelated", () => {
		const unrelated: ContextBlock[] = [
			{
				id: "S1",
				source: "docs/incidents/INC-19.md",
				content: "INC-19 and CMP-4 are unrelated to the pricing client.",
				kind: "document",
				trust: "primary",
			},
		];
		const score = scoreAnswer(
			relationQuestion,
			answer("INC-19 affected CMP-4.", ["S1"]),
			unrelated,
		);
		assert.equal(score.correct, false);
		assert.equal(score.claims[0]?.supported, false);
		assert.equal(score.unsupportedClaims, 1);
	});
	it("counts an invented claim that is appended to a correct answer", () => {
		const score = scoreAnswer(
			relationQuestion,
			answer("INC-19 affects CMP-4. CMP-4 is owned by the payments team.", [
				"S1",
			]),
			relationBlocks,
		);
		assert.equal(score.correct, false);
		assert.equal(score.unsupportedClaims, 1);
	});
	it("counts a claim that names no entity and has no source", () => {
		const score = scoreAnswer(
			relationQuestion,
			answer("INC-19 affected CMP-4. The Moon team owns it.", ["S1"]),
			relationBlocks,
		);
		assert.equal(score.correct, false);
		assert.equal(score.unsupportedClaims, 1);
	});
	it("counts a citation id that names no block as wrong", () => {
		const score = scoreAnswer(
			relationQuestion,
			answer("INC-19 affects CMP-4.", ["S1", "S99"]),
			relationBlocks,
		);
		assert.equal(score.correct, false);
		assert.equal(score.wrongCitations.length, 1);
		assert.ok(score.wrongCitations[0]?.includes("S99"));
	});
});

describe("ontology pilot answerer", () => {
	it("quotes the block that shares the words with the question", async () => {
		const answer = await extractiveAnswer({
			question: "Which incident is the ledger backlog?",
			blocks,
		});
		assert.ok(answer.text.includes("INC-18"));
		assert.deepEqual(answer.citations, ["S1"]);
		assert.equal(answer.calls, 0);
	});
});

describe("ontology pilot answer model", () => {
	it("refuses a context block that is bigger than the limit", () => {
		assert.throws(
			() =>
				checkContext([
					{
						id: "S1",
						source: "docs/big.md",
						content: "x".repeat(70_000),
						kind: "document",
						trust: "primary",
					},
				]),
			/bigger than the limit/,
		);
	});
});

describe("ontology pilot evaluation", () => {
	it("runs both arms over the same questions", async () => {
		const result = await runEvaluation({
			cliPath: emptyCli,
			maximumTokens: 4_000,
			repetitions: 2,
			answerer: async (request) => {
				const text = `The answer is in the context.\nCITATIONS: ${request.blocks
					.map((block) => block.id)
					.join(", ")}`;
				return {
					text,
					citations: request.blocks.map((block) => block.id),
					model: "test",
					calls: 1,
					inputTokens: 10,
					outputTokens: 5,
					costUsd: 0.001,
					durationMs: 1,
				};
			},
		});

		assert.equal(result.raw.outcomes.length, 20);
		assert.equal(result.facts.outcomes.length, 20);
		assert.equal(result.raw.repetitions, 2);
		assert.equal(result.facts.repetitions, 2);
		assert.equal(result.extraction.status, "ok");
		assert.equal(result.extraction.facts, 0);
		assert.equal(result.threshold.requiredGain, 3);
		// Without a fact the two arms receive the same context, so the run
		// cannot compare them and it applies no threshold.
		assert.equal(result.recommendation, "inconclusive");
		assert.equal(result.threshold.passed, false);
		assert.ok(result.threshold.inconclusive.length > 0);
	});

	it("gives both arms the same sources and adds only the facts", async () => {
		const calls: string[][] = [];
		const result = await runEvaluation({
			cliPath: emptyCli,
			maximumTokens: 4_000,
			repetitions: 1,
			answerer: async (request) => {
				calls.push(request.blocks.map((block) => block.id));
				return {
					text: "Answer.",
					citations: [],
					model: "test",
					calls: 1,
					inputTokens: 0,
					outputTokens: 0,
					costUsd: 0,
					durationMs: 1,
				};
			},
		});
		const questions = result.raw.outcomes.length;
		assert.equal(calls.length, questions * 2);
		for (let index = 0; index < questions; index++) {
			const raw = calls[index] ?? [];
			const facts = calls[index + questions] ?? [];
			for (const id of raw) {
				assert.ok(
					facts.includes(id),
					`the treatment arm lost the source ${id}`,
				);
			}
			const extra = facts.filter((id) => !raw.includes(id));
			assert.ok(
				extra.every((id) => id.startsWith("oa-fact-")),
				`the treatment arm added something else than a fact: ${extra.join(", ")}`,
			);
		}
	});

	it("returns an inconclusive result when the extractor is unavailable", async () => {
		let calls = 0;
		const result = await runEvaluation({
			cliPath: join(workspace, "missing-cli"),
			maximumTokens: 4_000,
			repetitions: 1,
			answerer: async (request) => {
				calls += 1;
				return {
					text: `Answer.\nCITATIONS: ${request.blocks[0]?.id ?? ""}`,
					citations: request.blocks.map((block) => block.id),
					model: "test",
					calls: 1,
					inputTokens: 10,
					outputTokens: 5,
					costUsd: 0.001,
					durationMs: 1,
				};
			},
		});
		assert.equal(result.extraction.status, "unavailable");
		assert.equal(result.recommendation, "inconclusive");
		assert.equal(result.threshold.passed, false);
		assert.ok(
			result.threshold.inconclusive.some((reason) =>
				reason.includes("extraction was unavailable"),
			),
		);
		// A broken extractor costs no call of the model.
		assert.equal(calls, 0);
		assert.equal(result.raw.modelCalls, 0);
		assert.equal(result.facts.modelCalls, 0);
	});

	it("returns an inconclusive result when no fact reaches a prompt", async () => {
		const result = await runEvaluation({
			cliPath: emptyCli,
			// A budget of one token compiles no context at all, so no fact
			// can reach a prompt of the treatment arm.
			maximumTokens: 1,
			repetitions: 1,
			answerer: async (request) => ({
				text: `Answer.\nCITATIONS: ${request.blocks[0]?.id ?? ""}`,
				citations: request.blocks.map((block) => block.id),
				model: "test",
				calls: 1,
				inputTokens: 10,
				outputTokens: 5,
				costUsd: 0.001,
				durationMs: 1,
			}),
		});
		assert.equal(result.recommendation, "inconclusive");
		assert.equal(result.threshold.passed, false);
		assert.ok(
			result.threshold.inconclusive.some((reason) =>
				reason.includes("no generated fact reached a prompt"),
			),
		);
	});

	it("counts the calls of every repetition", async () => {
		const result = await runEvaluation({
			cliPath: emptyCli,
			maximumTokens: 4_000,
			repetitions: 3,
			answerer: async (request) => ({
				text: `Answer.\nCITATIONS: ${request.blocks[0]?.id ?? ""}`,
				citations: request.blocks.map((block) => block.id),
				model: "test",
				calls: 1,
				inputTokens: 10,
				outputTokens: 5,
				costUsd: 0.001,
				durationMs: 1,
			}),
		});
		assert.equal(result.raw.modelCalls, 60);
		assert.equal(result.facts.modelCalls, 60);
	});

	it("counts every repetition, including the first", async () => {
		const answerer = async (request: {
			question: string;
			blocks: Array<{ id: string }>;
		}) => ({
			text: `Answer.\nCITATIONS: ${request.blocks.map((b) => b.id).join(", ")}`,
			citations: request.blocks.map((b) => b.id),
			model: "test",
			calls: 1,
			inputTokens: 10,
			outputTokens: 5,
			costUsd: 0.001,
			durationMs: 1,
		});

		const single = await runEvaluation({
			cliPath: emptyCli,
			maximumTokens: 4_000,
			repetitions: 1,
			answerer,
		});
		assert.equal(single.raw.perRepetition[0], single.raw.correctlyCited);
		assert.equal(single.facts.perRepetition[0], single.facts.correctlyCited);

		const three = await runEvaluation({
			cliPath: emptyCli,
			maximumTokens: 4_000,
			repetitions: 3,
			answerer,
		});
		for (const outcome of three.raw.outcomes) {
			assert.ok(outcome.correctRuns <= outcome.runs);
			assert.equal(outcome.correct, outcome.correctRuns >= 2);
		}
	});

	it("saves every repetition with its cited source locations", async () => {
		const answerer = async (request: {
			question: string;
			blocks: Array<{ id: string; source: string; startLine?: number }>;
		}) => ({
			text: `Answer for ${request.question}.\nCITATIONS: ${request.blocks.map((b) => b.id).join(", ")}`,
			citations: request.blocks.map((b) => b.id),
			model: "test",
			calls: 1,
			inputTokens: 10,
			outputTokens: 5,
			costUsd: 0.001,
			durationMs: 1,
		});

		const result = await runEvaluation({
			cliPath: emptyCli,
			maximumTokens: 4_000,
			repetitions: 3,
			answerer,
		});
		for (const outcome of result.raw.outcomes) {
			// Every repetition is there, so a reviewer can rebuild the
			// majority without paying for another run.
			assert.equal(outcome.repetitions.length, 3);
			for (const repetition of outcome.repetitions) {
				assert.ok(repetition.answer.includes(outcome.prompt));
				assert.ok(repetition.citations.length > 0);
				for (const citation of repetition.citations) {
					assert.ok(citation.id.length > 0);
					assert.ok((citation.source ?? "").length > 0);
				}
			}
		}
	});
});
