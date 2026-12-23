/**
 * The classifier of the open Todos of a request.
 *
 * The package holds the only classifier: the session of the harness and
 * the checkpoint of the package read the same decisions, so they never
 * disagree about what an item needs.
 *
 * The tests drive the classifier with plain lists and a fake ledger: no
 * network, no provider, no todo tool call.
 */

import { describe, it, expect } from "bun:test";
import {
	buildReconciliationInstruction,
	classifyReconciliationItem,
	eligibleReconciliationItems,
	reconcileTodos,
	reconciliationFingerprint,
	reconciliationKeyOf,
	reconciliationLabel,
	reconciliationStatusText,
	type ReconciliationTodo,
	type ReconciliationValidation,
} from "../src/todo-reconciliation.js";

/** The facts of a ledger that ran the tier and passed it. */
function passed(): ReconciliationValidation {
	return { hasPlan: true, tierStatus: "passed", finalTierPending: false };
}

/** The facts of a ledger that never ran the tier. */
function pending(): ReconciliationValidation {
	return { hasPlan: true, tierStatus: "not-run", finalTierPending: true };
}

/** The facts of a ledger that ran the tier and it failed. */
function failed(): ReconciliationValidation {
	return { hasPlan: true, tierStatus: "failed", finalTierFailed: true };
}

describe("the classification of an item", () => {
	it("names the acceptance of an item that declares a completion condition", () => {
		const item = classifyReconciliationItem(
			{
				id: 3,
				subject: "Prove the reconciliation",
				status: "in_progress",
				metadata: {
					completionCondition:
						"the focused tier passes and the row names the blocker",
				},
			},
			{ validationState: () => pending() },
		);
		expect(item.classification).toBe("actionable");
		expect(item.completionCondition).toBe(
			"the focused tier passes and the row names the blocker",
		);
		expect(item.reason).toContain(
			"the focused tier passes and the row names the blocker",
		);
	});

	it("keeps the behaviour of an item without a condition and without a blocker", () => {
		const item = classifyReconciliationItem(
			{ id: 4, subject: "Write the report", status: "pending" },
			{ validationState: () => pending() },
		);
		expect(item.classification).toBe("actionable");
		expect(item.completionCondition).toBeUndefined();
		expect(item.blocker).toBeUndefined();
	});

	it("names the blocker, the owner and the next action in the instruction", () => {
		const report = reconcileTodos(
			[
				{
					id: 5,
					subject: "Reboot the receiver",
					status: "pending",
					metadata: {
						blockedReason: {
							reason: "the owner did not authorize the reboot",
							whoCanClear: "the owner",
							nextAction: "run the reboot and record the boot id",
						},
					},
				},
			],
			{ validationState: () => pending() },
		);
		const instruction = buildReconciliationInstruction(report);
		expect(instruction).toContain("the owner did not authorize the reboot");
		expect(instruction).toContain("run the reboot and record the boot id");
	});

	it("names the acceptance of an item in the instruction", () => {
		const report = reconcileTodos(
			[
				{
					id: 6,
					subject: "Prove the reconciliation",
					status: "in_progress",
					metadata: { completionCondition: "the focused tier passes" },
				},
			],
			{ validationState: () => pending() },
		);
		expect(buildReconciliationInstruction(report)).toContain(
			"the focused tier passes",
		);
	});

	it("is ready only when the tier that counts passed", () => {
		const item = classifyReconciliationItem(
			{ id: 1, subject: "Prove the reconciliation", status: "in_progress" },
			{ validationState: () => passed() },
		);
		expect(item.classification).toBe("ready");
		expect(item.key).toBe("id:1");
		expect(item.source.subject).toBe("Prove the reconciliation");
	});

	it("is not ready when the plan has no passed tier", () => {
		const planned = classifyReconciliationItem(
			{ id: 1, subject: "Prove the reconciliation", status: "in_progress" },
			{ validationState: () => pending() },
		);
		expect(planned.classification).not.toBe("ready");
		expect(planned.classification).toBe("actionable");

		const unplanned = classifyReconciliationItem(
			{ id: 2, subject: "Write the report", status: "pending" },
			{ validationState: () => ({ hasPlan: false }) },
		);
		expect(unplanned.classification).not.toBe("ready");
		expect(unplanned.classification).toBe("actionable");
	});

	it("is uncertain when the validation failed", () => {
		const item = classifyReconciliationItem(
			{ id: 1, subject: "Prove the reconciliation", status: "in_progress" },
			{ validationState: () => failed() },
		);
		expect(item.classification).toBe("uncertain");
	});

	it("is uncertain when the validation cannot be read", () => {
		const unknown = classifyReconciliationItem(
			{ id: 1, subject: "Prove the reconciliation", status: "in_progress" },
			{ validationState: () => undefined },
		);
		expect(unknown.classification).toBe("uncertain");

		const unreadable = classifyReconciliationItem(
			{ id: 2, subject: "Prove the reconciliation", status: "in_progress" },
			{ validationState: () => undefined, validationAvailable: false },
		);
		expect(unreadable.classification).toBe("uncertain");
	});

	it("is blocked by a blocker of the metadata", () => {
		const plain = classifyReconciliationItem({
			id: 1,
			subject: "Reboot the receiver",
			status: "pending",
			metadata: { blockedReason: "the owner did not authorize the reboot" },
		});
		expect(plain.classification).toBe("blocked");
		expect(plain.blocker?.reason).toBe("the owner did not authorize the reboot");

		const structured = classifyReconciliationItem({
			id: 2,
			subject: "Reboot the receiver",
			status: "pending",
			metadata: {
				blockedReason: {
					reason: "the owner did not authorize the reboot",
					whoCanClear: "the owner",
					nextAction: "run the reboot and record the boot id",
				},
			},
		});
		expect(structured.classification).toBe("blocked");
		expect(structured.blocker?.whoCanClear).toBe("the owner");
		expect(structured.nextAction).toBe("run the reboot and record the boot id");
	});

	it("is blocked by a dependency that is not done", () => {
		const item = classifyReconciliationItem(
			{ id: 2, subject: "Ship the release", status: "pending", blockedBy: [1] },
			{ completedItems: [] },
		);
		expect(item.classification).toBe("blocked");
		expect(item.pendingDependencies).toEqual([1]);
	});

	it("does not wait for a dependency that is done", () => {
		const item = classifyReconciliationItem(
			{ id: 2, subject: "Ship the release", status: "pending", blockedBy: [1] },
			{
				completedItems: [{ id: 1, subject: "Write the report", status: "completed" }],
				validationState: () => passed(),
			},
		);
		expect(item.classification).toBe("ready");
	});

	it("keeps the identity of an item that has no number", () => {
		const item = classifyReconciliationItem(
			{ subject: "Ship the release", status: "pending" },
			{ validationState: () => ({ hasPlan: false }) },
		);
		expect(item.key).toBe("subject:Ship the release");
		expect(reconciliationKeyOf({ subject: " Ship the release " })).toBe(
			"subject:Ship the release",
		);
	});
});

