/**
 * The quota exhaustion that a capture observed.
 *
 * The suite covers the flow that was missing: a capture of the quota that
 * shows an empty allowance arms the countdown of the recovery, without a
 * failed request and without a second timer. It also covers the facts the
 * countdown depends on - the capture is fresh, it belongs to the provider,
 * it observed the window, and the window is really empty.
 *
 * The clock and the timers are injected, so every deadline of this suite is
 * exact and no test waits for real time.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
	capturedQuotaReset,
	isCaptureSource,
} from "../harness/quota-capture-exhaustion.ts";
import { QuotaCaptureController } from "../harness/quota-capture.ts";
import { createProviderRecoveryController } from "../harness/provider-recovery.ts";
import { ProviderRecoveryRuntime } from "../harness/provider-recovery-runtime.ts";
import { createPendingActionRegistry } from "../harness/pending-actions.ts";

const DAY = 86_400_000;
const MINUTE = 60_000;

/**
 * A clock that owns the timers of the runtime.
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
		runDue() {
			const due = Array.from(timers.entries()).filter(
				([, timer]) => timer.at <= now,
			);
			for (const [handle, timer] of due) {
				timers.delete(handle);
				timer.callback();
			}
			return due.length;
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
		quotaResetBufferMs: 0,
		now: () => clock.now(),
		setTimeout: (callback, delayMs) => clock.setTimeout(callback, delayMs),
		clearTimeout: (handle) => clock.clearTimeout(handle),
		context: () => ({
			sessionId: session.id,
			explicitlyPaused: session.explicitlyPaused,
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

/**
 * The row of a capture that observed the quota of a provider.
 */
function captureRow(clock, overrides = {}) {
	return {
		synced_at: new Date(clock.now()).toISOString(),
		provider: "minimax",
		source: "scrape",
		...overrides,
	};
}

// --- the selector ----------------------------------------------------------

test("a capture that shows an empty weekly window names its reset", () => {
	const clock = createFakeClock();
	const row = captureRow(clock, {
		weekly_used_pct: 100,
		weekly_resets_at_epoch: clock.now() + 2 * DAY,
	});
	const evidence = capturedQuotaReset("minimax", row, clock.now());
	assert.equal(evidence?.window, "weekly");
	assert.equal(evidence?.resetAt, clock.now() + 2 * DAY);
	assert.equal(evidence?.provider, "minimax");
	assert.equal(evidence?.observedAt, clock.now());
});

test("a capture that shows an empty five-hour window names its reset", () => {
	const clock = createFakeClock();
	const row = captureRow(clock, {
		h5_used_pct: 100,
		h5_resets_at_epoch: clock.now() + 3 * 60 * MINUTE,
	});
	const evidence = capturedQuotaReset("minimax", row, clock.now());
	assert.equal(evidence?.window, "h5");
	assert.equal(evidence?.resetAt, clock.now() + 3 * 60 * MINUTE);
});

test("two empty windows wait for the later reset", () => {
	const clock = createFakeClock();
	const row = captureRow(clock, {
		h5_used_pct: 100,
		h5_resets_at_epoch: clock.now() + 2 * 60 * MINUTE,
		weekly_used_pct: 100,
		weekly_resets_at_epoch: clock.now() + 2 * DAY,
	});
	const evidence = capturedQuotaReset("minimax", row, clock.now());
	assert.equal(evidence?.window, "weekly");
	assert.equal(evidence?.resetAt, clock.now() + 2 * DAY);
});

test("a window that is nearly empty is not an empty window", () => {
	const clock = createFakeClock();
	const row = captureRow(clock, {
		weekly_used_pct: 95,
		weekly_resets_at_epoch: clock.now() + 2 * DAY,
	});
	assert.equal(capturedQuotaReset("minimax", row, clock.now()), undefined);
});

test("a capture of another provider proves nothing", () => {
	const clock = createFakeClock();
	const row = captureRow(clock, {
		weekly_used_pct: 100,
		weekly_resets_at_epoch: clock.now() + 2 * DAY,
	});
	assert.equal(capturedQuotaReset("openai", row, clock.now()), undefined);
});

test("a stale capture proves nothing", () => {
	const clock = createFakeClock();
	const row = captureRow(clock, {
		synced_at: new Date(clock.now() - 31 * MINUTE).toISOString(),
		weekly_used_pct: 100,
		weekly_resets_at_epoch: clock.now() + 2 * DAY,
	});
	assert.equal(capturedQuotaReset("minimax", row, clock.now()), undefined);
});

test("a signal of the TUI is not a capture of the quota", () => {
	const clock = createFakeClock();
	const row = captureRow(clock, {
		source: "tui-signal",
		weekly_used_pct: 100,
		weekly_resets_at_epoch: clock.now() + 2 * DAY,
	});
	assert.equal(capturedQuotaReset("minimax", row, clock.now()), undefined);
	assert.equal(isCaptureSource("tui-signal"), false);
	assert.equal(isCaptureSource("manual"), false);
	assert.equal(isCaptureSource("scrape"), true);
});

test("an empty window without a usable reset proves nothing", () => {
	const clock = createFakeClock();
	const row = captureRow(clock, { weekly_used_pct: 100 });
	assert.equal(capturedQuotaReset("minimax", row, clock.now()), undefined);
	const past = captureRow(clock, {
		weekly_used_pct: 100,
		weekly_resets_at_epoch: clock.now() - MINUTE,
	});
	assert.equal(capturedQuotaReset("minimax", past, clock.now()), undefined);
});

