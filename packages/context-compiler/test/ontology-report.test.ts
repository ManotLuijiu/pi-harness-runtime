/**
 * Ontology Pilot - Report
 *
 * The summary of the pilot is generated from the score artifact of a run, so
 * that the document and the artifact can never disagree.
 */

import assert from "node:assert";
import { describe, it } from "node:test";

import type { ArmResult } from "../src/ontology/evaluate.js";
import {
	artifactFingerprint,
	assertReviewMatchesArtifact,
	automaticRecommendationLine,
	EXAMPLE_END,
	EXAMPLE_START,
	renderResultSection,
	renderTranscript,
	replaceExample,
	replaceResultSection,
	RESULT_END,
	RESULT_START,
	type ReviewSummary,
	type ScoreArtifact,
} from "../src/ontology/report.js";

/** An arm with the given numbers. */
function arm(overrides: Partial<ArmResult> = {}): ArmResult {
	return {
		arm: "raw",
		outcomes: new Array(20).fill(null).map((_, index) => ({
			id: `Q${index + 1}`,
			type: "single",
			prompt: `question ${index + 1}`,
			correct: false,
			answered: false,
			correctRuns: 0,
			answeredRuns: 0,
			runs: 3,
			calls: 3,
			unsupportedClaims: 0,
			contradictedClaims: 0,
			missingClaims: 0,
			missingCitations: 0,
			wrongCitations: [],
			falseAnswer: false,
			citations: [],
			answer: "",
			repetitions: [
				{
					answer: "INC-17 affects CMP-1.",
					citations: [
						{
							id: "S1",
							source: "docs/incidents/INC-17.md",
							startLine: 1,
							endLine: 4,
							excerpt: "# INC-17 - Checkout API latency spike",
						},
					],
					correct: false,
					answered: false,
					unsupportedClaims: 0,
					contradictedClaims: 0,
					wrongCitations: [],
					falseAnswer: false,
					contextTokens: 0,
					costUsd: 0,
				},
			],
			contextTokens: 0,
			inputTokens: 0,
			outputTokens: 0,
			costUsd: 0,
			durationMs: 0,
		})),
		correctlyCited: 17,
		answered: 19,
		perRepetition: [16, 18, 17],
		repetitions: 3,
		byType: {},
		unsupportedClaims: 2,
		contradictedClaims: 1,
		missingClaims: 3,
		missingCitations: 2,
		wrongCitations: 11,
		falseAnswers: 0,
		contextTokens: 27_220,
		modelCalls: 60,
		costUsd: 0.008194,
		durationMs: 1_000,
		...overrides,
	};
}

/** An artifact with the given arms. */
function artifact(overrides: Partial<ScoreArtifact> = {}): ScoreArtifact {
	return {
		answerer: "model",
		threshold: {
			requiredGain: 3,
			gain: 2,
			unsupportedOk: true,
			falseAnswersOk: true,
			passed: false,
			inconclusive: [],
		},
		recommendation: "keep_experimental",
		extraction: {
			status: "ok",
			durationMs: 28,
			facts: 24,
			diagnostics: 1,
		},
		raw: arm(),
		facts: arm({
			arm: "facts",
			correctlyCited: 19,
			answered: 20,
			perRepetition: [19, 20, 16],
			unsupportedClaims: 1,
			contradictedClaims: 0,
			wrongCitations: 7,
			contextTokens: 48_120,
			costUsd: 0.00969,
		}),
		misses: [],
		...overrides,
	};
}

