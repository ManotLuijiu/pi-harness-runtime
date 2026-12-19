import { test } from "node:test";
import assert from "node:assert/strict";
import { TODO_REMINDER_COOLDOWN_MS } from "../harness/todo-reminder.ts";
import { TASK_MEMORY_REMINDER, TaskMemoryReminder, registerTaskMemoryReminders } from "../harness/task-memory-reminder.ts";

test("a new request is reminded before exploration, and repeated context calls stay quiet", () => {
	const reminder = new TaskMemoryReminder();
	assert.equal(reminder.next("s:1"), "request-start");
	for (let i = 0; i < 30; i++) assert.equal(reminder.next("s:1"), undefined);
	assert.equal(reminder.next("s:2"), "request-start");
	assert.match(TASK_MEMORY_REMINDER, /exploration_checkpoint/);
});

test("eight completed turns trigger one periodic reminder", () => {
	const reminder = new TaskMemoryReminder();
	reminder.next("s:1");
	for (let i = 0; i < 7; i++) { reminder.turnEnded(); assert.equal(reminder.next("s:1"), undefined); }
	reminder.turnEnded();
	assert.equal(reminder.next("s:1"), "periodic");
	assert.equal(reminder.next("s:1"), undefined);
});

test("tool-heavy exploration triggers a checkpoint reminder without waiting eight turns", () => {
	const reminder = new TaskMemoryReminder();
	reminder.next("s:1");
	for (let i = 0; i < 11; i++) reminder.toolEnded();
	assert.equal(reminder.next("s:1"), undefined);
	reminder.toolEnded();
	assert.equal(reminder.next("s:1"), "periodic");
	assert.equal(reminder.next("s:1"), undefined);
});

test("context pressure triggers at 75 and 90 percent, once per tier", () => {
	const reminder = new TaskMemoryReminder();
	reminder.next("s:1", { tokens: 1000, contextWindow: 10000 });
	assert.equal(reminder.next("s:1", { tokens: 7499, contextWindow: 10000 }), undefined);
	assert.equal(reminder.next("s:1", { tokens: 7500, contextWindow: 10000 }), "context-pressure");
	assert.equal(reminder.next("s:1", { tokens: 8999, contextWindow: 10000 }), undefined);
	assert.equal(reminder.next("s:1", { tokens: 9000, contextWindow: 10000 }), "context-pressure");
	for (const tokens of [4000, 7600, 9500]) assert.equal(reminder.next("s:1", { tokens, contextWindow: 10000 }), undefined);
});

test("unknown or invalid context usage is not treated as full", () => {
	const reminder = new TaskMemoryReminder();
	reminder.next("s:1");
	for (const usage of [undefined, { tokens: null, contextWindow: 100 }, { tokens: NaN, contextWindow: 100 }, { tokens: 10, contextWindow: 0 }]) {
		assert.equal(reminder.next("s:1", usage), undefined);
	}
});

test("compaction restores once and resets the pressure threshold", () => {
	const reminder = new TaskMemoryReminder();
	reminder.next("s:1", { tokens: 90, contextWindow: 100 });
	reminder.recover();
	assert.equal(reminder.next("s:1"), "recovery");
	assert.equal(reminder.next("s:1"), undefined);
	assert.equal(reminder.next("s:1", { tokens: 75, contextWindow: 100 }), "context-pressure");
});

test("new requests do not inherit old recovery or activity", () => {
	const reminder = new TaskMemoryReminder();
	reminder.next("s:1");
	reminder.recover();
	for (let i = 0; i < 12; i++) reminder.toolEnded();
	assert.equal(reminder.next("s:2"), "request-start");
	assert.equal(reminder.next("s:2"), undefined);
});

/**
 * The list of the todos of the session.
 *
 * The list may be a function, so a test can change the list while the
 * harness reads it.
 */
function listOf(todos) {
	return typeof todos === "function" ? todos() : todos;
}

