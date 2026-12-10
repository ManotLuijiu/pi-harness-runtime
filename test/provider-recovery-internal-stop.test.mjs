/**
 * The stops of the harness and the recovery of a quota.
 *
 * A stop of the harness is not a stop of the human. The harness stops a
 * turn that carried nothing but an obsolete control message, and the guard
 * of a repetition stops a run that repeats itself. In both cases the human
 * cancelled nothing, so a quota that is exhausted keeps waiting for its
 * reset and the recovery of that quota stays owed.
 *
 * The suite covers the narrow cancellation of the runtime, the three
 * places of index.ts that use it, and the facts of the stops that the
 * harness keeps about the run that is going.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { createProviderRecoveryController } from "../harness/provider-recovery.ts";
import { ProviderRecoveryRuntime } from "../harness/provider-recovery-runtime.ts";
import { createPendingActionRegistry } from "../harness/pending-actions.ts";
import {
	clearInternalControlTurnStop,
	markInternalControlTurnStop,
	readInternalControlTurnStop,
} from "../harness/run-stop.ts";

const MINUTE = 60_000;

const indexSource = readFileSync(new URL("../index.ts", import.meta.url), "utf8");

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
			timers.set(sequence, {
				callback,
				at: now + Math.max(0, delayMs),
			});
			return sequence;
		},
		clearTimeout(handle) {
			timers.delete(handle);
		},
		advance(ms) {
			now += ms;
			return now;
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

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

/**
 * A runtime with a fake clock, a fresh registry and a fresh controller.
 */
function createRuntime(clock) {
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
	});

	return { runtime, actions, dispatched, session };
}

test("the stop of the harness keeps the countdown of the quota", () => {
	const clock = createFakeClock();
	const { runtime, actions, dispatched } = createRuntime(clock);
	runtime.scheduleWeeklyReset(clock.now() + 30 * MINUTE, "minimax");
	assert.equal(runtime.hasPendingRecovery, true, "the countdown waits for the reset");

	// The harness stopped the run itself: the human cancelled nothing.
	runtime.cancelProviderResumes();

	assert.equal(
		runtime.hasPendingRecovery,
		true,
		"the countdown of the quota waits for its reset",
	);
	assert.ok(
		actions.get("provider-recovery"),
		"the countdown of the quota stays visible",
	);

	clock.advance(60 * MINUTE);
	clock.runDue();
	assert.deepEqual(
		dispatched,
		["provider-recovery"],
		"the work continues when the quota is reset",
	);
});

test("the stop of the harness keeps a deferred recovery of the quota", async () => {
	const clock = createFakeClock();
	const { runtime, actions, dispatched, session } = createRuntime(clock);
	session.explicitlyPaused = true;
	session.pauseOwner = "question";
	session.questionPending = true;
	runtime.scheduleWeeklyReset(clock.now() + 30 * MINUTE, "minimax");

	clock.advance(60 * MINUTE);
	clock.runDue();
	await tick();
	assert.equal(runtime.hasDeferredQuotaRecovery, true, "the recovery waits");

	runtime.cancelProviderResumes();

	assert.equal(
		runtime.hasDeferredQuotaRecovery,
		true,
		"the deferred recovery of the quota stays owed",
	);
	assert.ok(actions.get("provider-recovery"), "the recovery stays visible");

	session.questionPending = false;
	const sent = await runtime.reconsiderDeferredQuota();
	assert.equal(sent, true, "the recovery goes out when the blocker is gone");
	assert.deepEqual(dispatched, ["provider-recovery"]);
});

test("the stop of the harness cancels the automatic resume of the overload", () => {
	const clock = createFakeClock();
	const { runtime, actions } = createRuntime(clock);
	assert.equal(runtime.scheduleOverloadResume(), true, "the overload counts down");
	assert.equal(runtime.hasPendingOverload, true, "the resume of the overload waits");

	runtime.cancelProviderResumes();

	assert.equal(
		runtime.hasPendingOverload,
		false,
		"the resume of the overload is dead",
	);
	assert.equal(
		actions.get("provider-overload-resume"),
		null,
		"the row of the overload is over",
	);
});

