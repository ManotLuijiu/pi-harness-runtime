import { test } from "node:test";
import assert from "node:assert/strict";
import {
	planDecisionBundle,
	DecisionBundleScheduler,
	DEFAULT_RESPONSE_WINDOW_MS,
} from "../harness/decision-bundle.ts";

/** The clock of the fixtures. */
const NOW = 1_700_000_000_000;

/** The session of the fixtures. */
const SESSION = "s-1";

/** An authorization of a decision that is already authorized. */
const authorized = {
	outcome: "already-authorized",
	authority: "independent",
	reason: "the action is inside the request",
};

/** An authorization of a decision that waits for the window of the owner. */
const routine = {
	outcome: "routine",
	authority: "owner",
	reason: "the decision is bounded and inside the scope of the request",
};

/** An authorization of a decision that waits for a fact. */
const blocked = {
	outcome: "blocked",
	authority: "human",
	blocker: "the key file of the other account",
	reason: "the decision needs a fact that nobody has",
};

/** The three decisions of the handoff of the round. */
const units = [
	{ id: "du-receiver", action: "repair the receiver race", kind: "approval" },
	{ id: "du-logging", action: "commit the Logging changes", kind: "choice" },
	{ id: "du-reboot", action: "reboot the target", kind: "approval" },
];

test("a blocked decision never holds the other decisions", () => {
	const plan = planDecisionBundle({
		sessionId: SESSION,
		generation: 1,
		units,
		authorizations: {
			"du-receiver": authorized,
			"du-logging": routine,
			"du-reboot": blocked,
		},
		now: NOW,
	});
	assert.equal(plan.entries.length, 3);
	// The blocked decision is its own entry and never the dispatch.
	const reboot = plan.entries.find((entry) => entry.unitId === "du-reboot");
	assert.equal(reboot.disposition, "blocked");
	assert.equal(reboot.authorization.blocker, "the key file of the other account");
	assert.notEqual(plan.dispatch.unitId, "du-reboot");
	assert.equal(plan.blocked.length, 1);
});

test("one decision is dispatched at a time", () => {
	const plan = planDecisionBundle({
		sessionId: SESSION,
		generation: 1,
		units,
		authorizations: {
			"du-receiver": authorized,
			"du-logging": authorized,
			"du-reboot": authorized,
		},
		now: NOW,
	});
	assert.ok(plan.dispatch);
	assert.equal(plan.dispatch.unitId, "du-receiver");
});

test("the deadline of the window of the owner is the canonical five minutes", () => {
	const plan = planDecisionBundle({
		sessionId: SESSION,
		generation: 1,
		units: [units[1]],
		authorizations: { "du-logging": routine },
		now: NOW,
	});
	assert.equal(plan.entries[0].disposition, "countdown");
	assert.equal(plan.entries[0].deadlineAt, NOW + DEFAULT_RESPONSE_WINDOW_MS);
	assert.equal(DEFAULT_RESPONSE_WINDOW_MS, 5 * 60 * 1000);
});

test("a decision that was dispatched is never dispatched again", () => {
	const plan = planDecisionBundle({
		sessionId: SESSION,
		generation: 1,
		units,
		authorizations: {
			"du-receiver": authorized,
			"du-logging": authorized,
			"du-reboot": authorized,
		},
		now: NOW,
		dispatched: ["du-receiver"],
	});
	const receiver = plan.entries.find((entry) => entry.unitId === "du-receiver");
	assert.equal(receiver.disposition, "dispatched");
	// The next decision of the message takes the dispatch.
	assert.equal(plan.dispatch.unitId, "du-logging");
});

test("a dispatch without an acknowledgement stays visible", () => {
	const plan = planDecisionBundle({
		sessionId: SESSION,
		generation: 1,
		units: [units[0]],
		authorizations: { "du-receiver": authorized },
		now: NOW,
		dispatched: ["du-receiver"],
	});
	assert.equal(plan.entries[0].disposition, "dispatched");
	assert.equal(plan.dispatch, undefined);
});

