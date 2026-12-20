/**
 * Ontology Pilot - The blinded review
 *
 * The packet hides the arm of every group and the verdict counts a question
 * only when the judgments of its group cover every answer of the group.
 */

import assert from "node:assert";
import { describe, it } from "node:test";

import type { Arm, ArmResult } from "../src/ontology/evaluate.js";
import {
	applyJudgments,
	assertJudgmentsMatchPacket,
	assertKeyMatchesArtifact,
	buildPacket,
	type ReviewJudgment,
	type ReviewJudgmentFile,
} from "../src/ontology/review.js";
import type { ScoreArtifact } from "../src/ontology/report.js";

/** A repetition of an answer with its cited blocks. */
function repetition(answer: string, correct: boolean) {
	return {
		answer,
		citations: [
			{
				id: "S1",
				source: "docs/incidents/INC-17.md",
				startLine: 1,
				endLine: 4,
				excerpt: "# INC-17 - Checkout API latency spike",
			},
		],
		correct,
		answered: correct,
		unsupportedClaims: 0,
		contradictedClaims: 0,
		wrongCitations: [],
		falseAnswer: false,
		contextTokens: 100,
		costUsd: 0.0001,
	};
}

/** An arm with the given outcomes. */
function arm(name: Arm, correct: boolean[]): ArmResult {
	return {
		arm: name,
		outcomes: correct.map((value, index) => ({
			id: `Q${index + 1}`,
			type: "single" as const,
			prompt: `question ${index + 1}`,
			correct: value,
			answered: value,
			correctRuns: value ? 3 : 0,
			answeredRuns: value ? 3 : 0,
			runs: 3,
			calls: 3,
			unsupportedClaims: 0,
			contradictedClaims: 0,
			missingClaims: 0,
			missingCitations: 0,
			wrongCitations: [],
			falseAnswer: false,
			citations: ["S1"],
			answer: "INC-17 affects CMP-1.",
			repetitions: [
				repetition("INC-17 affects CMP-1.", value),
				repetition("INC-17 affects CMP-1.", value),
				repetition("INC-17 affects CMP-1.", value),
			],
			contextTokens: 300,
			inputTokens: 300,
			outputTokens: 30,
			costUsd: 0.0003,
			durationMs: 30,
		})),
		correctlyCited: correct.filter((value) => value).length,
		answered: correct.filter((value) => value).length,
		perRepetition: [correct.filter((value) => value).length],
		repetitions: 3,
		byType: {},
		unsupportedClaims: 0,
		contradictedClaims: 0,
		missingClaims: 0,
		missingCitations: 0,
		wrongCitations: 0,
		falseAnswers: 0,
		contextTokens: 300,
		modelCalls: 6,
		costUsd: 0.0006,
		durationMs: 60,
	};
}

/** An artifact with two questions per arm. */
function artifact(): ScoreArtifact {
	return {
		answerer: "model",
		threshold: {
			requiredGain: 3,
			gain: 0,
			unsupportedOk: true,
			falseAnswersOk: true,
			passed: false,
			inconclusive: [],
		},
		recommendation: "keep_experimental",
		extraction: {
			status: "ok",
			durationMs: 20,
			facts: 4,
			diagnostics: 0,
		},
		raw: arm("raw", [true, false]),
		facts: arm("facts", [true, true]),
		questions: [
			{
				id: "Q1",
				type: "single",
				prompt: "Which component does incident INC-17 affect?",
				claims: [
					{
						id: "c1",
						keywords: ["INC-17", "CMP-1"],
						sources: ["docs/incidents/INC-17.md"],
					},
				],
			},
			{
				id: "Q2",
				type: "single",
				prompt: "Which runbook covers CMP-1?",
				claims: [
					{
						id: "c1",
						keywords: ["CMP-1", "RB-01"],
						sources: ["docs/incidents/INC-17.md"],
					},
				],
			},
		],
	};
}

/** A judgment of one answer of a group. */
function judgment(groupId: string, index: number): ReviewJudgment {
	return {
		groupId,
		index,
		claims: { c1: "supported" },
		extraClaims: [],
	};
}

