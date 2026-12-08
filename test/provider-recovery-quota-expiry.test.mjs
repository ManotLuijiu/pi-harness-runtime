/**
 * The expiry of the quota countdown.
 *
 * The deadline of a quota reset is an event and not a permission. The
 * runtime decides on its own whether the work continues, waits for a
 * blocker or stops, and it never asks the judge: the reset of a quota is a
 * fact of the provider, and the work that waits for it continues on its
 * own.
 *
 * The suite covers the three owners of a pause, the visible deferral of a
 * blocked recovery, the exactly-once dispatch of one deadline and the
 * refusal of a dispatcher that cannot send.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { classifyProviderFailure } from "../harness/provider-failure.ts";
import { createProviderRecoveryController } from "../harness/provider-recovery.ts";
import { ProviderRecoveryRuntime } from "../harness/provider-recovery-runtime.ts";
import { createPendingActionRegistry } from "../harness/pending-actions.ts";

const MINUTE = 60_000;

/** The failure of MiniMax that ran out of its plan. */
const USAGE_LIMIT = "MiniMax usage limit reached (2067)";

const runtimeSource = readFileSync(
	new URL("../harness/provider-recovery-runtime.ts", import.meta.url),
	"utf8",
);
const indexSource = readFileSync(new URL("../index.ts", import.meta.url), "utf8");

/**
 * A clock that owns the timers of the runtime.
 *
 * The timers are only run when the test asks for it, so the suite never
 * waits and the order of the events is exact.
 */
function createFakeClock(start = 1_000_000) {
	let now = start;
	let sequence = 0;
	const timers = new Map();

	const clock = {
		now: () => now,
		setTimeout(callback, delayMs) {
			sequence += 1;
			const handle = sequence;
			timers.set(handle, { callback, at: now + Math.max(0, delayMs) });
			return handle;
		},
		clearTimeout(handle) {
			timers.delete(handle);
		},
		advance(ms) {
			now += ms;
			return now;
		},
		get pendingTimers() {
			return timers.size;
		},
		nextDueAt() {
			const deadlines = Array.from(timers.values()).map((timer) => timer.at);
			return deadlines.length > 0 ? Math.min(...deadlines) : null;
		},
		runDue() {
			const due = Array.from(timers.entries()).filter(([, timer]) => timer.at <= now);
			for (const [handle, timer] of due) {
				timers.delete(handle);
				timer.callback();
			}
			return due.length;
		},
		runNext() {
			const dueAt = clock.nextDueAt();
			if (dueAt === null) return false;
			now = dueAt;
			clock.runDue();
			return true;
		},
	};

	return clock;
}

/** Let the pending microtasks of an awaited dispatch run. */
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

/**
 * A runtime with a fake clock, a fresh registry and a fresh controller.
 *
 * The session carries the owner of the current pause, because the owner
 * says what the pause is: a stop of the human, a wait for an answer or a
 * refusal of the judge.
 */
function createRuntime(clock, overrides = {}) {
	const actions = createPendingActionRegistry();
	const controller = createProviderRecoveryController({ now: () => clock.now() });
	const dispatched = [];
	const session = {
		id: "s-1",
		explicitlyPaused: false,
		pauseOwner: null,
		questionPending: false,
		sessionBusy: false,
	};

	const runtime = new ProviderRecoveryRuntime({
		controller,
		actions,
		recoveryActionId: "provider-recovery",
		blockedActionId: "provider-blocked",
		overloadActionId: "provider-overload-resume",
		maxAttempts: 4,
		now: () => clock.now(),
		setTimeout: (callback, delayMs) => clock.setTimeout(callback, delayMs),
		clearTimeout: (handle) => clock.clearTimeout(handle),
		context: () => ({
			sessionId: session.id,
			explicitlyPaused: session.explicitlyPaused,
			pauseOwner: session.pauseOwner,
			questionPending: session.questionPending,
			sessionBusy: session.sessionBusy,
		}),
		dispatch: (reason) => {
			dispatched.push(reason);
		},
		...overrides,
	});

	return { runtime, actions, controller, dispatched, session, clock };
}

