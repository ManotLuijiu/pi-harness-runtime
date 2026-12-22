/**
 * The intake of a plan that was handed to this session.
 *
 * A plan that is handed to the session is work, and the work is recorded in
 * the task list of the session. The suite protects the parts of that path:
 *
 * - the content of the item is computed from the plan, so the same plan
 *   always yields the same item,
 * - the item carries the name of the handoff, so a retry of the delivery
 *   does not start the work again,
 * - the write goes through the todo extension and not through a text that
 *   the agent writes by hand,
 * - the tool records only a plan that this session received.
 *
 * The tests use a mocked todo tool: no list of a real session is touched.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	PlanIntakeRegistry,
	PLAN_HANDOFF_INTAKE_TOOL,
	PLAN_HANDOFF_TODO_KIND_KEY,
	planIntakeDescription,
	planIntakeKind,
	planIntakeMetadata,
	planIntakeReleaseMetadata,
	planIntakeSubject,
	planIntakeTodoRequest,
} from "../harness/plan-handoff-intake.ts";
import {
	planHandoffIntakeTool,
	todoOfHandoff,
} from "../harness/plan-handoff-intake-tool.ts";
import {
	PlanIntakeReceiptStore,
	isReceiptName,
} from "../harness/plan-handoff-receipt.ts";
import { HANDOFF_TODO_METADATA_KEY } from "../harness/plan-handoff-todo-link.ts";
import { planDeliveryText } from "../harness/plan-handoff-receiver.ts";
import { classifyTodo } from "../packages/multi-phase-review/dist/index.js";
import {
	blockedReasonOf,
	classifyReconciliationItem,
} from "../packages/jev-judge/dist/index.js";

/**
 * A temporary directory for a fixture.
 */
function temporary() {
	return mkdtempSync(join(tmpdir(), "plan-handoff-intake-"));
}

/**
 * A message of the plan handoff.
 */
function message(overrides = {}) {
	return {
		schemaVersion: 1,
		id: "handoff-1",
		correlationId: "corr-1",
		createdAt: "2026-12-22T00:00:00.000Z",
		sender: {
			agentId: "sender-1",
			sessionId: "session-1",
			workspace: "/tmp/work",
		},
		recipient: {
			agentId: "agent-1",
			sessionId: "session-2",
			generation: 1,
			workspace: "/tmp/work",
		},
		workspace: "/tmp/work",
		plan: {
			revision: "1",
			hash: "hash-1",
			summary: "Codex finished a plan",
		},
		action: "implement",
		...overrides,
	};
}

/**
 * The state of the todo list, as the todo extension reports it.
 */
function todoState(tasks, nextId) {
	return { action: "create", params: {}, tasks, nextId };
}

/**
 * The metadata of an item, as the list of the session merges it.
 *
 * A key whose value is null is deleted: that is how a blocker of an item
 * is released.
 */
function mergeMetadata(current, update) {
	const merged = { ...(current ?? {}) };
	for (const [key, value] of Object.entries(update ?? {})) {
		if (value === null) delete merged[key];
		else merged[key] = value;
	}
	return merged;
}

/**
 * A todo tool that answers the list and remembers the creates.
 *
 * The list is the state of the session: it holds the todos that were
 * written before, so a second call sees the item of the first one.
 */
function todoTool(initial = []) {
	const state = { tasks: [...initial], nextId: initial.length + 1 };
	const calls = [];
	return {
		calls,
		state,
		executeTool: async (name, args) => {
			calls.push([name, args]);
			if (args?.action === "list") {
				return {
					isError: false,
					result: { details: todoState(state.tasks, state.nextId) },
				};
			}
			if (args?.action === "create") {
				const todo = {
					id: state.nextId,
					subject: args.subject,
					status: "pending",
					metadata: args.metadata,
				};
				state.tasks = [...state.tasks, todo];
				state.nextId += 1;
				return {
					isError: false,
					result: { details: todoState(state.tasks, state.nextId) },
				};
			}
			if (args?.action === "update") {
				const todo = state.tasks.find((row) => row.id === args.id);
				if (!todo) return { isError: true };
				todo.metadata = mergeMetadata(todo.metadata, args.metadata);
				return {
					isError: false,
					result: { details: todoState(state.tasks, state.nextId) },
				};
			}
			return { isError: true };
		},
	};
}

// ---------------------------------------------------------------------------
// The content of the item
// ---------------------------------------------------------------------------