function runtime(options = {}) {
	const handlers = new Map();
	let generation = "1";
	let checkpoint = "Saved finding: handler at src/example.ts; next: verify its caller.";
	let todos = options.todos;
	let now = options.now ?? 1_000_000;
	const pi = { on(event, handler) { handlers.set(event, handler); } };
	registerTaskMemoryReminders(pi, {
		requestGeneration: () => generation,
		recoveryText: () => checkpoint,
		todoList: options.todoList === null ? undefined : async () => listOf(todos),
		workState: options.workState,
		requestSteps: options.requestSteps,
		requestText: options.requestText,
		now: () => now,
	});
	const ctx = { signal: undefined, sessionManager: { getSessionId: () => "session" }, getContextUsage: () => ({ tokens: null, contextWindow: 10000 }) };
	const messages = [{ role: "user", content: "Investigate and fix the issue.", timestamp: 1 }];
	return {
		handlers, ctx, messages,
		generation(value) { generation = value; },
		checkpoint(value) { checkpoint = value; },
		todos(value) { todos = value; },
		advance(ms) { now += ms; },
		context() { return handlers.get("context")({ messages }, ctx); },
	};
}

test("the state of the work keeps its receiver", async () => {
	// The options API declares the accessor of the state of the work as
	// a method, so it may read the state of the object that owns it. A
	// call that loses the receiver turns the state of the work into an
	// error, and an error is not a completion: the saved continuation of
	// a finished request would be replayed.
	const handlers = new Map();
	const pi = { on(event, handler) { handlers.set(event, handler); } };
	const options = {
		state: "complete",
		async workState() { return this.state; },
		requestGeneration: () => "1",
		recoveryText: () =>
			"Saved finding: handler at src/example.ts; next: verify its caller.",
	};
	registerTaskMemoryReminders(pi, options);
	const ctx = {
		signal: undefined,
		sessionManager: { getSessionId: () => "session" },
		getContextUsage: () => ({ tokens: null, contextWindow: 10000 }),
	};
	const messages = [{ role: "user", content: "Investigate and fix the issue.", timestamp: 1 }];
	await handlers.get("context")({ messages }, ctx);
	handlers.get("session_compact")({});
	const result = await handlers.get("context")({ messages }, ctx);
	assert.doesNotMatch(result.messages[1].content, /Saved finding: handler at src\/example.ts/);
});

test("the work of a request that ended is not read by the reminder of that request", async () => {
	// The state of the work was read asynchronously. A request that began
	// in between owns the work now: the inputs of the nudge belong to the
	// request that is running, not to the one that ended.
	let rt;
	const reads = [];
	let reading = false;
	const workState = async () => {
		// The request is replaced while the state of the work is read.
		rt.generation("2");
		return "unfinished";
	};
	rt = runtime({
		workState,
		requestSteps: () => {
			if (reading) reads.push("read");
			return ["step of the new request"];
		},
	});
	await rt.context();
	rt.handlers.get("session_compact")({});
	reading = true;
	const result = await rt.context();
	assert.equal(result, undefined);
	assert.deepEqual(reads, []);
});

test("the bookkeeping of a request that ended does not touch the request that replaced it", async () => {
	// The bookkeeping of the shared state of the reminder belongs to the
	// request that is running. A request that ended while the task list
	// was read must not leave a fingerprint behind, or the request that
	// replaced it is nudged about work that it was already reminded of.
	let rt;
	let steps = ["step of the first request"];
	let todos = [];
	let replaced = false;
	const list = async () => {
		if (replaced) return todos;
		replaced = true;
		// The request is replaced while the task list is read.
		rt.generation("2");
		steps = ["step of the new request"];
		// The request that replaced it runs while the old one waits: its
		// own nudge goes out and it remembers the work it named.
		await rt.context();
		return todos;
	};
	rt = runtime({
		workState: async () => "unfinished",
		requestSteps: () => [...steps],
		todos: list,
	});
	rt.handlers.get("session_compact")({});
	assert.equal(await rt.context(), undefined);
	// The pause of the nudge passes, so the nudge of the new request is
	// not held back by the nudge of the old one.
	rt.advance(200_000);
	rt.handlers.get("session_compact")({});
	const text = (await rt.context()).messages[1].content;
	// The work of the new request was already reminded about, so the
	// same work does not need the same reminder twice.
	assert.doesNotMatch(text, /local Todos list/);
});