test("the expiry of the h5 countdown continues the work without the judge", () => {
	const clock = createFakeClock();
	const resetAt = clock.now() + 30 * MINUTE;
	const { runtime, actions, dispatched } = createRuntime(clock, {
		quotaResetEvidence: () => ({
			provider: "minimax",
			window: "h5",
			resetAt,
			observedAt: clock.now(),
		}),
	});
	runtime.noteFailure(classifyProviderFailure(USAGE_LIMIT), "quota", {
		provider: "minimax",
		boundedEligible: true,
	});
	runtime.noteSettled();
	assert.ok(actions.get("provider-recovery"), "the countdown of the reset is visible");

	clock.advance(60 * MINUTE);
	clock.runDue();
	assert.deepEqual(dispatched, ["provider-recovery"], "the work continues on its own");
	assert.equal(actions.get("provider-recovery"), null, "the row of the recovery is over");
});

test("the expiry of the weekly countdown continues the work without the judge", () => {
	const clock = createFakeClock();
	const { runtime, actions, dispatched } = createRuntime(clock);
	assert.equal(runtime.scheduleWeeklyReset(clock.now() + 30 * MINUTE, "minimax"), true);

	clock.advance(60 * MINUTE);
	clock.runDue();
	assert.deepEqual(dispatched, ["provider-recovery"], "the weekly work continues on its own");
	assert.equal(actions.get("provider-recovery"), null, "the row of the recovery is over");
});

test("a stop of the human cancels the recovery of the quota", () => {
	const clock = createFakeClock();
	const { runtime, actions, dispatched, session } = createRuntime(clock);
	session.explicitlyPaused = true;
	session.pauseOwner = "user";
	runtime.scheduleWeeklyReset(clock.now() + 30 * MINUTE, "minimax");

	clock.advance(60 * MINUTE);
	clock.runDue();
	assert.deepEqual(dispatched, [], "a stop of the human is never overridden");
	assert.equal(actions.get("provider-recovery"), null, "the recovery is over");
});

test("a wait for an answer defers the recovery and keeps it visible", async () => {
	const clock = createFakeClock();
	const { runtime, actions, dispatched, session } = createRuntime(clock);
	session.explicitlyPaused = true;
	session.pauseOwner = "question";
	session.questionPending = true;
	runtime.scheduleWeeklyReset(clock.now() + 30 * MINUTE, "minimax");

	clock.advance(60 * MINUTE);
	clock.runDue();
	await tick();
	assert.deepEqual(dispatched, [], "the answer of the human is still missing");

	const row = actions.get("provider-recovery");
	assert.ok(row, "the deferred recovery stays visible");
	assert.equal(row.state, "queued", "the deferred recovery waits for its event");
	assert.match(row.reason, /question/);

	// The question is answered: the recovery waits for no one else.
	session.questionPending = false;
	const sent = await runtime.reconsiderDeferredQuota();
	assert.equal(sent, true, "the recovery goes out when the blocker is gone");
	assert.deepEqual(dispatched, ["provider-recovery"]);
	assert.equal(actions.get("provider-recovery"), null);
});

test("a refusal of the judge defers the recovery and never cancels it", async () => {
	const clock = createFakeClock();
	const { runtime, actions, dispatched, session } = createRuntime(clock);
	session.explicitlyPaused = true;
	session.pauseOwner = "refusal";
	runtime.scheduleWeeklyReset(clock.now() + 30 * MINUTE, "minimax");

	clock.advance(60 * MINUTE);
	clock.runDue();
	await tick();
	assert.deepEqual(dispatched, [], "the approval of the human is still missing");

	const row = actions.get("provider-recovery");
	assert.ok(row, "the refusal keeps the recovery visible");
	assert.equal(row.state, "queued");
	assert.match(row.reason, /refusal/);
});