test("the subject of an assignment follows its action", () => {
	assert.match(planIntakeSubject(message()), /^Carry out the plan:/);
	assert.match(
		planIntakeSubject(message({ action: "review" })),
		/^Review the plan:/,
	);
	assert.match(
		planIntakeSubject(message({ action: "inform" })),
		/^Read the plan:/,
	);
});

test("the subject of an assignment is stable and short", () => {
	const long = message({
		plan: {
			revision: "1",
			hash: "hash-1",
			summary: "x".repeat(400),
		},
	});
	const subject = planIntakeSubject(long);
	assert.equal(subject, planIntakeSubject(long));
	assert.ok(subject.length < 120, "the subject stays readable in a list");
});

test("the description of an assignment names the plan, the scope and the handoff", () => {
	const text = planIntakeDescription(
		message({
			plan: {
				revision: "1",
				hash: "hash-1",
				summary: "Codex finished a plan",
				reference: "/tmp/work/plan.md",
			},
			scope: { paths: ["src/app.ts"] },
		}),
	);
	assert.match(text, /\/tmp\/work\/plan\.md/);
	assert.match(text, /src\/app\.ts/);
	assert.match(text, /handoff-1/);
});

test("the metadata of an assignment names the handoff and its action", () => {
	const metadata = planIntakeMetadata(message());
	assert.equal(metadata[HANDOFF_TODO_METADATA_KEY], "handoff-1");
	assert.equal(metadata[PLAN_HANDOFF_TODO_KIND_KEY], "implement");
	assert.equal(metadata.correlationId, "corr-1");
});

test("the request of the item holds the subject, the description and the metadata", () => {
	const request = planIntakeTodoRequest(message());
	assert.equal(request.subject, planIntakeSubject(message()));
	assert.equal(request.description, planIntakeDescription(message()));
	assert.deepEqual(request.metadata, planIntakeMetadata(message()));
});

// ---------------------------------------------------------------------------
// The registry of the deliveries
// ---------------------------------------------------------------------------

test("the registry holds a plan once", () => {
	const registry = new PlanIntakeRegistry();
	registry.add(message());
	registry.add(message());
	assert.equal(registry.list().length, 1);
	assert.equal(registry.get("handoff-1")?.id, "handoff-1");
	assert.equal(registry.last()?.id, "handoff-1");
});

test("the registry does not hold a plan of another session", () => {
	const registry = new PlanIntakeRegistry();
	assert.equal(registry.get("handoff-1"), undefined);
	assert.equal(registry.last(), undefined);
});

// ---------------------------------------------------------------------------
// The tool of the intake
// ---------------------------------------------------------------------------

test("the tool of the intake has a name of its own", () => {
	assert.equal(PLAN_HANDOFF_INTAKE_TOOL, "plan_handoff_intake");
});

test("the delivery text points at the tool of the intake", () => {
	const text = planDeliveryText(message());
	assert.match(text, /plan_handoff_intake/);
	assert.match(text, /handoff-1/);
	// The text does not ask the agent to write the metadata by hand.
	assert.doesNotMatch(text, /metadata key/);
});

test("the tool records the work of the plan through the todo extension", async () => {
	const registry = new PlanIntakeRegistry();
	registry.add(message());
	const calls = [];
	const tool = planHandoffIntakeTool({ context: () => registry });
	const result = await tool.execute(
		"call-1",
		{},
		undefined,
		undefined,
		{
			executeTool: async (name, args) => {
				calls.push([name, args]);
				return {
					isError: false,
					result: {
						details: todoState(
							[
								{
									id: 4,
									subject: args.subject,
									status: "pending",
									metadata: args.metadata,
								},
							],
							5,
						),
					},
				};
			},
		},
	);
	// The list is read before the write, so the work is not written twice.
	assert.equal(calls[0][1].action, "list");
	const creates = calls.filter(([, args]) => args.action === "create");
	assert.equal(creates.length, 1);
	assert.equal(calls[0][0], "todo");
	assert.equal(creates[0][0], "todo");
	assert.equal(creates[0][1].subject, planIntakeSubject(message()));
	assert.equal(
		creates[0][1].metadata[HANDOFF_TODO_METADATA_KEY],
		"handoff-1",
	);
	assert.equal(result.details.recorded, true);
	assert.deepEqual(result.details.todoIds, [4]);
});

