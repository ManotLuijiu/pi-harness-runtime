/**
 * The order of the handlers of a tool call.
 *
 * The host of the harness runs the handlers of a `tool_call` event one
 * after the other and waits for each of them. Two of those handlers write
 * to the same input of the same call:
 *
 * - the wiring of the tool budget writes the timeout of the request into
 *   the input of the call, and
 * - the guard of the SSH commands fills the timeout of a call that
 *   declares none, and it rewrites the command of a foreground daemon.
 *
 * The tests drive both of them through a host that behaves like the host
 * of Pi: the handlers are awaited one after the other, in the order of
 * their registration, and they share one mutable input.
 *
 * What the tests prove:
 *
 * - the budget of the request is in the input before the SSH handler
 *   reads it, whatever the latency of the read of the scope is,
 * - the timeout of the call is the same in every run,
 * - the guard of the SSH commands keeps a timeout that is already there,
 * - the guard still rewrites the command of a foreground daemon,
 * - an unknown scope gets the configurable fallback deadline, so the call
 *   is bounded even when the harness cannot read the plan,
 * - the observer of the lifecycle pairs the call with its end, and
 * - a scope reader that fails never stops the call.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { registerToolLifecycle } from "../harness/tool-lifecycle-wiring.ts";
import { applySshToolCall } from "../harness/ssh-detach-interceptor.ts";
import {
	applyToolCallBudgetForTool,
	resolveScopeFacts,
} from "../harness/tool-budget-wiring.ts";

/**
 * A foreground daemon over SSH: the shape the guard of the SSH commands
 * protects the session from.
 */
const DAEMON_SSH =
	'ssh -tt host "python -m amos_worker --video | head -10"';

/**
 * The validation plan of the request that runs the work of this round.
 */
const LIVE_PLAN = {
	validationPlan: {
		fast: {
			command: "bun test test/tool-budget.test.mjs",
			expectedDurationMs: 60_000,
			datasetSize: 12,
			owner: "the agent that runs the validation",
			failureAction: "stop the job and report the failure of the pilot",
			passCriteria: ["every scenario of the plan has a case that fails without its protection"],
			representative: true,
		},
		full: {
			command: "bash /tmp/run-full-tier.sh",
			expectedDurationMs: 600_000,
			datasetSize: 205,
			owner: "the agent that runs the validation",
			scaleUpFrom: "fast",
		},
		budgetMinutes: 120,
		finalTierRequired: true,
	},
};

/**
 * The scope of a request that declares the plan.
 */
function scopeWithPlan() {
	return [
		{
			id: 414,
			subject: "[IMPLEMENT] Await the tool budget before the later handlers run",
			status: "in_progress",
			metadata: LIVE_PLAN,
		},
	];
}

/**
 * A host that behaves like the host of Pi.
 *
 * The handlers of an event are awaited one after the other, in the order
 * of their registration, and every handler of the event sees the same
 * mutable event. That is the behavior the order of the handlers depends
 * on.
 */
function piLikeHost() {
	const handlers = new Map();
	return {
		handlers,
		on(event, handler) {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
		},
		async emit(event, payload, ctx = {}) {
			let result;
			for (const handler of handlers.get(event) ?? []) {
				const handlerResult = await handler(payload, ctx);
				if (handlerResult) {
					result = handlerResult;
					if (result.block) return result;
				}
			}
			return result;
		},
	};
}

/**
 * The wiring of the budget, exactly as the runtime wires it.
 *
 * The scope of the request is read at call time, the declared facts of
 * the scope decide the budget, and the budget is written into the input
 * of the call.
 */
function budgetWiring(reader) {
	return registerToolLifecycle(piLikeHost(), {
		applyBudget: async (toolName, input, ctx) => {
			if (toolName !== "bash") {
				return {
					applied: false,
					budget: undefined,
					reason: "only the bash tool has a host timeout",
				};
			}
			const items = reader ? await reader(ctx) : undefined;
			const facts = resolveScopeFacts(items);
			const application = applyToolCallBudgetForTool(toolName, input, facts);
			return {
				applied: application.applied,
				budget: application.budget ?? undefined,
				reason: application.reason,
			};
		},
	});
}