// --- the countdown of the runtime ------------------------------------------

test("a capture that shows an empty allowance arms the countdown of the recovery", () => {
	const clock = createFakeClock();
	const row = captureRow(clock, {
		weekly_used_pct: 100,
		weekly_resets_at_epoch: clock.now() + 2 * DAY,
	});
	const { runtime, actions, dispatched } = createRuntime(clock, {
		captureResetEvidence: (provider) => capturedQuotaReset(provider, row, clock.now()),
	});

	const armed = runtime.scheduleQuotaResetFromCapture("minimax");

	assert.equal(armed, true);
	const pending = actions.get("provider-recovery");
	assert.equal(pending?.state, "scheduled");
	assert.equal(pending?.dueAt, clock.now() + 2 * DAY);
	assert.equal(pending?.provider, "minimax");
	assert.match(pending?.reason ?? "", /weekly quota exhausted/);
	// No failed request happened, and nothing was dispatched.
	assert.equal(dispatched.length, 0);
});

test("a capture without an empty allowance arms nothing", () => {
	const clock = createFakeClock();
	const row = captureRow(clock, {
		weekly_used_pct: 40,
		weekly_resets_at_epoch: clock.now() + 2 * DAY,
	});
	const { runtime, actions, dispatched } = createRuntime(clock, {
		captureResetEvidence: (provider) => capturedQuotaReset(provider, row, clock.now()),
	});

	assert.equal(runtime.scheduleQuotaResetFromCapture("minimax"), false);
	assert.equal(actions.get("provider-recovery"), null);
	assert.equal(dispatched.length, 0);
});

test("the countdown of the recovery of another provider is not replaced", () => {
	const clock = createFakeClock();
	const row = captureRow(clock, {
		weekly_used_pct: 100,
		weekly_resets_at_epoch: clock.now() + 2 * DAY,
	});
	const { runtime, actions } = createRuntime(clock, {
		captureResetEvidence: (provider) => capturedQuotaReset(provider, row, clock.now()),
	});
	actions.register({
		id: "provider-recovery",
		sessionId: "s-1",
		owner: "provider-recovery",
		kind: "retry",
		state: "scheduled",
		dueAt: clock.now() + MINUTE,
		provider: "openai",
		reason: "openai failed",
	});

	assert.equal(runtime.scheduleQuotaResetFromCapture("minimax"), false);
	assert.equal(actions.get("provider-recovery")?.provider, "openai");
});

test("the countdown gives the work one probe when the allowance came back", () => {
	const clock = createFakeClock();
	const row = captureRow(clock, {
		weekly_used_pct: 100,
		weekly_resets_at_epoch: clock.now() + 2 * DAY,
	});
	const { runtime, actions, dispatched } = createRuntime(clock, {
		captureResetEvidence: (provider) => capturedQuotaReset(provider, row, clock.now()),
	});
	runtime.scheduleQuotaResetFromCapture("minimax");

	// The window is not empty any more when the countdown reaches its end.
	row.weekly_used_pct = 20;
	clock.advance(2 * DAY);
	clock.runDue();

	assert.deepEqual(dispatched, ["provider-recovery"]);
	assert.equal(actions.get("provider-recovery"), null);
});

test("the countdown waits for a later reset that a new capture names", () => {
	const clock = createFakeClock();
	const row = captureRow(clock, {
		weekly_used_pct: 100,
		weekly_resets_at_epoch: clock.now() + 2 * DAY,
	});
	const { runtime, actions, dispatched } = createRuntime(clock, {
		captureResetEvidence: (provider) => capturedQuotaReset(provider, row, clock.now()),
	});
	runtime.scheduleQuotaResetFromCapture("minimax");

	// The week moved: the window is still empty and it resets later.
	clock.advance(2 * DAY);
	row.synced_at = new Date(clock.now()).toISOString();
	row.weekly_resets_at_epoch = clock.now() + 3 * DAY;
	clock.runDue();

	assert.deepEqual(dispatched, []);
	assert.equal(actions.get("provider-recovery")?.dueAt, clock.now() + 3 * DAY);
});

// --- the capture gate ------------------------------------------------------

test("a failed capture does not certify its own write", async () => {
	const now = 1_700_000_000_000;
	const controller = new QuotaCaptureController({
		capture: async () => false,
		now: () => now,
	});
	controller.begin("minimax");
	await controller.wait();

	const syncedAt = new Date(now + 1_000).toISOString();
	assert.equal(controller.allowsEvidence("minimax", syncedAt), false);
	// A capture that worked replaces the failed outcome.
	controller.noteSuccess("minimax");
	assert.equal(controller.allowsEvidence("minimax", syncedAt), true);
});

// --- the wiring of the harness ---------------------------------------------

test("the harness reconciles the countdown from the capture of the quota", () => {
	const source = readFileSync(new URL("../index.ts", import.meta.url), "utf8");

	assert.match(source, /reconcileQuotaResetFromCapture\(provider, record\)/);
	assert.match(source, /captureResetEvidence: \(provider\) => \{/);
	assert.match(source, /capturedQuotaReset\(provider, mirror, Date\.now\(\)\)/);
	// A signal of the TUI is not a capture and arms nothing.
	assert.match(source, /if \(!isCaptureSource\(record\.source\)\) return;/);
});
