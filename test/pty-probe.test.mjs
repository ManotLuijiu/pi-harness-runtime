/**
 * The bounded probe that runs a command and always returns.
 *
 * The tests are about the bounds: the deadline is absolute, the output
 * never extends it, the idle timeout is the smaller budget, the output is
 * bounded by bytes, and the cleanup ends only the child that the probe
 * owns.
 *
 * The clock and the source are injected, so the unit tests never sleep.
 * The integration test uses real processes: a disposable child that floods
 * the output, and an unrelated process that has to survive.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";

import { runPtyProbe } from "../harness/pty-probe.ts";
import { decideToolBudget } from "../harness/tool-budget.ts";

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
 * A child that the test owns.
 */
function fakeSource() {
	const outputHandlers = [];
	const exitHandlers = [];
	const signals = [];
	let exited = false;
	let ignoreTerm = false;
	return {
		pid: 4242,
		signals,
		ignoreTerminate: (value) => {
			ignoreTerm = value;
		},
		onOutput(handler) {
			outputHandlers.push(handler);
		},
		onExit(handler) {
			exitHandlers.push(handler);
		},
		terminate(signal) {
			signals.push(signal);
			if (exited) return;
			if (ignoreTerm && signal === "SIGTERM") return;
			exited = true;
			for (const handler of exitHandlers) handler(null, signal);
		},
		emitOutput(text) {
			for (const handler of outputHandlers) handler(Buffer.from(text));
		},
		emitExit(code, signal) {
			exited = true;
			for (const handler of exitHandlers) handler(code, signal);
		},
	};
}

/**
 * A budget with exact numbers, so the tests do not depend on the margins
 * of the contract.
 */
function budgetOf(deadlineMs, idleTimeoutMs = Math.floor(deadlineMs / 2)) {
	const budget = decideToolBudget({ declaredTimeoutMs: deadlineMs });
	return { ...budget, idleTimeoutMs };
}

/**
 * A wait that moves the clock and floods the output, like a program that
 * repaints forever.
 */
function floodingWait(clock, source, perWait = 100) {
	return async (ms) => {
		clock.advance(Math.min(Math.max(1, ms), perWait));
		source.emitOutput("noise\n");
	};
}

test("a command that floods the output ends at the deadline", async () => {
	const clock = fakeClock();
	const source = fakeSource();
	const result = await runPtyProbe({
		command: "true",
		budget: budgetOf(1_000),
		now: clock.now,
		wait: floodingWait(clock, source),
		open: () => source,
	});
	assert.equal(result.outcome, "timeout");
	assert.equal(result.timedOut, true);
	assert.equal(result.terminated, true);
	assert.ok(result.elapsedMs >= 1_000);
	// The child of the probe was ended by the probe.
	assert.ok(source.signals.includes("SIGTERM"));
});

test("the output of the command never extends the deadline", async () => {
	const clock = fakeClock();
	const source = fakeSource();
	const result = await runPtyProbe({
		command: "true",
		budget: budgetOf(1_000),
		now: clock.now,
		// Every wait produces output, so the command never gets quiet.
		wait: async (ms) => {
			clock.advance(Math.min(Math.max(1, ms), 100));
			source.emitOutput("x".repeat(100));
		},
		open: () => source,
	});
	assert.equal(result.outcome, "timeout");
	assert.ok(result.elapsedMs <= 1_200);
});

test("a command that stops producing output ends at the idle timeout", async () => {
	const clock = fakeClock();
	const source = fakeSource();
	const result = await runPtyProbe({
		command: "true",
		budget: budgetOf(2_000, 500),
		now: clock.now,
		wait: async (ms) => {
			clock.advance(Math.min(Math.max(1, ms), 100));
		},
		open: () => source,
	});
	assert.equal(result.outcome, "idle-timeout");
	assert.equal(result.timedOut, false);
	assert.equal(result.terminated, true);
});

test("a command that ends on its own is reported with its exit code", async () => {
	const clock = fakeClock();
	const source = fakeSource();
	const promise = runPtyProbe({
		command: "true",
		budget: budgetOf(10_000),
		now: clock.now,
		wait: async () => {
			await Promise.resolve();
		},
		open: () => source,
	});
	source.emitExit(0, null);
	const result = await promise;
	assert.equal(result.outcome, "exited");
	assert.equal(result.exitCode, 0);
	assert.equal(result.terminated, false);
	assert.equal(result.reaped, true);
});

