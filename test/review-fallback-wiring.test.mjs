import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
	gatherReviewFallbackFacts,
	validationStateOfTodo,
} from "../harness/review-fallback-context.ts";
import { assessReviewFallback } from "../packages/jev-judge/dist/review-fallback.js";
import { summarizeValidationState } from "../packages/jev-judge/dist/validation-plan.js";

const index = readFileSync(new URL("../index.ts", import.meta.url), "utf8");
const record = readFileSync(
	new URL("../harness/jev-decision-record.ts", import.meta.url),
	"utf8",
);

const risk = {
	known: true,
	requiresExplicitAuthorization: false,
	destructive: false,
	reversible: true,
	external: false,
	sensitive: false,
};

function snapshotOf(items, ownItems = items) {
	return { available: true, items, ownItems };
}

test("the review texts are the todos of the request, not the question of the agent", () => {
	const facts = gatherReviewFallbackFacts({
		requestId: "req-1",
		questionText: "Should I publish the release?",
		risk,
		snapshot: snapshotOf([
			{ id: 1, subject: "Keep the issue open until the owner reviews it", status: "in_progress" },
		]),
		validationAvailable: true,
		validationOf: () => ({ hasPlan: false, finalTierPending: false, finalTierFailed: false }),
		authorized: true,
	});
	assert.deepEqual(facts.reviewTexts, [
		"Keep the issue open until the owner reviews it",
	]);
});

test("the work of the request is the work of its own todos", () => {
	const facts = gatherReviewFallbackFacts({
		requestId: "req-2",
		risk,
		snapshot: snapshotOf(
			[
				{ id: 1, subject: "Implement the change", status: "completed" },
				{ id: 2, subject: "Keep the issue open until the owner reviews it", status: "in_progress" },
			],
			[{ id: 1, subject: "Implement the change", status: "completed" }],
		),
		validationAvailable: true,
		validationOf: () => ({ hasPlan: false, finalTierPending: false, finalTierFailed: false }),
		authorized: true,
	});
	assert.equal(facts.work.state, "complete");
	assert.equal(facts.work.doneTodos, 1);
});

test("a request whose todos declare no validation plan has an unknown validation", () => {
	const facts = gatherReviewFallbackFacts({
		requestId: "req-3",
		risk,
		snapshot: snapshotOf([
			{ id: 1, subject: "Review the change when you have a moment", status: "completed" },
		]),
		validationAvailable: true,
		validationOf: () => ({ hasPlan: false, finalTierPending: false, finalTierFailed: false }),
		authorized: true,
	});
	assert.equal(facts.validation.available, true);
	assert.equal(facts.validation.state, "unknown");
	const assessment = assessReviewFallback(facts);
	assert.equal(assessment.recommendation, "wait_required");
	assert.equal(assessment.blockerKey, "validation-missing");
});

test("a failed final tier is a failure and never a passed validation", () => {
	const facts = gatherReviewFallbackFacts({
		requestId: "req-4",
		risk,
		snapshot: snapshotOf([
			{ id: 1, subject: "Review the change when you have a moment", status: "completed" },
		]),
		validationAvailable: true,
		validationOf: () => ({ hasPlan: true, finalTierPending: false, finalTierFailed: true }),
		authorized: true,
	});
	assert.equal(facts.validation.state, "failed");
	const assessment = assessReviewFallback(facts);
	assert.equal(assessment.recommendation, "wait_required");
});

test("the issue of the request is the issue its own todos carry", () => {
	const facts = gatherReviewFallbackFacts({
		requestId: "req-5",
		risk,
		snapshot: snapshotOf([
			{
				id: 1,
				subject: "Review the change when you have a moment",
				status: "completed",
				metadata: { bdIssueId: "pi-harness-runtime-e7a" },
			},
		]),
		validationAvailable: true,
		validationOf: () => ({ hasPlan: true, finalTierPending: false, finalTierFailed: false }),
		authorized: true,
	});
	assert.equal(facts.issueId, "pi-harness-runtime-e7a");
});

