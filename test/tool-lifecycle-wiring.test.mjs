/**
 * The wiring of the observer of the tool lifecycle into the host.
 *
 * The tests drive a fake host: the wiring registers its handlers, the
 * fake host fires the events of the host, and the test observes what the
 * harness wrote, what it logged and what it reported.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import {
	TOOL_BUDGET_STATUS_KEY,
	registerToolLifecycle,
} from "../harness/tool-lifecycle-wiring.ts";
import { decideToolBudget } from "../harness/tool-budget.ts";

/**
 * A host that records the handlers of the wiring.
 */
function fakeHost() {
	const handlers = new Map();
	return {
		handlers,
		on(event, handler) {
			handlers.set(event, handler);
		},
		emit(event, payload, ctx = {}) {
			return handlers.get(event)?.(payload, ctx);
		},
	};
}

/**
 * The budget of a request that declares the live plan shape.
 */
function planBudget() {
	return decideToolBudget({ declaredPlanDurationMs: 600_000 });
}

/**
 * Let the asynchronous part of the wiring finish.
 */
function settle() {
	return new Promise((resolve) => setTimeout(resolve, 0));
}

test("the wiring registers itself on the events of the host", () => {
	const host = fakeHost();
	const wiring = registerToolLifecycle(host);
	assert.ok(host.handlers.has("tool_call"));
	assert.ok(host.handlers.has("tool_execution_end"));
	wiring.stop();
});

test("the budget of a call is written before the call runs", async () => {
	const host = fakeHost();
	const input = { command: "bun test test/tool-budget.test.mjs" };
	const wiring = registerToolLifecycle(host, {
		applyBudget: async (_toolName, callInput) => {
			const budget = planBudget();
			callInput.timeout = budget.hostTimeoutSeconds;
			return { applied: true, budget, reason: "the plan of the request" };
		},
	});
	host.emit("tool_call", { toolCallId: "call-1", toolName: "bash", input }, {});
	await settle();
	assert.equal(input.timeout, 901);
	assert.equal(wiring.observer.openCalls(), 1);
	wiring.stop();
});

test("the end of a call is paired with its start", async () => {
	const host = fakeHost();
	const statuses = [];
	const wiring = registerToolLifecycle(host, {
		applyBudget: async () => ({
			applied: true,
			budget: planBudget(),
			reason: "the plan of the request",
		}),
		onStatus: (line) => statuses.push(line),
	});
	host.emit("tool_call", { toolCallId: "call-2", toolName: "bash", input: {} }, {});
	await settle();
	host.emit(
		"tool_execution_end",
		{ toolCallId: "call-2", toolName: "bash", result: { exit_code: 0 }, isError: false },
		{},
	);
	assert.equal(wiring.observer.openCalls(), 0);
	const [record] = wiring.observer.history();
	assert.equal(record.outcome, "completed");
	// A call that ended without an overrun clears the status.
	assert.deepEqual(statuses, [undefined]);
	wiring.stop();
});

test("a call that the host killed reports the timeout in the status", async () => {
	const host = fakeHost();
	const statuses = [];
	const wiring = registerToolLifecycle(host, {
		applyBudget: async () => ({
			applied: true,
			budget: planBudget(),
			reason: "the plan of the request",
		}),
		onStatus: (line) => statuses.push(line),
	});
	host.emit("tool_call", { toolCallId: "call-3", toolName: "bash", input: {} }, {});
	await settle();
	host.emit(
		"tool_execution_end",
		{
			toolCallId: "call-3",
			toolName: "bash",
			isError: true,
			result: "Command timed out after 901 seconds",
		},
		{},
	);
	assert.equal(statuses.length, 1);
	assert.match(String(statuses[0]), /overrun/);
	const [record] = wiring.observer.history();
	assert.equal(record.outcome, "timed-out");
	wiring.stop();
});

test("the status line reports a call whose completion event is missing", async () => {
	const host = fakeHost();
	const statuses = [];
	const clock = { value: 1_000_000 };
	const wiring = registerToolLifecycle(host, {
		now: () => clock.value,
		applyBudget: async () => ({
			applied: true,
			budget: planBudget(),
			reason: "the plan of the request",
		}),
		onStatus: (line) => statuses.push(line),
	});
	host.emit("tool_call", { toolCallId: "call-5", toolName: "bash", input: {} }, {});
	await settle();
	// The call never sends a completion event. The clock passes the
	// deadline of the call.
	clock.value += 900_001;
	wiring.observer.tick();
	// The status line says what the harness can prove while the interface
	// still waits: the state of the call and the next step of the owner.
	assert.equal(statuses.length, 1);
	assert.match(String(statuses[0]), /state=deadline-passed/);
	assert.match(String(statuses[0]), /next=check the process/);
	// The row of the session is bounded.
	assert.ok(String(statuses[0]).length <= 120);
	wiring.stop();
});

