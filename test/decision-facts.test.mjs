import { test } from "node:test";
import assert from "node:assert/strict";
import {
	authorizedOperationsOfRequest,
	decisionFactsOf,
	resolveDecisionAuthorizations,
	planSessionDecisions,
	decisionsForTheJudge,
} from "../harness/decision-facts.ts";
import { DecisionBundleScheduler } from "../harness/decision-bundle.ts";

/** The clock of the fixtures. */
const NOW = 1_700_000_000_000;

/** The session of the fixtures. */
const SESSION = "s-1";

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

/** The facts of the session of the fixtures. */
const session = {
	sessionId: SESSION,
	generation: 1,
	workspace: "/home/frappe/pi-harness-runtime",
	now: NOW,
};

test("the request names the operations it authorizes", () => {
	assert.deepEqual(authorizedOperationsOfRequest("Commit the change"), ["commit"]);
	assert.deepEqual(
		authorizedOperationsOfRequest("Commit the change and push the branch"),
		["commit", "push"],
	);
	// A request that names no operation authorizes no operation.
	assert.deepEqual(authorizedOperationsOfRequest("Look at the logs"), []);
	assert.deepEqual(authorizedOperationsOfRequest(undefined), []);
});

test("the facts of a decision are read from the decision itself", () => {
	const facts = decisionFactsOf(units[1], {
		...session,
		authorizedKinds: ["commit"],
	});
	assert.equal(facts.unit.action, "commit the Logging changes");
	assert.deepEqual(facts.unit.alternatives, ["leave them in the index"]);
	assert.deepEqual(facts.authorizedKinds, ["commit"]);
});

test("a decision that the request authorizes is already authorized", () => {
	const authorizations = resolveDecisionAuthorizations(units, {
		...session,
		authorizedKinds: ["commit"],
	}, {
		"du-logging": { explicitlyAuthorized: true },
	});
	assert.equal(authorizations["du-logging"].outcome, "already-authorized");
	assert.equal(authorizations["du-logging"].authority, "user");
});

test("a decision that the request does not authorize waits for the window", () => {
	const authorizations = resolveDecisionAuthorizations(units, {
		...session,
		authorizedKinds: ["commit"],
	});
	assert.equal(authorizations["du-logging"].outcome, "routine");
	assert.equal(authorizations["du-logging"].authority, "owner");
});

test("a decision whose target is not resolved is blocked", () => {
	const authorizations = resolveDecisionAuthorizations(
		[
			{
				id: "du-unresolved",
				action: "commit them",
				alternatives: [],
				grounding: "unresolved",
			},
		],
		session,
	);
	assert.equal(authorizations["du-unresolved"].outcome, "blocked");
	assert.equal(authorizations["du-unresolved"].blocker, "the target of the action is not resolved");
});

test("a delegation of the workspace covers the operation", () => {
	const authorizations = resolveDecisionAuthorizations(
		[
			{
				id: "du-commit",
				action: "commit the Logging changes",
				alternatives: [],
				grounding: "grounded",
			},
		],
		{
			...session,
			delegations: [
				{
					id: "del-1",
					workspace: session.workspace,
					kinds: ["commit"],
					defaultOutcome: "continue",
					createdAt: NOW - 1000,
				},
			],
		},
	);
	assert.equal(authorizations["du-commit"].outcome, "delegated");
	assert.equal(authorizations["du-commit"].delegationId, "del-1");
});

test("a blocked decision never reaches the judge and never holds the others", () => {
	const scheduler = new DecisionBundleScheduler();
	const plan = planSessionDecisions(scheduler, units, {
		...session,
		authorizedKinds: ["commit"],
	}, {
		"du-logging": { explicitlyAuthorized: true },
		"du-reboot": { humanApprovalRequired: true, humanApprovalRule: "the reboot rule" },
	});
	// The decision that the request authorizes continues through the
	// ordinary path and never reaches the judge.
	assert.equal(plan.entries.find((entry) => entry.unitId === "du-logging").disposition, "continue");
	// The decision that a rule holds is blocked and never reaches the judge.
	assert.equal(plan.entries.find((entry) => entry.unitId === "du-reboot").disposition, "blocked");
	// The repair of the receiver is a bounded decision of the judge.
	const forTheJudge = decisionsForTheJudge(plan);
	assert.equal(forTheJudge.length, 1);
	assert.equal(forTheJudge[0].unitId, "du-receiver");
});

test("the plan of the adapter dispatches one decision and keeps the order", () => {
	const scheduler = new DecisionBundleScheduler();
	const plan = planSessionDecisions(scheduler, units, {
		...session,
		authorizedKinds: ["commit"],
	}, {
		"du-logging": { explicitlyAuthorized: true },
	});
	assert.deepEqual(
		plan.entries.map((entry) => entry.unitId),
		["du-receiver", "du-logging", "du-reboot"],
	);
	assert.ok(plan.dispatch);
	assert.equal(plan.dispatch.unitId, "du-receiver");
});

test("the adapter never dispatches the same decision twice", () => {
	const scheduler = new DecisionBundleScheduler();
	const facts = { ...session, authorizedKinds: ["commit"] };
	const first = planSessionDecisions(scheduler, units, facts);
	assert.equal(first.dispatch.unitId, "du-receiver");
	scheduler.claim(SESSION, 1, "du-receiver");

	const second = planSessionDecisions(scheduler, units, facts);
	assert.equal(second.entries.find((entry) => entry.unitId === "du-receiver").disposition, "dispatched");
	assert.equal(second.dispatch.unitId, "du-logging");
});