test("an acknowledged decision is a progress and is never dispatched again", () => {
	const plan = planDecisionBundle({
		sessionId: SESSION,
		generation: 1,
		units: [units[0]],
		authorizations: { "du-receiver": authorized },
		now: NOW,
		dispatched: ["du-receiver"],
		acknowledged: ["du-receiver"],
	});
	assert.equal(plan.entries[0].disposition, "acknowledged");
	assert.equal(plan.dispatch, undefined);
});

test("a decision without an authorization is blocked and never dispatched", () => {
	const plan = planDecisionBundle({
		sessionId: SESSION,
		generation: 1,
		units: [units[0]],
		authorizations: {},
		now: NOW,
	});
	assert.equal(plan.entries[0].disposition, "blocked");
	assert.equal(plan.dispatch, undefined);
});

test("the scheduler claims a decision once and acknowledges it", () => {
	const scheduler = new DecisionBundleScheduler();
	const facts = {
		sessionId: SESSION,
		generation: 1,
		units,
		authorizations: {
			"du-receiver": authorized,
			"du-logging": authorized,
			"du-reboot": authorized,
		},
		now: NOW,
	};
	const plan = scheduler.plan(facts);
	assert.equal(plan.dispatch.unitId, "du-receiver");

	// The claim is what guards the duplicate work.
	assert.equal(scheduler.claim(SESSION, 1, "du-receiver"), true);
	assert.equal(scheduler.claim(SESSION, 1, "du-receiver"), false);

	// The dispatch is a progress only when the work acknowledges it.
	const afterClaim = scheduler.plan(facts);
	const receiver = afterClaim.entries.find((entry) => entry.unitId === "du-receiver");
	assert.equal(receiver.disposition, "dispatched");
	assert.equal(afterClaim.dispatch.unitId, "du-logging");

	assert.equal(scheduler.acknowledge(SESSION, 1, "du-receiver"), true);
	const afterAck = scheduler.plan(facts);
	const acknowledged = afterAck.entries.find(
		(entry) => entry.unitId === "du-receiver",
	);
	assert.equal(acknowledged.disposition, "acknowledged");
});

test("a failed dispatch may be tried again and stays visible", () => {
	const scheduler = new DecisionBundleScheduler();
	const facts = {
		sessionId: SESSION,
		generation: 1,
		units: [units[0]],
		authorizations: { "du-receiver": authorized },
		now: NOW,
	};
	scheduler.plan(facts);
	assert.equal(scheduler.claim(SESSION, 1, "du-receiver"), true);
	assert.equal(scheduler.failDispatch(SESSION, 1, "du-receiver"), true);

	const afterFailure = scheduler.plan(facts);
	assert.equal(afterFailure.entries[0].disposition, "continue");
	assert.equal(afterFailure.dispatch.unitId, "du-receiver");
	assert.equal(scheduler.claim(SESSION, 1, "du-receiver"), true);
});

test("a decision of an older generation is stale and is never dispatched", () => {
	const scheduler = new DecisionBundleScheduler();
	const facts = {
		sessionId: SESSION,
		generation: 1,
		units: [units[0]],
		authorizations: { "du-receiver": authorized },
		now: NOW,
	};
	scheduler.plan(facts);
	scheduler.claim(SESSION, 1, "du-receiver");

	// A new request of the human replaces the request: the decisions of the
	// older generation are dropped.
	const dropped = scheduler.invalidateOlderGenerations(SESSION, 2);
	assert.equal(dropped, 1);

	const next = scheduler.plan({ ...facts, generation: 2 });
	assert.equal(next.entries[0].disposition, "continue");
	assert.equal(next.dispatch.unitId, "du-receiver");
	assert.equal(scheduler.claim(SESSION, 1, "du-receiver"), false);
});

