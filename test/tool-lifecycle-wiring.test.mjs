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