test("the tool records the plan that was named", async () => {
	const registry = new PlanIntakeRegistry();
	registry.add(message());
	registry.add(message({ id: "handoff-2", correlationId: "corr-2" }));
	const calls = [];
	const tool = planHandoffIntakeTool({ context: () => registry });
	await tool.execute(
		"call-1",
		{ handoffId: "handoff-1" },
		undefined,
		undefined,
		{
			executeTool: async (name, args) => {
				calls.push([name, args]);
				return {
					isError: false,
					result: {
						details: todoState(
							[
								{
									id: 1,
									subject: args.subject,
									status: "pending",
									metadata: args.metadata,
								},
							],
							2,
						),
					},
				};
			},
		},
	);
	const creates = calls.filter(([, args]) => args.action === "create");
	assert.equal(creates.length, 1);
	assert.equal(
		creates[0][1].metadata[HANDOFF_TODO_METADATA_KEY],
		"handoff-1",
	);
});

test("the tool refuses a plan that this session never received", async () => {
	const registry = new PlanIntakeRegistry();
	registry.add(message());
	const calls = [];
	const tool = planHandoffIntakeTool({ context: () => registry });
	const result = await tool.execute(
		"call-1",
		{ handoffId: "handoff-9" },
		undefined,
		undefined,
		{
			executeTool: async (name, args) => {
				calls.push([name, args]);
				return { isError: false, result: { details: todoState([], 1) } };
			},
		},
	);
	assert.equal(calls.length, 0);
	assert.equal(result.details.recorded, false);
	assert.match(result.details.reason, /was not handed to this session/);
});

test("the tool refuses to record when no plan was handed over", async () => {
	const tool = planHandoffIntakeTool({ context: () => null });
	const result = await tool.execute(
		"call-1",
		{},
		undefined,
		undefined,
		{
			executeTool: async () => {
				throw new Error("the todo tool must not be called");
			},
		},
	);
	assert.equal(result.details.recorded, false);
});

test("the tool does not claim a write it cannot prove", async () => {
	const registry = new PlanIntakeRegistry();
	registry.add(message());
	const tool = planHandoffIntakeTool({ context: () => registry });
	const result = await tool.execute(
		"call-1",
		{},
		undefined,
		undefined,
		{
			executeTool: async () => ({
				isError: false,
				// The list reports another item, so the write of this call
				// cannot be proved.
				result: { details: todoState([], 9) },
			}),
		},
	);
	assert.equal(result.details.recorded, false);
	assert.match(result.details.reason, /did not report the item/);
});

test("the tool reports the refusal of the list", async () => {
	const registry = new PlanIntakeRegistry();
	registry.add(message());
	const tool = planHandoffIntakeTool({ context: () => registry });
	const result = await tool.execute(
		"call-1",
		{},
		undefined,
		undefined,
		{
			executeTool: async () => ({
				isError: false,
				result: { details: { error: "the list is full" } },
			}),
		},
	);
	assert.equal(result.details.recorded, false);
	assert.match(result.details.reason, /the list is full/);
});

// ---------------------------------------------------------------------------
// The write is idempotent
// ---------------------------------------------------------------------------

test("the tool finds the todo of a handoff in the list", () => {
	const found = todoOfHandoff(
		todoState(
			[
				{ id: 1, subject: "other work", status: "pending", metadata: {} },
				{
					id: 2,
					subject: "Carry out the plan: Codex finished a plan",
					status: "pending",
					metadata: { handoffId: "handoff-1" },
				},
			],
			3,
		),
		"handoff-1",
	);
	assert.equal(found?.id, 2);
	assert.equal(
		todoOfHandoff(todoState([], 1), "handoff-1"),
		null,
	);
});

test("the tool does not write the work of a handoff twice", async () => {
	const registry = new PlanIntakeRegistry();
	registry.add(message());
	const list = todoTool();
	const tool = planHandoffIntakeTool({ context: () => registry });

	const first = await tool.execute(
		"call-1",
		{},
		undefined,
		undefined,
		{ executeTool: list.executeTool },
	);
	assert.equal(first.details.recorded, true);
	assert.deepEqual(first.details.todoIds, [1]);

	// The second call sees the item of the first one in the list.
	const second = await tool.execute(
		"call-2",
		{},
		undefined,
		undefined,
		{ executeTool: list.executeTool },
	);
	assert.equal(second.details.recorded, true);
	assert.deepEqual(second.details.todoIds, [1]);
	assert.equal(second.details.reused, true);
	// Exactly one create happened.
	const creates = list.calls.filter(([, args]) => args?.action === "create");
	assert.equal(creates.length, 1);
	assert.equal(list.state.tasks.length, 1);
});

