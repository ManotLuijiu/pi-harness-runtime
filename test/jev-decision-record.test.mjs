import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
	createJevDecisionStore,
	jevDecisionRecordLabel,
} from "../harness/jev-decision-record.ts";
import { jevDecisionStatus } from "../harness/jev-decision-feedback.ts";

const approval = {
	outcome: "approve",
	reasoning: "The tests of the change are green.",
	requestId: "q-record-1",
};

test("the record keeps the decision, its reason and the application result apart", () => {
	const store = createJevDecisionStore();
	const record = store.record({
		requestId: "q-record-1",
		outcome: "approve",
		reason: "The tests of the change are green.",
	});
	assert.equal(record.outcome, "approve");
	assert.equal(record.reason, "The tests of the change are green.");
	assert.equal(record.application.state, "decided");
	assert.match(jevDecisionRecordLabel(record), /decided/);
	assert.match(jevDecisionRecordLabel(record), /The tests of the change are green\./);
});

test("the record outlives the transient row of the decision", () => {
	const store = createJevDecisionStore();
	const record = store.record({
		requestId: "q-record-1",
		outcome: "approve",
		reason: "green",
	});
	// The row of the footer changes and is cleared; the record stays.
	assert.notEqual(jevDecisionStatus(approval, "dispatched"), jevDecisionStatus(approval, "decided"));
	const kept = store.get("q-record-1");
	assert.equal(kept?.reason, "green");
	assert.equal(kept?.application.state, "decided");
	store.mark(record, "dispatched");
	assert.equal(store.get("q-record-1")?.application.state, "dispatched");
});

test("the application state of an action only moves forward", () => {
	const store = createJevDecisionStore();
	const record = store.record({ requestId: "q-record-1", outcome: "approve" });
	// A decision that was never handed to the host cannot have run.
	assert.equal(store.mark(record, "applied")?.application.state, "decided");
	assert.equal(store.mark(record, "dispatched")?.application.state, "dispatched");
	assert.equal(store.mark(record, "applied")?.application.state, "applied");
	// An action that already ran cannot run again.
	assert.equal(store.mark(record, "dispatched")?.application.state, "applied");
});

test("a dispatch that fails stays failed", () => {
	const store = createJevDecisionStore();
	const record = store.record({ requestId: "q-record-1", outcome: "approve" });
	store.mark(record, "dispatched");
	const failed = store.mark(record, "failed", "the host refused the steer");
	assert.equal(failed?.application.state, "failed");
	assert.equal(failed?.application.detail, "the host refused the steer");
	assert.match(jevDecisionRecordLabel(failed), /dispatch failed/);
});

test("a decision without a request keeps its own place in the store", () => {
	const store = createJevDecisionStore();
	const first = store.record({ outcome: "approve" });
	const second = store.record({ outcome: "reject" });
	assert.equal(store.list().length, 2);
	store.mark(first, "dispatched");
	assert.equal(store.list().length, 2);
	assert.equal(store.latest()?.outcome, "reject");
	assert.equal(second.requestId, "");
});

test("the newest decision is the one the session works on", () => {
	const store = createJevDecisionStore();
	store.record({ requestId: "old", outcome: "approve" });
	const current = store.record({ requestId: "new", outcome: "approve" });
	store.mark(current, "dispatched");
	const applied = store.markLatest("applied");
	assert.equal(applied?.requestId, "new");
	assert.equal(store.get("old")?.application.state, "decided");
});

test("the store keeps a bounded number of decisions", () => {
	const store = createJevDecisionStore({ limit: 3 });
	for (const id of ["a", "b", "c", "d"]) {
		store.record({ requestId: id, outcome: "approve" });
	}
	assert.equal(store.list().length, 3);
	assert.equal(store.get("a"), undefined);
	assert.equal(store.get("d")?.requestId, "d");
});

test("the row does not claim a continuation before the dispatch", () => {
	assert.match(jevDecisionStatus(approval), /decided/);
	assert.doesNotMatch(jevDecisionStatus(approval), /continuing/);
	assert.match(jevDecisionStatus(approval, "dispatched"), /continuing/);
	assert.match(jevDecisionStatus(approval, "applied"), /applied/);
});

test("every transition of a record is observed", () => {
	const seen = [];
	const store = createJevDecisionStore({
		onTransition: (transition) => seen.push(transition),
	});
	const record = store.record({
		requestId: "q-observer-1",
		outcome: "approve",
		reason: "the tests are green",
	});
	store.mark(record, "dispatched");
	const applied = store.mark(record, "applied");
	assert.deepEqual(
		seen.map((transition) => `${transition.from} -> ${transition.to}`),
		["decided -> decided", "decided -> dispatched", "dispatched -> applied"],
	);
	// The observer sees the record after the change: the state it reports
	// is the state the record reached.
	const last = seen[seen.length - 1];
	assert.equal(last.record.application.state, "applied");
	assert.equal(last.record.requestId, "q-observer-1");
	assert.equal(last.record.outcome, "approve");
	assert.equal(last.record.reason, "the tests are green");
	assert.equal(applied?.application.state, "applied");
});

test("a transition that the record does not allow is not observed", () => {
	const seen = [];
	const store = createJevDecisionStore({
		onTransition: (transition) => seen.push(transition),
	});
	const record = store.record({ requestId: "q-observer-2", outcome: "approve" });
	// A decision that was never handed to the host cannot have run.
	store.mark(record, "applied");
	assert.deepEqual(seen.map((transition) => transition.to), ["decided"]);
	assert.equal(store.get("q-observer-2")?.application.state, "decided");
});

test("a failing observer does not change the record", () => {
	const store = createJevDecisionStore({
		onTransition: () => {
			throw new Error("the log is not writable");
		},
	});
	const record = store.record({
		requestId: "q-observer-3",
		outcome: "approve",
		reason: "the tests are green",
	});
	const dispatched = store.mark(record, "dispatched");
	assert.equal(dispatched?.application.state, "dispatched");
	assert.equal(store.get("q-observer-3")?.application.state, "dispatched");
	assert.equal(store.get("q-observer-3")?.reason, "the tests are green");
});

test("the runtime logs every transition of the record", () => {
	const source = readFileSync(new URL("../index.ts", import.meta.url), "utf8");
	assert.match(
		source,
		/createJevDecisionStore\(\{[\s\S]{0,400}onTransition/,
		"the store of the runtime observes the transitions",
	);
	assert.match(source, /\[jev-decision\]/);
});

test("the runtime records the decision, the dispatch and the settlement", () => {
	const source = readFileSync(new URL("../index.ts", import.meta.url), "utf8");
	const applyAt = source.indexOf("const decision = recordJevDecision(evaluation, \"decided\"");
	assert.ok(applyAt > 0, "the decision is recorded before it is applied");
	const dispatchAt = source.indexOf('sendHarnessMessage(pi, instruction, { deliverAs: "steer" })', applyAt);
	assert.ok(dispatchAt > applyAt, "the decision is recorded before the dispatch");
	// The window holds the two marks of the dispatch: the record of the
	// dispatch and the row that shows it.
	assert.match(
		source.slice(dispatchAt, dispatchAt + 1200),
		/jevDecisions\.mark\(decision, "dispatched"\)/,
	);
	assert.match(
		source.slice(dispatchAt, dispatchAt + 1200),
		/showJevDecision\(evaluation, "dispatched"\)/,
	);
	// The settlement keeps the decision: the record says that the work
	// continued and the row shows it.
	assert.match(
		source,
		/jevDecisions\.markLatest\("applied"\)/,
	);
	assert.match(source, /jevDecisionRecordLabel\(applied\)/);
});