describe("the report of the open items", () => {
	const items: ReconciliationTodo[] = [
		{ id: 1, subject: "Prove the reconciliation", status: "in_progress" },
		{
			id: 2,
			subject: "Reboot the receiver",
			status: "pending",
			metadata: { blockedReason: "the owner did not authorize the reboot" },
		},
		{ id: 3, subject: "Write the report", status: "pending" },
	];

	it("groups the items into the four classes", () => {
		const report = reconcileTodos(items, {
			validationState: (item) => (item.id === 1 ? passed() : pending()),
		});
		expect(report.counts).toEqual({
			open: 3,
			ready: 1,
			actionable: 1,
			blocked: 1,
			uncertain: 0,
			// The work that can run now: the actionable item and the item
			// that is proven and ready for closure.
			runnable: 2,
			// The item that waits for an owner or for the outside.
			externalBlockers: 1,
		});
		expect(report.leading?.blocker?.reason).toBe(
			"the owner did not authorize the reboot",
		);
	});

	it("names the leading blocker in the row of the status", () => {
		const report = reconcileTodos(items, {
			validationState: () => pending(),
			completedItems: [],
		});
		expect(reconciliationLabel(report)).toBe("Waiting for external evidence");
		expect(reconciliationStatusText(report)).toBe(
			"[TASK] Waiting for external evidence · 1 blocked · 2 actionable · next #1 (priority 2)",
		);
	});

	it("names the owner when the blocker waits for the owner", () => {
		const report = reconcileTodos(
			[
				{
					id: 1,
					subject: "Reboot the receiver",
					status: "pending",
					metadata: {
						blockedReason: {
							reason: "the reboot needs the owner",
							whoCanClear: "the owner of the host",
						},
					},
				},
			],
			{ validationState: () => pending() },
		);
		expect(reconciliationLabel(report)).toBe("Waiting for owner approval");
	});

	it("counts an uncertain item as work that runs now and not as a blocker", () => {
		const report = reconcileTodos(
			[
				{
					id: 1,
					subject: "Prove the reconciliation",
					status: "in_progress",
				},
				{ id: 2, subject: "Read the ledger of the item", status: "pending" },
				{
					id: 3,
					subject: "Reboot the receiver",
					status: "pending",
					metadata: { blockedReason: "the owner did not authorize the reboot" },
				},
			],
			{
				// The ledger of the second item cannot be read: the evidence
				// that decides it is missing.
				validationState: (item) => (item.id === 2 ? undefined : pending()),
			},
		);
		// The item whose evidence cannot be read is work that runs now: it
		// waits for its own check, not for a person or for the outside.
		expect(report.uncertain.map((entry) => entry.id)).toEqual([2]);
		expect(report.counts.runnable).toBe(2);
		expect(report.counts.externalBlockers).toBe(1);
		// Every item of the request is in exactly one bucket.
		expect(report.counts.runnable + report.counts.externalBlockers).toBe(
			report.counts.open,
		);
		// The eligible set holds the work that may run now, and the report
		// names the first item of it.
		expect(eligibleReconciliationItems(report).map((item) => item.id)).toEqual([
			1,
			2,
		]);
		expect(report.selected?.id).toBe(1);
	});

	it("asks the agent to verify the evidence before it closes an item", () => {
		const report = reconcileTodos(items, {
			validationState: () => pending(),
		});
		const instruction = buildReconciliationInstruction(report);
		expect(instruction).toContain(
			"[harness:request-reconciliation] The task list of this request holds open items that need a decision.",
		);
		expect(instruction).toContain("- 1 (actionable)");
		expect(instruction).toContain("- 2 (blocked)");
		expect(instruction).toContain("it waits for the owner did not authorize the reboot");
		expect(instruction).toContain(
			"Verify the evidence of every item before you close it",
		);
	});
});

