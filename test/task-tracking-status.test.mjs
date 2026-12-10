/**
 * The status of the task list of the session.
 *
 * An agent that stopped is not an agent that completed the request: the
 * status says what was observed and never what it guesses.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import {
	TaskTrackingStatusController,
	completedTodos,
	openTodos,
	taskTrackingStatus,
	todoReadFailure,
} from "../harness/task-tracking-status.ts";

/**
 * A todo of the request.
 */
function todo(subject, status = "pending") {
	return { subject, status };
}

test("a running agent without todos says that the todos are missing", () => {
	const status = taskTrackingStatus({ running: true, todos: [] });
	assert.equal(status.key, "working-no-todos");
	assert.equal(status.text, "[TASK] Working - no Todos yet");
});

test("a settled agent without todos does not claim a completion", () => {
	const status = taskTrackingStatus({ running: false, todos: [] });
	assert.equal(status.key, "stopped-no-todos");
	assert.equal(status.text, "[TASK] Stopped - completion unverified; no Todos");
	assert.doesNotMatch(status.text, /done|complete\b(?!.*unverified)/);
});

test("a list that cannot be read is not an empty list", () => {
	const status = taskTrackingStatus({ running: false, todos: undefined });
	assert.equal(status.key, "todos-unavailable");
	assert.equal(status.text, "[TASK] Todos unavailable - completion unverified");
});

test("the open todos of the request are counted", () => {
	const status = taskTrackingStatus({
		running: true,
		todos: [todo("one"), todo("two", "in_progress"), todo("done", "completed")],
	});
	assert.equal(status.key, "working-open");
	assert.equal(status.text, "[TASK] Working - 2 open Todos");
});

test("a settled agent with open todos says that the work remains", () => {
	const status = taskTrackingStatus({ running: false, todos: [todo("one")] });
	assert.equal(status.key, "stopped-open");
	assert.equal(status.text, "[TASK] Stopped - 1 open Todos remain");
});

test("a pending validation is named instead of a completion", () => {
	const status = taskTrackingStatus({
		running: false,
		todos: [todo("one", "completed")],
		validationPending: true,
	});
	assert.match(status.text, /validation pending/);
	assert.match(status.text, /completion unverified/);
});

test("the finished todos of an earlier request are not open work", () => {
	assert.deepEqual(openTodos([todo("done", "completed")]), []);
	assert.deepEqual(openTodos(undefined), []);
});

test("finished todos are not reported as missing todos", () => {
	const status = taskTrackingStatus({
		running: false,
		todos: [todo("one", "completed"), todo("two", "completed")],
	});
	assert.equal(status.key, "stopped-completed");
	assert.equal(status.text, "[TASK] Stopped - 2 Todos completed; completion unverified");
	assert.doesNotMatch(status.text, /no Todos/);
	assert.equal(completedTodos([todo("one", "completed")]).length, 1);
});

test("a running agent with finished todos says that they are finished", () => {
	const status = taskTrackingStatus({
		running: true,
		todos: [todo("one", "completed")],
	});
	assert.equal(status.key, "working-completed");
	assert.equal(status.text, "[TASK] Working - 1 Todos completed");
});

test("a failed validation is named instead of a completion", () => {
	const status = taskTrackingStatus({
		running: false,
		todos: [todo("one", "completed")],
		validationFailed: true,
	});
	assert.equal(status.key, "stopped-completed");
	assert.match(status.text, /validation failed/);
	assert.match(status.text, /completion unverified/);
});

test("a failed read is named instead of an empty list", () => {
	assert.equal(todoReadFailure("branch unavailable"), "branch unavailable");
	assert.equal(todoReadFailure("  "), undefined);
	assert.equal(todoReadFailure(""), undefined);
	assert.equal(todoReadFailure(null), undefined);
	assert.equal(todoReadFailure(undefined), undefined);
	// A read that failed leaves the list unknown, not empty.
	const status = taskTrackingStatus({ running: false, todos: undefined });
	assert.equal(status.key, "todos-unavailable");
});

test("the controller follows the agent and the list", () => {
	const controller = new TaskTrackingStatusController();
	controller.agentStarted();
	controller.stateChanged([todo("the work")]);
	assert.equal(controller.status().key, "working-open");
	controller.agentSettled();
	assert.equal(controller.status().key, "stopped-open");
	controller.stateChanged([]);
	assert.equal(controller.status().key, "stopped-no-todos");
});

