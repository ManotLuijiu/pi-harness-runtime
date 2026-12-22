/**
 * The question that blocks the recovery of an exhausted quota.
 *
 * A quota that is exhausted waits for its reset, and the work that waits
 * for it is visible in the row of the pending action. A row that says only
 * "a question waits" does not say which question blocks the work and does
 * not say where to answer it, so the deferred recovery names the question
 * and the path on which it can be answered.
 *
 * The path is truthful: a direct reply in Pi always answers a question,
 * and the buttons of a channel exist only when the delivery of the
 * question is proven.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
	ProviderRecoveryRuntime,
	pendingQuestionIdentity,
	questionBlockerReason,
} from "../harness/provider-recovery-runtime.ts";
import { createProviderRecoveryController } from "../harness/provider-recovery.ts";
import { createPendingActionRegistry } from "../harness/pending-actions.ts";

const MINUTE = 60_000;

const indexSource = readFileSync(new URL("../index.ts", import.meta.url), "utf8");
const runtimeSource = readFileSync(
	new URL("../harness/provider-recovery-runtime.ts", import.meta.url),
	"utf8",
);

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

/** Let the pending microtasks of an awaited dispatch run. */
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

/**
 * A runtime with a fake clock, a fresh registry and a fresh controller.
 */
function createRuntime(clock, overrides = {}) {
	const actions = createPendingActionRegistry();
	const controller = createProviderRecoveryController({ now: () => clock.now() });
	const dispatched = [];
	const logs = [];
	const session = {
		id: "s-1",
		explicitlyPaused: false,
		pauseOwner: null,
		questionPending: false,
		pendingQuestion: null,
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
			...(session.pendingQuestion
				? { pendingQuestion: session.pendingQuestion }
				: {}),
			sessionBusy: session.sessionBusy,
		}),
		dispatch: (reason) => {
			dispatched.push(reason);
		},
		log: (message) => {
			logs.push(message);
		},
		...overrides,
	});

	return { runtime, actions, controller, dispatched, logs, session, clock };
}

test("the identity of the question names the question and the path", () => {
	const identity = pendingQuestionIdentity({
		requestId: "q-1",
		sessionId: "s-1",
		state: "pending",
		deliveryState: { telegram: { delivered: true } },
	});

	assert.ok(identity, "a pending question has an identity");
	assert.equal(identity.id, "q-1", "the identity is the identity of the question");
	assert.equal(identity.owner, "s-1", "the owner is the session of the question");
	assert.equal(
		identity.answerPath,
		"answer it in Pi, the buttons in Telegram",
		"a delivered channel is named, and Pi always answers",
	);
});

test("a channel that did not receive the question is not named", () => {
	const identity = pendingQuestionIdentity({
		requestId: "q-2",
		state: "pending",
		deliveryState: { telegram: { delivered: false, error: "no channel" } },
	});

	assert.equal(
		identity?.answerPath,
		"answer it in Pi",
		"a question that was not delivered is answered in Pi",
	);
});

test("a question that is not pending is no question", () => {
	assert.equal(
		pendingQuestionIdentity({
			requestId: "q-3",
			state: "answered",
		}),
		null,
		"a closed question blocks nothing",
	);
	assert.equal(
		pendingQuestionIdentity({ state: "pending" }),
		null,
		"a question without an identity is no identity",
	);
	assert.equal(pendingQuestionIdentity(null), null, "no question is no identity");
});

test("the reason of the blocker names the question", () => {
	assert.equal(
		questionBlockerReason({
			id: "q-1",
			owner: "s-1",
			answerPath: "answer it in Pi",
		}),
		"a question waits for the user (q-1 of s-1): answer it in Pi",
		"the blocker names the question and the path",
	);
	assert.equal(
		questionBlockerReason(null),
		"a question waits for the user",
		"a question without an identity keeps the plain reason",
	);
});

test("the deferred recovery names the question in its row and in its log", async () => {
	const clock = createFakeClock();
	const { runtime, actions, dispatched, logs, session } = createRuntime(clock);
	session.questionPending = true;
	session.pendingQuestion = {
		id: "q-1",
		owner: "s-1",
		answerPath: "answer it in Pi, the buttons in Telegram",
	};
	runtime.scheduleWeeklyReset(clock.now() + 30 * MINUTE, "minimax");

	clock.advance(60 * MINUTE);
	clock.runDue();
	await tick();

	assert.deepEqual(dispatched, [], "the work waits for the answer");
	const row = actions.get("provider-recovery");
	assert.ok(row, "the deferred recovery stays visible");
	assert.equal(row.state, "queued", "the deferred recovery waits for its event");
	assert.match(
		row.reason,
		/quota reset reached; deferred:/,
		"the row says that the reset is over",
	);
	assert.match(row.reason, /q-1/, "the row names the question");
	assert.match(row.reason, /answer it in Pi/, "the row names the path of the answer");
	assert.ok(
		logs.some((line) => line.includes("q-1") && line.includes("deferred")),
		"the diagnostic of the recovery names the question",
	);
});

test("the recovery reads the question from the session", () => {
	assert.match(
		indexSource,
		/const question = pendingQuestionOfSession\(\);/,
		"the recovery context reads the question of the session",
	);
	assert.match(
		indexSource,
		/\.\.\.\(question \? \{ pendingQuestion: question \} : \{\}\)/,
		"the question of the session belongs to the state of the recovery",
	);
	assert.match(
		indexSource,
		/pendingQuestionIdentity\(\s*sharedState\.pqController\?\.getCurrentQuestion\?\.\(\) \?\? null,/,
		"the identity of the question comes from the controller of the questions",
	);
	assert.match(
		runtimeSource,
		/reason: questionBlockerReason\(state\.current\.pendingQuestion\)/,
		"the deferral names the question that waits",
	);
	assert.match(
		runtimeSource,
		/if \(state\.current\.questionPending\)/,
		"the gate of the question stays the gate it was",
	);
});