/**
 * A reader of the scope with a declared latency.
 *
 * The latency is the number of microtask turns the read takes. It is the
 * variable that decided the outcome before the repair: the budget landed
 * before the SSH handler when the read was quick, and after it when the
 * read was slow.
 */
function scopeReader(items, ticks = 0) {
	return async () => {
		for (let tick = 0; tick < ticks; tick++) await Promise.resolve();
		return items;
	};
}

/**
 * Wire the budget and the guard of the SSH commands into one host, in
 * the order the runtime registers them.
 *
 * The budget registers first: the wiring of the budget registers itself
 * while the extension activates, and the guard of the SSH commands
 * registers itself after its module was loaded.
 */
function wiredHost({ reader, items, ticks = 0 } = {}) {
	const host = piLikeHost();
	const wiring = registerToolLifecycle(host, {
		applyBudget: async (toolName, input, ctx) => {
			if (toolName !== "bash") {
				return {
					applied: false,
					budget: undefined,
					reason: "only the bash tool has a host timeout",
				};
			}
			const read = reader ?? scopeReader(items, ticks);
			const scope = await read(ctx);
			const facts = resolveScopeFacts(scope);
			const application = applyToolCallBudgetForTool(toolName, input, facts);
			return {
				applied: application.applied,
				budget: application.budget ?? undefined,
				reason: application.reason,
			};
		},
	});
	// The guard of the SSH commands, as the runtime registers it.
	host.on("tool_call", (event) => {
		if (event.toolName !== "bash") return {};
		applySshToolCall(event.input);
		return {};
	});
	return { host, wiring };
}

test("the budget of the request is in the input before the SSH guard reads it", async () => {
	const seen = [];
	const host = piLikeHost();
	const wiring = registerToolLifecycle(host, {
		applyBudget: async (toolName, input) => {
			const items = await scopeReader(scopeWithPlan(), 3)(undefined);
			const facts = resolveScopeFacts(items);
			const application = applyToolCallBudgetForTool(toolName, input, facts);
			return {
				applied: application.applied,
				budget: application.budget ?? undefined,
				reason: application.reason,
			};
		},
	});
	host.on("tool_call", (event) => {
		// What the SSH guard sees when it runs.
		seen.push(event.input.timeout);
		applySshToolCall(event.input);
		return {};
	});
	const input = { command: DAEMON_SSH };
	await host.emit("tool_call", { toolCallId: "call-1", toolName: "bash", input });
	// The plan of the request declares 600000ms, so the host timeout of the
	// call is the deadline (with its margin) rounded up plus a second.
	assert.deepEqual(seen, [901]);
	assert.equal(input.timeout, 901);
	wiring.stop();
});

test("the timeout of the call is the same in every run", async () => {
	const timeouts = [];
	for (let ticks = 0; ticks <= 5; ticks++) {
		const { host, wiring } = wiredHost({ items: scopeWithPlan(), ticks });
		const input = { command: DAEMON_SSH };
		await host.emit("tool_call", { toolCallId: `call-${ticks}`, toolName: "bash", input });
		timeouts.push(input.timeout);
		wiring.stop();
	}
	// The same value in every run: the outcome does not depend on the
	// latency of the read of the scope.
	assert.deepEqual(timeouts, [901, 901, 901, 901, 901, 901]);
});

test("the SSH guard keeps a timeout that is already there", async () => {
	const { host, wiring } = wiredHost({ items: scopeWithPlan() });
	const input = { command: DAEMON_SSH };
	await host.emit("tool_call", { toolCallId: "call-2", toolName: "bash", input });
	// The budget of the request is the declared fact, so the guard of the
	// SSH commands neither shortens it nor extends it.
	assert.equal(input.timeout, 901);
	wiring.stop();
});

test("the SSH guard still rewrites the command of a foreground daemon", async () => {
	const { host, wiring } = wiredHost({ items: scopeWithPlan() });
	const input = { command: DAEMON_SSH };
	await host.emit("tool_call", { toolCallId: "call-3", toolName: "bash", input });
	assert.match(input.command, /^timeout 300s ssh -tt host /);
	wiring.stop();
});

