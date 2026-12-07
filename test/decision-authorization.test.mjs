import { test } from "node:test";
import assert from "node:assert/strict";
import {
	resolveDecisionAuthorization,
	operationKindsOfDecision,
} from "../harness/decision-authorization.ts";

/** The workspace of the fixtures. */
const WORKSPACE = "/home/frappe/pi-harness-runtime";

/** The clock of the fixtures. */
const NOW = 1_700_000_000_000;

/**
 * A delegation of the workspace.
 *
 * The fixtures use the real shape of a delegation, because the resolution
 * reads it with the real check of the coverage.
 */
function delegation(overrides = {}) {
	return {
		id: overrides.id ?? "d-1",
		workspace: overrides.workspace ?? WORKSPACE,
		kinds: overrides.kinds ?? ["commit"],
		defaultOutcome: overrides.defaultOutcome ?? "continue",
		recordedAt: NOW - 1000,
		...(overrides.expiresAt === undefined ? {} : { expiresAt: overrides.expiresAt }),
	};
}

/** The facts of a decision, with the defaults of the fixtures. */
function facts(overrides = {}) {
	return {
		unit: { action: "commit the Logging changes", grounding: "grounded" },
		workspace: WORKSPACE,
		now: NOW,
		...overrides,
	};
}

test("the operations of a decision are the union of its action and its alternatives", () => {
	assert.deepEqual(
		operationKindsOfDecision({
			action: "Commit them (with the wiring test)",
			alternatives: ["Commit them (with the wiring test)", "leave them in the index"],
		}),
		["commit"],
	);
	assert.deepEqual(
		operationKindsOfDecision({ action: "commit and push the change" }),
		["commit", "push"],
	);
	assert.deepEqual(operationKindsOfDecision({ action: "repair the receiver race" }), []);
});

test("an action that the request authorizes is not asked again", () => {
	const authorization = resolveDecisionAuthorization(
		facts({
			unit: { action: "commit the Logging changes" },
			authorizedKinds: ["commit"],
			explicitlyAuthorized: true,
		}),
	);
	assert.equal(authorization.outcome, "already-authorized");
	assert.equal(authorization.authority, "user");
});

test("an independent local action needs no permission and no judge", () => {
	const authorization = resolveDecisionAuthorization(
		facts({
			unit: { action: "repair the receiver race" },
			independent: true,
		}),
	);
	assert.equal(authorization.outcome, "already-authorized");
	assert.equal(authorization.authority, "independent");
});

test("the authorization of a commit never covers the push beside it", () => {
	const authorization = resolveDecisionAuthorization(
		facts({
			unit: { action: "commit and push the change" },
			authorizedKinds: ["commit"],
			explicitlyAuthorized: true,
		}),
	);
	assert.equal(authorization.outcome, "routine");
});

test("an independent action never covers an operation of the vocabulary", () => {
	const authorization = resolveDecisionAuthorization(
		facts({
			unit: { action: "push the change" },
			independent: true,
		}),
	);
	assert.equal(authorization.outcome, "routine");
});

test("a delegation of the workspace covers the operation it names", () => {
	const authorization = resolveDecisionAuthorization(
		facts({
			unit: { action: "commit the Logging changes" },
			delegations: [delegation({ kinds: ["commit"] })],
		}),
	);
	assert.equal(authorization.outcome, "delegated");
	assert.equal(authorization.authority, "delegation");
	assert.equal(authorization.delegationId, "d-1");
	assert.deepEqual(authorization.kinds, ["commit"]);
});

test("a delegation for a commit never covers a push", () => {
	const authorization = resolveDecisionAuthorization(
		facts({
			unit: { action: "commit and push the change" },
			delegations: [delegation({ kinds: ["commit"] })],
		}),
	);
	assert.equal(authorization.outcome, "routine");
});

test("a delegation of another workspace never covers the operation", () => {
	const authorization = resolveDecisionAuthorization(
		facts({
			unit: { action: "commit the Logging changes" },
			delegations: [delegation({ workspace: "/home/frappe/other" })],
		}),
	);
	assert.equal(authorization.outcome, "routine");
});

