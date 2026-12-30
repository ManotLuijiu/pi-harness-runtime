/**
 * The item of the session that carries the validation of the task.
 *
 * The plan of a task lives in the metadata of the item of the test
 * phase, and the ledger holds the runs of that plan. The selection
 * fails closed: the run of one task may not satisfy another one.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
	carriesValidationPlan,
	validationItemOf,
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

test("the item that waits for work and carries a plan is the validation of the task", () => {
	const chosen = validationItemOf([
		item(1, "completed"),
		item(2, "pending"),
		item(3, "pending", false),
	]);
	assert.equal(chosen?.id, 2);
});

test("a session without an open plan has no known validation", () => {
	assert.equal(validationItemOf([]), undefined);
	assert.equal(validationItemOf([item(1, "completed")]), undefined);
	assert.equal(validationItemOf([item(1, "pending", false)]), undefined);
});

test("two open plans have no known validation", () => {
	// The run of one task may not satisfy another one: the task waits
	// instead of borrowing a run that is not its own.
	const chosen = validationItemOf([item(1, "pending"), item(2, "in_progress")]);
	assert.equal(chosen, undefined);
});

test("an item without a plan carries no validation", () => {
	assert.equal(carriesValidationPlan(item(1, "pending", false)), false);
	assert.equal(carriesValidationPlan(item(1, "pending")), true);
});