test("a plan of a newer generation drops the decisions of the older one", () => {
	const scheduler = new DecisionBundleScheduler();
	const facts = {
		sessionId: SESSION,
		generation: 1,
		units: [units[0]],
		authorizations: { "du-receiver": authorized },
		now: NOW,
	};
	scheduler.plan(facts);
	scheduler.claim(SESSION, 1, "du-receiver");

	// The newer request of the human replaces the older one, and the plan
	// drops the decisions of the older generation by itself.
	const next = scheduler.plan({ ...facts, generation: 2 });
	assert.equal(next.entries[0].disposition, "continue");
	assert.equal(next.dispatch.unitId, "du-receiver");
});

test("the decisions of two sessions never mix", () => {
	const scheduler = new DecisionBundleScheduler();
	const facts = {
		generation: 1,
		units: [units[0]],
		authorizations: { "du-receiver": authorized },
		now: NOW,
	};
	scheduler.plan({ ...facts, sessionId: "s-1" });
	scheduler.claim("s-1", 1, "du-receiver");

	const other = scheduler.plan({ ...facts, sessionId: "s-2" });
	assert.equal(other.dispatch.unitId, "du-receiver");
});

test("the window of the owner belongs to one decision at a time", () => {
	// Two decisions of the message are eligible: only the one that may
	// run now owns the window. The other one waits for its turn and owns
	// no deadline, so the owner never sees two countdowns at once.
	const plan = planDecisionBundle({
		sessionId: SESSION,
		generation: 1,
		units: [units[0], units[1]],
		authorizations: {
			"du-receiver": routine,
			"du-logging": routine,
		},
		now: NOW,
	});
	assert.equal(plan.entries[0].disposition, "countdown");
	assert.equal(plan.entries[0].deadlineAt, NOW + DEFAULT_RESPONSE_WINDOW_MS);

	const logging = plan.entries[1];
	assert.equal(logging.disposition, "queued");
	assert.equal(logging.deadlineAt, undefined);
	assert.equal(logging.answer, "judge");
	assert.equal(logging.authorization.outcome, "routine");

	// One decision counts down, and only that one.
	assert.equal(plan.counting.length, 1);
	assert.equal(plan.counting[0].unitId, "du-receiver");
	assert.equal(plan.dispatch.unitId, "du-receiver");
});

test("the decision that waits for its turn gets its window when its turn comes", () => {
	const scheduler = new DecisionBundleScheduler();
	const facts = {
		sessionId: SESSION,
		generation: 1,
		units: [units[0], units[1]],
		authorizations: {
			"du-receiver": routine,
			"du-logging": routine,
		},
		now: NOW,
	};
	const first = scheduler.plan(facts);
	assert.equal(first.entries[1].disposition, "queued");
	assert.equal(first.entries[1].deadlineAt, undefined);

	// The first decision was dispatched and the work acknowledged it: the
	// second decision takes the window now.
	assert.equal(scheduler.claim(SESSION, 1, "du-receiver"), true);
	assert.equal(scheduler.acknowledge(SESSION, 1, "du-receiver"), true);
	const second = scheduler.plan({ ...facts, now: NOW + 1000 });
	assert.equal(second.entries[0].disposition, "acknowledged");
	assert.equal(second.entries[1].disposition, "countdown");
	assert.equal(
		second.entries[1].deadlineAt,
		NOW + 1000 + DEFAULT_RESPONSE_WINDOW_MS,
		"the window of the owner starts when the decision takes its turn",
	);
	assert.equal(second.counting.length, 1);
	assert.equal(second.dispatch.unitId, "du-logging");
});

test("a decision that waits for its turn owns no deadline in the state", () => {
	const scheduler = new DecisionBundleScheduler();
	const facts = {
		sessionId: SESSION,
		generation: 1,
		units: [units[0], units[1]],
		authorizations: {
			"du-receiver": routine,
			"du-logging": routine,
		},
		now: NOW,
	};
	scheduler.plan(facts);
	// The state of the session is what a reload reads: the deadline of the
	// decision that waits for its turn is not in it.
	const plan = scheduler.plan(facts);
	const deadlines = plan.entries
		.filter((entry) => entry.deadlineAt !== undefined)
		.map((entry) => entry.unitId);
	assert.deepEqual(deadlines, ["du-receiver"]);
});
