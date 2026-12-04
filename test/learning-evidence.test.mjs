/**
 * Tests for the evidence adapter of the learning workflow.
 *
 * The adapter turns the sanitized events of the session diagnostics into
 * candidates. The tests prove the three rules of the plan: only the
 * structured facts become the text, an incomplete chain is an unknown
 * and never a lesson, and the evidence of a candidate is a reference and
 * never a narration.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import {
	candidatesFromEvents,
	learningFingerprint,
	normalizeSubject,
} from "../harness/learning/evidence.ts";

/** One event of the contract. */
function event(overrides = {}) {
	return {
		schemaVersion: 1,
		eventId: "event-0001",
		seq: 1,
		ts: "2026-12-04T10:00:00.000Z",
		event: "session.diagnostics.evaluation.result",
		producer: "test",
		sessionId: "session-1",
		requestId: "request-1",
		critical: false,
		fields: {},
		...overrides,
	};
}

test("a decision that was applied is a lesson", () => {
	const candidates = candidatesFromEvents([
		event({
			fields: {
				outcome: "approve",
				policyRule: "plain-approval",
				reason: "authorized",
				decisionSummary: "The release notes are derived from the changelog.",
			},
		}),
		event({
			eventId: "event-0002",
			seq: 2,
			event: "session.diagnostics.dispatch.sent",
			fields: { applicationOutcome: "dispatched" },
		}),
	]);
	assert.equal(candidates.length, 1);
	assert.equal(candidates[0].kind, "lesson");
	assert.equal(candidates[0].completeness, "complete");
	assert.ok(candidates[0].summary.includes("plain-approval"));
	assert.equal(candidates[0].sessionId, "session-1");
});

test("a failed application is a defect of the runtime", () => {
	const candidates = candidatesFromEvents([
		event({ fields: { outcome: "approve", policyRule: "plain-approval" } }),
		event({
			eventId: "event-0002",
			seq: 2,
			event: "session.diagnostics.dispatch.failed",
			fields: { applicationOutcome: "failed", blocker: "host-refused" },
		}),
	]);
	assert.equal(candidates.length, 1);
	assert.equal(candidates[0].kind, "runtime-bug");
});

test("a chain without an application is incomplete and not a lesson", () => {
	const candidates = candidatesFromEvents([
		event({ fields: { outcome: "approve", policyRule: "plain-approval" } }),
	]);
	assert.equal(candidates.length, 1);
	assert.equal(candidates[0].completeness, "incomplete");
});

test("a decision that waited is not a candidate", () => {
	const candidates = candidatesFromEvents([
		event({ fields: { outcome: "wait", policyRule: "explicit-authorization" } }),
		event({
			eventId: "event-0002",
			seq: 2,
			event: "session.diagnostics.dispatch.sent",
			fields: { applicationOutcome: "dispatched" },
		}),
	]);
	assert.equal(candidates.length, 0);
});

test("the evidence of a candidate is a reference and not a narration", () => {
	const candidates = candidatesFromEvents([
		event({ fields: { outcome: "approve", policyRule: "plain-approval" } }),
		event({
			eventId: "event-0002",
			seq: 2,
			event: "session.diagnostics.dispatch.sent",
			fields: { applicationOutcome: "dispatched" },
		}),
	]);
	assert.deepEqual(candidates[0].evidence, ["event-0001", "event-0002"]);
	for (const reference of candidates[0].evidence) {
		assert.ok(reference.startsWith("event-"));
	}
});

test("the same observation is one candidate", () => {
	const events = [
		event({ fields: { outcome: "approve", policyRule: "plain-approval" } }),
		event({
			eventId: "event-0002",
			seq: 2,
			event: "session.diagnostics.dispatch.sent",
			fields: { applicationOutcome: "dispatched" },
		}),
	];
	const first = candidatesFromEvents(events);
	const second = candidatesFromEvents([
		...events,
		event({
			eventId: "event-0003",
			seq: 3,
			requestId: "request-2",
			event: "session.diagnostics.evaluation.result",
			fields: { outcome: "approve", policyRule: "plain-approval" },
		}),
		event({
			eventId: "event-0004",
			seq: 4,
			requestId: "request-2",
			event: "session.diagnostics.dispatch.sent",
			fields: { applicationOutcome: "dispatched" },
		}),
	]);
	assert.equal(first.length, 1);
	assert.equal(second.length, 2);
	// The fingerprint is the identity of the observation: the same rule is
	// the same candidate, also in another request.
	assert.equal(first[0].candidateId, second[0].candidateId);
	assert.equal(first[0].candidateId, second[1].candidateId);
});

test("another rule is another candidate", () => {
	const candidates = candidatesFromEvents([
		event({
			eventId: "event-0001",
			requestId: "request-1",
			fields: { outcome: "approve", policyRule: "plain-approval" },
		}),
		event({
			eventId: "event-0002",
			seq: 2,
			requestId: "request-1",
			event: "session.diagnostics.dispatch.sent",
			fields: { applicationOutcome: "dispatched" },
		}),
		event({
			eventId: "event-0003",
			seq: 3,
			requestId: "request-2",
			fields: { outcome: "approve", policyRule: "explicit-approval" },
		}),
		event({
			eventId: "event-0004",
			seq: 4,
			requestId: "request-2",
			event: "session.diagnostics.dispatch.sent",
			fields: { applicationOutcome: "dispatched" },
		}),
	]);
	assert.equal(candidates.length, 2);
	assert.notEqual(candidates[0].candidateId, candidates[1].candidateId);
});

test("the fingerprint ignores the numbers and the case", () => {
	assert.equal(
		learningFingerprint("lesson", "The Parser failed 3 times"),
		learningFingerprint("lesson", "the parser failed 12 times"),
	);
	assert.notEqual(
		learningFingerprint("lesson", "The parser failed"),
		learningFingerprint("runtime-bug", "The parser failed"),
	);
	assert.equal(normalizeSubject("  The   Parser  failed 3 times "), "the parser failed # times");
});

test("the bound of the candidates of one run is kept", () => {
	const events = [];
	for (let index = 0; index < 10; index += 1) {
		events.push(
			event({
				eventId: `event-${index}`,
				requestId: `request-${index}`,
				fields: { outcome: "approve", policyRule: `rule-${index}` },
			}),
		);
	}
	const candidates = candidatesFromEvents(events, { maxCandidates: 3 });
	assert.equal(candidates.length, 3);
});
