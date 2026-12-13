/**
 * The fallback deadline of a shell call.
 *
 * The tests are about the bounds and about the ownership:
 *
 * - A call without a timeout gets the configurable fallback deadline, and
 *   the text of the command is never rewritten.
 * - An unknown scope of the Todos is bounded as well: a call that the
 *   harness cannot plan is exactly the call that hangs unnoticed.
 * - A command that never ends returns inside the bound, and the disposable
 *   child of the probe is reaped: no orphan survives the cleanup.
 * - Continuous output never extends the bound.
 * - The cleanup ends only the processes that the probe owns.
 * - A call without a completion event is reported as missing, because the
 *   absence of a signal is not proof that the command ended.
 *
 * The integration cases use real processes and real files that the test
 * owns and removes.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runPtyProbe } from "../harness/pty-probe.ts";
import {
	DEFAULT_FALLBACK_DEADLINE_MS,
	decideFallbackBudget,
	readFallbackDeadlineMs,
	FALLBACK_TIMEOUT_ENV,
} from "../harness/tool-budget.ts";
import {
	applyToolCallBudget,
	resolveScopeFacts,
} from "../harness/tool-budget-wiring.ts";
import { registerToolLifecycle } from "../harness/tool-lifecycle-wiring.ts";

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
 * A clock that the test moves by hand.
 */
function fakeClock(start = 1_000) {
	let value = start;
	return {
		now: () => value,
		advance: (ms) => {
			value += ms;
		},
	};
}

/**
 * Let the asynchronous part of the wiring finish.
 */
function settle() {
	return new Promise((resolve) => setTimeout(resolve, 0));
}

/**
 * A budget of the fallback, with exact numbers for the tests.
 *
 * The idle timeout is the smaller bound of the probe: a command that stops
 * producing output ends early. A silent command gets an idle timeout that
 * equals the deadline, so the case observes the deadline itself.
 */
function fallbackBudget(deadlineMs, idleTimeoutMs = Math.floor(deadlineMs / 2)) {
	const budget = decideFallbackBudget({ deadlineMs });
	assert.ok(budget, "the fallback budget exists");
	return { ...budget, idleTimeoutMs };
}

test("a call without a timeout gets the configurable fallback deadline", () => {
	const input = { command: "bun test" };
	const facts = resolveScopeFacts([{ id: 7, subject: "Read the report", status: "pending" }]);
	const application = applyToolCallBudget(input, facts);
	assert.equal(application.applied, true);
	assert.equal(application.budget?.source, "fallback");
	// The default is finite: a call without a deadline can hold the session
	// for hours.
	assert.equal(application.budget?.deadlineMs, DEFAULT_FALLBACK_DEADLINE_MS);
	// The command itself is never rewritten.
	assert.equal(input.command, "bun test");
	assert.equal(input.timeout, application.budget?.hostTimeoutSeconds);
});

test("an unknown scope of the Todos is bounded as well", () => {
	const input = { command: "bun test" };
	const application = applyToolCallBudget(input, undefined);
	assert.equal(application.applied, true);
	assert.equal(application.budget?.source, "fallback");
	assert.ok(application.budget?.deadlineMs);
});

test("the fallback is a fact of its own and it is configurable", () => {
	assert.equal(readFallbackDeadlineMs({}), DEFAULT_FALLBACK_DEADLINE_MS);
	assert.equal(readFallbackDeadlineMs({ [FALLBACK_TIMEOUT_ENV]: "45" }), 45_000);
	// A typo never leaves a call without a deadline.
	assert.equal(readFallbackDeadlineMs({ [FALLBACK_TIMEOUT_ENV]: "later" }), DEFAULT_FALLBACK_DEADLINE_MS);
	// Zero turns the fallback off, and the call then keeps the behaviour of
	// the host.
	assert.equal(readFallbackDeadlineMs({ [FALLBACK_TIMEOUT_ENV]: "0" }), undefined);
	assert.equal(decideFallbackBudget({ deadlineMs: undefined }), undefined);
});

