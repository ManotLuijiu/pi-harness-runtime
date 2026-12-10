/**
 * The reminder of the reconciliation of the Todos of a request.
 *
 * The agent is told once about a state of the list, and it is not told
 * again while nothing changed. The tests are behavioural: they drive the
 * controller with a list of todos and count the reminders it sends,
 * because the symptom of the bug is a turn that happened, not a line of
 * source.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import {
	RequestLifecycleController,
	readRequestWork,
} from "../harness/request-lifecycle.ts";

const todo = (id, status, subject = `task ${id}`) => ({
	id,
	status,
	subject,
});

/** The facts of a ledger that ran the tier of the item and it passed. */
const passed = () => ({
	hasPlan: true,
	tierStatus: "passed",
	finalTierPending: false,
});

/** The facts of a ledger that never ran the tier of the item. */
const pending = () => ({
	hasPlan: true,
	tierStatus: "not-run",
	finalTierPending: true,
});

test("the reconciliation is sent once for the same state of the list", async () => {
	const sent = [];
	let items = [todo(1, "in_progress", "Prove the reconciliation")];
	const controller = new RequestLifecycleController({
		readSnapshot: async () => ({
			available: true,
			items,
			ownItems: items,
			validationState: () => passed(),
			validationAvailability: "available",
		}),
		dispatch: (instruction) => {
			sent.push(instruction);
		},
	});

	await controller.settle();
	assert.equal(sent.length, 1);
	assert.match(sent[0], /\[harness:request-reconciliation\]/);

	// The agent was told about this state of the list. The reminder is
	// not repeated while nothing changed: the work continues, but the
	// agent is not asked about the same items again.
	controller.acknowledgeDelivery();
	await controller.settle();
	assert.equal(sent.length, 2);
	assert.doesNotMatch(sent[1], /\[harness:request-reconciliation\]/);
});

test("the reconciliation comes again when the state of the items moved", async () => {
	const sent = [];
	let items = [todo(1, "in_progress", "Prove the reconciliation")];
	const controller = new RequestLifecycleController({
		readSnapshot: async () => ({
			available: true,
			items,
			ownItems: items,
			validationState: () => passed(),
			validationAvailability: "available",
		}),
		dispatch: (instruction) => {
			sent.push(instruction);
		},
	});

	await controller.settle();
	controller.acknowledgeDelivery();
	await controller.settle();

	// A new item of the request is a new state: the agent is told about
	// the list again.
	items = [
		todo(1, "in_progress", "Prove the reconciliation"),
		todo(2, "pending", "Ship the release"),
	];
	controller.acknowledgeDelivery();
	await controller.settle();
	assert.equal(sent.length, 3);
	assert.match(sent[2], /\[harness:request-reconciliation\]/);
	assert.match(sent[2], /Ship the release/);
});

test("a cosmetic edit of an item is not a new state", async () => {
	const sent = [];
	let items = [todo(1, "in_progress", "Prove the reconciliation")];
	const controller = new RequestLifecycleController({
		readSnapshot: async () => ({
			available: true,
			items,
			ownItems: items,
			validationState: () => passed(),
			validationAvailability: "available",
		}),
		dispatch: (instruction) => {
			sent.push(instruction);
		},
	});

	await controller.settle();
	controller.acknowledgeDelivery();
	await controller.settle();

	// The agent reworded the subject while it reconciled the list: that is
	// not a new state, and the reminder is not repeated.
	items = [todo(1, "in_progress", "Prove the reconciliation of the todos")];
	controller.acknowledgeDelivery();
	await controller.settle();
	assert.equal(sent.length, 3);
	assert.doesNotMatch(sent[2], /\[harness:request-reconciliation\]/);
});

test("a blocked item does not hold the actionable items of the request", async () => {
	const sent = [];
	let items = [
		{
			...todo(1, "pending", "Reboot the receiver"),
			metadata: { blockedReason: "the owner did not authorize the reboot" },
		},
		todo(2, "pending", "Write the report"),
	];
	const controller = new RequestLifecycleController({
		readSnapshot: async () => ({
			available: true,
			items,
			ownItems: items,
			validationState: () => pending(),
			validationAvailability: "available",
		}),
		dispatch: (instruction) => {
			sent.push(instruction);
		},
	});

	const decision = await controller.settle();
	assert.equal(decision.action, "continue");
	assert.equal(sent.length, 1);
});

test("the request waits when every open item of the request is blocked", async () => {
	const sent = [];
	const items = [
		{
			...todo(1, "pending", "Reboot the receiver"),
			metadata: { blockedReason: "the owner did not authorize the reboot" },
		},
	];
	const controller = new RequestLifecycleController({
		readSnapshot: async () => ({
			available: true,
			items,
			ownItems: items,
			validationState: () => pending(),
			validationAvailability: "available",
		}),
		dispatch: (instruction) => {
			sent.push(instruction);
		},
	});

	const decision = await controller.settle();
	assert.equal(decision.action, "wait");
	assert.match(decision.reason, /waits for something outside the agent/);
	assert.equal(sent.length, 0);
});

test("the items of an earlier request are not classified as work of this request", () => {
	const view = readRequestWork({
		available: true,
		items: [todo(1, "pending", "the work of another request")],
		ownItems: [],
		validationState: () => passed(),
		validationAvailability: "available",
	});
	// The item of the other request is not work of this request: it is
	// neither open work nor a classified item.
	assert.notEqual(view.work, "unfinished");
	assert.equal(view.open.length, 0);
	assert.equal(view.deferred.length, 1);
	assert.equal(view.reconciliation?.items.length ?? 0, 0);
});

test("a list that cannot be read stays unknown and is never a completion", () => {
	const view = readRequestWork({
		available: false,
		items: null,
		reason: "the provider is not available",
	});
	assert.equal(view.work, "unknown");
	assert.equal(view.reconciliation, undefined);
});
