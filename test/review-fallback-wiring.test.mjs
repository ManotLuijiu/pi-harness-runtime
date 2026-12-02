import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { gatherReviewFallbackFacts } from "../harness/review-fallback-context.ts";
import { assessReviewFallback } from "../packages/jev-judge/dist/review-fallback.js";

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
	assert.ok(
		branch.indexOf("assessReviewFallback(") < branch.indexOf("explicitPause"),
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