test("the status line reports a call that reports no completion at all", async () => {
	const host = fakeHost();
	const statuses = [];
	const clock = { value: 1_000_000 };
	const wiring = registerToolLifecycle(host, {
		now: () => clock.value,
		missingCompletionGraceMs: 30_000,
		applyBudget: async () => ({
			applied: true,
			budget: planBudget(),
			reason: "the plan of the request",
		}),
		onStatus: (line) => statuses.push(line),
	});
	host.emit("tool_call", { toolCallId: "call-6", toolName: "bash", input: {} }, {});
	await settle();
	clock.value += 900_001;
	wiring.observer.tick();
	clock.value += 30_001;
	wiring.observer.tick();
	// The call has no evidence at all: the line says so and names the way
	// out.
	assert.equal(statuses.length, 2);
	assert.match(String(statuses[1]), /state=missing-completion/);
	assert.match(String(statuses[1]), /next=interrupt the turn/);
	wiring.stop();
});

test("the end of another call does not hide a call that waits with a warning", async () => {
	const host = fakeHost();
	const statuses = [];
	const clock = { value: 1_000_000 };
	const wiring = registerToolLifecycle(host, {
		now: () => clock.value,
		missingCompletionGraceMs: 30_000,
		applyBudget: async () => ({
			applied: true,
			budget: planBudget(),
			reason: "the plan of the request",
		}),
		onStatus: (line) => statuses.push(line),
	});
	// The first call never sends a completion event: the harness has no
	// evidence that it ended.
	host.emit("tool_call", { toolCallId: "call-8", toolName: "bash", input: {} }, {});
	await settle();
	clock.value += 900_001;
	wiring.observer.tick();
	clock.value += 30_001;
	wiring.observer.tick();
	assert.equal(statuses.length, 2);
	assert.match(String(statuses[1]), /state=missing-completion/);
	// Another call runs and ends normally while the first one still waits.
	host.emit("tool_call", { toolCallId: "call-9", toolName: "bash", input: {} }, {});
	await settle();
	host.emit(
		"tool_execution_end",
		{ toolCallId: "call-9", toolName: "bash", isError: false, result: "ok" },
		{},
	);
	// The warning of the waiting call survives: the row of the session
	// still names the call that waits, so the owner can act on it.
	const row = statuses.at(-1);
	assert.equal(typeof row, "string");
	assert.match(String(row), /state=missing-completion/);
	assert.match(String(row), /next=interrupt the turn/);
	// The row of the session stays bounded.
	assert.ok(String(row).length <= 120);
	// When the waiting call ends too, the row reports its overrun, because
	// the call ended after its deadline.
	host.emit(
		"tool_execution_end",
		{ toolCallId: "call-8", toolName: "bash", isError: false, result: "ok" },
		{},
	);
	assert.match(String(statuses.at(-1)), /state=deadline-passed/);
	wiring.stop();
});

test("the shutdown of the session clears the row of the status line", async () => {
	const host = fakeHost();
	const statuses = [];
	const clock = { value: 1_000_000 };
	const wiring = registerToolLifecycle(host, {
		now: () => clock.value,
		applyBudget: async () => ({
			applied: true,
			budget: planBudget(),
			reason: "the plan of the request",
		}),
		onStatus: (line) => statuses.push(line),
	});
	host.emit("tool_call", { toolCallId: "call-7", toolName: "bash", input: {} }, {});
	await settle();
	clock.value += 900_001;
	wiring.observer.tick();
	assert.equal(statuses.length, 1);
	// The session is over: a stale state of a call never survives it.
	wiring.stop();
	assert.equal(statuses.length, 2);
	assert.equal(statuses[1], undefined);
});

test("the lifecycle is logged locally", async () => {
	const host = fakeHost();
	const messages = [];
	const wiring = registerToolLifecycle(host, {
		log: (message) => messages.push(message),
		applyBudget: async () => ({
			applied: true,
			budget: planBudget(),
			reason: "the plan of the request",
		}),
	});
	host.emit("tool_call", { toolCallId: "call-4", toolName: "bash", input: {} }, {});
	await settle();
	host.emit(
		"tool_execution_end",
		{ toolCallId: "call-4", toolName: "bash", result: { exit_code: 0 }, isError: false },
		{},
	);
	assert.ok(messages.some((message) => message.includes("harness.tool-budget.start")));
	assert.ok(messages.some((message) => message.includes("harness.tool-budget.exit")));
	// The text of a command never enters the log of the lifecycle.
	assert.equal(
		messages.some((message) => message.includes("command")),
		false,
	);
	wiring.stop();
});

test("the status key of the harness is the key of the wiring", () => {
	assert.equal(TOOL_BUDGET_STATUS_KEY, "harness-tool-budget");
});