test("the runtime appends to the next model call without mutating history or dispatching", async () => {
	const rt = runtime();
	const result = await rt.context();
	assert.equal(result.messages.length, 2);
	assert.equal(rt.messages.length, 1);
	assert.equal(result.messages[0], rt.messages[0]);
	assert.equal(result.messages[1].role, "custom");
	assert.equal(result.messages[1].display, false);
	assert.match(result.messages[1].content, /request-start/);
	assert.equal(await rt.context(), undefined);
	// Fake API deliberately has no sendUserMessage or sendMessage method.
});

test("successful tools count, failed tools do not, and cancelled calls consume no reminder", async () => {
	const rt = runtime();
	await rt.context();
	for (let i = 0; i < 12; i++) rt.handlers.get("tool_execution_end")({ isError: true });
	assert.equal(await rt.context(), undefined);
	for (let i = 0; i < 12; i++) rt.handlers.get("tool_execution_end")({ isError: false });
	rt.ctx.signal = { aborted: true };
	assert.equal(await rt.context(), undefined);
	rt.ctx.signal = undefined;
	assert.match((await rt.context()).messages[1].content, /periodic/);
});

test("compaction recovery reaches the next call even without a synthetic resume", async () => {
	const rt = runtime();
	await rt.context();
	rt.handlers.get("session_compact")({});
	assert.match((await rt.context()).messages[1].content, /Saved finding: handler at src\/example.ts/);
	assert.equal(await rt.context(), undefined);
});

test("a completed request does not replay the saved checkpoint after a compaction", async () => {
	const reads = [];
	const rt = runtime({
		workState: async () => { reads.push("read"); return "complete"; },
	});
	await rt.context();
	rt.handlers.get("session_compact")({});
	const text = (await rt.context()).messages[1].content;
	// The work of the request is done, so the saved continuation of it
	// goes away instead of sending the agent back into finished work.
	assert.doesNotMatch(text, /Saved finding: handler at src\/example.ts/);
	// The recovery is the one occasion that reads the state of the work,
	// and it reads it once. A counter that never fires would make the
	// other assertions of this suite blind.
	assert.deepEqual(reads, ["read"]);
});

test("an unfinished request keeps the saved checkpoint after a compaction", async () => {
	const rt = runtime({ workState: async () => "unfinished" });
	await rt.context();
	rt.handlers.get("session_compact")({});
	const text = (await rt.context()).messages[1].content;
	assert.match(text, /Saved finding: handler at src\/example.ts/);
	assert.match(text, /recovery/);
});

test("an unknown state of the work keeps the saved checkpoint after a compaction", async () => {
	const rt = runtime({ workState: async () => "unknown" });
	await rt.context();
	rt.handlers.get("session_compact")({});
	const text = (await rt.context()).messages[1].content;
	assert.match(text, /Saved finding: handler at src\/example.ts/);
});

test("a state of the work that cannot be read keeps the saved checkpoint", async () => {
	const rt = runtime({ workState: async () => { throw new Error("unreadable"); } });
	await rt.context();
	rt.handlers.get("session_compact")({});
	const text = (await rt.context()).messages[1].content;
	assert.match(text, /Saved finding: handler at src\/example.ts/);
});

test("a request without a state of the work keeps the saved checkpoint", async () => {
	const rt = runtime();
	await rt.context();
	rt.handlers.get("session_compact")({});
	const text = (await rt.context()).messages[1].content;
	assert.match(text, /Saved finding: handler at src\/example.ts/);
});

test("a completed request still receives the periodic reminder", async () => {
	const reads = [];
	const rt = runtime({
		workState: async () => { reads.push("read"); return "complete"; },
	});
	await rt.context();
	for (let i = 0; i < 8; i++) rt.handlers.get("turn_end")();
	// The guard belongs to the recovery of a compaction: the other
	// occasions of the reminder are not about the saved checkpoint, so
	// the periodic occasion does not read the state of the work.
	assert.deepEqual(reads, []);
	assert.match((await rt.context()).messages[1].content, /periodic/);
	assert.deepEqual(reads, []);
});

