/**
 * Tests for the bounded synthesis of the drafts.
 *
 * The synthesis is the step that costs tokens, so the tests prove the
 * bounds: the debounce, the lease, the limits of the run, the
 * concurrency of one, the isolation of a failing candidate and the
 * cursor that survives a restart.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	claimBatch,
	readJournalState,
	takeLease,
} from "../harness/learning/journal.ts";
import { runSynthesis } from "../harness/learning/synthesis.ts";

/** A workspace of the learning. */
function workspace() {
	return mkdtempSync(join(tmpdir(), "learning-synthesis-"));
}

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
		fields: { outcome: "approve", policyRule: "plain-approval" },
		...overrides,
	};
}

/** The events of a chain that was applied. */
function appliedEvents(count = 1) {
	const events = [];
	for (let index = 0; index < count; index += 1) {
		events.push(
			event({
				eventId: `event-${index}`,
				requestId: `request-${index}`,
				fields: { outcome: "approve", policyRule: `rule-${index}` },
			}),
			event({
				eventId: `event-${index}-b`,
				seq: index + 1,
				requestId: `request-${index}`,
				event: "session.diagnostics.dispatch.sent",
				fields: { applicationOutcome: "dispatched" },
			}),
		);
	}
	return events;
}

test("a run writes the drafts of the candidates", async () => {
	const dir = workspace();
	const run = await runSynthesis({
		dir,
		events: appliedEvents(2),
		synthesize: async (candidate) => ({
			draft: {
				draftId: `draft-${candidate.candidateId.slice(0, 8)}`,
				skillId: "release-notes",
				namespace: "drafts/owner",
				state: "draft",
				title: "Release notes",
				summary: "The notes come from the changelog.",
				body: "Read the changelog.",
				provenance: candidate.evidence,
				revision: "abc",
				createdAt: "2026-12-04T10:00:00.000Z",
			},
			tokens: 100,
		}),
	});
	assert.equal(run.observed, 2);
	assert.equal(run.processed, 2);
	assert.equal(run.drafts.length, 2);
	assert.equal(run.tokens, 200);
	rmSync(dir, { recursive: true, force: true });
});

test("a run inside the debounce window does not start", async () => {
	const dir = workspace();
	let clock = 1_000;
	const options = {
		dir,
		events: appliedEvents(1),
		now: () => clock,
		nowIso: () => new Date(clock).toISOString(),
		synthesize: async () => ({ draft: undefined, tokens: 10 }),
	};
	const first = await runSynthesis(options);
	assert.equal(first.reason, undefined);
	const second = await runSynthesis(options);
	assert.equal(second.reason, "debounced");
	assert.equal(second.processed, 0);
	rmSync(dir, { recursive: true, force: true });
});

test("the lease of another worker stops the run", async () => {
	const dir = workspace();
	assert.equal(
		takeLease(dir, "other-worker", "2026-12-04T10:00:00.000Z"),
		true,
	);
	const run = await runSynthesis({
		dir,
		events: appliedEvents(1),
		synthesize: async () => ({ draft: undefined, tokens: 1 }),
	});
	assert.equal(run.reason, "another worker holds the journal");
	assert.equal(run.processed, 0);
	rmSync(dir, { recursive: true, force: true });
});

test("the bound of the candidates of a run is kept", async () => {
	const dir = workspace();
	const run = await runSynthesis({
		dir,
		events: appliedEvents(5),
		limits: { maxCandidates: 2 },
		synthesize: async (candidate) => ({
			draft: {
				draftId: candidate.candidateId,
				skillId: "s",
				namespace: "drafts/owner",
				state: "draft",
				title: "t",
				summary: "s",
				body: "b",
				provenance: candidate.evidence,
				revision: "r",
				createdAt: "2026-12-04T10:00:00.000Z",
			},
			tokens: 5,
		}),
	});
	assert.equal(run.processed, 2);
	rmSync(dir, { recursive: true, force: true });
});

test("the budget of the tokens stops the run", async () => {
	const dir = workspace();
	const run = await runSynthesis({
		dir,
		events: appliedEvents(4),
		limits: { maxTokens: 10 },
		synthesize: async () => ({
			draft: {
				draftId: "d",
				skillId: "s",
				namespace: "drafts/owner",
				state: "draft",
				title: "t",
				summary: "s",
				body: "b",
				provenance: ["e-1"],
				revision: "r",
				createdAt: "2026-12-04T10:00:00.000Z",
			},
			tokens: 8,
		}),
	});
	assert.ok(run.reason?.includes("token"));
	assert.ok(run.processed < 4);
	rmSync(dir, { recursive: true, force: true });
});

test("a failing candidate is isolated from the run", async () => {
	const dir = workspace();
	const run = await runSynthesis({
		dir,
		events: appliedEvents(3),
		synthesize: async (candidate) => {
			if (candidate.summary.includes("rule-0")) {
				throw new Error("the model refused");
			}
			return { draft: undefined, tokens: 1 };
		},
	});
	assert.equal(run.failures, 1);
	assert.equal(run.processed, 3);
	rmSync(dir, { recursive: true, force: true });
});

test("the cursor of the journal moves with the batch", async () => {
	const dir = workspace();
	await runSynthesis({
		dir,
		events: appliedEvents(2),
		synthesize: async () => ({ draft: undefined, tokens: 1 }),
	});
	const state = readJournalState(dir);
	assert.ok(state);
	assert.equal(state.cursor, 2);
	assert.equal(claimBatch(dir, { limit: 10 }).length, 0);
	rmSync(dir, { recursive: true, force: true });
});

test("a restart continues instead of starting over", async () => {
	const dir = workspace();
	await runSynthesis({
		dir,
		events: appliedEvents(2),
		synthesize: async () => ({ draft: undefined, tokens: 1 }),
	});
	const second = await runSynthesis({
		dir,
		events: appliedEvents(2),
		synthesize: async () => ({ draft: undefined, tokens: 1 }),
		now: () => Date.now() + 10_000_000,
	});
	assert.equal(second.observed, 2);
	assert.equal(second.processed, 0);
	rmSync(dir, { recursive: true, force: true });
});
