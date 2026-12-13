/**
 * The wiring of the tool budget into the live tool call path.
 *
 * The tests are about the declared facts and about what reaches the host:
 *
 * - A timeout that the call declares itself keeps its value.
 * - A request that declares a validation plan gives its calls the budget
 *   of that plan.
 * - A request that declares nothing, or whose scope cannot be read, gets
 *   the configurable fallback deadline: a call without a deadline can wait
 *   for hours, so the harness gives it a finite one and names it as a
 *   fallback.
 * - The text of the command is never rewritten.
 * - The SSH guard never shortens a timeout that is already there.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import {
	applyToolCallBudget,
	applyToolCallBudgetForTool,
	resolveScopeFacts,
} from "../harness/tool-budget-wiring.ts";
import {
	DEFAULT_FALLBACK_DEADLINE_MS,
	FALLBACK_TIMEOUT_ENV,
	readFallbackDeadlineMs,
} from "../harness/tool-budget.ts";
import { sshGuardTimeoutSeconds } from "../harness/ssh-detach-interceptor.ts";

/**
 * The validation plan of the request that runs the work of this round.
 *
 * It is the shape that the live todo of the request declares: a fast tier
 * of one minute and a final tier of ten minutes, and the final tier scales
 * up from the fast one.
 */
const LIVE_PLAN = {
	validationPlan: {
		fast: {
			command:
				"bun test test/tool-budget.test.mjs test/pty-probe.test.mjs test/tool-budget-wiring.test.mjs",
			expectedDurationMs: 60_000,
			datasetSize: 12,
			owner: "the agent that runs the validation",
			failureAction: "stop the job and report the failure of the pilot",
			passCriteria: ["every scenario of the plan has a case that fails without its protection"],
			representative: true,
		},
		full: {
			command: "bash /tmp/run-intake-full-tier.sh",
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
 * A scope of Todos that declares the live plan.
 */
function scopeWithPlan() {
	return [
		{
			id: 405,
			subject: "[TEST] Validate the repair of the PTY probe",
			status: "pending",
			metadata: LIVE_PLAN,
		},
	];
}

test("the scope of a request yields the declared plan and tier of the request", () => {
	const facts = resolveScopeFacts(scopeWithPlan());
	assert.ok(facts);
	assert.equal(facts.declaredPlans, 1);
	// The plan names the longest declared operation of the request.
	assert.equal(facts.declaredPlanDurationMs, 600_000);
	// The tier that applies while the work changes is the fast tier.
	assert.equal(facts.declaredTierDurationMs, 60_000);
});

test("a scope that cannot be read is unknown, not an empty plan", () => {
	assert.equal(resolveScopeFacts(undefined), undefined);
});

test("a scope without a plan declares no budget", () => {
	const facts = resolveScopeFacts([
		{ id: 1, subject: "Read the report", status: "completed", metadata: {} },
	]);
	assert.ok(facts);
	assert.equal(facts.declaredPlans, 0);
	assert.equal(facts.declaredPlanDurationMs, undefined);
	assert.equal(facts.declaredTierDurationMs, undefined);
});

test("a call of a request with a declared plan gets the budget of that plan", () => {
	const input = { command: "bun test test/tool-budget.test.mjs" };
	const facts = resolveScopeFacts(scopeWithPlan());
	const application = applyToolCallBudget(input, facts);
	assert.equal(application.applied, true);
	assert.equal(application.budget?.source, "declared-plan");
	// The declared duration is the expected cost, so the deadline carries a
	// margin, and the host timeout is the deadline rounded up plus a second.
	assert.equal(application.budget?.deadlineMs, 900_000);
	assert.equal(application.budget?.hostTimeoutSeconds, 901);
	assert.equal(input.timeout, 901);
});

test("the budget never rewrites the text of the command", () => {
	const command = "python3 - <<'PY'\nprint('probe')\nPY";
	const input = { command };
	const facts = resolveScopeFacts(scopeWithPlan());
	applyToolCallBudget(input, facts);
	assert.equal(input.command, command);
});

test("a call that declares its own timeout keeps it exactly", () => {
	const input = { command: "sleep 5", timeout: 45 };
	const facts = resolveScopeFacts(scopeWithPlan());
	const application = applyToolCallBudget(input, facts);
	assert.equal(application.applied, false);
	assert.equal(input.timeout, 45);
	assert.equal(application.budget?.source, "declared-timeout");
});

test("a request that declares no budget gets the configurable fallback deadline", () => {
	const input = { command: "bun run build" };
	const facts = resolveScopeFacts([{ id: 1, subject: "Read the report", status: "pending" }]);
	const application = applyToolCallBudget(input, facts, { fallbackDeadlineMs: 600_000 });
	// The call is bounded: a call without a deadline can hold the session
	// for hours.
	assert.equal(application.applied, true);
	assert.equal(application.budget?.source, "fallback");
	assert.equal(application.budget?.deadlineMs, 600_000);
	// The host timeout is the deadline rounded up plus a second, so the
	// internal deadline fires before the host kills the process.
	assert.equal(application.budget?.hostTimeoutSeconds, 601);
	assert.equal(input.timeout, 601);
	assert.match(application.reason, /fallback deadline/);
});

test("an unknown scope gets the configurable fallback deadline", () => {
	const input = { command: "bun run build" };
	const application = applyToolCallBudget(input, undefined, { fallbackDeadlineMs: 60_000 });
	// The scope cannot be read, but the call is bounded anyway.
	assert.equal(application.applied, true);
	assert.equal(application.budget?.source, "fallback");
	assert.equal(application.budget?.deadlineMs, 60_000);
	assert.equal(input.timeout, 61);
	assert.match(application.reason, /scope of the request is unknown/);
});

test("the fallback deadline is configurable and can be turned off", () => {
	// The variable of the harness configures the deadline in seconds.
	assert.equal(readFallbackDeadlineMs({}), DEFAULT_FALLBACK_DEADLINE_MS);
	assert.equal(readFallbackDeadlineMs({ [FALLBACK_TIMEOUT_ENV]: "90" }), 90_000);
	// A value that is not a number falls back to the default, so a typo
	// never leaves a call without a deadline.
	assert.equal(readFallbackDeadlineMs({ [FALLBACK_TIMEOUT_ENV]: "bogus" }), DEFAULT_FALLBACK_DEADLINE_MS);
	// Zero turns the fallback off.
	assert.equal(readFallbackDeadlineMs({ [FALLBACK_TIMEOUT_ENV]: "0" }), undefined);

	const input = { command: "bun run build" };
	const application = applyToolCallBudget(input, undefined, {
		fallbackDeadlineMs: readFallbackDeadlineMs({ [FALLBACK_TIMEOUT_ENV]: "0" }),
	});
	assert.equal(application.applied, false);
	assert.equal(input.timeout, undefined);
	assert.equal(application.budget, null);
	assert.match(application.reason, /turned off/);
});

test("a declared long timeout of the call survives the fallback", () => {
	const input = { command: "bun run build", timeout: 3_600 };
	const application = applyToolCallBudget(input, undefined, { fallbackDeadlineMs: 60_000 });
	assert.equal(application.applied, false);
	assert.equal(input.timeout, 3_600);
	assert.equal(application.budget?.source, "declared-timeout");
});

test("a declared plan outranks the fallback", () => {
	const input = { command: "bun test" };
	const facts = resolveScopeFacts(scopeWithPlan());
	const application = applyToolCallBudget(input, facts, { fallbackDeadlineMs: 60_000 });
	assert.equal(application.applied, true);
	assert.equal(application.budget?.source, "declared-plan");
	assert.equal(application.budget?.deadlineMs, 900_000);
	assert.equal(input.timeout, 901);
});

test("a tool other than bash is untouched", () => {
	const input = { command: "read the file" };
	const facts = resolveScopeFacts(scopeWithPlan());
	const application = applyToolCallBudgetForTool("read", input, facts);
	assert.equal(application.applied, false);
	assert.equal(input.timeout, undefined);
	assert.match(application.reason, /only the bash tool/);
});

test("the SSH guard never shortens a timeout that is already there", () => {
	// The budget of the request is the declared fact, so the guard of the
	// SSH command keeps it.
	assert.equal(sshGuardTimeoutSeconds(901, 300), 901);
	assert.equal(sshGuardTimeoutSeconds(45, 300), 45);
	// A call without a timeout gets the default of the guard.
	assert.equal(sshGuardTimeoutSeconds(undefined, 300), 300);
});
