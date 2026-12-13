/**
 * The lifecycle of a tool call.
 *
 * The observer reports what really happened to a call, and the tests are
 * about that truth: a call that ends inside its budget completed, a call
 * that the host killed timed out, a call whose deadline passed while it
 * still ran is an overrun with an unknown outcome, a call without a
 * completion event has no evidence at all, and the owner is notified once
 * about each of them.
 *
 * The clock and the timer are injected, so the tests never sleep.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import {
	TOOL_LIFECYCLE_EVENTS,
	ToolLifecycleObserver,
	looksLikeHostTimeout,
} from "../harness/tool-lifecycle.ts";
import { decideFallbackBudget, decideToolBudget } from "../harness/tool-budget.ts";

/**
 * A clock that the test moves by hand.
 */
function fakeClock(start = 1_000_000) {
	let value = start;
	return {
		now: () => value,
		advance: (ms) => {
			value += ms;
		},
	};
}

/**
 * The budget of a call that declares the plan of the request.
 */
function planBudget(planMs = 600_000) {
	return decideToolBudget({ declaredPlanDurationMs: planMs });
}

/**
 * An observer with a fake clock and a recorded event list.
 */
function observer(clock, options = {}) {
	const events = [];
	const notified = [];
	const instance = new ToolLifecycleObserver({
		now: clock.now,
		onEvent: (event) => events.push(event),
		notify: (record) => notified.push(record),
		...options,
	});
	return { instance, events, notified };
}

test("a call that ends inside its budget completed", () => {
	const clock = fakeClock();
	const { instance, events } = observer(clock);
	const budget = planBudget();
	instance.begin({ toolCallId: "call-1", toolName: "bash", budget });
	clock.advance(1_000);
	const record = instance.end({ toolCallId: "call-1", result: { exit_code: 0 } });
	assert.ok(record);
	assert.equal(record.outcome, "completed");
	assert.equal(record.overrun, false);
	assert.equal(record.elapsedMs, 1_000);
	assert.ok(events.some((event) => event.name === TOOL_LIFECYCLE_EVENTS.start));
	assert.ok(events.some((event) => event.name === TOOL_LIFECYCLE_EVENTS.exit));
});

test("a call that the host killed at its timeout timed out", () => {
	const clock = fakeClock();
	const { instance, events } = observer(clock);
	instance.begin({ toolCallId: "call-2", toolName: "bash", budget: planBudget() });
	clock.advance(901_000);
	const record = instance.end({
		toolCallId: "call-2",
		isError: true,
		result: "Command timed out after 901 seconds",
	});
	assert.ok(record);
	assert.equal(record.outcome, "timed-out");
	assert.equal(record.overrun, true);
	assert.ok(events.some((event) => event.name === TOOL_LIFECYCLE_EVENTS.timeout));
	// A timed-out call is never a completed one.
	assert.notEqual(record.outcome, "completed");
});

test("the timeout of the host is recognized in its two shapes", () => {
	assert.equal(looksLikeHostTimeout("Command timed out after 30 seconds"), true);
	assert.equal(looksLikeHostTimeout("timeout:30"), true);
	assert.equal(looksLikeHostTimeout({ error: "timeout:30" }), true);
	assert.equal(looksLikeHostTimeout("exit_code 0"), false);
	assert.equal(looksLikeHostTimeout(undefined), false);
});

test("a call whose deadline passes while it runs is an overrun", () => {
	const clock = fakeClock();
	const { instance, events, notified } = observer(clock);
	instance.begin({ toolCallId: "call-3", toolName: "bash", budget: planBudget() });
	clock.advance(900_001);
	const records = instance.tick();
	assert.equal(records.length, 1);
	assert.equal(records[0].overrun, true);
	assert.equal(records[0].outcome, "running");
	// The deadline passed while the call ran, so the outcome of the command
	// is unknown: the harness reports the overrun and never claims a kill.
	assert.equal(records[0].state, "deadline-passed");
	assert.ok(records[0].nextStep);
	// The host of Pi has no per-call cancellation, so the harness reports
	// the limitation instead of claiming a termination.
	assert.equal(records[0].cancelOutcome, "not-supported");
	assert.equal(notified.length, 1);
	assert.ok(events.some((event) => event.name === TOOL_LIFECYCLE_EVENTS.deadline));
	assert.ok(events.some((event) => event.name === TOOL_LIFECYCLE_EVENTS.overrun));
});

