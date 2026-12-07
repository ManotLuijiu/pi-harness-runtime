/**
 * The decisions of a session that is reloaded.
 *
 * A reload of the harness must not dispatch a decision twice and must not
 * give the owner more time: the window of the owner ends at the deadline
 * that was decided before the reload. The fixtures use a real store in a
 * temporary directory, so the state really travels through the disk.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DecisionRuntime } from "../harness/decision-runtime.ts";
import { DecisionBundleStore } from "../harness/decision-bundle-store.ts";

/** The clock of the fixtures. */
const NOW = 1_700_000_000_000;

/** The window of the answer of the owner. */
const WINDOW = 5 * 60 * 1000;

/** The workspace of the fixtures. */
const WORKSPACE = "/home/frappe/pi-harness-runtime";

/** The decisions of the fixtures: one that counts down, one that is blocked. */
const units = [
	{
		id: "du-receiver",
		action: "repair the receiver race",
		alternatives: [],
		kind: "approval",
		grounding: "grounded",
	},
	{
		id: "du-reboot",
		action: "reboot the target",
		alternatives: [],
		kind: "approval",
		grounding: "grounded",
	},
];

/** A temporary directory for the state of the fixtures. */
function temporaryRoot() {
	return mkdtempSync(join(tmpdir(), "decision-state-"));
}

/** The message of the fixtures. */
const message = {
	sessionId: "s-1",
	generation: 1,
	units,
	requestText: "",
	policies: {
		"du-reboot": { humanApprovalRequired: true, humanApprovalRule: "the reboot rule" },
	},
};

test("the state of the session survives a reload of the harness", () => {
	const root = temporaryRoot();
	const store = new DecisionBundleStore(root);

	const first = new DecisionRuntime({
		workspace: WORKSPACE,
		now: () => NOW,
		persistence: store,
	});
	const plan = first.planOf(message);
	const counting = plan.entries.find((entry) => entry.unitId === "du-receiver");
	assert.equal(counting.disposition, "countdown");
	assert.equal(counting.deadlineAt, NOW + WINDOW);
	// The decision is dispatched.
	assert.equal(first.claim("du-receiver"), true);

	// The harness is reloaded: a new runtime, the same session, the same
	// store.
	const second = new DecisionRuntime({
		workspace: WORKSPACE,
		now: () => NOW + 60_000,
		persistence: store,
	});
	const reloaded = second.planOf(message);
	const entry = reloaded.entries.find((item) => item.unitId === "du-receiver");
	// The deadline of the owner is the one that was decided before the
	// reload: the window does not start again.
	assert.equal(entry.deadlineAt, NOW + WINDOW);
	// The decision was dispatched already: it is never dispatched again.
	assert.equal(entry.disposition, "dispatched");
	assert.equal(reloaded.dispatch, undefined);
	assert.equal(second.claim("du-receiver"), false);
});

test("the state of the session is kept in a file of its own", () => {
	const root = temporaryRoot();
	const store = new DecisionBundleStore(root);
	const runtime = new DecisionRuntime({
		workspace: WORKSPACE,
		now: () => NOW,
		persistence: store,
	});
	runtime.planOf(message);
	runtime.claim("du-receiver");

	const path = store.pathOf("s-1");
	const raw = JSON.parse(readFileSync(path, "utf8"));
	assert.equal(raw.generation, 1);
	assert.deepEqual(raw.dispatched, ["du-receiver"]);
	assert.equal(raw.deadlines["du-receiver"], NOW + WINDOW);
});

test("a broken file of the state is not state", () => {
	const root = temporaryRoot();
	const store = new DecisionBundleStore(root);
	mkdirSync(join(root, "decision-bundles"), { recursive: true });
	writeFileSync(store.pathOf("s-1"), "{ this is not json", "utf8");
	// The session starts over instead of failing.
	assert.equal(store.load("s-1"), undefined);
	const runtime = new DecisionRuntime({
		workspace: WORKSPACE,
		now: () => NOW,
		persistence: store,
	});
	const plan = runtime.planOf(message);
	const entry = plan.entries.find((item) => item.unitId === "du-receiver");
	assert.equal(entry.disposition, "countdown");
});

test("a decision that the request authorizes is never asked again", () => {
	// The ask of the agent is not a rule: the authority that already
	// exists decides, and the question never reaches the judge.
	const runtime = new DecisionRuntime({
		workspace: WORKSPACE,
		now: () => NOW,
	});
	runtime.planOf({
		sessionId: "s-2",
		generation: 1,
		units: [
			{
				id: "du-logging",
				action: "commit the Logging changes",
				alternatives: [],
				kind: "approval",
				grounding: "grounded",
			},
		],
		requestText: "Commit the Logging changes",
		policies: { "du-logging": { explicitlyAuthorized: true } },
	});
	assert.deepEqual(runtime.forTheJudge(), []);
	const plan = runtime.current();
	assert.equal(plan.entries[0].disposition, "continue");
	assert.equal(plan.entries[0].authorization.outcome, "already-authorized");
	assert.equal(plan.entries[0].authorization.authority, "user");
});