test("the tool does not write when the list cannot be read", async () => {
	const registry = new PlanIntakeRegistry();
	registry.add(message());
	const calls = [];
	const tool = planHandoffIntakeTool({ context: () => registry });
	const result = await tool.execute(
		"call-1",
		{},
		undefined,
		undefined,
		{
			executeTool: async (name, args) => {
				calls.push([name, args]);
				return { isError: true };
			},
		},
	);
	assert.equal(result.details.recorded, false);
	assert.equal(
		calls.filter(([, args]) => args?.action === "create").length,
		0,
	);
});

// ---------------------------------------------------------------------------
// The receipt of a write
// ---------------------------------------------------------------------------

test("the name of a receipt is a name and not a path", () => {
	assert.equal(isReceiptName("handoff-1"), true);
	assert.equal(isReceiptName("../escape"), false);
	assert.equal(isReceiptName("a/b"), false);
	assert.equal(isReceiptName(""), false);
});

test("the receipt of a write is durable and is read back", () => {
	const directory = join(temporary(), "receipts");
	const store = new PlanIntakeReceiptStore(directory);
	assert.equal(
		store.write({
			handoffId: "handoff-1",
			todoId: 7,
			subject: "Carry out the plan",
			writtenAt: "2026-12-22T00:00:00.000Z",
		}),
		true,
	);
	const receipt = store.read("handoff-1");
	assert.equal(receipt?.todoId, 7);
	assert.equal(receipt?.subject, "Carry out the plan");
	assert.equal(store.list().length, 1);
	// A receipt of another handoff is not read.
	assert.equal(store.read("handoff-2"), undefined);
});

test("the delivery text asks for the intake only for work", () => {
	const inform = planDeliveryText(message({ action: "inform" }));
	assert.doesNotMatch(inform, /plan_handoff_intake/);
	assert.match(inform, /for your information/);
	assert.match(inform, /no task is recorded/);
	// The work of the session still asks for the intake.
	for (const action of ["review", "implement"]) {
		const work = planDeliveryText(message({ action }));
		assert.match(work, /plan_handoff_intake/);
	}
});

test("an informational plan is no work of the session", async () => {
	const registry = new PlanIntakeRegistry();
	registry.add(message({ action: "inform" }));
	const list = todoTool();
	const store = new PlanIntakeReceiptStore(join(temporary(), "receipts"));
	const tool = planHandoffIntakeTool({
		context: () => registry,
		receipts: store,
	});
	const result = await tool.execute(
		"call-1",
		{},
		undefined,
		undefined,
		{ executeTool: list.executeTool },
	);
	assert.equal(result.details.recorded, false);
	assert.match(result.details.reason, /for information/);
	// No item of the list and no receipt: the information is not work.
	assert.equal(
		list.calls.filter(([, args]) => args?.action === "create").length,
		0,
	);
	assert.equal(store.read("handoff-1"), undefined);
});

test("an informational plan that is named is still no work", async () => {
	const registry = new PlanIntakeRegistry();
	registry.add(message({ action: "inform" }));
	const list = todoTool();
	const store = new PlanIntakeReceiptStore(join(temporary(), "receipts"));
	const tool = planHandoffIntakeTool({
		context: () => registry,
		receipts: store,
	});
	const result = await tool.execute(
		"call-1",
		{ handoffId: "handoff-1" },
		undefined,
		undefined,
		{ executeTool: list.executeTool },
	);
	assert.equal(result.details.recorded, false);
	assert.equal(
		list.calls.filter(([, args]) => args?.action === "create").length,
		0,
	);
	assert.equal(store.read("handoff-1"), undefined);
});

