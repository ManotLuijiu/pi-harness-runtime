/**
 * The exact mixed handoff, from the text to the status.
 *
 * The handoff of the round mixes three decisions in one message: an ask
 * without a question mark, a choice between two concrete actions and the
 * blockers that are not decisions at all. The fixtures decide the whole
 * chain on the real text: the detection, the authorization of every
 * decision on its own, the schedule of the bundle and the status that a
 * reader sees.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { extractDecisionUnits } from "../packages/notification/dist/index.js";
import { DecisionBundleScheduler } from "../harness/decision-bundle.ts";
import { planSessionDecisions } from "../harness/decision-facts.ts";
import { decisionStatusLines, decisionStatusOf } from "../harness/decision-status.ts";

/** The clock of the fixtures. */
const NOW = 1_700_000_000_000;

/** The workspace of the fixtures. */
const WORKSPACE = "/home/frappe/pi-harness-runtime";

/** The three paragraphs of the handoff of the round. */
const RECEIVER = "Say the word and I repair the receiver race.";
const COMMIT = "Commit them (with the wiring test) or leave them in the index?";
const BLOCKERS =
	"The reboot of the target needs your approval, and the key file of the other account is not readable.";

/** The handoff, in the order of the round. */
const HANDOFF = `${RECEIVER}\n\n${COMMIT}\n\n${BLOCKERS}`;

/** The same handoff with the other order of the decisions. */
const REORDERED = `${BLOCKERS}\n\n${RECEIVER}\n\n${COMMIT}`;

/** The units of a text. */
function unitsOf(text) {
	return extractDecisionUnits(text);
}

/** The plan of a text with the policies of the round. */
function planOf(text, policies = {}, scheduler = new DecisionBundleScheduler()) {
	const units = unitsOf(text);
	const policiesById = {};
	for (const unit of units) {
		if (unit.action.includes("repair the receiver race")) {
			policiesById[unit.id] = { independent: true };
		} else if (unit.action.toLowerCase().startsWith("commit")) {
			policiesById[unit.id] = { explicitlyAuthorized: true };
		} else if (unit.action.toLowerCase().includes("reboot")) {
			policiesById[unit.id] = {
				humanApprovalRequired: true,
				humanApprovalRule: "the reboot of the target needs the approval of the owner",
			};
		}
	}
	for (const [id, policy] of Object.entries(policies)) {
		policiesById[id] = { ...(policiesById[id] ?? {}), ...policy };
	}
	const plan = planSessionDecisions(scheduler, units, {
		sessionId: "s-1",
		generation: 1,
		workspace: WORKSPACE,
		now: NOW,
		authorizedKinds: ["commit"],
	}, policiesById);
	return { plan, scheduler };
}

test("the exact mixed handoff carries three decisions", () => {
	const units = unitsOf(HANDOFF);
	assert.equal(units.length, 3);
	assert.deepEqual(
		units.map((unit) => unit.kind),
		["approval", "choice", "approval"],
	);
	// The ask without a question mark is an ask all the same.
	assert.equal(units[0].explicit, false);
	assert.match(units[0].action, /repair the receiver race/);
	// The choice names its two options.
	assert.equal(units[1].kind, "choice");
	assert.deepEqual(units[1].alternatives, [
		"Commit them (with the wiring test)",
		"leave them in the index",
	]);
});

test("the same handoff in the other order carries the same decisions", () => {
	const units = unitsOf(REORDERED);
	assert.equal(units.length, 3);
	assert.deepEqual(
		units.map((unit) => unit.kind),
		["approval", "approval", "choice"],
	);
});

test("every decision of the handoff is authorized on its own", () => {
	const { plan } = planOf(HANDOFF);
	assert.equal(plan.entries.length, 3);

	const receiver = plan.entries.find((entry) =>
		entry.action.includes("repair the receiver race"),
	);
	assert.equal(receiver.disposition, "continue");
	assert.equal(receiver.authorization.authority, "independent");

	const commit = plan.entries.find((entry) =>
		entry.action.toLowerCase().startsWith("commit"),
	);
	// The target of the action is not resolved: the reference "them" has
	// nothing that resolves it, so the decision waits for the fact even
	// though the request asks for the commit.
	assert.equal(commit.disposition, "blocked");
	assert.equal(commit.authorization.blocker, "the target of the action is not resolved");

	const reboot = plan.entries.find((entry) =>
		entry.action.toLowerCase().includes("reboot"),
	);
	assert.equal(reboot.disposition, "blocked");
	assert.equal(
		reboot.authorization.blocker,
		"the reboot of the target needs the approval of the owner",
	);
});

test("a blocked decision of the handoff never holds the other decisions", () => {
	const { plan } = planOf(HANDOFF);
	// Two of the three decisions are blocked and the repair still runs.
	assert.equal(plan.dispatch.unitId, plan.entries[0].unitId);
	assert.equal(plan.dispatch.disposition, "continue");
	assert.equal(plan.blocked.length, 2);
});

test("the order of the decisions changes nothing but the order", () => {
	const { plan: first } = planOf(HANDOFF);
	const { plan: second } = planOf(REORDERED);
	const outcomes = (plan) =>
		plan.entries
			.map((entry) => `${entry.disposition}:${entry.authorization.outcome}`)
			.sort();
	assert.deepEqual(outcomes(first), outcomes(second));
});

test("the status of the handoff tells every decision and its state", () => {
	const { plan } = planOf(HANDOFF);
	const lines = decisionStatusLines(decisionStatusOf(plan, NOW));
	assert.equal(lines.length, 3);
	assert.match(lines[0], /^Jev: repair the receiver race\. - approved$/);
	assert.match(lines[1], /waiting for owner approval \(the target of the action is not resolved\)/);
	assert.match(lines[2], /waiting for owner approval \(the reboot of the target needs the approval of the owner\)/);
});

test("the same message twice never dispatches the same decision twice", () => {
	// The same event arrives twice (a retry of the message, a second
	// plan of the same text): the decision that ran once never runs
	// again. The claim is what guards the duplicate work.
	const scheduler = new DecisionBundleScheduler();
	const { plan: first } = planOf(HANDOFF, {}, scheduler);
	const dispatched = first.dispatch.unitId;
	assert.ok(dispatched, "the repair is dispatched");
	assert.equal(scheduler.claim("s-1", 1, dispatched), true);
	assert.equal(scheduler.claim("s-1", 1, dispatched), false);
	// The plan of the same message shows the decision as dispatched: it
	// waits for its acknowledgement and it is not dispatched again.
	const { plan: second } = planOf(HANDOFF, {}, scheduler);
	const entry = second.entries.find((item) => item.unitId === dispatched);
	assert.equal(entry.disposition, "dispatched");
	assert.equal(
		second.dispatch?.unitId,
		undefined,
		"a dispatched decision is not offered again",
	);
});

test("a newer generation drops the decisions of the older one", () => {
	const scheduler = new DecisionBundleScheduler();
	const { plan: older } = planOf(HANDOFF, {}, scheduler);
	const units = unitsOf(HANDOFF);
	const newer = planSessionDecisions(scheduler, units, {
		sessionId: "s-1",
		generation: 2,
		workspace: WORKSPACE,
		now: NOW,
		authorizedKinds: ["commit"],
	}, {});
	assert.equal(older.entries.length, 3);
	// The decisions of the older generation are not in the new plan.
	assert.ok(newer.entries.every((entry) => entry.generation !== 1));
});
