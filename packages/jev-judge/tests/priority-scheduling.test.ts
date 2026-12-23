/**
 * The priority rule that selects the next todo.
 *
 * The habit of the Priority says that the work that matters most moves
 * first. The rule lives in one place, because two paths choose the next
 * todo: the continuation of Jev and the lifecycle of the request. When
 * both paths used their own order, the same list could produce two
 * different answers.
 *
 * The tests are pure: they drive the rule with lists of items and check
 * the item that comes first, the priority that selected it and the order
 * of the eligible set.
 */

import { describe, it, expect } from "bun:test";
import {
	buildReconciliationInstruction,
	eligibleReconciliationItems,
	reconcileTodos,
} from "../src/todo-reconciliation.js";
import {
	DEFAULT_TODO_PRIORITY,
	isInProgress,
	orderByPriority,
	selectByPriority,
	selectWithPriority,
	todoPriority,
	type PriorityTodoLike,
} from "../src/priority-scheduling.js";

/** The validation state of an item that declares no plan. */
function noPlan() {
	return {
		hasPlan: false,
		finalTierPending: false,
		finalTierFailed: false,
		planIncomplete: false,
		tierStatus: "",
	};
}

/** A todo of the test, with the metadata the rule reads. */
function todo(
	id: number,
	priority?: number,
	status = "pending",
): PriorityTodoLike {
	return {
		id,
		subject: `item ${id}`,
		status,
		...(priority === undefined ? {} : { metadata: { priority } }),
	};
}

describe("the priority of a todo", () => {
	it("reads the number of the metadata", () => {
		expect(todoPriority(todo(1, 0))).toBe(0);
		expect(todoPriority(todo(2, 3))).toBe(3);
	});

	it("uses the default when the value is missing", () => {
		expect(todoPriority(todo(1))).toBe(DEFAULT_TODO_PRIORITY);
		expect(todoPriority(undefined)).toBe(DEFAULT_TODO_PRIORITY);
		expect(todoPriority({ metadata: {} })).toBe(DEFAULT_TODO_PRIORITY);
	});

	it("uses the default when the value is not a number", () => {
		expect(todoPriority({ metadata: { priority: "high" } })).toBe(
			DEFAULT_TODO_PRIORITY,
		);
		expect(todoPriority({ metadata: { priority: Number.NaN } })).toBe(
			DEFAULT_TODO_PRIORITY,
		);
		expect(todoPriority({ metadata: { priority: Number.POSITIVE_INFINITY } })).toBe(
			DEFAULT_TODO_PRIORITY,
		);
	});

	it("uses the default when the value carries a number in a string", () => {
		expect(todoPriority({ metadata: { priority: "1" } })).toBe(
			DEFAULT_TODO_PRIORITY,
		);
	});
});

describe("the selection of the eligible set", () => {
	it("takes the highest priority: the lower number wins", () => {
		const items = [todo(1, 2), todo(2, 0), todo(3, 1)];
		expect(selectByPriority(items)?.id).toBe(2);
	});

	it("keeps the work in progress at an equal priority", () => {
		const items = [todo(1, 1), todo(2, 1, "in_progress")];
		expect(selectByPriority(items)?.id).toBe(2);
	});

	it("keeps the order of the list as the final tie-break", () => {
		const items = [todo(1, 1), todo(2, 1), todo(3, 1)];
		expect(selectByPriority(items)?.id).toBe(1);
		expect(orderByPriority(items).map((item) => item.id)).toEqual([1, 2, 3]);
	});

	it("lets a higher priority win over the work in progress", () => {
		const items = [todo(1, 1, "in_progress"), todo(2, 0)];
		expect(selectByPriority(items)?.id).toBe(2);
	});

	it("behaves like before the rule for items without a priority", () => {
		const items = [todo(1), todo(2), todo(3)];
		expect(orderByPriority(items).map((item) => item.id)).toEqual([1, 2, 3]);
	});

	it("returns nothing for an empty eligible set", () => {
		expect(selectByPriority([])).toBeUndefined();
		expect(selectWithPriority([])).toBeUndefined();
	});

	it("names the selected item with its priority", () => {
		const selection = selectWithPriority([todo(1, 2), todo(2, 0)]);
		expect(selection?.item.id).toBe(2);
		expect(selection?.priority).toBe(0);
		expect(selection?.inProgress).toBe(false);
	});
});

describe("the status of a todo", () => {
	it("knows the work that is in progress", () => {
		expect(isInProgress(todo(1, 1, "in_progress"))).toBe(true);
		expect(isInProgress(todo(2, 1, "pending"))).toBe(false);
		expect(isInProgress(undefined)).toBe(false);
	});
});

