/**
 * The time budget of a tool call.
 *
 * The budget comes from the declared facts of the operation and never from
 * the syntax of a command. The tests are about those facts: a declared
 * budget survives, a call that declares nothing gets a finite default, the
 * idle timeout never becomes the larger budget, and the captured output is
 * bounded by bytes.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import {
	DEFAULT_DEADLINE_MS,
	DEFAULT_MAX_OUTPUT_BYTES,
	MAX_DEADLINE_MS,
	MIN_DEADLINE_MS,
	PROBE_DEADLINE_MS,
	PROBE_IDLE_TIMEOUT_MS,
	applyToolBudget,
	decideToolBudget,
	declaredTimeoutSeconds,
	hostTimeoutFor,
	idleTimeoutFor,
} from "../harness/tool-budget.ts";

test("a call that declares nothing gets a finite default deadline", () => {
	const budget = decideToolBudget({});
	assert.equal(budget.deadlineMs, DEFAULT_DEADLINE_MS);
	assert.equal(budget.source, "default");
	assert.ok(Number.isFinite(budget.deadlineMs));
	assert.ok(budget.deadlineMs > 0);
});

test("a probe gets the short deadline and the short idle timeout", () => {
	const budget = decideToolBudget({ kind: "probe" });
	assert.equal(budget.deadlineMs, PROBE_DEADLINE_MS);
	assert.equal(budget.idleTimeoutMs, PROBE_IDLE_TIMEOUT_MS);
	assert.equal(budget.source, "operation-probe");
});

test("the idle timeout never extends the absolute deadline", () => {
	for (const facts of [
		{},
		{ kind: "probe" },
		{ kind: "build" },
		{ declaredTimeoutMs: 5_000 },
		{ declaredTimeoutMs: 3_600_000 },
		{ declaredTierDurationMs: 120_000 },
		{ declaredScaleUpDurationMs: 2_400_000 },
	]) {
		const budget = decideToolBudget(facts);
		assert.ok(
			budget.idleTimeoutMs < budget.deadlineMs,
			`idle ${budget.idleTimeoutMs} must be below deadline ${budget.deadlineMs}`,
		);
	}
});

test("a declared timeout of the call wins and survives", () => {
	const budget = decideToolBudget({ declaredTimeoutMs: 600_000 });
	assert.equal(budget.source, "declared-timeout");
	assert.equal(budget.deadlineMs, 600_000);
	assert.equal(budget.hostTimeoutSeconds, 600);
});

test("a longer declared budget is not shortened by the default", () => {
	const budget = decideToolBudget({ declaredTimeoutMs: 3_600_000 });
	assert.ok(budget.deadlineMs > DEFAULT_DEADLINE_MS);
	assert.equal(budget.deadlineMs, 3_600_000);
});

test("the declared tier of the request is the budget of the call", () => {
	const budget = decideToolBudget({ declaredTierDurationMs: 180_000 });
	assert.equal(budget.source, "declared-tier");
	assert.ok(budget.deadlineMs >= 180_000);
});

test("the declared plan of the request is the largest budget", () => {
	const budget = decideToolBudget({
		declaredTierDurationMs: 18_000,
		declaredPlanDurationMs: 2_400_000,
	});
	assert.equal(budget.source, "declared-plan");
	assert.ok(budget.deadlineMs >= 2_400_000);
});

test("the declared timeout of the call wins over the declared tiers", () => {
	const budget = decideToolBudget({
		declaredTimeoutMs: 60_000,
		declaredTierDurationMs: 18_000,
		declaredPlanDurationMs: 2_400_000,
	});
	assert.equal(budget.source, "declared-timeout");
	assert.equal(budget.deadlineMs, 60_000);
});

test("the captured output is bounded by bytes", () => {
	const probe = decideToolBudget({ kind: "probe" });
	assert.equal(probe.maxOutputBytes, DEFAULT_MAX_OUTPUT_BYTES);
	const build = decideToolBudget({ kind: "build" });
	assert.ok(build.maxOutputBytes <= 1024 * 1024);
	assert.ok(build.maxOutputBytes > 0);
});

test("the output bound does not depend on the deadline", () => {
	const short = decideToolBudget({ kind: "probe", declaredTimeoutMs: 5_000 });
	const long = decideToolBudget({ kind: "probe", declaredTimeoutMs: 3_600_000 });
	assert.equal(short.maxOutputBytes, long.maxOutputBytes);
});

test("the host timeout is the backstop behind the internal deadline", () => {
	const budget = decideToolBudget({ kind: "probe" });
	assert.ok(budget.hostTimeoutSeconds * 1000 > budget.deadlineMs);
	assert.equal(budget.hostTimeoutSeconds, hostTimeoutFor(budget.deadlineMs));
});

test("a deadline stays inside the bound of the host", () => {
	const budget = decideToolBudget({ declaredTimeoutMs: 10_000_000_000 });
	assert.ok(budget.deadlineMs <= MAX_DEADLINE_MS);
});

test("a deadline below the floor is raised to the floor", () => {
	const budget = decideToolBudget({ declaredTimeoutMs: 1 });
	assert.ok(budget.deadlineMs >= MIN_DEADLINE_MS);
});

test("a fact that is not a positive duration is ignored", () => {
	for (const value of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, "60000", null]) {
		const budget = decideToolBudget({ declaredTimeoutMs: value });
		assert.equal(budget.source, "default", `value ${String(value)} must not decide`);
	}
});

test("the idle timeout of a deadline never reaches the deadline", () => {
	assert.ok(idleTimeoutFor(10_000) < 10_000);
	assert.ok(idleTimeoutFor(10_000, 60_000) < 10_000);
	assert.ok(idleTimeoutFor(1_000, 500) >= 1_000);
});

test("the declared timeout of a tool input is read in seconds", () => {
	assert.equal(declaredTimeoutSeconds({ timeout: 45 }), 45);
	assert.equal(declaredTimeoutSeconds({}), undefined);
	assert.equal(declaredTimeoutSeconds({ timeout: 0 }), undefined);
	assert.equal(declaredTimeoutSeconds({ timeout: -5 }), undefined);
	assert.equal(declaredTimeoutSeconds({ timeout: "45" }), undefined);
	assert.equal(declaredTimeoutSeconds(null), undefined);
});

test("the budget is applied through the timeout field of the input", () => {
	const input = { command: "echo hello" };
	const changed = applyToolBudget(input, decideToolBudget({ kind: "probe" }));
	assert.equal(changed, true);
	assert.equal(typeof input.timeout, "number");
	assert.equal(input.command, "echo hello");
});

test("a declared timeout of the input is never changed", () => {
	const input = { command: "echo hello", timeout: 3600 };
	const changed = applyToolBudget(input, decideToolBudget({ kind: "probe" }));
	assert.equal(changed, false);
	assert.equal(input.timeout, 3600);
});

test("a shorter declared timeout of the input is never extended", () => {
	const input = { command: "echo hello", timeout: 5 };
	const changed = applyToolBudget(input, decideToolBudget({ kind: "probe" }));
	assert.equal(changed, false);
	assert.equal(input.timeout, 5);
});

test("a call that declares no timeout gets the host timeout of the budget", () => {
	const input = { command: "echo hello" };
	const budget = decideToolBudget({ kind: "probe" });
	assert.equal(applyToolBudget(input, budget), true);
	assert.equal(input.timeout, budget.hostTimeoutSeconds);
});

test("the budget never rewrites the text of the command", () => {
	const input = { command: "python3 -c 'print(1)'" };
	applyToolBudget(input, decideToolBudget({ declaredTimeoutMs: 1_000 }));
	assert.equal(input.command, "python3 -c 'print(1)'");
});
