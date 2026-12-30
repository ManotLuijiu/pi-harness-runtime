/**
 * The validation of the task: the item that carries its plan, or the
 * run of the test suite that proves the code.
 *
 * The plan of a task lives in the metadata of the item of the test
 * phase, and the ledger holds the runs of that plan. The item of the
 * test phase stays open while the suites run, so the selection reads
 * the open items first and the items whose last run measured the code
 * that is now second. The selection fails closed: the run of one task
 * may not satisfy another one.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
	carriesValidationPlan,
	validationSelectionOf,
} from "../harness/agent-communication/review/validation-item.ts";

/**
 * An item of the list of the session.
 */
function item(id, status, withPlan = true) {
	return {
		id,
		status,
		...(withPlan ? { metadata: { validationPlan: { fast: {} } } } : {}),
	};
}

/**
 * A run of the ledger.
 */
function run(itemId, digest, status = "passed", tier = "full") {
	return {
		itemId,
		tier,
		status,
		...(digest ? { codeDigest: digest } : {}),
	};
}

test("the item that waits for work and carries a plan is the validation of the task", () => {
	const selection = validationSelectionOf(
		[item(1, "completed"), item(2, "pending"), item(3, "pending", false)],
		[],
		"digest-of-the-code",
	);
	assert.equal(selection.kind, "planned");
	assert.equal(selection.item?.id, 2);
});

test("the item of a task that is done is still the validation of the task", () => {
	// The item of the test phase is closed when the plan is done. Its
	// run measured the code that is now, so the run still proves the
	// code of the task.
	const selection = validationSelectionOf(
		[item(7, "completed")],
		[run(7, "digest-of-the-code")],
		"digest-of-the-code",
	);
	assert.equal(selection.kind, "planned");
	assert.equal(selection.item?.id, 7);
});

test("a run of another code does not bind the item to the task", () => {
	// The code changed after the run, so the run says nothing about the
	// code that is now, and the task waits.
	const selection = validationSelectionOf(
		[item(7, "completed")],
		[run(7, "digest-of-another-code")],
		"digest-of-the-code",
	);
	assert.equal(selection.kind, "planless");
	assert.equal(selection.run, undefined);
});

test("two open plans have no known validation", () => {
	// The run of one task may not satisfy another one: the task waits
	// instead of borrowing a run that is not its own.
	const selection = validationSelectionOf(
		[item(1, "pending"), item(2, "in_progress")],
		[run(1, "digest-of-the-code")],
		"digest-of-the-code",
	);
	assert.equal(selection.kind, "ambiguous");
	assert.match(selection.reason, /more than one open plan/);
});

test("two plans that measured the code that is now have no known validation", () => {
	const selection = validationSelectionOf(
		[item(1, "completed"), item(2, "completed")],
		[run(1, "digest-of-the-code"), run(2, "digest-of-the-code")],
		"digest-of-the-code",
	);
	assert.equal(selection.kind, "ambiguous");
	assert.match(selection.reason, /more than one plan/);
});

test("a task without a plan is proved by a run of the test suite", () => {
	const selection = validationSelectionOf(
		[item(3, "pending", false)],
		[run(9, "digest-of-the-code")],
		"digest-of-the-code",
	);
	assert.equal(selection.kind, "planless");
	assert.equal(selection.run?.itemId, 9);
});

test("a task without a plan waits when no run measured the code that is now", () => {
	const selection = validationSelectionOf(
		[item(3, "pending", false)],
		[run(9, "digest-of-another-code")],
		"digest-of-the-code",
	);
	assert.equal(selection.kind, "planless");
	assert.equal(selection.run, undefined);
});

test("two runs of two tasks that measured the code that is now have no known validation", () => {
	const selection = validationSelectionOf(
		[item(3, "pending", false)],
		[run(9, "digest-of-the-code"), run(10, "digest-of-the-code")],
		"digest-of-the-code",
	);
	assert.equal(selection.kind, "ambiguous");
	assert.match(selection.reason, /more than one run of the test suite/);
});

test("two runs of one task that measured the code that is now are one run", () => {
	const selection = validationSelectionOf(
		[item(3, "pending", false)],
		[run(9, "digest-of-the-code"), run(9, "digest-of-the-code", "failed")],
		"digest-of-the-code",
	);
	assert.equal(selection.kind, "planless");
	assert.equal(selection.run?.status, "failed");
});

test("a run of a tier that is not the final tier does not prove the code", () => {
	const selection = validationSelectionOf(
		[item(3, "pending", false)],
		[run(9, "digest-of-the-code", "passed", "fast")],
		"digest-of-the-code",
	);
	assert.equal(selection.kind, "planless");
	assert.equal(selection.run, undefined);
});

test("an item without a plan carries no validation", () => {
	assert.equal(carriesValidationPlan(item(1, "pending", false)), false);
	assert.equal(carriesValidationPlan(item(1, "pending")), true);
});