describe("the report of the reconciliation", () => {
	it("names the selected work and its priority", () => {
		const report = reconcileTodos(
			[
				{ id: 1, subject: "routine follow-up", status: "pending", metadata: { priority: 2 } },
				{ id: 2, subject: "release blocker", status: "pending", metadata: { priority: 0 } },
			],
			{ validationState: () => noPlan() },
		);
		expect(report.selected?.id).toBe(2);
		expect(report.selected?.priority).toBe(0);
		expect(report.counts.runnable).toBe(2);
		expect(report.counts.externalBlockers).toBe(0);
	});

	it("names the higher priority work that a gate holds back", () => {
		const report = reconcileTodos(
			[
				{ id: 1, subject: "routine follow-up", status: "pending", metadata: { priority: 2 } },
				{
					id: 2,
					subject: "release blocker",
					status: "pending",
					metadata: { priority: 0, blockedReason: "the approval of the owner" },
				},
			],
			{ validationState: () => noPlan() },
		);
		expect(report.selected?.id).toBe(1);
		expect(report.held?.id).toBe(2);
		expect(report.held?.priority).toBe(0);
		expect(report.held?.gate).toBe("blocked");
		expect(report.counts.runnable).toBe(1);
		expect(report.counts.externalBlockers).toBe(1);
	});

	it("names the held work of the highest priority, not the first one of the list", () => {
		const report = reconcileTodos(
			[
				{ id: 1, subject: "routine follow-up", status: "pending", metadata: { priority: 2 } },
				{
					id: 2,
					subject: "the blocked work of a lower priority",
					status: "pending",
					metadata: { priority: 1, blockedReason: "the approval of the owner" },
				},
				{
					id: 3,
					subject: "the release blocker",
					status: "pending",
					metadata: { priority: 0, blockedReason: "the approval of the owner" },
				},
			],
			{ validationState: () => noPlan() },
		);
		expect(report.selected?.id).toBe(1);
		expect(report.held?.id).toBe(3);
		expect(report.held?.priority).toBe(0);
		expect(report.held?.gate).toBe("blocked");
	});

	it("keeps a held work of the same priority hidden while work runs now", () => {
		const report = reconcileTodos(
			[
				{ id: 1, subject: "routine follow-up", status: "pending", metadata: { priority: 2 } },
				{
					id: 2,
					subject: "the gated work",
					status: "pending",
					metadata: { priority: 2, blockedReason: "the approval of the owner" },
				},
			],
			{ validationState: () => noPlan() },
		);
		expect(report.selected?.id).toBe(1);
		expect(report.held).toBeUndefined();
	});

	it("names a held work of the default priority when no work runs now", () => {
		const report = reconcileTodos(
			[
				{
					id: 1,
					subject: "the gated work",
					status: "pending",
					metadata: { blockedReason: "the approval of the owner" },
				},
			],
			{ validationState: () => noPlan() },
		);
		expect(report.selected).toBeUndefined();
		expect(report.held?.id).toBe(1);
		expect(report.held?.priority).toBe(DEFAULT_TODO_PRIORITY);
		expect(report.held?.gate).toBe("blocked");
	});

	it("keeps the order of the request across the work that runs now and the work whose check cannot be read", () => {
		const report = reconcileTodos(
			[
				{ id: 1, subject: "the uncertain work", status: "pending", metadata: { priority: 2 } },
				{ id: 2, subject: "the actionable work", status: "pending", metadata: { priority: 2 } },
				{
					id: 3,
					subject: "the blocked work",
					status: "pending",
					metadata: { priority: 2, blockedReason: "the approval of the owner" },
				},
			],
			{
				// The ledger of the first item cannot be read: the evidence
				// that decides it is missing.
				validationState: (item) => {
					if (item.id === 1) throw new Error("the ledger of the validation cannot be read");
					return noPlan();
				},
			},
		);
		// The work that runs now keeps the order of the request: the work
		// the request lists first continues first.
		expect(eligibleReconciliationItems(report).map((item) => item.id)).toEqual([
			1,
			2,
		]);
		expect(report.selected?.id).toBe(1);
		// The blocked work of the same priority is not held: it does not
		// outrank the work that runs now.
		expect(report.held).toBeUndefined();
	});

	it("names the selected work in the instruction of the reconciliation", () => {
		const report = reconcileTodos(
			[
				{ id: 1, subject: "routine follow-up", status: "pending", metadata: { priority: 2 } },
				{ id: 2, subject: "release blocker", status: "pending", metadata: { priority: 0 } },
			],
			{ validationState: () => noPlan() },
		);
		const instruction = buildReconciliationInstruction(report);
		expect(instruction).toContain("release blocker");
		expect(instruction).toContain("priority 0");
		expect(instruction).toContain("2 work item(s) can run now");
	});

	it("moves the fingerprint when the priority of an item moves", () => {
		const before = reconcileTodos(
			[{ id: 1, subject: "the work", status: "pending", metadata: { priority: 2 } }],
			{ validationState: () => noPlan() },
		);
		const after = reconcileTodos(
			[{ id: 1, subject: "the work", status: "pending", metadata: { priority: 0 } }],
			{ validationState: () => noPlan() },
		);
		expect(after.fingerprint).not.toBe(before.fingerprint);
	});
});