test("the owner is notified once per overrun and once about a missing completion", () => {
	const clock = fakeClock();
	const { instance, notified } = observer(clock);
	instance.begin({ toolCallId: "call-4", toolName: "bash", budget: planBudget() });
	clock.advance(900_001);
	instance.tick();
	// The overrun is notified once, and the tick does not repeat it.
	clock.advance(10_000);
	instance.tick();
	assert.equal(notified.length, 1);
	assert.equal(notified[0].state, "deadline-passed");
	// After the grace without a completion event, the harness has no
	// evidence that the call ended at all.
	clock.advance(60_000);
	const records = instance.tick();
	assert.equal(records.length, 1);
	assert.equal(records[0].state, "missing-completion");
	assert.ok(records[0].nextStep);
	assert.equal(notified.length, 2);
	assert.equal(notified[1].state, "missing-completion");
});

test("a call that the host killed has a confirmed termination", () => {
	const clock = fakeClock();
	const { instance } = observer(clock);
	instance.begin({ toolCallId: "call-6", toolName: "bash", budget: planBudget() });
	clock.advance(900_001);
	instance.tick();
	const record = instance.end({
		toolCallId: "call-6",
		// The host reports the timeout of the bash tool as an error
		// result: the message is the documented one and the flag of the
		// host says that the call failed.
		isError: true,
		result: "Command timed out after 901 seconds",
	});
	assert.ok(record);
	// The host reported the timeout, so the termination is confirmed.
	assert.equal(record.outcome, "timed-out");
	assert.equal(record.state, "timed-out");
	assert.ok(record.nextStep);
});

test("a successful output that mentions a timeout is not a termination", () => {
	const clock = fakeClock();
	const { instance } = observer(clock);
	instance.begin({ toolCallId: "call-10", toolName: "bash", budget: planBudget() });
	const record = instance.end({
		toolCallId: "call-10",
		isError: false,
		// Ordinary output that happens to mention a timeout is output and
		// not the proof of a termination.
		result: { exit_code: 0, output: "the configuration timeout:5 is read" },
	});
	assert.ok(record);
	assert.equal(record.outcome, "completed");
	assert.equal(record.state, "ended");
	assert.equal(record.overrun, false);
});

test("the structured timeout of the host is authoritative", () => {
	const clock = fakeClock();
	const { instance } = observer(clock);
	instance.begin({ toolCallId: "call-11", toolName: "bash", budget: planBudget() });
	const record = instance.end({
		toolCallId: "call-11",
		result: { timedOut: true, output: "" },
	});
	assert.ok(record);
	assert.equal(record.outcome, "timed-out");
	assert.equal(record.state, "timed-out");
});

test("a failed call whose output mentions a timeout is not a timeout of the host", () => {
	const clock = fakeClock();
	const { instance } = observer(clock);
	instance.begin({ toolCallId: "call-13", toolName: "bash", budget: planBudget() });
	const record = instance.end({
		toolCallId: "call-13",
		isError: true,
		// The command failed and its output happens to mention a timeout.
		// The output belongs to the command: it is not the proof that the
		// host ended the call.
		result: {
			error: "Command failed with exit code 1\nthe configuration timeout:5 is read",
			isError: true,
		},
	});
	assert.ok(record);
	assert.notEqual(record.outcome, "timed-out");
	assert.notEqual(record.state, "timed-out");
});

test("the timeout text of another tool is not a timeout of the host", () => {
	const clock = fakeClock();
	const { instance } = observer(clock);
	instance.begin({ toolCallId: "call-12", toolName: "read", budget: planBudget() });
	const record = instance.end({
		toolCallId: "call-12",
		isError: true,
		result: "the file mentions timeout:5",
	});
	assert.ok(record);
	// The text fallback belongs to the bash tool.
	assert.notEqual(record.outcome, "timed-out");
	assert.notEqual(record.state, "timed-out");
});

test("a call that ends inside its deadline has the state ended", () => {
	const clock = fakeClock();
	const { instance } = observer(clock);
	instance.begin({ toolCallId: "call-7", toolName: "bash", budget: planBudget() });
	clock.advance(1_000);
	const record = instance.end({ toolCallId: "call-7" });
	assert.ok(record);
	assert.equal(record.outcome, "completed");
	assert.equal(record.state, "ended");
	assert.equal(record.nextStep, undefined);
});

