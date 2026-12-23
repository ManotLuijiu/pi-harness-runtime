/**
 * The quota of an exhausted MiniMax Token Plan in a compaction.
 *
 * The compaction of the context asks the provider for a summary, and the
 * exhausted plan answers that request with the same payload as a failed
 * turn. Pi retries the compaction itself, so only the final failure - the
 * one Pi does not retry any more - belongs to the harness.
 *
 * That final failure is the failure of the quota: it belongs to the same
 * recovery as the failure of a turn, it reuses the one capture of the
 * funnel, and it produces one countdown. A compaction that repeats while
 * the quota is known to be exhausted produces no second countdown.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { compactionQuotaFailure } from "../harness/quota-exhaustion-message.ts";
import { classifyProviderFailure } from "../harness/provider-failure.ts";
import { createProviderRecoveryController } from "../harness/provider-recovery.ts";
import { ProviderRecoveryRuntime } from "../harness/provider-recovery-runtime.ts";
import { createPendingActionRegistry } from "../harness/pending-actions.ts";

const MINUTE = 60_000;

/** The payload of the incident: the plan of the account is exhausted. */
const PAYLOAD_2067 = `{"type":"error","error":{"type":"rate_limit_error","code":2067,"message":"The Token Plan usage limit has been reached. Please upgrade your plan or buy credits to continue using the model. (2067)"}}`;

const indexSource = readFileSync(new URL("../index.ts", import.meta.url), "utf8");
const quotaMessageSource = readFileSync(
	new URL("../harness/quota-exhaustion-message.ts", import.meta.url),
	"utf8",
);

/**
 * A clock that owns the timers of the runtime.
 *
 * The timers only run when the test asks for it, so the suite never waits
 * and the count of the timers is exact.
 */
function createFakeClock(start = 1_000_000) {
	let now = start;
	let sequence = 0;
	const timers = new Map();

	return {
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
	};
}