test("session shutdown disables reminders and session resume restores bounded findings", async () => {
	const rt = runtime();
	await rt.context();
	rt.handlers.get("session_shutdown")();
	assert.equal(await rt.context(), undefined);
	rt.checkpoint("x".repeat(5000));
	rt.handlers.get("session_start")({ reason: "resume" });
	const text = (await rt.context()).messages[1].content;
	assert.match(text, /recovery/);
	assert.ok(text.length < TASK_MEMORY_REMINDER.length + 3100);
});

test("an unreadable checkpoint is reported without suppressing the reminder", async () => {
	const handlers = new Map();
	registerTaskMemoryReminders({ on(event, handler) { handlers.set(event, handler); } }, {
		requestGeneration: () => "1", recoveryText: () => { throw new Error("unreadable"); },
	});
	handlers.get("session_start")({ reason: "resume" });
	const result = await handlers.get("context")({ messages: [] }, { sessionManager: { getSessionId: () => "s" }, getContextUsage: () => undefined });
	assert.match(result.messages[0].content, /checkpoint is unavailable/);
	assert.match(result.messages[0].content, /exploration_checkpoint/);
});

test("the nudge about the task list asks for the work when the list does not hold it", async () => {
	const rt = runtime({ todos: [] });
	const text = (await rt.context()).messages[1].content;
	assert.match(text, /local Todos list/);
	assert.match(text, /context window/);
});

test("a session that already tracks its work is never nudged about the task list", async () => {
	const rt = runtime({ todos: [{ subject: "the work of the request", status: "in_progress" }] });
	const text = (await rt.context()).messages[1].content;
	assert.doesNotMatch(text, /local Todos list/);
	assert.match(text, /exploration_checkpoint/);
});

test("a session whose task list cannot be read is never nudged about the task list", async () => {
	const rt = runtime({ todoList: null });
	const text = (await rt.context()).messages[1].content;
	assert.doesNotMatch(text, /local Todos list/);
});

test("a successful capture of the work resets the counters of the activity", async () => {
	const rt = runtime({ todos: [] });
	await rt.context();
	for (let i = 0; i < 7; i++) rt.handlers.get("turn_end")();
	rt.handlers.get("tool_execution_start")({ toolCallId: "1", toolName: "todo", args: { action: "create" } });
	rt.handlers.get("tool_execution_end")({ toolCallId: "1", toolName: "todo", isError: false });
	// The capture reset the counters, so the eighth turn does not
	// trigger the periodic reminder.
	assert.equal(await rt.context(), undefined);
	for (let i = 0; i < 8; i++) rt.handlers.get("turn_end")();
	assert.match((await rt.context()).messages[1].content, /periodic/);
});

test("a failed write and a read of the list are not a capture", async () => {
	const rt = runtime({ todos: [] });
	await rt.context();
	for (let i = 0; i < 8; i++) rt.handlers.get("turn_end")();
	rt.handlers.get("tool_execution_start")({ toolCallId: "1", toolName: "todo", args: { action: "create" } });
	rt.handlers.get("tool_execution_end")({ toolCallId: "1", toolName: "todo", isError: true });
	rt.handlers.get("tool_execution_start")({ toolCallId: "2", toolName: "todo", args: { action: "list" } });
	rt.handlers.get("tool_execution_end")({ toolCallId: "2", toolName: "todo", isError: false });
	assert.match((await rt.context()).messages[1].content, /periodic/);
});

test("a saved checkpoint resets the reminder but does not silence the nudge about the task list", async () => {
	const rt = runtime({ todos: [] });
	await rt.context();
	for (let i = 0; i < 8; i++) rt.handlers.get("turn_end")();
	rt.handlers.get("tool_execution_start")({ toolCallId: "1", toolName: "exploration_checkpoint", args: {} });
	rt.handlers.get("tool_execution_end")({
		toolCallId: "1",
		toolName: "exploration_checkpoint",
		isError: false,
		result: { details: { recorded: true } },
	});
	rt.advance(TODO_REMINDER_COOLDOWN_MS);
	// The checkpoint reset the counters of the reminder, so the reminder
	// itself stays away.
	const text = (await rt.context()).messages[1].content;
	assert.doesNotMatch(text, /exploration_checkpoint/);
	// The nudge about the task list counts its own activity: the task
	// list is still empty, so the request still needs its tasks.
	assert.match(text, /local Todos list/);
});