describe("ontology pilot blinded review", () => {
	it("names no arm in the packet and keeps it in the key", () => {
		const { packet, key } = buildPacket(artifact(), "seed-1");
		assert.equal(packet.groups.length, 4);
		const text = JSON.stringify(packet);
		assert.ok(!text.includes('"raw"'));
		assert.ok(!text.includes('"facts"'));
		for (const group of packet.groups) {
			assert.match(group.id, /^g\d{2}$/);
		}
		assert.equal(Object.keys(key.arms).length, 4);
		const repetitions = key.repetitions ?? {};
		assert.equal(Object.keys(repetitions).length, 4);
		for (const group of packet.groups) {
			assert.equal(repetitions[group.id], 3);
		}
	});

	it("shuffles the groups with the seed in the same order every time", () => {
		const first = buildPacket(artifact(), "seed-1").packet;
		const second = buildPacket(artifact(), "seed-1").packet;
		const third = buildPacket(artifact(), "seed-2").packet;
		assert.deepEqual(
			first.groups.map((group) => group.id),
			second.groups.map((group) => group.id),
		);
		assert.notDeepEqual(
			first.groups.map((group) => group.questionId),
			third.groups.map((group) => group.questionId),
		);
	});

	it("counts a question when the majority of its answers carries every claim", () => {
		const { packet, key } = buildPacket(artifact(), "seed-1");
		const judgments: ReviewJudgment[] = [];
		for (const group of packet.groups) {
			judgments.push(judgment(group.id, 0));
			judgments.push(judgment(group.id, 1));
			judgments.push(judgment(group.id, 2));
		}
		const result = applyJudgments(key, judgments, 3);
		assert.equal(result.raw.correctlyCited, 2);
		assert.equal(result.facts.correctlyCited, 2);
		assert.equal(result.gain, 0);
		assert.equal(result.passed, false);
		assert.deepEqual(result.missing, []);
		assert.deepEqual(result.incomplete, []);
	});

	it("does not count a group whose majority does not carry the claims", () => {
		const { packet, key } = buildPacket(artifact(), "seed-1");
		const group = packet.groups.find(
			(entry) => key.arms[entry.id] === "facts",
		);
		if (group === undefined) throw new Error("the fixture has no facts group");
		const judgments: ReviewJudgment[] = [];
		for (const entry of packet.groups) {
			for (const index of [0, 1, 2]) {
				const unsupported = entry.id === group.id && index < 2;
				judgments.push({
					groupId: entry.id,
					index,
					claims: { c1: unsupported ? "unsupported" : "supported" },
					extraClaims: [],
				});
			}
		}
		const result = applyJudgments(key, judgments, 3);
		assert.equal(result.raw.correctlyCited, 2);
		assert.equal(result.facts.correctlyCited, 1);
		assert.equal(result.gain, -1);
	});

	it("does not count a group whose judgments do not cover every answer", () => {
		const { packet, key } = buildPacket(artifact(), "seed-1");
		const group = packet.groups[0];
		const judgments = [judgment(group.id, 0)];
		const result = applyJudgments(key, judgments, 3);
		assert.deepEqual(result.incomplete, [group.id]);
		assert.equal(result.raw.correctlyCited, 0);
		assert.equal(result.facts.correctlyCited, 0);
	});

	it("reports a group without a judgment", () => {
		const { packet, key } = buildPacket(artifact(), "seed-1");
		const group = packet.groups[0];
		const judgments = [judgment(group.id, 0), judgment(group.id, 1)];
		const result = applyJudgments(key, judgments, 3);
		assert.ok(result.missing.length + result.incomplete.length > 0);
		assert.equal(result.judged, 2);
	});

	it("refuses a key that does not belong to the artifact", () => {
		const { key } = buildPacket(artifact(), "seed-1");
		assert.doesNotThrow(() => {
			assertKeyMatchesArtifact(key, artifact());
		});
		const other = artifact();
		other.raw.outcomes[0].repetitions[0].answer = "another run";
		assert.throws(() => {
			assertKeyMatchesArtifact(key, other);
		});
	});
	it("refuses a key whose repetition count was lowered", () => {
		const { key } = buildPacket(artifact(), "seed-1");
		const groupId = Object.keys(key.repetitions ?? {})[0];
		const lowered: typeof key = {
			...key,
			repetitions: { ...(key.repetitions ?? {}), [groupId]: 1 },
		};
		assert.throws(() => {
			assertKeyMatchesArtifact(lowered, artifact());
		});
	});
	it("refuses a key without the repetition count of its groups", () => {
		const { key } = buildPacket(artifact(), "seed-1");
		const without: typeof key = { ...key };
		delete without.repetitions;
		assert.throws(() => {
			assertKeyMatchesArtifact(without, artifact());
		});
	});
	it("refuses a key whose claim map was emptied", () => {
		const { key } = buildPacket(artifact(), "seed-1");
		const emptied: typeof key = { ...key, claims: {} };
		assert.throws(() => {
			assertKeyMatchesArtifact(emptied, artifact());
		});
	});
	it("refuses a key without the claim map of its groups", () => {
		const { key } = buildPacket(artifact(), "seed-1");
		const without: typeof key = { ...key };
		delete without.claims;
		assert.throws(() => {
			assertKeyMatchesArtifact(without, artifact());
		});
	});
	it("refuses a key without the identity of the packet", () => {
		const { key } = buildPacket(artifact(), "seed-1");
		const without: typeof key = { ...key };
		delete without.packetId;
		assert.throws(() => {
			assertKeyMatchesArtifact(without, artifact());
		});
		const withoutRun: typeof key = { ...key };
		delete withoutRun.fingerprint;
		assert.throws(() => {
			assertKeyMatchesArtifact(withoutRun, artifact());
		});
	});
	it("never counts a group as judged without its repetition count", () => {
		const { packet, key } = buildPacket(artifact(), "seed-1");
		const without: typeof key = { ...key };
		delete without.repetitions;
		const judgments = packet.groups.flatMap((group) =>
			[0, 1, 2].map((index) => judgment(group.id, index)),
		);
		const result = applyJudgments(without, judgments, 3);
		assert.equal(result.missing.length, 0);
		assert.equal(result.incomplete.length, 0);
		assert.equal(result.invalid.length, packet.groups.length);
		assert.equal(result.recommendation, "inconclusive");
		assert.equal(result.passed, false);
	});
	it("never counts a group as judged without its claim map", () => {
		const { packet, key } = buildPacket(artifact(), "seed-1");
		const without: typeof key = { ...key };
		delete without.claims;
		const judgments = packet.groups.flatMap((group) =>
			[0, 1, 2].map((index) => judgment(group.id, index)),
		);
		const result = applyJudgments(without, judgments, 3);
		assert.equal(result.invalid.length, packet.groups.length);
		assert.equal(result.recommendation, "inconclusive");
		assert.equal(result.passed, false);
	});
	it("never counts a judgment with an empty claim map as correct", () => {
		const { packet, key } = buildPacket(artifact(), "seed-1");
		const group = packet.groups.find(
			(entry) => (key.claims?.[entry.id] ?? []).length > 0,
		);
		if (group === undefined) throw new Error("the fixture has no claim");
		const judgments = [0, 1, 2].map((index) => ({
			...judgment(group.id, index),
			claims: {},
		}));
		const result = applyJudgments(key, judgments, 3);
		assert.ok(result.invalid.includes(group.id));
		assert.equal(result.facts.correctlyCited + result.raw.correctlyCited, 0);
		assert.equal(result.recommendation, "inconclusive");
	});

	it("refuses a judgment with an index outside the repetitions of the group", () => {
		const { packet, key } = buildPacket(artifact(), "seed-1");
		const group = packet.groups[0];
		const judgments = [
			{ ...judgment(group.id, 0), index: 5 },
			{ ...judgment(group.id, 1), index: 6 },
			{ ...judgment(group.id, 2), index: 7 },
		];
		const result = applyJudgments(key, judgments, 3);
		assert.ok(result.incomplete.includes(group.id));
		assert.equal(result.recommendation, "inconclusive");
		assert.equal(result.passed, false);
	});

	it("refuses a judgment whose claim ids do not match the question", () => {
		const { packet, key } = buildPacket(artifact(), "seed-1");
		const group = packet.groups.find(
			(entry) => (key.claims?.[entry.id] ?? []).length > 0,
		);
		if (group === undefined) throw new Error("the fixture has no claim");
		const judgments = [
			{ ...judgment(group.id, 0), claims: {} },
			{ ...judgment(group.id, 1), claims: {} },
			{ ...judgment(group.id, 2), claims: {} },
		];
		const result = applyJudgments(key, judgments, 3);
		assert.ok(result.invalid.includes(group.id));
		assert.equal(result.recommendation, "inconclusive");
	});

	it("never adopts with an incomplete review", () => {
		const { packet, key } = buildPacket(artifact(), "seed-1");
		const factsGroups = packet.groups.filter(
			(entry) => key.arms[entry.id] === "facts",
		);
		// Three treatment judgments with indexes outside the group and empty
		// claim maps, and no baseline judgment at all.
		const judgments = factsGroups.slice(0, 3).flatMap((group) =>
			[5, 6, 7].map((index) => ({
				...judgment(group.id, 0),
				index,
				claims: {},
			})),
		);
		const result = applyJudgments(key, judgments, 3);
		assert.notEqual(result.recommendation, "adopt");
		assert.equal(result.passed, false);
		assert.equal(result.recommendation, "inconclusive");
		assert.ok(result.missing.length > 0);
	});

	it("returns an inconclusive verdict when a group has no judgment", () => {
		const { packet, key } = buildPacket(artifact(), "seed-1");
		const judgments = packet.groups.flatMap((group) =>
			[0, 1, 2].map((index) => judgment(group.id, index)),
		);
		const without = judgments.slice(0, judgments.length - 3);
		const result = applyJudgments(key, without, 3);
		assert.ok(result.missing.length > 0);
		assert.equal(result.recommendation, "inconclusive");
		assert.equal(result.passed, false);
	});

	it("refuses a key whose cited passage changed", () => {
		const { key } = buildPacket(artifact(), "seed-1");
		const other = artifact();
		other.raw.outcomes[0].repetitions[0].citations[0].excerpt =
			"another passage";
		assert.throws(() => {
			assertKeyMatchesArtifact(key, other);
		});
		const moved = artifact();
		moved.raw.outcomes[0].repetitions[0].citations[0].startLine = 42;
		assert.throws(() => {
			assertKeyMatchesArtifact(key, moved);
		});
	});

	it("refuses a key whose claim labels changed", () => {
		const { key } = buildPacket(artifact(), "seed-1");
		const other = artifact();
		const question = other.questions?.[0];
		if (question === undefined) throw new Error("the fixture has no question");
		question.claims[0].keywords = ["INC-17", "CMP-9"];
		assert.throws(() => {
			assertKeyMatchesArtifact(key, other);
		});
	});

	it("refuses the judgments of another packet", () => {
		const first = buildPacket(artifact(), "seed-1");
		const second = buildPacket(artifact(), "seed-2");
		const judgments = first.packet.groups.flatMap((group) =>
			[0, 1, 2].map((index) => judgment(group.id, index)),
		);
		const file: ReviewJudgmentFile = {
			packetId: first.packet.id,
			judgments,
		};
		assert.doesNotThrow(() => {
			assertJudgmentsMatchPacket(first.packet.id, file);
		});
		assert.throws(() => {
			assertJudgmentsMatchPacket(second.packet.id, file);
		});
	});

	it("refuses a judgment file that names no packet", () => {
		const { packet } = buildPacket(artifact(), "seed-1");
		const file = { judgments: [] } as unknown as ReviewJudgmentFile;
		assert.throws(() => {
			assertJudgmentsMatchPacket(packet.id, file);
		});
	});

	it("keeps the gain of a review of another packet from flipping", () => {
		const first = buildPacket(artifact(), "seed-1");
		const second = buildPacket(artifact(), "seed-2");
		const judgments = first.packet.groups.flatMap((group) =>
			[0, 1, 2].map((index) => judgment(group.id, index)),
		);
		const file: ReviewJudgmentFile = {
			packetId: first.packet.id,
			judgments,
		};
		// The judgments of one shuffle cannot be scored against the key of
		// another shuffle: the groups of the two packets carry the same
		// positional ids for different questions.
		assert.throws(() => {
			assertJudgmentsMatchPacket(second.packet.id, file);
		});
		const scored = applyJudgments(second.key, file.judgments, 3);
		assert.ok(scored.gain !== 1 || scored.recommendation !== "adopt");
	});
});