test("a late read does not overwrite a newer state", async () => {
	const controller = new TaskTrackingStatusController();
	controller.agentStarted();
	let release = () => {};
	const gate = new Promise((resolve) => {
		release = resolve;
	});
	const read = controller.refresh(async () => {
		await gate;
		return { todos: [todo("the work of the old request")] };
	});
	// The session moved on while the read was in flight.
	controller.agentSettled();
	controller.stateChanged([]);
	release();
	await read;
	assert.equal(controller.status().key, "stopped-no-todos");
});

test("a failed read leaves the list unavailable", async () => {
	const controller = new TaskTrackingStatusController();
	controller.agentStarted();
	await controller.refresh(async () => {
		throw new Error("unreadable");
	});
	assert.equal(controller.status().key, "todos-unavailable");
});

test("the newest read wins when two reads overlap", async () => {
	const controller = new TaskTrackingStatusController();
	controller.agentStarted();
	let release = () => {};
	const gate = new Promise((resolve) => {
		release = resolve;
	});
	// The older read is slow and returns an empty list.
	const older = controller.refresh(async () => {
		await gate;
		return { todos: [] };
	});
	// The newer read returns the pending work of the request.
	const newer = controller.refresh(async () => ({ todos: [todo("the work")] }));
	await newer;
	release();
	await older;
	assert.equal(controller.status().key, "working-open");
	assert.equal(controller.status().text, "[TASK] Working - 1 open Todos");
});

test("the controller forgets everything when the session is replaced", () => {
	const controller = new TaskTrackingStatusController();
	controller.agentStarted();
	controller.stateChanged([todo("the work")]);
	controller.reset();
	assert.equal(controller.status(), undefined);
});

test("the row stays away until the task list was read", () => {
	const controller = new TaskTrackingStatusController();
	controller.agentStarted();
	assert.equal(controller.status(), undefined);
});

test("a stopped request whose item waits for the owner names the blocker", () => {
	const status = taskTrackingStatus({
		running: false,
		todos: [todo("the reboot of the receiver")],
		reconciliation: {
			text: "[TASK] Waiting for owner approval · 1 blocked · 0 actionable",
			blocked: 1,
		},
	});
	assert.equal(status.key, "stopped-blocked");
	assert.equal(
		status.text,
		"[TASK] Waiting for owner approval · 1 blocked · 0 actionable",
	);
});

test("a running agent keeps the count of the open items", () => {
	const status = taskTrackingStatus({
		running: true,
		todos: [todo("the reboot of the receiver")],
		reconciliation: {
			text: "[TASK] Waiting for owner approval · 1 blocked · 0 actionable",
			blocked: 1,
		},
	});
	assert.equal(status.key, "working-open");
	assert.equal(status.text, "[TASK] Working - 1 open Todos");
});

test("a reconciliation without a blocked item keeps the row of the count", () => {
	const status = taskTrackingStatus({
		running: false,
		todos: [todo("the report")],
		reconciliation: {
			text: "[TASK] Waiting for external evidence · 0 blocked · 1 actionable",
			blocked: 0,
		},
	});
	assert.equal(status.key, "stopped-open");
	assert.equal(status.text, "[TASK] Stopped - 1 open Todos remain");
});

test("the controller keeps the reconciliation of the open items", () => {
	const controller = new TaskTrackingStatusController();
	controller.agentSettled();
	controller.stateChanged([todo("the reboot of the receiver")]);
	controller.reconciliationChanged({
		text: "[TASK] Waiting for owner approval · 1 blocked · 0 actionable",
		blocked: 1,
	});
	assert.equal(controller.status().key, "stopped-blocked");
});

test("the controller forgets the reconciliation when the session is replaced", () => {
	const controller = new TaskTrackingStatusController();
	controller.agentSettled();
	controller.stateChanged([todo("the reboot of the receiver")]);
	controller.reconciliationChanged({
		text: "[TASK] Waiting for owner approval · 1 blocked · 0 actionable",
		blocked: 1,
	});
	controller.reset();
	controller.agentSettled();
	controller.stateChanged([todo("the reboot of the receiver")]);
	assert.equal(controller.status().key, "stopped-open");
});