/**
 * A runtime with a fake clock, a fresh registry and a fresh controller.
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

test("the final failure of the compaction is the failure of the quota", () => {
	const failure = compactionQuotaFailure({
		errorMessage: PAYLOAD_2067,
		willRetry: false,
		sessionId: "s-1",
	});

	assert.ok(failure, "the failure of the compaction reaches the quota path");
	assert.equal(failure.failure.kind, "usage-exhausted", "the plan is exhausted");
	assert.equal(failure.failure.code, "2067", "the code is kept");
	assert.equal(failure.provider, "minimax", "the provider is the plan");
	assert.equal(
		failure.failureKey,
		"compaction:s-1:2067:0",
		"the failure of a compaction has a key of its own",
	);
});

test("the retry of Pi is the handling of Pi", () => {
	assert.equal(
		compactionQuotaFailure({
			errorMessage: PAYLOAD_2067,
			willRetry: true,
			sessionId: "s-1",
		}),
		null,
		"a compaction that Pi retries is not taken over",
	);
});

test("a compaction that failed with another failure is not the quota", () => {
	assert.equal(
		compactionQuotaFailure({
			errorMessage: "429 Too Many Requests",
			willRetry: false,
			sessionId: "s-1",
		}),
		null,
		"an ordinary rate limit is not the failure of this plan",
	);
	assert.equal(
		compactionQuotaFailure({
			errorMessage: "503 Service Unavailable: the provider is overloaded",
			willRetry: false,
			sessionId: "s-1",
		}),
		null,
		"an overload is not the failure of this plan",
	);
	assert.equal(
		compactionQuotaFailure({ willRetry: false, sessionId: "s-1" }),
		null,
		"a compaction without an error is not a failure of the quota",
	);
});

test("the failure of the compaction produces exactly one countdown", () => {
	const clock = createFakeClock();
	const resetAt = clock.now() + 30 * MINUTE;
	const { runtime, actions, clock: _clock } = createRuntime(clock, {
		quotaResetEvidence: () => ({
			provider: "minimax",
			window: "h5",
			resetAt,
			observedAt: clock.now(),
		}),
	});

	const failure = compactionQuotaFailure({
		errorMessage: PAYLOAD_2067,
		willRetry: false,
		sessionId: "s-1",
	});
	runtime.noteFailure(failure.failure, failure.failureKey, {
		provider: failure.provider,
		boundedEligible: true,
		piRetryOutcome: "not-retried",
	});
	runtime.noteSettled();

	const row = actions.get("provider-recovery");
	assert.ok(row, "the countdown of the reset is visible");
	assert.equal(row.provider, "minimax", "the row names the provider");
	assert.equal(clock.pendingTimers, 1, "one countdown, one timer");
});

test("a repeated compaction failure produces no second countdown", () => {
	const clock = createFakeClock();
	const resetAt = clock.now() + 30 * MINUTE;
	const { runtime, actions } = createRuntime(clock, {
		quotaResetEvidence: () => ({
			provider: "minimax",
			window: "h5",
			resetAt,
			observedAt: clock.now(),
		}),
	});

	const note = () => {
		const failure = compactionQuotaFailure({
			errorMessage: PAYLOAD_2067,
			willRetry: false,
			sessionId: "s-1",
		});
		runtime.noteFailure(failure.failure, failure.failureKey, {
			provider: failure.provider,
			boundedEligible: true,
			piRetryOutcome: "not-retried",
		});
		runtime.noteSettled();
	};

	note();
	note();

	assert.ok(actions.get("provider-recovery"), "the countdown stays visible");
	assert.equal(
		clock.pendingTimers,
		1,
		"a repeated compaction failure produces no second countdown",
	);
});

test("two compactions of one session have two failures of their own", () => {
	const first = compactionQuotaFailure({
		errorMessage: PAYLOAD_2067,
		willRetry: false,
		sessionId: "s-1",
		occurrence: 1,
	});
	const copy = compactionQuotaFailure({
		errorMessage: PAYLOAD_2067,
		willRetry: false,
		sessionId: "s-1",
		occurrence: 1,
	});
	const later = compactionQuotaFailure({
		errorMessage: PAYLOAD_2067,
		willRetry: false,
		sessionId: "s-1",
		occurrence: 2,
	});

	assert.equal(
		first.failureKey,
		copy.failureKey,
		"a copy of one failure keeps the identity of its occurrence",
	);
	assert.notEqual(
		first.failureKey,
		later.failureKey,
		"a later compaction of the same session has a failure of its own",
	);
});

test("a later compaction failure of the same session starts a new recovery cycle", () => {
	const clock = createFakeClock();
	const { runtime, controller } = createRuntime(clock);

	const note = (occurrence) => {
		const failure = compactionQuotaFailure({
			errorMessage: PAYLOAD_2067,
			willRetry: false,
			sessionId: "s-1",
			occurrence,
		});
		runtime.noteFailure(failure.failure, failure.failureKey, {
			provider: failure.provider,
			boundedEligible: true,
			piRetryOutcome: "not-retried",
		});
		runtime.noteSettled();
	};
	const attemptOfCycle = () =>
		controller.cycle({
			sessionId: "s-1",
			provider: "minimax",
			kind: "usage-exhausted",
		})?.attempt;

	note(1);
	assert.equal(attemptOfCycle(), 1, "the exhaustion of the plan starts the cycle");

	// The attempt of the cycle ran: the clock is past its deadline, so the
	// pending attempt no longer protects the cycle.
	clock.advance(30 * MINUTE);

	note(1);
	assert.equal(
		attemptOfCycle(),
		1,
		"a copy of the failure does not move the cycle",
	);

	note(2);
	assert.equal(
		attemptOfCycle(),
		2,
		"a later compaction starts a new attempt of the cycle",
	);
});

test("the handler of the compaction is the one of the funnel", () => {
	assert.match(
		indexSource,
		/onOptionalEvent<SessionCompactFailedEvent>\(\s*pi,\s*"session_compact_failed"/,
		"the handler of the compaction is registered by its name, so a core without the event stays safe",
	);
	assert.match(
		indexSource,
		/const compactionFailure = compactionQuotaFailure\(\{\s*errorMessage,\s*willRetry: event\.willRetry,\s*sessionId: activeSessionId,\s*occurrence: compactionOccurrence,\s*\}\);/,
		"the compaction reads the failure of the quota, with the number of its occurrence",
	);
	assert.match(
		indexSource,
		/onOptionalEvent<SessionBeforeCompactEvent>\(\s*pi,\s*"session_before_compact"/,
		"the number of the compactions is counted by its name, so a core without the event stays safe",
	);
	assert.match(
		indexSource,
		/compactionFailure\.failureKey/,
		"the failure of the compaction has a key of its own",
	);
	assert.match(
		indexSource,
		/quotaCaptureController\.begin\(compactionFailure\.provider\)/,
		"the compaction reuses the capture of the funnel",
	);
	assert.match(
		quotaMessageSource,
		/const failure = classifyProviderFailure\(text\)/,
		"the classification of the harness still decides the kind of the failure",
	);
});

test("the classification of the compaction is the classification of a turn", () => {
	const fromText = classifyProviderFailure(PAYLOAD_2067);
	const fromCompaction = compactionQuotaFailure({
		errorMessage: PAYLOAD_2067,
		willRetry: false,
		sessionId: "s-1",
	});

	assert.equal(fromCompaction?.failure.kind, fromText.kind, "the kind is the same");
	assert.equal(fromCompaction?.failure.code, fromText.code, "the code is the same");
	assert.equal(
		fromCompaction?.failure.provider,
		fromText.provider,
		"the provider is the same",
	);
});