describe("the fingerprint of the state", () => {
	const facts = (tierStatus: string): ReconciliationValidation => ({
		hasPlan: true,
		tierStatus,
		finalTierPending: tierStatus !== "passed",
	});

	it("is the same for the very same state", () => {
		const first = reconcileTodos(
			[{ id: 1, subject: "Prove the reconciliation", status: "in_progress" }],
			{ validationState: () => facts("passed") },
		);
		const second = reconcileTodos(
			[{ id: 1, subject: "Prove the reconciliation", status: "in_progress" }],
			{ validationState: () => facts("passed") },
		);
		expect(first.fingerprint).toBe(second.fingerprint);
	});

	it("ignores the wording of an item", () => {
		const first = reconcileTodos(
			[{ id: 1, subject: "Prove the reconciliation", status: "in_progress" }],
			{ validationState: () => facts("passed") },
		);
		const second = reconcileTodos(
			[
				{
					id: 1,
					subject: "Prove the reconciliation of the todos of a request",
					status: "in_progress",
				},
			],
			{ validationState: () => facts("passed") },
		);
		expect(first.fingerprint).toBe(second.fingerprint);
	});

	it("changes when the result of the validation changes", () => {
		const before = reconcileTodos(
			[{ id: 1, subject: "Prove the reconciliation", status: "in_progress" }],
			{ validationState: () => facts("not-run") },
		);
		const after = reconcileTodos(
			[{ id: 1, subject: "Prove the reconciliation", status: "in_progress" }],
			{ validationState: () => facts("passed") },
		);
		expect(before.fingerprint).not.toBe(after.fingerprint);
	});

	it("changes when the blocker changes", () => {
		const before = reconcileTodos([
			{
				id: 1,
				subject: "Reboot the receiver",
				status: "pending",
				metadata: { blockedReason: "the owner did not authorize the reboot" },
			},
		]);
		const after = reconcileTodos([
			{
				id: 1,
				subject: "Reboot the receiver",
				status: "pending",
				metadata: { blockedReason: "the host is not reachable" },
			},
		]);
		expect(before.fingerprint).not.toBe(after.fingerprint);
	});

	it("reads the same state from the items the report holds", () => {
		const report = reconcileTodos(
			[{ id: 1, subject: "a", status: "pending" }],
			{ validationState: () => pending() },
		);
		expect(report.fingerprint).toBe(reconciliationFingerprint(report.items));
	});
});