describe("ontology pilot report", () => {
	it("renders every number of the artifact", () => {
		const section = renderResultSection(artifact());
		assert.ok(section.includes("17/20"));
		assert.ok(section.includes("19/20"));
		assert.ok(section.includes("27,220"));
		assert.ok(section.includes("48,120"));
		assert.ok(section.includes("$0.008194"));
		assert.ok(section.includes("$0.009690"));
		assert.ok(section.includes("16, 18, 17"));
		assert.ok(section.includes("19, 20, 16"));
		assert.ok(section.includes("provisional"));
	});

	it("renders the verdict of the blinded review next to the metric", () => {
		const section = renderResultSection(artifact(), {
			recommendation: "keep_experimental",
			reasons: [
				"the metric did not reach the threshold (gain 2, needed 3)",
				"the review did not reach the threshold (gain 0, needed 3)",
			],
			metric: {
				gain: 2,
				passed: false,
				unsupportedOk: false,
				falseAnswersOk: true,
			},
			review: {
				raw: { correctlyCited: 20, extraClaims: 0, falseAnswers: 0 },
				facts: { correctlyCited: 20, extraClaims: 0, falseAnswers: 0 },
				gain: 0,
				requiredGain: 3,
				unsupportedOk: true,
				falseAnswersOk: true,
				passed: false,
				recommendation: "keep_experimental",
				judged: 120,
				missing: [],
			},
		});
		assert.ok(section.includes("120 answers"));
		assert.ok(section.includes("without the label of the group"));
		assert.ok(section.includes("The content of a passage can still show"));
		assert.ok(section.includes("a gain of 0 against the 3"));
		assert.ok(section.includes("the review did not reach the threshold"));
		assert.ok(section.includes("keep experimental"));
	});

	it("says that the counts agree when the review and the metric count the same", () => {
		const section = renderResultSection(artifact(), {
			recommendation: "keep_experimental",
			reasons: [],
			metric: {
				gain: 2,
				passed: false,
				unsupportedOk: false,
				falseAnswersOk: true,
			},
			review: {
				raw: { correctlyCited: 17, extraClaims: 0, falseAnswers: 0 },
				facts: { correctlyCited: 19, extraClaims: 0, falseAnswers: 0 },
				gain: 2,
				requiredGain: 3,
				unsupportedOk: true,
				falseAnswersOk: true,
				passed: false,
				recommendation: "keep_experimental",
				judged: 120,
				missing: [],
			},
		});
		assert.ok(section.includes("so the two counts agree"));
	});
	it("says that the verdicts differ when the metric and the review disagree", () => {
		const section = renderResultSection(artifact(), {
			recommendation: "keep_experimental",
			reasons: [],
			metric: {
				gain: 2,
				passed: false,
				unsupportedOk: false,
				falseAnswersOk: true,
			},
			review: {
				raw: { correctlyCited: 10, extraClaims: 0, falseAnswers: 0 },
				facts: { correctlyCited: 20, extraClaims: 0, falseAnswers: 0 },
				gain: 10,
				requiredGain: 3,
				unsupportedOk: true,
				falseAnswersOk: true,
				passed: true,
				recommendation: "adopt",
				judged: 120,
				missing: [],
			},
		});
		assert.ok(section.includes("the verdict is different"));
		assert.ok(!section.includes("the verdict is the same"));
	});
	it("keeps the section free of the review when there is none", () => {
		const section = renderResultSection(artifact());
		assert.ok(!section.includes("120 answers"));
		assert.ok(!section.includes("the recommendation of the pilot is"));
	});
	it("refuses a review whose recommendation contradicts its numbers", () => {
		const run = artifact();
		const review: ReviewSummary = {
			recommendation: "adopt",
			reasons: [],
			review: {
				raw: { correctlyCited: 20, extraClaims: 0, falseAnswers: 0 },
				facts: { correctlyCited: 20, extraClaims: 0, falseAnswers: 0 },
				gain: 0,
				requiredGain: 3,
				unsupportedOk: true,
				falseAnswersOk: true,
				passed: false,
				recommendation: "keep_experimental",
				judged: 120,
				missing: [],
				fingerprint: artifactFingerprint(run),
			},
		};
		assert.throws(() => {
			assertReviewMatchesArtifact(review, run);
		});
	});
	it("publishes the verdict of the numbers and not the string of the file", () => {
		const run = artifact();
		const review: ReviewSummary = {
			recommendation: "adopt",
			reasons: [],
			review: {
				raw: { correctlyCited: 20, extraClaims: 0, falseAnswers: 0 },
				facts: { correctlyCited: 20, extraClaims: 0, falseAnswers: 0 },
				gain: 0,
				requiredGain: 3,
				unsupportedOk: true,
				falseAnswersOk: true,
				passed: false,
				recommendation: "keep_experimental",
				judged: 120,
				missing: [],
				fingerprint: artifactFingerprint(run),
			},
		};
		const section = renderResultSection(run, review);
		assert.ok(section.includes("keep experimental"));
		assert.ok(!section.includes("**adopt**"));
		assert.ok(section.includes("the review did not reach the threshold"));
	});
	it("refuses a review whose gain contradicts its counts", () => {
		const run = artifact();
		const review: ReviewSummary = {
			recommendation: "keep_experimental",
			review: {
				raw: { correctlyCited: 20, extraClaims: 0, falseAnswers: 0 },
				facts: { correctlyCited: 20, extraClaims: 0, falseAnswers: 0 },
				gain: 9,
				requiredGain: 3,
				unsupportedOk: true,
				falseAnswersOk: true,
				passed: false,
				recommendation: "keep_experimental",
				judged: 120,
				missing: [],
				fingerprint: artifactFingerprint(run),
			},
		};
		assert.throws(() => {
			assertReviewMatchesArtifact(review, run);
		});
	});
	it("refuses a review that claims a verdict its own numbers deny", () => {
		const run = artifact();
		const review: ReviewSummary = {
			recommendation: "adopt",
			review: {
				raw: { correctlyCited: 20, extraClaims: 0, falseAnswers: 0 },
				facts: { correctlyCited: 20, extraClaims: 0, falseAnswers: 0 },
				gain: 0,
				requiredGain: 3,
				unsupportedOk: true,
				falseAnswersOk: true,
				passed: true,
				recommendation: "adopt",
				judged: 120,
				missing: [],
				fingerprint: artifactFingerprint(run),
			},
		};
		assert.throws(() => {
			assertReviewMatchesArtifact(review, run);
		});
	});

	it("names the automatic result provisional without a review", () => {
		const section = renderResultSection(artifact());
		assert.ok(section.includes("provisional"));
		assert.ok(!section.includes("the recommendation of the pilot is"));
	});

	it("refuses a review whose cited passage changed", () => {
		const run = artifact();
		const review: ReviewSummary = {
			recommendation: "keep_experimental",
			review: {
				raw: { correctlyCited: 20, extraClaims: 0, falseAnswers: 0 },
				facts: { correctlyCited: 20, extraClaims: 0, falseAnswers: 0 },
				gain: 0,
				requiredGain: 3,
				unsupportedOk: true,
				falseAnswersOk: true,
				passed: false,
				recommendation: "keep_experimental",
				judged: 120,
				missing: [],
				fingerprint: artifactFingerprint(run),
			},
		};
		const changed = artifact();
		changed.raw.outcomes[0].repetitions[0].citations[0].excerpt =
			"another passage";
		assert.throws(() => {
			assertReviewMatchesArtifact(review, changed);
		});
		const moved = artifact();
		moved.raw.outcomes[0].repetitions[0].citations[0].startLine = 42;
		assert.throws(() => {
			assertReviewMatchesArtifact(review, moved);
		});
	});

	it("names the automatic result provisional in the transcript", () => {
		const transcript = renderTranscript(artifact({ recommendation: "adopt" }));
		assert.ok(transcript.includes("automatic recommendation: adopt"));
		assert.ok(!transcript.includes("] recommendation: adopt"));
		assert.ok(transcript.includes("provisional"));
	});

	it("labels the recommendation of the CLI as the automatic result", () => {
		const line = automaticRecommendationLine("adopt");
		assert.ok(line.includes("automatic recommendation: adopt"));
		assert.ok(line.includes("provisional"));
		assert.ok(!line.includes("] recommendation: adopt"));
	});

	it("refuses a review whose threshold changed", () => {
		const run = artifact();
		const review: ReviewSummary = {
			recommendation: "keep_experimental",
			review: {
				raw: { correctlyCited: 20, extraClaims: 0, falseAnswers: 0 },
				facts: { correctlyCited: 20, extraClaims: 0, falseAnswers: 0 },
				gain: 0,
				requiredGain: 3,
				unsupportedOk: true,
				falseAnswersOk: true,
				passed: false,
				recommendation: "keep_experimental",
				judged: 120,
				missing: [],
				fingerprint: artifactFingerprint(run),
			},
		};
		const stricter = artifact({
			threshold: {
				requiredGain: 5,
				gain: 2,
				unsupportedOk: true,
				falseAnswersOk: true,
				passed: false,
				inconclusive: [],
			},
		});
		assert.throws(() => {
			assertReviewMatchesArtifact(review, stricter);
		});
		const decided = artifact({ recommendation: "adopt" });
		assert.throws(() => {
			assertReviewMatchesArtifact(review, decided);
		});
	});

	it("refuses a review that records a lower threshold than the artifact", () => {
		const run = artifact();
		// The review file records a threshold of 1 and claims that a gain of
		// 1 is enough, so the file itself recommends the adoption.
		const review: ReviewSummary = {
			recommendation: "adopt",
			reasons: [],
			review: {
				raw: { correctlyCited: 19, extraClaims: 0, falseAnswers: 0 },
				facts: { correctlyCited: 20, extraClaims: 0, falseAnswers: 0 },
				gain: 1,
				requiredGain: 1,
				unsupportedOk: true,
				falseAnswersOk: true,
				passed: true,
				recommendation: "adopt",
				judged: 120,
				missing: [],
				fingerprint: artifactFingerprint(run),
			},
		};
		assert.throws(
			() => {
				assertReviewMatchesArtifact(review, run);
			},
			/the review records the threshold 1 while the artifact requires 3/,
		);
	});

	it("never publishes the adoption of a review that lowered the threshold", () => {
		const run = artifact();
		const review: ReviewSummary = {
			recommendation: "adopt",
			reasons: [],
			review: {
				raw: { correctlyCited: 19, extraClaims: 0, falseAnswers: 0 },
				facts: { correctlyCited: 20, extraClaims: 0, falseAnswers: 0 },
				gain: 1,
				requiredGain: 1,
				unsupportedOk: true,
				falseAnswersOk: true,
				passed: true,
				recommendation: "adopt",
				judged: 120,
				missing: [],
				fingerprint: artifactFingerprint(run),
			},
		};
		const section = renderResultSection(run, review);
		assert.ok(!section.includes("**adopt**"));
		assert.ok(section.includes("recommendation of the pilot is **keep experimental**"));
		assert.ok(section.includes("a gain of 1 against the 3 the plan asks for"));
	});

	it("accepts a review that records the threshold of the artifact", () => {
		const run = artifact();
		const review: ReviewSummary = {
			recommendation: "keep_experimental",
			reasons: [
				"the metric did not reach the threshold (gain 2, needed 3)",
				"the review did not reach the threshold (gain 0, needed 3)",
			],
			review: {
				raw: { correctlyCited: 20, extraClaims: 0, falseAnswers: 0 },
				facts: { correctlyCited: 20, extraClaims: 0, falseAnswers: 0 },
				gain: 0,
				requiredGain: 3,
				unsupportedOk: true,
				falseAnswersOk: true,
				passed: false,
				recommendation: "keep_experimental",
				judged: 120,
				missing: [],
				fingerprint: artifactFingerprint(run),
			},
		};
		assert.doesNotThrow(() => {
			assertReviewMatchesArtifact(review, run);
		});
		const section = renderResultSection(run, review);
		assert.ok(section.includes("recommendation of the pilot is **keep experimental**"));
		assert.ok(!section.includes("**adopt**"));
		assert.ok(section.includes("a gain of 0 against the 3 the plan asks for"));
	});

	it("refuses a review of another artifact", () => {
		const run = artifact();
		const inner = {
			raw: { correctlyCited: 20, extraClaims: 0, falseAnswers: 0 },
			facts: { correctlyCited: 20, extraClaims: 0, falseAnswers: 0 },
			gain: 0,
			requiredGain: 3,
			unsupportedOk: true,
			falseAnswersOk: true,
			passed: false,
			recommendation: "keep_experimental",
			judged: 120,
			missing: [],
			fingerprint: "0",
		};
		const review: ReviewSummary = {
			recommendation: "keep_experimental",
			review: inner,
		};
		assert.throws(() => {
			assertReviewMatchesArtifact(review, run);
		});
		const own: ReviewSummary = {
			recommendation: "keep_experimental",
			review: { ...inner, fingerprint: artifactFingerprint(run) },
		};
		assert.doesNotThrow(() => {
			assertReviewMatchesArtifact(own, run);
		});
		const without: ReviewSummary = {
			recommendation: "keep_experimental",
			review: { ...inner, fingerprint: undefined },
		};
		assert.throws(() => {
			assertReviewMatchesArtifact(without, run);
		});
	});

	it("names the reasons of an inconclusive run", () => {
		const section = renderResultSection(
			artifact({
				recommendation: "inconclusive",
				threshold: {
					requiredGain: 3,
					gain: 0,
					unsupportedOk: true,
					falseAnswersOk: true,
					passed: false,
					inconclusive: ["the extraction was unavailable: no binary"],
				},
			}),
		);
		assert.ok(section.includes("cannot decide"));
		assert.ok(section.includes("no binary"));
	});

	it("renders the transcript of the run from the artifact", () => {
		const transcript = renderTranscript(artifact());
		assert.ok(transcript.includes("[raw] correctly cited: 17/20"));
		assert.ok(transcript.includes("[facts] correctly cited: 19/20"));
		assert.ok(transcript.includes("gain: 2 (needed 3)"));
		assert.ok(transcript.includes("recommendation: keep_experimental"));
	});

	it("replaces the worked example of the document", () => {
		const document = [
			"# The pilot",
			"",
			EXAMPLE_START,
			"the old transcript",
			EXAMPLE_END,
		].join("\n");
		const updated = replaceExample(document, "the new transcript");
		assert.ok(updated.includes("the new transcript"));
		assert.ok(!updated.includes("the old transcript"));
	});

	it("replaces the result section of the document", () => {
		const document = [
			"# The pilot",
			"",
			RESULT_START,
			"the old summary",
			RESULT_END,
			"",
			"## The rest",
		].join("\n");
		const updated = replaceResultSection(document, "the new summary");
		assert.ok(updated.includes("the new summary"));
		assert.ok(!updated.includes("the old summary"));
		assert.ok(updated.includes("## The rest"));
	});

	it("writes the section behind a marker that the text mentions earlier", () => {
		const document = [
			"# The pilot",
			"",
			"The report writes the section between the markers",
			EXAMPLE_END,
			"and the start of the example.",
			EXAMPLE_START,
			"the old transcript",
			EXAMPLE_END,
		].join("\n");
		const updated = replaceExample(document, "the new transcript");
		assert.ok(updated.includes("the new transcript"));
		assert.ok(!updated.includes("the old transcript"));
	});

	it("refuses a document without a result section", () => {
		assert.throws(
			() => replaceResultSection("# The pilot", "the new summary"),
			/no section between/,
		);
	});
});
