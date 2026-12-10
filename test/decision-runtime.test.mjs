import { test } from "node:test";
import assert from "node:assert/strict";
import { DecisionRuntime, judgeQuestionOf } from "../harness/decision-runtime.ts";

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

test("the decision that may run now is the question of the judge", () => {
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
			"du-reboot": {
				humanApprovalRequired: true,
				humanApprovalRule: "the reboot rule",
			},
		},
	});
	// The message carries no question of the controller: the judge is
	// asked about the decision that may run now.
	const judgeQuestion = judgeQuestionOf(undefined, runtime);
	assert.ok(judgeQuestion, "the judge has no question");
	assert.equal(runtime.suppressedBy(undefined), undefined);
	assert.equal(runtime.entryFor(undefined), undefined);
	assert.equal(judgeQuestion.decision.unitId, "du-receiver");
	assert.equal(judgeQuestion.kind, "approval");
	assert.equal(judgeQuestion.askType, "approval");
	assert.equal(
		judgeQuestion.text,
		"Say the word and I repair the receiver race.",
	);
	assert.ok(
		judgeQuestion.decision.deadlineAt !== undefined,
		"the decision has no deadline",
	);
});

test("a decision that waits for the human is never the question of the judge", () => {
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
			"du-reboot": {
				humanApprovalRequired: true,
				humanApprovalRule: "the reboot rule",
			},
		},
	});
	// The question of the message is about the decision that waits for the
	// human: the judge is asked about the decision that may run now.
	const judgeQuestion = judgeQuestionOf(
		"The reboot of the target needs your approval.",
		runtime,
	);
	assert.ok(judgeQuestion, "the judge has no question");
	assert.equal(judgeQuestion.decision.unitId, "du-receiver");
	// The decision that waits for the human stays open.
	const blocked = runtime.entryFor("The reboot of the target needs your approval.");
	assert.equal(blocked.answer, "human");
	assert.equal(blocked.deadlineAt, undefined);
});

test("a decision that was dispatched is not the question of the judge again", () => {
	const runtime = new DecisionRuntime({
		workspace: WORKSPACE,
		now: () => NOW,
	});
	const message = {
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
				id: "du-logging",
				action: "commit the Logging changes",
				text: "Commit the Logging changes or leave them in the index?",
				alternatives: ["Commit the Logging changes", "leave them in the index"],
				kind: "choice",
				grounding: "grounded",
			},
		],
		requestText: "",
	};
	runtime.planOf(message);
	assert.equal(runtime.claim("du-receiver"), true);
	runtime.planOf(message);
	// The first decision waits for its acknowledgement, so the judge is
	// asked about the next one.
	const judgeQuestion = judgeQuestionOf(undefined, runtime);
	assert.ok(judgeQuestion, "the judge has no question");
	assert.equal(judgeQuestion.decision.unitId, "du-logging");
	// A decision that offers alternatives reaches the judge as a choice.
	assert.equal(judgeQuestion.kind, "choice");
	assert.equal(judgeQuestion.askType, "choice");
	assert.deepEqual(judgeQuestion.alternatives, [
		"Commit the Logging changes",
		"leave them in the index",
	]);
});

test("the question of the message about a decision the judge may answer is that decision", () => {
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
		],
		requestText: "",
	});
	const judgeQuestion = judgeQuestionOf(
		"Say the word and I repair the receiver race.",
		runtime,
	);
	assert.ok(judgeQuestion, "the judge has no question");
	assert.equal(judgeQuestion.decision.unitId, "du-receiver");
	assert.equal(
		judgeQuestion.text,
		"Say the word and I repair the receiver race.",
	);
});

test("a message without a decision leaves the judge without a question", () => {
	const runtime = new DecisionRuntime({
		workspace: WORKSPACE,
		now: () => NOW,
	});
	runtime.planOf({
		sessionId: "s-1",
		generation: 1,
		units: [],
		requestText: "",
	});
	assert.equal(judgeQuestionOf("Do you want tea?", runtime), undefined);
	assert.equal(judgeQuestionOf(undefined, runtime), undefined);
});

test("the dispatch of a decision waits for the acknowledgement of the work", () => {
	const runtime = new DecisionRuntime({
		workspace: WORKSPACE,
		now: () => NOW,
	});
	runtime.planOf({
		sessionId: "s-1",
		generation: 1,
		units: [units[0]],
		requestText: "",
	});
	// The decision was dispatched to the work.
	assert.equal(runtime.claim("du-receiver"), true);
	const pending = runtime.pendingDispatch();
	assert.ok(pending, "the dispatch of the decision is not visible");
	assert.equal(pending.unitId, "du-receiver");
	assert.equal(pending.disposition, "dispatched");
	// The work acknowledged it: the decision is settled.
	assert.equal(runtime.acknowledge("du-receiver"), true);
	assert.equal(runtime.pendingDispatch(), undefined);
	assert.equal(
		runtime.current()?.entries[0].disposition,
		"acknowledged",
	);
});

test("a failed dispatch stays visible and may be dispatched again", () => {
	const runtime = new DecisionRuntime({
		workspace: WORKSPACE,
		now: () => NOW,
	});
	runtime.planOf({
		sessionId: "s-1",
		generation: 1,
		units: [units[0]],
		requestText: "",
	});
	// The dispatch failed: the decision was not taken.
	assert.equal(runtime.failDispatch("du-receiver"), true);
	assert.equal(runtime.pendingDispatch(), undefined);
	const entry = runtime.current()?.entries[0];
	assert.equal(entry.disposition, "countdown");
	assert.match(
		entry.reason,
		/the dispatch of the decision failed/,
		"the failure is visible",
	);
	// The judge may answer the decision again.
	assert.equal(runtime.claim("du-receiver"), true);
	assert.equal(runtime.pendingDispatch()?.unitId, "du-receiver");
});