test("an unreadable task list leaves the work unknown", () => {
	const facts = gatherReviewFallbackFacts({
		requestId: "req-6",
		risk,
		snapshot: { available: false, items: null, reason: "the list could not be read" },
		validationAvailable: false,
		authorized: true,
	});
	assert.equal(facts.work.available, false);
	const assessment = assessReviewFallback(facts);
	assert.equal(assessment.recommendation, "wait_required");
	assert.equal(assessment.blockerKey, "work-unavailable");
});

test("a review that the text keeps the issue open for is a requirement and waits", () => {
	const facts = gatherReviewFallbackFacts({
		requestId: "req-7",
		risk,
		snapshot: snapshotOf([
			{
				id: 1,
				subject: "Keep the issue open until the owner and Codex review it",
				status: "in_progress",
			},
		]),
		validationAvailable: true,
		validationOf: () => ({ hasPlan: true, finalTierPending: false, finalTierFailed: false }),
		authorized: true,
	});
	const assessment = assessReviewFallback(facts);
	assert.equal(assessment.obligation, "mandatory");
	assert.equal(assessment.recommendation, "wait_required");
	assert.equal(assessment.blockerKey, "mandatory-review");
});

test("the wait branch of the harness assesses the fallback before it pauses the work", () => {
	const branch = index.slice(
		index.indexOf('if (outcome === "wait") {'),
		index.indexOf("// Close the question with the Jev decision."),
	);
	assert.match(branch, /assessReviewFallback\(/);
	assert.match(branch, /reviewFallbackFacts\(/);
	// The assessment comes before the pause of the work.
	const pauseAt = Math.max(branch.indexOf("pauseWork("), branch.indexOf("explicitPause"));
	assert.ok(
		branch.indexOf("assessReviewFallback(") < pauseAt,
		"the fallback is assessed before the work is paused",
	);
});

test("a recommendation that is not a wait is applied once through the steer of the fallback", () => {
	assert.match(index, /async function applyReviewFallback\(/);
	assert.match(index, /reviewContinuationSteer\(\{ assessment, questionText, openTodos \}\)/);
	assert.match(index, /reviewClosureSteer\(\{ assessment, questionText \}\)/);
	assert.match(index, /sendHarnessMessage\(pi, steer, \{ deliverAs: "steer" \}\)/);
});

test("the wait keeps the decision, its reason and the blocker in the record", () => {
	assert.match(index, /recordJevDecision\(evaluation, "blocked", \{\s*requestId,\s*detail: fallback\.blocker,\s*recommendation: fallback\.recommendation,/);
	assert.match(index, /showReviewFallbackStatus\(fallback, "blocked"\)/);
});

test("the record keeps the recommendation beside the decision of the judge", () => {
	assert.match(record, /recommendation\?: ReviewFallbackRecommendation;/);
	assert.match(record, /if \(input\.recommendation\) record\.recommendation = input\.recommendation;/);
});

test("the review texts include the description of the todos and the instruction of the request", () => {
	const facts = gatherReviewFallbackFacts({
		requestId: "req-8",
		risk,
		snapshot: snapshotOf([
			{
				id: 1,
				subject: "Implement the change",
				description: "Owner review is a prerequisite to completion",
				status: "completed",
			},
		]),
		requestInstruction: "Keep the issue open until the owner reviews it",
		validationAvailable: true,
		validationOf: () => ({ hasPlan: false, finalTierPending: false, finalTierFailed: false }),
		authorized: true,
	});
	assert.deepEqual(facts.reviewTexts, [
		"Keep the issue open until the owner reviews it",
		"Implement the change",
		"Owner review is a prerequisite to completion",
	]);
	const assessment = assessReviewFallback(facts);
	assert.equal(assessment.obligation, "mandatory");
});

test("a todo that declares its obligation is trusted", () => {
	const facts = gatherReviewFallbackFacts({
		requestId: "req-9",
		risk,
		snapshot: snapshotOf([
			{
				id: 7,
				subject: "Review the change",
				status: "in_progress",
				metadata: { reviewObligation: "mandatory" },
			},
		]),
		validationAvailable: true,
		validationOf: () => ({ hasPlan: false, finalTierPending: false, finalTierFailed: false }),
		authorized: true,
	});
	assert.equal(facts.reviewObligation.obligation, "mandatory");
	assert.match(facts.reviewObligation.source, /Todo 7/);
	const assessment = assessReviewFallback(facts);
	assert.equal(assessment.obligation, "mandatory");
	assert.equal(assessment.recommendation, "wait_required");
	assert.equal(assessment.blockerKey, "mandatory-review");
});

test("an unreadable validation state keeps the aggregate from being passed", () => {
	const facts = gatherReviewFallbackFacts({
		requestId: "req-10",
		risk,
		snapshot: snapshotOf([
			{ id: 1, subject: "Implement the change", status: "completed" },
			{ id: 2, subject: "Review the change when you have a moment", status: "completed" },
		]),
		validationAvailable: true,
		validationOf: (todo) =>
			todo.id === 1
				? { hasPlan: true, finalTierPending: false, finalTierFailed: false }
				: undefined,
		authorized: true,
	});
	assert.equal(facts.validation.state, "unknown");
	assert.equal(facts.validation.unreadable, 1);
	const assessment = assessReviewFallback(facts);
	assert.equal(assessment.recommendation, "wait_required");
	assert.equal(assessment.blockerKey, "validation-missing");
});

test("every unreadable state keeps the aggregate from being passed", () => {
	const facts = gatherReviewFallbackFacts({
		requestId: "req-11",
		risk,
		snapshot: snapshotOf([
			{ id: 1, subject: "Implement the change", status: "completed" },
			{ id: 2, subject: "Review the change when you have a moment", status: "completed" },
		]),
		validationAvailable: true,
		validationOf: () => undefined,
		authorized: true,
	});
	assert.equal(facts.validation.state, "unknown");
	assert.equal(facts.validation.unreadable, 2);
});

test("a positively known no-plan state is not an unreadable state", () => {
	const facts = gatherReviewFallbackFacts({
		requestId: "req-12",
		risk,
		snapshot: snapshotOf([
			{ id: 1, subject: "Implement the change", status: "completed" },
		]),
		validationAvailable: true,
		validationOf: () => ({ hasPlan: false, finalTierPending: false, finalTierFailed: false }),
		authorized: true,
	});
	assert.equal(facts.validation.state, "unknown");
	assert.equal(facts.validation.unreadable, 0);
});

test("a pending authorized validation is resumable", () => {
	const facts = gatherReviewFallbackFacts({
		requestId: "req-13",
		risk,
		snapshot: snapshotOf([
			{ id: 1, subject: "Implement the change", status: "completed" },
		]),
		validationAvailable: true,
		validationOf: () => ({ hasPlan: true, finalTierPending: true, finalTierFailed: false }),
		authorized: true,
	});
	assert.equal(facts.validation.state, "pending");
	assert.equal(facts.validation.missingIsAuthorized, true);
	const assessment = assessReviewFallback(facts);
	assert.equal(assessment.recommendation, "continue");
});

test("the runtime compares the ownership after the facts were read", () => {
	const branch = index.slice(
		index.indexOf('if (outcome === "wait") {'),
		index.indexOf("// Close the question with the Jev decision."),
	);
	// The ownership is captured before the facts are read.
	assert.ok(
		branch.indexOf("fallbackOwnership(requestId, pendingQuestion)") <
			branch.indexOf("await reviewFallbackFacts("),
		"the ownership is captured before the facts are read",
	);
	// The ownership is compared after the facts were read.
	assert.ok(
		branch.indexOf("await reviewFallbackFacts(") <
			branch.indexOf("compareFallbackOwnership("),
		"the ownership is compared after the facts were read",
	);
	assert.match(branch, /The fallback of the review was discarded/);
});

test("the application compares the ownership before it steers the session", () => {
	const apply = index.slice(
		index.indexOf("async function applyReviewFallback("),
		index.indexOf("const applyWaitDecision = async ("),
	);
	assert.match(apply, /compareFallbackOwnership\(/);
	assert.ok(
		apply.indexOf("compareFallbackOwnership(") < apply.indexOf("sendHarnessMessage("),
		"the ownership is compared before the steer is sent",
	);
	assert.match(apply, /discarded before it was applied/);
});

/**
 * The regressions of the round-two review (2026-12-03).
 *
 * The two findings were reproduced against the runtime before the repair:
 * an optional declaration of a Todo lowered an explicit requirement of the
 * instruction, and a plan that requires a final tier without declaring one
 * was read as a passed validation.
 */

/** A validation that a tier reported as passed. */
function passedState() {
	return {
		hasPlan: true,
		finalTierPending: false,
		finalTierFailed: false,
		tierStatus: "passed",
	};
}

test("an optional declaration never relaxes an explicit requirement of the instruction", () => {
	const facts = gatherReviewFallbackFacts({
		requestId: "req-14",
		risk,
		snapshot: snapshotOf([
			{
				id: 1,
				subject: "Implement the change",
				status: "completed",
				metadata: {
					bdIssueId: "pi-harness-runtime-e7a",
					reviewObligation: "optional",
				},
			},
		]),
		requestInstruction: "Owner review is required before closing",
		validationAvailable: true,
		validationOf: () => passedState(),
		authorized: true,
	});
	// The declaration is still read, and it still carries its provenance.
	assert.equal(facts.reviewObligation.obligation, "optional");
	const assessment = assessReviewFallback(facts);
	assert.equal(assessment.obligation, "mandatory");
	assert.equal(assessment.recommendation, "wait_required");
	assert.equal(assessment.blockerKey, "mandatory-review");
});

test("a mandatory description beside an optional declaration keeps the requirement", () => {
	const facts = gatherReviewFallbackFacts({
		requestId: "req-15",
		risk,
		snapshot: snapshotOf([
			{
				id: 1,
				subject: "Implement the change",
				status: "completed",
				metadata: { reviewObligation: "optional" },
			},
			{
				id: 2,
				subject: "Review the change",
				description: "Do not close until the owner reviewed it",
				status: "completed",
			},
		]),
		validationAvailable: true,
		validationOf: () => passedState(),
		authorized: true,
	});
	const assessment = assessReviewFallback(facts);
	assert.equal(assessment.obligation, "mandatory");
	assert.equal(assessment.recommendation, "wait_required");
});

test("genuinely optional feedback still permits the closure", () => {
	const facts = gatherReviewFallbackFacts({
		requestId: "req-16",
		risk,
		snapshot: snapshotOf([
			{
				id: 1,
				subject: "Implement the change",
				status: "completed",
				metadata: {
					bdIssueId: "pi-harness-runtime-e7a",
					reviewObligation: "optional",
				},
			},
		]),
		requestInstruction: "Review the change when you have a moment",
		validationAvailable: true,
		validationOf: () => passedState(),
		authorized: true,
	});
	const assessment = assessReviewFallback(facts);
	assert.equal(assessment.obligation, "optional");
	assert.equal(assessment.recommendation, "close_candidate");
});

test("an unrelated requirement does not turn an optional review into a required one", () => {
	const facts = gatherReviewFallbackFacts({
		requestId: "req-21",
		risk,
		snapshot: snapshotOf([
			{
				id: 1,
				subject: "Implement the change",
				status: "completed",
				metadata: {
					bdIssueId: "pi-harness-runtime-e7a",
					reviewObligation: "optional",
				},
			},
		]),
		requestInstruction: "Fix the sidebar. You must preserve existing settings.",
		validationAvailable: true,
		validationOf: () => passedState(),
		authorized: true,
	});
	const assessment = assessReviewFallback(facts);
	assert.equal(assessment.obligation, "optional");
	assert.equal(assessment.recommendation, "close_candidate");
	assert.equal(assessment.blockerKey, undefined);
});

test("a plain requirement of another thing does not make an optional review a required one", () => {
	for (const requestInstruction of [
		"You must preserve existing settings, and owner review is optional.",
		"Owner review is optional but you must run the tests.",
	]) {
		const facts = gatherReviewFallbackFacts({
			requestId: "req-22",
			risk,
			snapshot: snapshotOf([
				{
					id: 1,
					subject: "Implement the change",
					status: "completed",
					metadata: {
						bdIssueId: "pi-harness-runtime-e7a",
						reviewObligation: "optional",
					},
				},
			]),
			requestInstruction,
			validationAvailable: true,
			validationOf: () => passedState(),
			authorized: true,
		});
		const assessment = assessReviewFallback(facts);
		assert.equal(assessment.obligation, "optional");
		assert.equal(assessment.recommendation, "close_candidate");
		assert.equal(assessment.blockerKey, undefined);
	}
});

test("a plain requirement that demands the review keeps the fallback waiting", () => {
	const facts = gatherReviewFallbackFacts({
		requestId: "req-23",
		risk,
		snapshot: snapshotOf([
			{
				id: 1,
				subject: "Implement the change",
				status: "completed",
				metadata: {
					bdIssueId: "pi-harness-runtime-e7a",
					reviewObligation: "optional",
				},
			},
		]),
		requestInstruction: "You must get owner review before closing.",
		validationAvailable: true,
		validationOf: () => passedState(),
		authorized: true,
	});
	const assessment = assessReviewFallback(facts);
	assert.equal(assessment.obligation, "mandatory");
	assert.equal(assessment.recommendation, "wait_required");
	assert.equal(assessment.blockerKey, "mandatory-review");
});

test("a negated review and an independent target keep the fallback from waiting", () => {
	for (const requestInstruction of [
		"Owner review is not required.",
		"Owner review is not mandatory.",
		"You must finish the tests, and owner review is optional.",
	]) {
		const facts = gatherReviewFallbackFacts({
			requestId: "req-24",
			risk,
			snapshot: snapshotOf([
				{
					id: 1,
					subject: "Implement the change",
					status: "completed",
					metadata: {
						bdIssueId: "pi-harness-runtime-e7a",
						reviewObligation: "optional",
					},
				},
			]),
			requestInstruction,
			validationAvailable: true,
			validationOf: () => passedState(),
			authorized: true,
		});
		const assessment = assessReviewFallback(facts);
		assert.equal(assessment.obligation, "optional");
		assert.equal(assessment.recommendation, "close_candidate");
		assert.equal(assessment.blockerKey, undefined);
	}
});

test("an affirmative owner-review prerequisite keeps waiting beside the same optional metadata", () => {
	const facts = gatherReviewFallbackFacts({
		requestId: "req-25",
		risk,
		snapshot: snapshotOf([
			{
				id: 1,
				subject: "Implement the change",
				status: "completed",
				metadata: {
					bdIssueId: "pi-harness-runtime-e7a",
					reviewObligation: "optional",
				},
			},
		]),
		requestInstruction: "You must get owner review before closing.",
		validationAvailable: true,
		validationOf: () => passedState(),
		authorized: true,
	});
	const assessment = assessReviewFallback(facts);
	assert.equal(assessment.obligation, "mandatory");
	assert.equal(assessment.recommendation, "wait_required");
	assert.equal(assessment.blockerKey, "mandatory-review");
});

test("a plan that requires a final tier and declares none is never a passed validation", () => {
	const state = summarizeValidationState({ finalTierRequired: true }, []);
	assert.equal(state.planIncomplete, true);
	const facts = gatherReviewFallbackFacts({
		requestId: "req-17",
		risk,
		snapshot: snapshotOf([
			{
				id: 1,
				subject: "Implement the change",
				status: "completed",
				metadata: { bdIssueId: "pi-harness-runtime-e7a" },
			},
		]),
		validationAvailable: true,
		validationOf: () => validationStateOfTodo(state),
		authorized: true,
	});
	assert.equal(facts.validation.state, "unknown");
	assert.equal(facts.validation.planIncomplete, true);
	const assessment = assessReviewFallback(facts);
	assert.equal(assessment.recommendation, "wait_required");
	assert.equal(assessment.blockerKey, "validation-incomplete");
});

test("a large job without a measured pilot is never a passed validation", () => {
	const state = summarizeValidationState(
		{
			full: { kind: "full", command: "bun test tests/full", datasetSize: 10_000 },
			finalTierRequired: true,
		},
		[],
	);
	assert.equal(state.missingPilot, true);
	const facts = gatherReviewFallbackFacts({
		requestId: "req-18",
		risk,
		snapshot: snapshotOf([
			{
				id: 1,
				subject: "Implement the change",
				status: "completed",
				metadata: { bdIssueId: "pi-harness-runtime-e7a" },
			},
		]),
		validationAvailable: true,
		validationOf: () => validationStateOfTodo(state),
		authorized: true,
	});
	assert.equal(facts.validation.state, "unknown");
	assert.equal(facts.validation.planIncomplete, true);
	const assessment = assessReviewFallback(facts);
	assert.equal(assessment.recommendation, "wait_required");
	assert.equal(assessment.blockerKey, "validation-incomplete");
});

test("an unrun fast-only plan is work that remains and never a passed validation", () => {
	const state = summarizeValidationState({ fast: { kind: "fast" } }, []);
	const facts = gatherReviewFallbackFacts({
		requestId: "req-19",
		risk,
		snapshot: snapshotOf([
			{
				id: 1,
				subject: "Implement the change",
				status: "completed",
				metadata: { bdIssueId: "pi-harness-runtime-e7a" },
			},
		]),
		validationAvailable: true,
		validationOf: () => validationStateOfTodo(state),
		authorized: true,
	});
	assert.equal(facts.validation.state, "pending");
	assert.equal(facts.validation.missingIsAuthorized, true);
});

test("a failed fast-only plan is a failure", () => {
	const state = summarizeValidationState({ fast: { kind: "fast" } }, [
		{ ts: "2026-12-03T00:00:00.000Z", tier: "fast", status: "failed" },
	]);
	const facts = gatherReviewFallbackFacts({
		requestId: "req-20",
		risk,
		snapshot: snapshotOf([
			{
				id: 1,
				subject: "Implement the change",
				status: "completed",
				metadata: { bdIssueId: "pi-harness-runtime-e7a" },
			},
		]),
		validationAvailable: true,
		validationOf: () => validationStateOfTodo(state),
		authorized: true,
	});
	assert.equal(facts.validation.state, "failed");
});

test("a required reviewer blocks closure despite another optional reviewer", () => {
  for (const requestInstruction of [
    "Owner review is required and Codex review is optional.",
    "Codex review is optional but owner review is required.",
    "Owner review is optional and Codex review is required.",
    "Owner review is required. Codex review is optional.",
  ]) {
    const facts = gatherReviewFallbackFacts({
      requestId: "mixed-review-request",
      risk,
      requestInstruction,
      snapshot: snapshotOf([{
        id: 1, subject: "Implement change", status: "completed",
        metadata: { bdIssueId: "example-123", reviewObligation: "optional" },
      }]),
      validationAvailable: true,
      validationOf: () => passedState(),
      authorized: true,
    });
    const result = assessReviewFallback(facts);
    assert.equal(result.recommendation, "wait_required", requestInstruction);
    assert.equal(result.blockerKey, "mandatory-review", requestInstruction);
  }
});
