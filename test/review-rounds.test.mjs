/**
 * The rounds of a task and the rule of the owner for the third one.
 *
 * A task is reviewed at most three times. A fourth round is refused, and
 * after the third round the rule of the owner decides: the reviewer names
 * the impact of every open finding and how it compares with the code of
 * `develop`, and the code reads those fields.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	MAX_REVIEW_ROUNDS,
	RoundStore,
	decideByOwnerRule,
} from "../harness/agent-communication/review/rounds.ts";
import { WriteReviewBlackboard } from "../packages/write-review/dist/index.js";

function tempRoot() {
	return mkdtempSync(join(tmpdir(), "review-rounds-"));
}

function round(jobId, findings = []) {
	return { round: 1, jobId, digest: "d1", verdict: "changes_requested", findings, at: 1 };
}

test("the rounds of a task are counted and a fourth round is refused", () => {
	const root = tempRoot();
	const store = new RoundStore(root);
	assert.equal(store.nextRound("task-1"), 1);
	store.recordRound("task-1", { ...round("job-1"), round: 1 });
	assert.equal(store.nextRound("task-1"), 2);
	store.recordRound("task-1", { ...round("job-2"), round: 2 });
	assert.equal(store.nextRound("task-1"), 3);
	store.recordRound("task-1", { ...round("job-3"), round: 3 });
	assert.equal(store.nextRound("task-1"), null, "a fourth round is refused");
	assert.equal(store.refuseRound("task-1").refused, true);
	assert.match(store.refuseRound("task-1").reason, /3/);
	rmSync(root, { recursive: true, force: true });
});

test("a stale round does not use up a round of the task", () => {
	// A stale round is about a code that is not there any more: the
	// try that comes after it asks the same question again, under the
	// same number, and three stale rounds do not exhaust the limit.
	const root = tempRoot();
	const store = new RoundStore(root);
	store.recordRound("task-1", { ...round("job-1"), round: 1, stale: true });
	assert.equal(
		store.nextRound("task-1"),
		1,
		"the retry asks the same question again",
	);
	store.recordRound("task-1", { ...round("job-2"), round: 2, stale: true });
	store.recordRound("task-1", { ...round("job-3"), round: 3, stale: true });
	assert.equal(
		store.nextRound("task-1"),
		1,
		"three stale rounds do not exhaust the limit",
	);
	assert.equal(
		store.read("task-1").rounds.length,
		3,
		"the stale rounds stay in the history",
	);
	rmSync(root, { recursive: true, force: true });
});

test("one round of a task is one record", () => {
	// Two sessions that finish a review of the same task at the same
	// time write the same file: the round that arrived first is the
	// round, and the second one does not advance the task twice.
	const root = tempRoot();
	const store = new RoundStore(root);
	store.recordRound("task-1", { ...round("job-1"), round: 1 });
	store.recordRound("task-1", { ...round("job-2"), round: 1 });
	const state = store.read("task-1");
	assert.equal(state.rounds.length, 1, "one accepted record per round number");
	assert.equal(state.rounds[0].jobId, "job-1", "the round that arrived first is the round");
	assert.equal(store.nextRound("task-1"), 2, "the task advances once");
	rmSync(root, { recursive: true, force: true });
});

test("a state of the rounds that cannot be read stops the task", () => {
	// A file that exists and cannot be read is not a new state: the
	// rounds that are there are not known, and a round that is written
	// now would write over them.
	const root = tempRoot();
	const store = new RoundStore(root);
	const name = createHash("sha256").update("task-1").digest("hex").slice(0, 32);
	const path = join(root, "review-rounds", `${name}.json`);
	const broken = "{ this is not a state";
	mkdirSync(join(root, "review-rounds"), { recursive: true });
	writeFileSync(path, broken);
	assert.equal(
		store.nextRound("task-1"),
		null,
		"the advancement of the task stops",
	);
	assert.match(
		store.refuseRound("task-1").reason,
		/could not be read/,
		"the refusal names the state",
	);
	assert.throws(
		() => store.recordRound("task-1", { ...round("job-1"), round: 1 }),
		/could not be read/,
		"the round is not written over a state that is not known",
	);
	assert.equal(
		readFileSync(path, "utf8"),
		broken,
		"the state that could not be read is preserved",
	);
	rmSync(root, { recursive: true, force: true });
});

test("the state of the rounds survives a new store", () => {
	const root = tempRoot();
	const store = new RoundStore(root);
	store.recordRound("task-1", { ...round("job-1"), round: 1 });
	const again = new RoundStore(root);
	assert.equal(again.nextRound("task-1"), 2);
	assert.equal(again.read("task-1").rounds.length, 1);
	rmSync(root, { recursive: true, force: true });
});

test("the same review is one round", () => {
	const root = tempRoot();
	const store = new RoundStore(root);
	store.recordRound("task-1", { ...round("job-1"), round: 1 });
	store.recordRound("task-1", { ...round("job-1"), round: 1 });
	assert.equal(store.read("task-1").rounds.length, 1);
	rmSync(root, { recursive: true, force: true });
});

test("the rule of the owner releases a finding that is other and not-worse", () => {
	const outcome = decideByOwnerRule([
		{ id: "F1", severity: "low", impact: "other", comparedWithDevelop: "not-worse" },
	]);
	assert.equal(outcome.action, "release");
	assert.equal(outcome.findings.length, 1);
});

test("the rule of the owner escalates a lost data, a security hole and a crash", () => {
	for (const impact of ["data-loss", "security", "crash"]) {
		const outcome = decideByOwnerRule([
			{ id: "F1", severity: "high", impact, comparedWithDevelop: "not-worse" },
		]);
		assert.equal(outcome.action, "escalate", `${impact} has to escalate`);
	}
});

test("the rule of the owner escalates a code that is worse than develop", () => {
	const outcome = decideByOwnerRule([
		{ id: "F1", severity: "low", impact: "other", comparedWithDevelop: "worse" },
	]);
	assert.equal(outcome.action, "escalate");
});

test("the rule of the owner escalates a missing or an unknown field", () => {
	const missing = decideByOwnerRule([{ id: "F1", severity: "low" }]);
	assert.equal(missing.action, "escalate");
	const unknown = decideByOwnerRule([
		{ id: "F1", severity: "low", impact: "other", comparedWithDevelop: "unknown" },
	]);
	assert.equal(unknown.action, "escalate");
	const nonsense = decideByOwnerRule([
		{ id: "F1", severity: "low", impact: "something", comparedWithDevelop: "not-worse" },
	]);
	assert.equal(nonsense.action, "escalate");
});

test("the rule of the owner escalates a round without a finding", () => {
	assert.equal(decideByOwnerRule([]).action, "escalate");
});

test("the gate keeps the source of a verdict and the job it comes from", () => {
	const root = tempRoot();
	const blackboard = new WriteReviewBlackboard(root);
	blackboard.init();
	blackboard.setVerdict("changes_requested", "the reviewer asked for a change", {
		source: "reviewer",
		jobId: "job-1",
		digest: "abc",
	});
	const status = blackboard.getStatus();
	assert.equal(status?.verdict, "changes_requested");
	assert.equal(status?.verdictSource, "reviewer");
	assert.equal(status?.verdictJobId, "job-1");
	assert.equal(status?.verdictDigest, "abc");
	rmSync(root, { recursive: true, force: true });
});

test("a release by the rule of the owner is never an approval", () => {
	const root = tempRoot();
	const blackboard = new WriteReviewBlackboard(root);
	blackboard.init();
	blackboard.recordOwnerRelease({
		round: 3,
		reason: "only rare problems that are no worse than develop are open",
		findings: [{ id: "F1", severity: "low", summary: "a rare problem" }],
		at: new Date().toISOString(),
	});
	const status = blackboard.getStatus();
	assert.equal(status?.release?.round, 3);
	assert.equal(status?.release?.findings.length, 1);
	assert.notEqual(status?.phase, "approved", "the release does not approve the code");
	assert.notEqual(status?.verdict, "approved");
	assert.equal(blackboard.canBuild(), false);
	rmSync(root, { recursive: true, force: true });
});

test("the number of the rounds is three", () => {
	assert.equal(MAX_REVIEW_ROUNDS, 3);
});