test("an informational delivery does not hide the work of the session", async () => {
	const registry = new PlanIntakeRegistry();
	registry.add(message({ id: "handoff-1", correlationId: "corr-1" }));
	registry.add(
		message({ id: "handoff-2", correlationId: "corr-2", action: "inform" }),
	);
	const list = todoTool();
	const tool = planHandoffIntakeTool({ context: () => registry });
	// The last delivery is for information, so the tool does not record
	// it and does not record the work either: it asks which one it means.
	const asked = await tool.execute(
		"call-1",
		{},
		undefined,
		undefined,
		{ executeTool: list.executeTool },
	);
	assert.equal(asked.details.recorded, false);
	assert.match(asked.details.reason, /handoff-1/);
	assert.equal(
		list.calls.filter(([, args]) => args?.action === "create").length,
		0,
	);
	// The work of the session is recorded when it is named.
	const recorded = await tool.execute(
		"call-2",
		{ handoffId: "handoff-1" },
		undefined,
		undefined,
		{ executeTool: list.executeTool },
	);
	assert.equal(recorded.details.recorded, true);
	assert.deepEqual(recorded.details.todoIds, [1]);
});

test("the tool writes a receipt after the list proved the write", async () => {
	const registry = new PlanIntakeRegistry();
	registry.add(message());
	const list = todoTool();
	const store = new PlanIntakeReceiptStore(join(temporary(), "receipts"));
	const tool = planHandoffIntakeTool({
		context: () => registry,
		receipts: store,
		now: () => Date.parse("2026-12-22T00:00:00.000Z"),
	});
	await tool.execute(
		"call-1",
		{},
		undefined,
		undefined,
		{ executeTool: list.executeTool },
	);
	const receipt = store.read("handoff-1");
	assert.equal(receipt?.todoId, 1);
	assert.equal(receipt?.writtenAt, "2026-12-22T00:00:00.000Z");
});

test("a receipt of a crash prevents a second write", async () => {
	const registry = new PlanIntakeRegistry();
	registry.add(message());
	// The list of the new session does not hold the todo of the old one.
	const list = todoTool();
	const store = new PlanIntakeReceiptStore(join(temporary(), "receipts"));
	store.write({
		handoffId: "handoff-1",
		todoId: 4,
		subject: "Carry out the plan: Codex finished a plan",
		writtenAt: "2026-12-22T00:00:00.000Z",
	});
	const tool = planHandoffIntakeTool({
		context: () => registry,
		receipts: store,
	});
	const result = await tool.execute(
		"call-1",
		{},
		undefined,
		undefined,
		{ executeTool: list.executeTool },
	);
	assert.equal(result.details.recorded, true);
	assert.deepEqual(result.details.todoIds, [4]);
	assert.equal(result.details.recovered, true);
	assert.equal(
		list.calls.filter(([, args]) => args?.action === "create").length,
		0,
	);
});

// ---------------------------------------------------------------------------
// The phase of an assignment
// ---------------------------------------------------------------------------

test("the kind of an assignment is the phase of its work", () => {
	assert.equal(planIntakeKind(message()), "implement");
	assert.equal(planIntakeKind(message({ action: "review" })), "review");
	assert.equal(planIntakeKind(message({ action: "inform" })), "other");
});

test("the item of an assignment carries the phase of its work", () => {
	assert.equal(planIntakeMetadata(message()).kind, "implement");
	assert.equal(planIntakeMetadata(message({ action: "review" })).kind, "review");
	// The phase model of the session reads the kind of the item, so the
	// item of an assignment lands in the phase of its work.
	assert.equal(
		classifyTodo({ metadata: planIntakeMetadata(message()) }),
		"implement",
	);
	assert.equal(
		classifyTodo({ metadata: planIntakeMetadata(message({ action: "review" })) }),
		"review",
	);
});

test("the release of a gate deletes the blocker of the item", () => {
	assert.deepEqual(planIntakeReleaseMetadata(), {
		blockedReason: null,
		whoCanClear: null,
		nextAction: null,
	});
});

// ---------------------------------------------------------------------------
// The gate of a queued assignment
// ---------------------------------------------------------------------------

/**
 * A gate that holds the work of an assignment back.
 */
function waitingGate() {
	return {
		reason: "the handover of the plan is not settled yet",
		whoCanClear: "the session that delivers the plan",
		nextAction: "wait until the plan is claimed and delivered",
	};
}

