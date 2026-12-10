/**
 * The ready path of the reconciliation.
 *
 * The reconciliation has two paths: a request whose open items wait for
 * somebody else waits, and a request whose open items are ready continues.
 * The blocked path is proven by the acceptance of the blocked case
 * (e2e/todo-reconciliation-session.e2e.ts); this file proves the ready
 * path.
 *
 * The ready class is a rule of the shared classifier, so it is proven
 * behaviorally here: an item whose validation tier passed and that declares
 * no blocker is ready, and the same item with a blocker waits. The
 * acceptance of the installed session proves the invariant of the reminder:
 * exactly one reminder of the state of the list reaches the transcript.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
	classifyReconciliationItem,
} from "../packages/jev-judge/dist/todo-reconciliation.js";

const acceptanceSource = readFileSync(
	new URL("../e2e/todo-reconciliation-ready-session.e2e.ts", import.meta.url),
	"utf8",
);

/** The state of an item whose final tier passed. */
const PASSED_VALIDATION = {
	hasPlan: true,
	finalTierPending: false,
	finalTierFailed: false,
	finalTierRequired: true,
	planIncomplete: false,
	tierStatus: "passed",
};

/** The item of the acceptance: it declares a plan and waits for nobody. */
const READY_ITEM = {
	id: 1,
	subject: "Land the reconciliation of the request",
	status: "pending",
	metadata: {
		completionCondition: "the reconciliation reaches the agent as one instruction",
		validationPlan: {
			fast: { command: "bun test test/todo-reconciliation-ready-acceptance.test.mjs" },
			full: { command: "node scripts/run-root-tests.mjs" },
			finalTierRequired: true,
		},
	},
};

test("an item whose validation passed and that waits for nobody is ready", () => {
	const classified = classifyReconciliationItem(READY_ITEM, {
		validationState: () => PASSED_VALIDATION,
	});
	assert.equal(classified.classification, "ready");
	assert.ok(classified.source, "the classified item keeps its source");
	assert.equal(classified.source.id, 1);
});

test("the same item with a blocker waits for the blocker", () => {
	const classified = classifyReconciliationItem(
		{
			...READY_ITEM,
			metadata: {
				...READY_ITEM.metadata,
				blockedReason: {
					reason: "the owner has to authorize the reboot",
					whoCanClear: "the owner",
					nextAction: "the owner authorizes the reboot",
				},
			},
		},
		{ validationState: () => PASSED_VALIDATION },
	);
	assert.equal(classified.classification, "blocked");
	assert.equal(classified.blocker?.whoCanClear, "the owner");
});

test("an item whose validation did not pass is not ready", () => {
	const classified = classifyReconciliationItem(READY_ITEM, {
		validationState: () => ({
			...PASSED_VALIDATION,
			tierStatus: "failed",
			finalTierFailed: true,
		}),
	});
	assert.notEqual(classified.classification, "ready");
});

test("the acceptance seeds the ledger of the isolated home before the request", () => {
	assert.ok(
		acceptanceSource.includes("seedValidationLedger(homeDir, 1)"),
		"the acceptance seeds the ledger of the isolated home",
	);
	assert.ok(
		acceptanceSource.includes("validation-runs.jsonl"),
		"the acceptance writes the ledger of the validations",
	);
	assert.ok(
		acceptanceSource.includes('tier: "full"') &&
			acceptanceSource.includes('status: "passed"'),
		"the seeded rows say that the tiers of the item passed",
	);
});

test("the acceptance proves that exactly one reminder of the state reaches the transcript", () => {
	assert.ok(
		acceptanceSource.includes(
			"instructions + reminders + checkpoints === 1",
		),
		"the acceptance counts the three surfaces and asks for exactly one",
	);
	assert.ok(
		acceptanceSource.includes("blockedReason: OWNER_BLOCKER") === false,
		"the item of the acceptance declares no blocker",
	);
	assert.ok(
		acceptanceSource.includes("validationPlan: READY_ITEM.validationPlan"),
		"the item of the acceptance declares the plan of its validation",
	);
});
