import { test } from "node:test";
import assert from "node:assert/strict";
import {
	decisionStatusOf,
	decisionStatusLine,
	decisionStatusLines,
	countdownLabel,
} from "../harness/decision-status.ts";
import { DecisionBundleScheduler } from "../harness/decision-bundle.ts";
import { planSessionDecisions } from "../harness/decision-facts.ts";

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
		alternatives: [],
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

/** The plan of the fixtures. */
function plan(policies = {}) {
	const scheduler = new DecisionBundleScheduler();
	return planSessionDecisions(scheduler, units, {
		sessionId: SESSION,
		generation: 1,
		workspace: "/home/frappe/pi-harness-runtime",
		now: NOW,
		authorizedKinds: ["commit"],
	}, policies);
}

test("the status of a session without a decision is empty", () => {
	const status = decisionStatusOf(undefined, NOW);
	assert.deepEqual(status.rows, []);
	assert.equal(status.counting, 0);
	assert.equal(status.blocked, 0);
	assert.equal(decisionStatusLine(status), "");
});

test("the status shows the state and the authority of every decision", () => {
	const status = decisionStatusOf(
		plan({
			"du-logging": { explicitlyAuthorized: true },
			"du-reboot": { humanApprovalRequired: true, humanApprovalRule: "the reboot rule" },
		}),
		NOW,
	);
	assert.equal(status.rows.length, 3);

	const receiver = status.rows.find((row) => row.unitId === "du-receiver");
	assert.equal(receiver.state, "countdown");
	assert.equal(receiver.answer, "judge");
	assert.equal(receiver.outcome, "routine");
	assert.equal(receiver.authority, "owner");

	const logging = status.rows.find((row) => row.unitId === "du-logging");
	assert.equal(logging.state, "continue");
	assert.equal(logging.outcome, "already-authorized");
	assert.equal(logging.authority, "user");

	const reboot = status.rows.find((row) => row.unitId === "du-reboot");
	assert.equal(reboot.state, "blocked");
	assert.equal(reboot.answer, "human");
	assert.equal(reboot.blocker, "the reboot rule");
	assert.equal(reboot.outcome, "blocked");
	assert.equal(reboot.authority, "human");
});

test("the status counts the decisions that wait and the decisions that are blocked", () => {
	const status = decisionStatusOf(
		plan({
			"du-logging": { explicitlyAuthorized: true },
			"du-reboot": { humanApprovalRequired: true },
		}),
		NOW,
	);
	assert.equal(status.counting, 1);
	assert.equal(status.blocked, 1);
	assert.equal(status.settled, 1);
	assert.equal(status.active, "du-receiver");
});

test("the status shows the window that is left of a decision", () => {
	const status = decisionStatusOf(plan(), NOW + 30_000);
	const receiver = status.rows.find((row) => row.unitId === "du-receiver");
	assert.equal(receiver.remainingMs, 5 * 60 * 1000 - 30_000);
	assert.equal(receiver.deadlineAt, NOW + 5 * 60 * 1000);
});

test("the line of the status names every decision and its state", () => {
	const lines = decisionStatusLines(
		decisionStatusOf(
			plan({
				"du-logging": { explicitlyAuthorized: true },
				"du-reboot": { humanApprovalRequired: true, humanApprovalRule: "the reboot rule" },
			}),
			NOW,
		),
	);
	assert.deepEqual(lines, [
		"Jev: repair the receiver race - countdown 05:00",
		"Jev: commit the Logging changes - approved",
		"Jev: reboot the target - waiting for owner approval (the reboot rule)",
	]);
});

test("the line of the status is one line for the row of the footer", () => {
	const line = decisionStatusLine(
		decisionStatusOf(plan(), NOW + 30_000),
	);
	assert.equal(
		line,
		"Jev: repair the receiver race - countdown 04:30 | " +
			"Jev: commit the Logging changes - approved, queued | " +
			"Jev: reboot the target - waiting for owner approval " +
			"(the reboot of the decision needs the approval of the owner)",
	);
});

test("the window that is left is shown as minutes and seconds", () => {
	assert.equal(countdownLabel(0), "00:00");
	assert.equal(countdownLabel(4_500), "00:04");
	assert.equal(countdownLabel(272_000), "04:32");
	assert.equal(countdownLabel(undefined), "00:00");
});

test("the line of a session without a decision is empty", () => {
	assert.equal(decisionStatusLine(decisionStatusOf(undefined, NOW)), "");
});

test("the status shows one countdown at a time", () => {
	// Two decisions of the message are eligible: the window of the owner
	// belongs to one of them, and the other one waits for its turn.
	const scheduler = new DecisionBundleScheduler();
	const plan = planSessionDecisions(
		scheduler,
		[
			units[0],
			{
				id: "du-logging",
				action: "commit the Logging changes",
				alternatives: [],
				kind: "approval",
				grounding: "grounded",
			},
		],
		{
			sessionId: SESSION,
			generation: 1,
			workspace: "/home/frappe/pi-harness-runtime",
			now: NOW,
			authorizedKinds: [],
		},
		{},
	);
	const status = decisionStatusOf(plan, NOW);
	assert.equal(status.counting, 1, "one decision counts down");
	assert.equal(status.rows.length, 2);

	const lines = decisionStatusLines(status);
	const countdowns = lines.filter((line) => /countdown \d{2}:\d{2}/.test(line));
	assert.equal(countdowns.length, 1, "one countdown at a time");
	assert.match(countdowns[0], /^Jev: repair the receiver race - countdown 05:00/);
	assert.match(
		lines[1],
		/^Jev: commit the Logging changes - approved, queued$/,
		"the decision that waits for its turn is queued",
	);
});