test("a checkpoint that failed to record is not a capture", async () => {
	const rt = runtime({ todos: [] });
	await rt.context();
	for (let i = 0; i < 8; i++) rt.handlers.get("turn_end")();
	rt.handlers.get("tool_execution_start")({ toolCallId: "1", toolName: "exploration_checkpoint", args: {} });
	rt.handlers.get("tool_execution_end")({
		toolCallId: "1",
		toolName: "exploration_checkpoint",
		isError: false,
		result: { details: { recorded: false } },
	});
	// The checkpoint recorded nothing, so the counters of the reminder
	// stay where they were.
	assert.match((await rt.context()).messages[1].content, /periodic/);
});

test("a write of the task list that failed is not a capture", async () => {
	const rt = runtime({ todos: [] });
	await rt.context();
	for (let i = 0; i < 8; i++) rt.handlers.get("turn_end")();
	rt.handlers.get("tool_execution_start")({ toolCallId: "1", toolName: "todo", args: { action: "create" } });
	rt.handlers.get("tool_execution_end")({
		toolCallId: "1",
		toolName: "todo",
		isError: false,
		result: { details: { error: "the task list is read only" } },
	});
	assert.match((await rt.context()).messages[1].content, /periodic/);
});

test("a written task resets the nudge, so the work is not asked for again", async () => {
	const rt = runtime({ todos: [] });
	await rt.context();
	for (let i = 0; i < 8; i++) rt.handlers.get("turn_end")();
	rt.handlers.get("tool_execution_start")({ toolCallId: "1", toolName: "todo", args: { action: "create" } });
	rt.handlers.get("tool_execution_end")({ toolCallId: "1", toolName: "todo", isError: false });
	rt.todos([{ subject: "the work of the request", status: "pending" }]);
	rt.advance(TODO_REMINDER_COOLDOWN_MS);
	for (let i = 0; i < 8; i++) rt.handlers.get("turn_end")();
	const text = (await rt.context()).messages[1].content;
	assert.match(text, /periodic/);
	assert.doesNotMatch(text, /local Todos list/);
});

test("a removed task does not silence the nudge about the missing task", async () => {
	const rt = runtime({ todos: [] });
	await rt.context();
	for (let i = 0; i < 8; i++) rt.handlers.get("turn_end")();
	rt.handlers.get("tool_execution_start")({ toolCallId: "1", toolName: "todo", args: { action: "delete" } });
	rt.handlers.get("tool_execution_end")({ toolCallId: "1", toolName: "todo", isError: false });
	rt.advance(TODO_REMINDER_COOLDOWN_MS);
	for (let i = 0; i < 8; i++) rt.handlers.get("turn_end")();
	const text = (await rt.context()).messages[1].content;
	assert.match(text, /periodic/);
	assert.match(text, /local Todos list/);
});

test("a new request does not inherit the pause of the old one", async () => {
	const rt = runtime({ todos: [] });
	assert.match((await rt.context()).messages[1].content, /local Todos list/);
	// A new request has heard nothing yet: the pause of the nudge of the
	// old request is not its own.
	rt.generation("2");
	assert.match((await rt.context()).messages[1].content, /local Todos list/);
});

test("a reminder that arrives after the session ended is dropped", async () => {
	const rt = runtime({ todos: [] });
	const pending = rt.context();
	rt.handlers.get("session_shutdown")();
	assert.equal(await pending, undefined);
});

test("a reminder that arrives after another request began is dropped", async () => {
	const rt = runtime({ todos: [] });
	const pending = rt.context();
	rt.generation("2");
	assert.equal(await pending, undefined);
});
