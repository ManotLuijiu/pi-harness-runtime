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