test("a command that fails is reported with its exit code", async () => {
	const clock = fakeClock();
	const source = fakeSource();
	const promise = runPtyProbe({
		command: "false",
		budget: budgetOf(10_000),
		now: clock.now,
		wait: async () => {
			await Promise.resolve();
		},
		open: () => source,
	});
	source.emitExit(3, null);
	const result = await promise;
	assert.equal(result.outcome, "exited");
	assert.equal(result.exitCode, 3);
});

test("the output of the command is captured in the order of its parts", async () => {
	const clock = fakeClock();
	const source = fakeSource();
	const promise = runPtyProbe({
		command: "true",
		budget: budgetOf(10_000),
		now: clock.now,
		wait: async () => {
			await Promise.resolve();
		},
		open: () => source,
	});
	source.emitOutput("first\n");
	source.emitOutput("second\n");
	source.emitExit(0, null);
	const result = await promise;
	assert.equal(result.output, "first\nsecond\n");
	assert.equal(result.outputBytes, 13);
	assert.equal(result.truncated, false);
});

test("the captured output is bounded by bytes", async () => {
	const clock = fakeClock();
	const source = fakeSource();
	const promise = runPtyProbe({
		command: "true",
		budget: { ...budgetOf(10_000), maxOutputBytes: 10 },
		now: clock.now,
		wait: async () => {
			await Promise.resolve();
		},
		open: () => source,
	});
	source.emitOutput("0123456789");
	source.emitOutput("abc");
	source.emitExit(0, null);
	const result = await promise;
	assert.equal(result.outputBytes, 10);
	assert.equal(result.output, "0123456789");
	assert.equal(result.droppedBytes, 3);
	assert.equal(result.truncated, true);
});

test("a command that cannot be started is reported as such", async () => {
	const clock = fakeClock();
	const result = await runPtyProbe({
		command: "does-not-exist",
		budget: budgetOf(1_000),
		now: clock.now,
		wait: async () => {},
		open: () => {
			throw new Error("spawn ENOENT");
		},
	});
	assert.equal(result.outcome, "spawn-failed");
	assert.equal(result.terminated, false);
	assert.match(result.reason, /could not be started/);
});

test("a child that ignores the first signal is ended by the escalation", async () => {
	const clock = fakeClock();
	const source = fakeSource();
	source.ignoreTerminate(true);
	const result = await runPtyProbe({
		command: "true",
		budget: budgetOf(1_000, 10_000),
		graceMs: 500,
		now: clock.now,
		wait: async (ms) => {
			clock.advance(Math.min(Math.max(1, ms), 100));
		},
		open: () => source,
	});
	assert.equal(result.outcome, "timeout");
	assert.ok(source.signals.includes("SIGTERM"));
	assert.ok(source.signals.includes("SIGKILL"));
});

test("a command under a pseudo terminal is captured and ends by itself", async () => {
	const result = await runPtyProbe({
		command: "printf 'hello-pty\\n'",
		budget: budgetOf(10_000, 5_000),
	});
	assert.equal(result.outcome, "exited");
	assert.match(result.output, /hello-pty/);
	assert.equal(result.terminated, false);
});

test("a command under a pseudo terminal that floods ends at the deadline", async () => {
	const result = await runPtyProbe({
		command: "while true; do echo noise; sleep 0.05; done",
		budget: budgetOf(1_500, 750),
		graceMs: 500,
	});
	assert.equal(result.outcome, "timeout");
	assert.equal(result.terminated, true);
	await new Promise((resolve) => setTimeout(resolve, 200));
	// The group of the probe is gone: no orphan is left behind.
	assert.throws(() => process.kill(result.pid, 0), /ESRCH/);
});

test("the probe ends a disposable child and leaves the other processes alone", async () => {
	const budget = budgetOf(1_500, 750);
	// A process that belongs to nobody but the test: the probe must not
	// touch it.
	const unrelated = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
	assert.ok(unrelated.pid);
	try {
		const result = await runPtyProbe({
			command: "while true; do echo noise; sleep 0.05; done",
			budget,
			pty: false,
			graceMs: 500,
		});
		assert.equal(result.outcome, "timeout");
		assert.equal(result.terminated, true);
		assert.ok(result.pid);
		// The child of the probe is gone.
		await new Promise((resolve) => setTimeout(resolve, 200));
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