test("the decision that waits for its turn owns no deadline in the state", () => {
	const root = temporaryRoot();
	const store = new DecisionBundleStore(root);
	const runtime = new DecisionRuntime({
		workspace: WORKSPACE,
		now: () => NOW,
		persistence: store,
	});
	const plan = runtime.planOf({
		sessionId: "s-3",
		generation: 1,
		units: [
			{
				id: "du-receiver",
				action: "repair the receiver race",
				alternatives: [],
				kind: "approval",
				grounding: "grounded",
			},
			{
				id: "du-logging",
				action: "commit the Logging changes",
				alternatives: [],
				kind: "approval",
				grounding: "grounded",
			},
		],
		requestText: "",
		policies: {},
	});
	const logging = plan.entries.find((entry) => entry.unitId === "du-logging");
	assert.equal(logging.disposition, "queued");
	assert.equal(logging.deadlineAt, undefined);

	// The state that a reload reads holds the deadline of the decision
	// that owns the window and nothing else.
	const raw = JSON.parse(readFileSync(store.pathOf("s-3"), "utf8"));
	assert.deepEqual(Object.keys(raw.deadlines), ["du-receiver"]);

	// The reload does not give the decision that waits for its turn a
	// window of its own: it still waits.
	const second = new DecisionRuntime({
		workspace: WORKSPACE,
		now: () => NOW + 60_000,
		persistence: store,
	});
	const reloaded = second.planOf({
		sessionId: "s-3",
		generation: 1,
		units: [
			{
				id: "du-receiver",
				action: "repair the receiver race",
				alternatives: [],
				kind: "approval",
				grounding: "grounded",
			},
			{
				id: "du-logging",
				action: "commit the Logging changes",
				alternatives: [],
				kind: "approval",
				grounding: "grounded",
			},
		],
		requestText: "",
		policies: {},
	});
	const still = reloaded.entries.find((entry) => entry.unitId === "du-logging");
	assert.equal(still.disposition, "queued");
	assert.equal(still.deadlineAt, undefined);
});

test("an acknowledged decision is not dispatched again after a reload", () => {
	const root = temporaryRoot();
	const store = new DecisionBundleStore(root);

	const first = new DecisionRuntime({
		workspace: WORKSPACE,
		now: () => NOW,
		persistence: store,
	});
	first.planOf(message);
	// The decision was dispatched and the work acknowledged it.
	assert.equal(first.claim("du-receiver"), true);
	assert.equal(first.acknowledge("du-receiver"), true);

	// The state of the session keeps the dispatch and the acknowledgement.
	const raw = JSON.parse(readFileSync(store.pathOf("s-1"), "utf8"));
	assert.deepEqual(raw.dispatched, ["du-receiver"]);
	assert.deepEqual(raw.acknowledged, ["du-receiver"]);

	// The harness is reloaded: the decision is settled and it is never
	// dispatched again.
	const second = new DecisionRuntime({
		workspace: WORKSPACE,
		now: () => NOW + 60_000,
		persistence: store,
	});
	const reloaded = second.planOf(message);
	const entry = reloaded.entries.find((item) => item.unitId === "du-receiver");
	assert.equal(entry.disposition, "acknowledged");
	assert.equal(reloaded.dispatch, undefined);
	assert.equal(second.claim("du-receiver"), false);
	assert.equal(second.pendingDispatch(), undefined);
});

test("a failed dispatch is kept in the state and may be tried again", () => {
	const root = temporaryRoot();
	const store = new DecisionBundleStore(root);

	const first = new DecisionRuntime({
		workspace: WORKSPACE,
		now: () => NOW,
		persistence: store,
	});
	first.planOf(message);
	assert.equal(first.failDispatch("du-receiver"), true);

	const raw = JSON.parse(readFileSync(store.pathOf("s-1"), "utf8"));
	assert.deepEqual(raw.failed, ["du-receiver"]);
	assert.deepEqual(raw.dispatched, []);

	// The reload keeps the failure: the decision waits for its turn
	// again and it is never dispatched twice.
	const second = new DecisionRuntime({
		workspace: WORKSPACE,
		now: () => NOW + 60_000,
		persistence: store,
	});
	const reloaded = second.planOf(message);
	const entry = reloaded.entries.find((item) => item.unitId === "du-receiver");
	assert.equal(entry.disposition, "countdown");
	assert.match(entry.reason, /the dispatch of the decision failed/);
});