test("an explicit long timeout of the call survives the fallback", () => {
	const input = { command: "bun run build", timeout: 7_200 };
	const application = applyToolCallBudget(input, undefined);
	assert.equal(application.applied, false);
	assert.equal(input.timeout, 7_200);
});

test("a command that never ends returns inside the fallback bound", async () => {
	const started = Date.now();
	const result = await runPtyProbe({
		command: "sleep 30",
		budget: fallbackBudget(1_500, 1_500),
		pty: false,
		graceMs: 500,
	});
	// The call returns; it does not wait for the command.
	assert.equal(result.outcome, "timeout");
	assert.equal(result.timedOut, true);
	assert.ok(Date.now() - started < 10_000, "the call returned inside the bound");
	// The disposable child of the probe is gone: no orphan survives.
	await new Promise((resolve) => setTimeout(resolve, 200));
	assert.throws(() => process.kill(result.pid, 0), /ESRCH/);
});

test("continuous output never extends the fallback bound", async () => {
	const result = await runPtyProbe({
		command: "while true; do echo noise; sleep 0.05; done",
		budget: fallbackBudget(1_500),
		pty: false,
		graceMs: 500,
	});
	assert.equal(result.outcome, "timeout");
	assert.ok(result.elapsedMs <= 5_000, "the flood did not extend the deadline");
});

test("the cleanup ends only the processes that the probe owns", async () => {
	// A process that belongs to nobody but the test.
	const unrelated = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
	assert.ok(unrelated.pid);
	try {
		const result = await runPtyProbe({
			command: "sleep 30",
			budget: fallbackBudget(1_500, 1_500),
			pty: false,
			graceMs: 500,
		});
		assert.equal(result.outcome, "timeout");
		await new Promise((resolve) => setTimeout(resolve, 200));
		// The child of the probe is gone.
		assert.throws(() => process.kill(result.pid, 0), /ESRCH/);
		// The unrelated process is alive.
		assert.doesNotThrow(() => process.kill(unrelated.pid, 0));
	} finally {
		try {
			process.kill(-unrelated.pid, "SIGKILL");
		} catch {
			// The process is gone.
		}
	}
});

test("the probe writes into a disposable file and the test removes it", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-fallback-"));
	const file = join(dir, "output.txt");
	try {
		writeFileSync(file, "start\n", "utf-8");
		const result = await runPtyProbe({
			command: `printf 'more\\n' >> ${file}; sleep 30`,
			budget: fallbackBudget(1_500, 1_500),
			pty: false,
			graceMs: 500,
		});
		assert.equal(result.outcome, "timeout");
		// The file holds what the command wrote before the deadline.
		assert.equal(readFileSync(file, "utf-8"), "start\nmore\n");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
	assert.equal(existsSync(dir), false);
});

test("a call without a completion event is reported as missing", async () => {
	const host = fakeHost();
	const notifications = [];
	const clock = fakeClock();
	const budget = fallbackBudget(50);
	const wiring = registerToolLifecycle(host, {
		now: clock.now,
		missingCompletionGraceMs: 10,
		applyBudget: async () => ({
			applied: true,
			budget,
			reason: "the fallback deadline",
		}),
		notify: (record) => notifications.push(record),
	});
	host.emit(
		"tool_call",
		{ toolCallId: "call-missing", toolName: "bash", input: { command: "sleep 30" } },
		{},
	);
	await settle();
	// The deadline passes while the call still runs: the outcome of the
	// command is unknown.
	clock.advance(budget.deadlineMs + 1);
	const overrun = wiring.observer.tick();
	assert.equal(overrun[0]?.state, "deadline-passed");
	// The host never reports the end of the call, and the grace is over:
	// the harness has no evidence that the command ended.
	clock.advance(20);
	const reported = wiring.observer.tick();
	const record = reported.find((entry) => entry.toolCallId === "call-missing");
	assert.ok(record);
	// The absence of a completion event is not a termination.
	assert.equal(record.state, "missing-completion");
	assert.ok(record.nextStep);
	assert.ok(
		notifications.some((entry) => entry.state === "missing-completion"),
		"the owner is told that the harness has no evidence",
	);
	wiring.stop();
});