test("a queued assignment is written with the blocker of its gate", async () => {
	const registry = new PlanIntakeRegistry();
	registry.add(message());
	const list = todoTool();
	const tool = planHandoffIntakeTool({
		context: () => registry,
		gate: () => waitingGate(),
	});
	const result = await tool.execute(
		"call-1",
		{},
		undefined,
		undefined,
		{ executeTool: list.executeTool },
	);
	assert.equal(result.details.recorded, true);
	assert.equal(result.details.gated, true);
	const todo = list.state.tasks[0];
	assert.equal(
		todo.metadata.blockedReason,
		"the handover of the plan is not settled yet",
	);
	assert.equal(
		todo.metadata.whoCanClear,
		"the session that delivers the plan",
	);
	assert.equal(
		todo.metadata.nextAction,
		"wait until the plan is claimed and delivered",
	);
	// The item is not in the actionable set of the list: a queued
	// assignment never looks like work that may start.
	assert.equal(
		blockedReasonOf(todo),
		"the handover of the plan is not settled yet",
	);
	assert.equal(
		classifyReconciliationItem(todo).classification,
		"blocked",
	);
});

test("an assignment whose handover settled is runnable", async () => {
	const registry = new PlanIntakeRegistry();
	registry.add(message());
	const list = todoTool();
	const tool = planHandoffIntakeTool({
		context: () => registry,
		gate: () => null,
	});
	const result = await tool.execute(
		"call-1",
		{},
		undefined,
		undefined,
		{ executeTool: list.executeTool },
	);
	assert.equal(result.details.recorded, true);
	assert.equal(result.details.gated, undefined);
	assert.equal(list.state.tasks[0].metadata.blockedReason, undefined);
	// The item waits for no one: the blocker of the gate is gone, so the
	// item is no longer held back.
	assert.equal(blockedReasonOf(list.state.tasks[0]), undefined);
	assert.notEqual(
		classifyReconciliationItem(list.state.tasks[0]).classification,
		"blocked",
	);
});

test("a gate that cannot be read holds the work back", async () => {
	const registry = new PlanIntakeRegistry();
	registry.add(message());
	const list = todoTool();
	const tool = planHandoffIntakeTool({
		context: () => registry,
		gate: () => {
			throw new Error("the mailbox cannot be read");
		},
	});
	const result = await tool.execute(
		"call-1",
		{},
		undefined,
		undefined,
		{ executeTool: list.executeTool },
	);
	assert.equal(result.details.gated, true);
	assert.match(
		list.state.tasks[0].metadata.blockedReason,
		/could not be read/,
	);
});

test("a gate that cleared releases the same item of the list", async () => {
	const registry = new PlanIntakeRegistry();
	registry.add(message());
	const list = todoTool();
	let gate = waitingGate();
	const tool = planHandoffIntakeTool({
		context: () => registry,
		gate: () => gate,
	});
	const first = await tool.execute(
		"call-1",
		{},
		undefined,
		undefined,
		{ executeTool: list.executeTool },
	);
	assert.equal(first.details.gated, true);
	assert.equal(list.state.tasks.length, 1);

	// The handover settled: the gate is gone.
	gate = null;
	const second = await tool.execute(
		"call-2",
		{},
		undefined,
		undefined,
		{ executeTool: list.executeTool },
	);
	assert.equal(second.details.recorded, true);
	assert.equal(second.details.released, true);
	// The blocker of the same item is deleted, and no second item is
	// written for the same handoff.
	assert.equal(list.state.tasks.length, 1);
	assert.equal(list.state.tasks[0].metadata.blockedReason, undefined);
	assert.equal(
		list.calls.filter(([, args]) => args.action === "create").length,
		1,
	);
	const updates = list.calls.filter(([, args]) => args.action === "update");
	assert.equal(updates.length, 1);
	assert.equal(updates[0][1].id, list.state.tasks[0].id);
	assert.equal(updates[0][1].metadata.blockedReason, null);
});

test("a gate that still waits keeps the blocker of the item", async () => {
	const registry = new PlanIntakeRegistry();
	registry.add(message());
	const list = todoTool();
	const tool = planHandoffIntakeTool({
		context: () => registry,
		gate: () => waitingGate(),
	});
	await tool.execute("call-1", {}, undefined, undefined, {
		executeTool: list.executeTool,
	});
	const second = await tool.execute(
		"call-2",
		{},
		undefined,
		undefined,
		{ executeTool: list.executeTool },
	);
	assert.equal(second.details.gated, true);
	assert.equal(second.details.released, undefined);
	// No update: the work still waits, so the blocker stays.
	assert.equal(
		list.calls.filter(([, args]) => args.action === "update").length,
		0,
	);
	assert.equal(
		list.state.tasks[0].metadata.blockedReason,
		"the handover of the plan is not settled yet",
	);
});
