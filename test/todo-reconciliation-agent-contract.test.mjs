/**
 * The contract between the agent and the reconciliation.
 *
 * The reconciliation of a request reads the state of every open Todo, and
 * it reads it from the metadata of the Todo: the completion condition under
 * the key completionCondition and the blocker under the key blockedReason.
 *
 * The agent can only write those keys if the harness tells it to. These
 * tests bind the two sides together: the texts the agent reads name the
 * keys that the classifier reads, so a rename of a key breaks the test
 * instead of silently emptying the reconciliation.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { captureInstruction } from "../harness/request-capture.ts";
import { TASK_MEMORY_REMINDER } from "../harness/task-memory-reminder.ts";
import {
	TODO_BLOCKED_REASON_METADATA_KEY,
	TODO_COMPLETION_CONDITION_METADATA_KEY,
	TODO_BLOCKER_NEXT_ACTION_METADATA_KEY,
	TODO_BLOCKER_OWNER_METADATA_KEY,
	completionConditionOf,
	blockerOf,
} from "../packages/jev-judge/dist/todo-reconciliation.js";

/** The instruction the harness sends when the work is not in the list. */
const CAPTURE_INSTRUCTION = captureInstruction("Ship the reconciliation", [
	"Ship the reconciliation",
]);

test("the instruction of the capture names the key of the completion condition", () => {
	assert.match(
		CAPTURE_INSTRUCTION,
		new RegExp(TODO_COMPLETION_CONDITION_METADATA_KEY),
		"the instruction names the key the classifier reads",
	);
});

test("the instruction of the capture names the key of the blocker and its shape", () => {
	assert.match(
		CAPTURE_INSTRUCTION,
		new RegExp(TODO_BLOCKED_REASON_METADATA_KEY),
		"the instruction names the key of the blocker",
	);
	assert.match(CAPTURE_INSTRUCTION, /who can clear/i);
	assert.match(CAPTURE_INSTRUCTION, /next action/i);
});

test("the reminder of the memory of the task names the key of the completion condition", () => {
	assert.match(
		TASK_MEMORY_REMINDER,
		new RegExp(TODO_COMPLETION_CONDITION_METADATA_KEY),
		"the reminder names the key the classifier reads",
	);
});

test("the keys the texts name are the keys the classifier reads", () => {
	// The item as the agent writes it when it follows the instruction.
	const item = {
		id: 1,
		subject: "Ship the reconciliation",
		status: "pending",
		metadata: {
			[TODO_COMPLETION_CONDITION_METADATA_KEY]:
				"the reconciliation reaches the agent as one instruction",
			[TODO_BLOCKED_REASON_METADATA_KEY]: {
				reason: "the owner has to authorize the reboot",
				[TODO_BLOCKER_OWNER_METADATA_KEY]: "the owner",
				[TODO_BLOCKER_NEXT_ACTION_METADATA_KEY]:
					"the owner authorizes the reboot and the verifier checks the boot id",
			},
		},
	};
	assert.equal(
		completionConditionOf(item),
		"the reconciliation reaches the agent as one instruction",
		"the classifier reads the condition the instruction names",
	);
	const blocker = blockerOf(item);
	assert.equal(blocker?.reason, "the owner has to authorize the reboot");
	assert.equal(blocker?.whoCanClear, "the owner");
	assert.equal(
		blocker?.nextAction,
		"the owner authorizes the reboot and the verifier checks the boot id",
	);
});

test("the instruction stays a request and not a step of the request", () => {
	// The harness writes the instruction as a message of its own. The text
	// of the instruction must not be decomposed into the steps of the
	// request again, or the harness asks for an item for its own words.
	assert.match(CAPTURE_INSTRUCTION, /\[harness:/);
	assert.match(CAPTURE_INSTRUCTION, /Do not start unrelated backlog work/i);
});
