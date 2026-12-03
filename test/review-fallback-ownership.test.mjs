/**
 * Tests for the ownership of the decision of an unanswered review.
 *
 * The fallback of the review reads the facts of the request, and the read
 * is asynchronous. While the facts are read, the human may answer the
 * question, the question may be replaced, the work may be paused or the
 * session may change. A decision that was made for a question that no
 * longer waits is a stale decision: it must not steer the session, it must
 * not propose the closure of an issue and it must not clear a wait that
 * belongs to a newer question.
 *
 * The tests below are the deferred snapshot of the review: the world
 * changes while the gathering is suspended, and the decision is refused.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { compareFallbackOwnership } from "../harness/review-fallback-ownership.ts";

/** The ownership of a decision that belongs to an open question. */
function ownership() {
	return {
		sessionId: "session-1",
		requestId: "request-1",
		questionRequestId: "question-1",
		questionOpen: true,
		paused: false,
	};
}

/**
 * Suspend the gathering of the facts.
 *
 * The await is the window in which the world changes: the human answers,
 * the question is replaced, the work is paused or the session changes.
 */
async function suspendedGathering() {
	await new Promise((resolve) => setTimeout(resolve, 1));
}

test("a decision of an unchanged request is current", () => {
	const before = ownership();
	const verdict = compareFallbackOwnership(before, { ...before });
	assert.equal(verdict.current, true);
});

test("a question that was answered while the facts were read makes the decision stale", async () => {
	const before = ownership();
	await suspendedGathering();
	const verdict = compareFallbackOwnership(before, {
		...before,
		questionOpen: false,
	});
	assert.equal(verdict.current, false);
	assert.match(verdict.reason, /answered or closed/);
});

test("a replaced question makes the decision stale", async () => {
	const before = ownership();
	await suspendedGathering();
	const verdict = compareFallbackOwnership(before, {
		...before,
		questionRequestId: "question-2",
	});
	assert.equal(verdict.current, false);
	assert.match(verdict.reason, /replaced/);
});

test("a changed session makes the decision stale", async () => {
	const before = ownership();
	await suspendedGathering();
	const verdict = compareFallbackOwnership(before, {
		...before,
		sessionId: "session-2",
	});
	assert.equal(verdict.current, false);
	assert.match(verdict.reason, /session changed/);
});

test("a changed request makes the decision stale", async () => {
	const before = ownership();
	await suspendedGathering();
	const verdict = compareFallbackOwnership(before, {
		...before,
		requestId: "request-2",
	});
	assert.equal(verdict.current, false);
	assert.match(verdict.reason, /request changed/);
});

test("a pause makes the decision stale", async () => {
	const before = ownership();
	await suspendedGathering();
	const verdict = compareFallbackOwnership(before, {
		...before,
		paused: true,
	});
	assert.equal(verdict.current, false);
	assert.match(verdict.reason, /paused/);
});

test("a question that was already closed stays current", () => {
	const before = { ...ownership(), questionOpen: false };
	const verdict = compareFallbackOwnership(before, { ...before });
	assert.equal(verdict.current, true);
});