test("the stop of the human cancels the recovery of the quota", () => {
	const clock = createFakeClock();
	const { runtime, actions, dispatched } = createRuntime(clock);
	runtime.scheduleWeeklyReset(clock.now() + 30 * MINUTE, "minimax");

	// The human took the work back.
	runtime.cancel();

	assert.equal(runtime.hasPendingRecovery, false, "the countdown is over");
	assert.equal(
		actions.get("provider-recovery"),
		null,
		"the row of the recovery is over",
	);
	clock.advance(60 * MINUTE);
	clock.runDue();
	assert.deepEqual(dispatched, [], "a stop of the human is never overridden");
});

test("the fact of an internal stop is read and not taken", () => {
	clearInternalControlTurnStop();
	assert.equal(readInternalControlTurnStop(), false, "no run was stopped");

	markInternalControlTurnStop();
	assert.equal(
		readInternalControlTurnStop(),
		true,
		"the boundary of the run reads the fact",
	);
	assert.equal(
		readInternalControlTurnStop(),
		true,
		"the end of the run reads the fact as well",
	);

	// The start of the next run forgets it.
	clearInternalControlTurnStop();
	assert.equal(
		readInternalControlTurnStop(),
		false,
		"the next run does not inherit the fact",
	);
});

test("the guard stop and the internal stop keep the recovery of the quota", () => {
	// The guard of the repetition stopped the run.
	const guardStop = indexSource.slice(
		indexSource.indexOf('if (stop === "guard")'),
		indexSource.indexOf('if (stop === "internal")'),
	);
	assert.match(
		guardStop,
		/providerRecoveryRuntime\?\.cancelProviderResumes\(\)/,
		"the guard stop keeps the recovery of the quota",
	);
	assert.doesNotMatch(
		guardStop,
		/providerRecoveryRuntime\?\.cancel\(\)/,
		"the guard stop does not cancel the recovery of the quota",
	);

	// The harness stopped the run itself.
	const internalStop = indexSource.slice(
		indexSource.indexOf('if (stop === "internal")'),
		indexSource.indexOf('if (stop === "human")'),
	);
	assert.match(
		internalStop,
		/providerRecoveryRuntime\?\.cancelProviderResumes\(\)/,
		"the internal stop keeps the recovery of the quota",
	);
	assert.doesNotMatch(
		internalStop,
		/providerRecoveryRuntime\?\.cancel\(\)/,
		"the internal stop does not cancel the recovery of the quota",
	);

	// The stop of the human ends every pending resume.
	const humanStop = indexSource.slice(
		indexSource.indexOf('if (stop === "human")'),
		indexSource.indexOf('if (stop === "human")') + 900,
	);
	assert.match(
		humanStop,
		/providerRecoveryRuntime\?\.cancel\(\)/,
		"the stop of the human cancels everything",
	);
});

test("the end of the run tells a stop of the harness from the Escape of the human", () => {
	const marker = indexSource.indexOf("const abortedRun =");
	assert.notEqual(marker, -1, "the end of the run reads the abort of the run");
	const settled = indexSource.slice(marker, marker + 2000);
	assert.match(
		settled,
		/readInternalControlTurnStop\(\) \|\| repetitionGuard\.stoppedByGuard\(\)/,
		"the end of the run reads the facts of the stops",
	);
	assert.match(
		settled,
		/providerRecoveryRuntime\?\.cancelProviderResumes\(\)/,
		"a stop of the harness keeps the recovery of the quota",
	);
	assert.match(
		settled,
		/providerRecoveryRuntime\?\.cancel\(\)/,
		"the Escape of the human cancels everything",
	);
});