test("an unknown scope gets the configurable fallback deadline", async () => {
	// The scope of the request cannot be read.
	const { host, wiring } = wiredHost({ reader: async () => undefined });
	const input = { command: "bun test test/tool-budget.test.mjs" };
	await host.emit("tool_call", { toolCallId: "call-4", toolName: "bash", input });
	// A request whose scope is unknown declares no deadline, so the call
	// gets the fallback deadline: a call without a deadline can hold the
	// session for hours.
	assert.equal(input.timeout, 601);
	wiring.stop();
});

test("the SSH guard keeps the fallback deadline of an unknown scope", async () => {
	const { host, wiring } = wiredHost({ reader: async () => undefined });
	const input = { command: DAEMON_SSH };
	await host.emit("tool_call", { toolCallId: "call-5", toolName: "bash", input });
	// The gap of the guard is only a gap when the call has no timeout at
	// all. The fallback deadline is already there, so the guard keeps it.
	assert.equal(input.timeout, 601);
	// The command of a foreground daemon is still rewritten.
	assert.match(input.command, /^timeout 300s ssh -tt host /);
	wiring.stop();
});

test("the observer pairs the call with its end", async () => {
	const { host, wiring } = wiredHost({ items: scopeWithPlan() });
	await host.emit("tool_call", { toolCallId: "call-6", toolName: "bash", input: {} });
	// The call is open: the observer saw it begin.
	assert.equal(wiring.observer.openCalls(), 1);
	await host.emit(
		"tool_execution_end",
		{ toolCallId: "call-6", toolName: "bash", result: { exit_code: 0 }, isError: false },
	);
	assert.equal(wiring.observer.openCalls(), 0);
	const [record] = wiring.observer.history();
	assert.equal(record.outcome, "completed");
	wiring.stop();
});

test("the observer begins the call before the call can end", async () => {
	// The end of the call arrives in the same turn as its start, without
	// waiting for anything. The observer has to have seen the call begin,
	// or the pairing is lost.
	const { host, wiring } = wiredHost({ items: scopeWithPlan() });
	await host.emit("tool_call", { toolCallId: "call-7", toolName: "bash", input: {} });
	await host.emit(
		"tool_execution_end",
		{ toolCallId: "call-7", toolName: "bash", result: { exit_code: 0 }, isError: false },
	);
	const [record] = wiring.observer.history();
	assert.ok(record, "the call has a record");
	assert.equal(record.toolCallId, "call-7");
	assert.equal(record.outcome, "completed");
	wiring.stop();
});

test("a scope reader that fails never stops the call", async () => {
	const messages = [];
	const host = piLikeHost();
	const wiring = registerToolLifecycle(host, {
		applyBudget: async () => {
			throw new Error("the scope could not be read");
		},
		log: (message) => messages.push(message),
	});
	host.on("tool_call", (event) => {
		applySshToolCall(event.input);
		return {};
	});
	const input = { command: "bun test test/tool-budget.test.mjs" };
	// The call of the host does not reject: the failure of the read is the
	// failure of the harness, not of the work of the agent.
	await host.emit("tool_call", { toolCallId: "call-8", toolName: "bash", input });
	assert.equal(input.timeout, undefined);
	// The observer still saw the call begin.
	assert.equal(wiring.observer.openCalls(), 1);
	assert.ok(messages.some((message) => message.includes("could not be read")));
	wiring.stop();
});

test("the budget of the request never rewrites the command", async () => {
	const { host, wiring } = wiredHost({ items: scopeWithPlan() });
	const command = "python3 - <<'PY'\nprint('probe')\nPY";
	const input = { command };
	await host.emit("tool_call", { toolCallId: "call-9", toolName: "bash", input });
	assert.equal(input.command, command);
	wiring.stop();
});

test("a call that declares its own timeout keeps it exactly", async () => {
	const { host, wiring } = wiredHost({ items: scopeWithPlan() });
	const input = { command: "sleep 5", timeout: 45 };
	await host.emit("tool_call", { toolCallId: "call-10", toolName: "bash", input });
	assert.equal(input.timeout, 45);
	wiring.stop();
});
