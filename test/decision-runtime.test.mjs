import { test } from "node:test";
import assert from "node:assert/strict";
import { DecisionRuntime } from "../harness/decision-runtime.ts";

/** The clock of the fixtures. */
const NOW = 1_700_000_000_000;

/** The workspace of the fixtures. */
const WORKSPACE = "/home/frappe/pi-harness-runtime";

/** The three decisions of the handoff of the round. */
const units = [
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
		alternatives: ["leave them in the index"],
		kind: "choice",
		grounding: "ambiguous",
	},
	{
		id: "du-reboot",
		action: "reboot the target",
		alternatives: [],
		kind: "approval",
		grounding: "grounded",
	},
];

test("the runtime plans the decisions of a message and keeps the plan", () => {
	const runtime = new DecisionRuntime({
		workspace: WORKSPACE,
		now: () => NOW,
	});
	const plan = runtime.planOf({
		sessionId: "s-1",
		generation: 1,
		units,
		requestText: "Commit the Logging changes",
	});
	assert.equal(plan.entries.length, 3);
	assert.ok(runtime.current());
	assert.equal(runtime.current().generation, 1);
});

test("a decision the request authorizes never reaches the judge", () => {
	const runtime = new DecisionRuntime({
		workspace: WORKSPACE,
		now: () => NOW,
	});
	runtime.planOf({
		sessionId: "s-1",
		generation: 1,
		units,
		requestText: "Commit the Logging changes",
		policies: {
			"du-logging": { explicitlyAuthorized: true },
			"du-reboot": { humanApprovalRequired: true },
		},
	});
	const forTheJudge = runtime.forTheJudge();
	// The commit was already authorized, and the reboot waits for the human.
	assert.deepEqual(
		forTheJudge.map((entry) => entry.unitId),
		["du-receiver"],
	);
});

test("the runtime never dispatches the same decision twice", () => {
	const runtime = new DecisionRuntime({
		workspace: WORKSPACE,
		now: () => NOW,
	});
	const message = {
		sessionId: "s-1",
		generation: 1,
		units,
		requestText: "Commit the Logging changes",
		policies: { "du-logging": { explicitlyAuthorized: true } },
	};
	runtime.planOf(message);
	assert.equal(runtime.claim("du-receiver"), true);
	assert.equal(runtime.claim("du-receiver"), false);

	runtime.planOf(message);
	const forTheJudge = runtime.forTheJudge();
	// The decision waits for its acknowledgement, so the judge does not
	// answer it a second time.
	assert.equal(
		forTheJudge.some((entry) => entry.unitId === "du-receiver"),
		false,
	);
});

test("the delegations of the workspace are read when the message is planned", () => {
	const runtime = new DecisionRuntime({
		workspace: WORKSPACE,
		now: () => NOW,
		delegations: () => [
			{
				id: "del-1",
				workspace: WORKSPACE,
				kinds: ["commit"],
				defaultOutcome: "continue",
				createdAt: NOW - 1000,
			},
		],
	});
	const plan = runtime.planOf({
		sessionId: "s-1",
		generation: 1,
		units: [
			{
				id: "du-commit",
				action: "commit the Logging changes",
				alternatives: [],
				grounding: "grounded",
			},
		],
		requestText: "Do the work",
	});
	assert.equal(plan.entries[0].disposition, "countdown");
	assert.equal(plan.entries[0].authorization.outcome, "delegated");
	// A delegation covers the operation: nobody has to answer it.
	assert.deepEqual(runtime.forTheJudge(), []);
});

test("the runtime finds the decision that a question is about", () => {
	const runtime = new DecisionRuntime({
		workspace: WORKSPACE,
		now: () => NOW,
	});
	runtime.planOf({
		sessionId: "s-1",
		generation: 1,
		units: [
			{
				id: "du-receiver",
				action: "repair the receiver race",
				text: "Say the word and I repair the receiver race.",
				alternatives: [],
				kind: "approval",
				grounding: "grounded",
			},
			{
				id: "du-reboot",
				action: "reboot the target",
				text: "The reboot of the target needs your approval.",
				alternatives: [],
				kind: "approval",
				grounding: "grounded",
			},
		],
		requestText: "",
		policies: {
			"du-reboot": { humanApprovalRequired: true, humanApprovalRule: "the reboot rule" },
		},
	});
	// The question of the message is about one decision.
	const entry = runtime.entryFor("Say the word and I repair the receiver race.");
	assert.equal(entry.unitId, "du-receiver");
	assert.equal(entry.answer, "judge");
	// The decision that waits for the human is never the question of the
	// judge.
	const blocked = runtime.entryFor("The reboot of the target needs your approval.");
	assert.equal(blocked.unitId, "du-reboot");
	assert.equal(blocked.answer, "human");
	// A question that is about no decision at all finds nothing.
	assert.equal(runtime.entryFor("Do you want tea?"), undefined);
});

test("the deadline of a decision is the deadline of the question", () => {
	const runtime = new DecisionRuntime({
		workspace: WORKSPACE,
		now: () => NOW,
	});
	const plan = runtime.planOf({
		sessionId: "s-1",
		generation: 1,
		units: [
			{
				id: "du-receiver",
				action: "repair the receiver race",
				text: "Say the word and I repair the receiver race.",
				alternatives: [],
				kind: "approval",
				grounding: "grounded",
			},
		],
		requestText: "",
	});
	const entry = plan.entries[0];
	assert.equal(entry.disposition, "countdown");
	// The canonical window of the owner: five minutes.
	assert.equal(entry.deadlineAt, NOW + 5 * 60 * 1000);
});