test("an expired delegation never covers the operation", () => {
	const authorization = resolveDecisionAuthorization(
		facts({
			unit: { action: "commit the Logging changes" },
			delegations: [delegation({ expiresAt: NOW - 1 })],
		}),
	);
	assert.equal(authorization.outcome, "routine");
});

test("a delegation that blocks never covers the operation", () => {
	const authorization = resolveDecisionAuthorization(
		facts({
			unit: { action: "commit the Logging changes" },
			delegations: [delegation({ defaultOutcome: "block" })],
		}),
	);
	assert.equal(authorization.outcome, "routine");
});

test("a rule that demands the human stays binding", () => {
	const authorization = resolveDecisionAuthorization(
		facts({
			unit: { action: "reboot the target" },
			humanApprovalRequired: true,
			humanApprovalRule: "the reboot of the target needs the owner",
			explicitlyAuthorized: true,
			authorizedKinds: ["deploy"],
		}),
	);
	assert.equal(authorization.outcome, "blocked");
	assert.equal(authorization.authority, "human");
	assert.equal(
		authorization.blocker,
		"the reboot of the target needs the owner",
	);
});

test("a decision that waits for a fact is blocked and names the fact", () => {
	const authorization = resolveDecisionAuthorization(
		facts({
			unit: { action: "commit them", grounding: "unresolved" },
			explicitlyAuthorized: true,
			authorizedKinds: ["commit"],
		}),
	);
	assert.equal(authorization.outcome, "blocked");
	assert.equal(authorization.blocker, "the target of the action is not resolved");
});

test("a missing fact that the caller names wins over the authorization", () => {
	const authorization = resolveDecisionAuthorization(
		facts({
			unit: { action: "commit the Logging changes" },
			missingFact: "the staged changes of another agent",
			explicitlyAuthorized: true,
			authorizedKinds: ["commit"],
		}),
	);
	assert.equal(authorization.outcome, "blocked");
	assert.equal(authorization.blocker, "the staged changes of another agent");
});

test("a proposal of new scope keeps its own path", () => {
	const authorization = resolveDecisionAuthorization(
		facts({
			unit: { action: "repair the receiver race" },
			proposesNewScope: true,
		}),
	);
	assert.equal(authorization.outcome, "new-scope");
});

test("a bounded decision that nobody authorized is routine", () => {
	const authorization = resolveDecisionAuthorization(
		facts({ unit: { action: "commit the Logging changes" } }),
	);
	assert.equal(authorization.outcome, "routine");
	assert.equal(authorization.authority, "owner");
});

test("a conditional recommendation never becomes an unconditional authorization", () => {
	// The recommendation of a decision is a suggestion, not a permission:
	// the authorization is decided on the action and on the rules that
	// cover it, never on the recommendation.
	const authorization = resolveDecisionAuthorization(
		facts({
			unit: {
				action: "commit the Logging changes",
				recommendation: "commit it now",
				conditions: ["the tests are green"],
			},
		}),
	);
	assert.equal(authorization.outcome, "routine");
	assert.equal(authorization.authority, "owner");
});

test("a delegation of a deployment never covers a commit", () => {
	const authorization = resolveDecisionAuthorization(
		facts({
			unit: { action: "commit the Logging changes" },
			delegations: [delegation({ kinds: ["deploy"] })],
		}),
	);
	assert.equal(authorization.outcome, "routine");
});

test("a delegation of an external write never covers a deployment", () => {
	const authorization = resolveDecisionAuthorization(
		facts({
			unit: { action: "deploy the receiver to the target" },
			delegations: [delegation({ kinds: ["external-write"] })],
		}),
	);
	assert.equal(authorization.outcome, "routine");
});

test("a delegation of a deployment covers the deployment it names", () => {
	const authorization = resolveDecisionAuthorization(
		facts({
			unit: { action: "deploy the receiver to the target" },
			delegations: [delegation({ kinds: ["deploy"] })],
		}),
	);
	assert.equal(authorization.outcome, "delegated");
	assert.equal(authorization.delegationId, "d-1");
	assert.deepEqual(authorization.kinds, ["deploy"]);
});