test("a refused dispatch defers the recovery instead of losing it", async () => {
	const clock = createFakeClock();
	const dispatched = [];
	let refuse = true;
	const { runtime, actions } = createRuntime(clock, {
		dispatch: (reason) => {
			if (refuse) return { dispatched: false, reason: "the session is busy" };
			dispatched.push(reason);
			return { dispatched: true };
		},
	});
	runtime.scheduleWeeklyReset(clock.now() + 30 * MINUTE, "minimax");

	clock.advance(60 * MINUTE);
	clock.runDue();
	await tick();
	assert.deepEqual(dispatched, [], "the refused resume was not sent");

	const row = actions.get("provider-recovery");
	assert.ok(row, "the recovery waits for the next chance");
	assert.equal(row.state, "queued");
	assert.match(row.reason, /busy/);

	// The session is free now: the recovery goes out.
	refuse = false;
	const sent = await runtime.reconsiderDeferredQuota();
	assert.equal(sent, true);
	assert.deepEqual(dispatched, ["provider-recovery"]);
	assert.equal(actions.get("provider-recovery"), null);
});

test("a dispatch that throws defers the recovery instead of losing it", async () => {
	const clock = createFakeClock();
	const { runtime, actions } = createRuntime(clock, {
		dispatch: () => {
			throw new Error("the transport is gone");
		},
	});
	runtime.scheduleWeeklyReset(clock.now() + 30 * MINUTE, "minimax");

	clock.advance(60 * MINUTE);
	clock.runDue();
	await tick();

	const row = actions.get("provider-recovery");
	assert.ok(row, "the recovery waits for the next chance");
	assert.equal(row.state, "queued");
	assert.match(row.reason, /transport is gone/);
});

test("the recovery of one deadline is dispatched once", async () => {
	const clock = createFakeClock();
	const { runtime, dispatched } = createRuntime(clock);
	runtime.scheduleWeeklyReset(clock.now() + 30 * MINUTE, "minimax");

	clock.advance(60 * MINUTE);
	clock.runDue();
	assert.deepEqual(dispatched, ["provider-recovery"]);

	// A second event that unblocks the work does not dispatch the same
	// deadline a second time.
	await runtime.reconsiderDeferredQuota();
	assert.deepEqual(dispatched, ["provider-recovery"], "one deadline is one resume");
});

test("the expiry of the quota sends the marked resume and asks the judge for nothing", () => {
	assert.match(
		indexSource,
		/dispatch: async \(reason\) => \{[\s\S]{0,1200}?queueAutoResume\(\s*reason,\s*PROVIDER_OVERLOAD_RESUME_PROMPT,\s*"followUp",?\s*\)/,
		"the expiry continues the work through the marked resume",
	);
	assert.doesNotMatch(
		runtimeSource,
		/evaluatePendingQuestion|askTheJudge|askJudge/,
		"the runtime never asks the judge about a reset of the quota",
	);
});

test("the dispatch of a deadline is claimed by the session, the provider and the deadline", () => {
	assert.match(
		runtimeSource,
		/return `\$\{params\.sessionId\}\|\$\{params\.provider \?\? ""\}\|\$\{params\.dueAt \?\? ""\}`;/,
		"the claim names the deadline that ran already",
	);
	assert.match(
		runtimeSource,
		/if \(this\.quotaDispatchClaims\.has\(claim\)\) \{[\s\S]{0,300}?already dispatched for this deadline/,
		"a deadline that ran already is not dispatched again",
	);
});

test("a deferred recovery is reconsidered on the events that resolve a blocker", () => {
	// The answer of the question releases the pause of that question.
	assert.match(
		indexSource,
		/releaseQuestionPause\(requestId\)[\s\S]{0,900}?reconsiderDeferredQuota\(\)/,
		"the answer of the question brings the recovery back",
	);
	// The approval of the human releases the pause of the refusal.
	assert.match(
		indexSource,
		/releaseApprovedPause[\s\S]{0,2000}?reconsiderDeferredQuota\(\)/,
		"the approval of the human brings the recovery back",
	);
	// The session that was busy settles again.
	assert.match(
		indexSource,
		/noteSettled\(\)[\s\S]{0,400}?reconsiderDeferredQuota\(\)/,
		"the idle session brings the recovery back",
	);
	// The human takes the work back.
	assert.match(
		indexSource,
		/resumeIntake\(\)[\s\S]{0,400}?reconsiderDeferredQuota\(\)/,
		"the resume of the human brings the recovery back",
	);
});