test("a fallback deadline is watched like a declared one", () => {
	const clock = fakeClock();
	const { instance, notified } = observer(clock);
	const fallback = decideFallbackBudget({ deadlineMs: 60_000 });
	assert.ok(fallback);
	// The observer watches the fallback: a call that declares nothing is
	// not a call that hangs unnoticed.
	instance.begin({ toolCallId: "call-8", toolName: "bash", budget: fallback });
	clock.advance(60_001);
	const records = instance.tick();
	assert.equal(records.length, 1);
	assert.equal(records[0].state, "deadline-passed");
	assert.equal(notified.length, 1);
});

test("the events carry the session and never the text of a command", () => {
	const clock = fakeClock();
	const { instance, events } = observer(clock, { sessionId: () => "session-9" });
	instance.begin({ toolCallId: "call-9", toolName: "bash", budget: planBudget() });
	const start = events.find((event) => event.name === TOOL_LIFECYCLE_EVENTS.start);
	assert.ok(start);
	assert.equal(start.fields.session_id, "session-9");
	assert.equal(JSON.stringify(events).includes("bun test"), false);
});

test("a call that the harness cancelled is cancelled", () => {
	const clock = fakeClock();
	const { instance } = observer(clock, {
		cancel: () => "accepted",
	});
	instance.begin({ toolCallId: "call-5", toolName: "bash", budget: planBudget() });
	clock.advance(900_001);
	instance.tick();
	const record = instance.end({ toolCallId: "call-5", isError: true });
	assert.ok(record);
	assert.equal(record.outcome, "cancelled");
	assert.equal(record.cancelOutcome, "accepted");
});

test("a call that failed failed, with a bounded reason", () => {
	const clock = fakeClock();
	const { instance } = observer(clock);
	instance.begin({ toolCallId: "call-6", toolName: "bash", budget: planBudget() });
	clock.advance(100);
	const record = instance.end({
		toolCallId: "call-6",
		isError: true,
		error: `x${"y".repeat(500)}`,
	});
	assert.ok(record);
	assert.equal(record.outcome, "failed");
	assert.ok(record.error);
	assert.ok((record.error?.length ?? 0) <= 200);
});

test("the start and the end of a call are paired by its id", () => {
	const clock = fakeClock();
	const { instance } = observer(clock);
	instance.begin({ toolCallId: "call-7", toolName: "bash", budget: planBudget() });
	// The end of an unknown call belongs to no observation.
	assert.equal(instance.end({ toolCallId: "call-unknown" }), undefined);
	const record = instance.end({ toolCallId: "call-7", result: { exit_code: 0 } });
	assert.ok(record);
	assert.equal(record.toolCallId, "call-7");
	assert.equal(instance.openCalls(), 0);
});

test("the events carry no text of a command", () => {
	const clock = fakeClock();
	const { instance, events } = observer(clock);
	instance.begin({
		toolCallId: "call-8",
		toolName: "bash",
		budget: planBudget(),
	});
	clock.advance(10);
	instance.end({ toolCallId: "call-8", result: { exit_code: 0, output: "secret-token" } });
	for (const event of events) {
		const fields = JSON.stringify(event.fields);
		assert.equal(fields.includes("secret-token"), false);
		assert.equal(fields.includes("command"), false);
	}
});

test("the status line is bounded and names the facts of the call", () => {
	const clock = fakeClock();
	const { instance } = observer(clock);
	instance.begin({ toolCallId: "call-9", toolName: "bash", budget: planBudget() });
	clock.advance(900_001);
	const [record] = instance.tick();
	const line = instance.statusLine(record);
	assert.ok(line.length <= 120);
	assert.match(line, /bash/);
	assert.match(line, /overrun/);
	assert.match(line, /cancel=not-supported/);
});

test("the observation of the calls is bounded", () => {
	const clock = fakeClock();
	const { instance } = observer(clock, { maxOpenCalls: 2 });
	instance.begin({ toolCallId: "a", toolName: "bash", budget: planBudget() });
	instance.begin({ toolCallId: "b", toolName: "bash", budget: planBudget() });
	instance.begin({ toolCallId: "c", toolName: "bash", budget: planBudget() });
	assert.equal(instance.openCalls(), 2);
});
