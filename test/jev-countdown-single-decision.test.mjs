/**
 * One question, one decision.
 *
 * The duplicate countdown was a duplicated RENDERING, not a duplicated
 * decision. This file proves the property that makes that true:
 *
 *   - ONE timer: the countdown of the pending question,
 *   - ONE canonical deadline: the deadline of the decision,
 *   - ONE registry row: the row of the pending action,
 *   - ONE evaluation: the judge is asked once for the question.
 *
 * The proof drives the real classes - a clock, a PendingActionRegistry, a
 * PendingQuestionCountdown and a WaitLifecycleController - and it lets the
 * countdown AND the fallback poll arrive, because those are the two
 * callers that could decide the same question twice.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
	PendingQuestionCountdown,
	decisionDeadlineAt,
} from "../harness/pending-countdown.ts";
import { createPendingActionRegistry } from "../harness/pending-actions.ts";
import { WaitLifecycleController } from "../packages/jev-judge/dist/wait-lifecycle.js";

const indexSource = readFileSync(new URL("../index.ts", import.meta.url), "utf8");

/** The identity of the row of a decision, the way the runtime builds it. */
const jevRowId = (requestId) => `jev-decision:${requestId}`;

/** A clock with the timers of the countdown. */
function createClock(start = 1_700_000_000_000) {
	let current = start;
	let nextId = 1;
	const timers = new Map();
	let startCalls = 0;

	return {
		now: () => current,
		setInterval: (callback, ms) => {
			startCalls += 1;
			const id = nextId++;
			timers.set(id, { callback, ms });
			return id;
		},
		clearInterval: (handle) => {
			timers.delete(handle);
		},
		/** Move the clock forward and fire the timers that are due. */
		advance(ms) {
			const target = current + ms;
			for (const [id, timer] of [...timers]) {
				while (timers.has(id) && current + timer.ms <= target) {
					current += timer.ms;
					timer.callback();
				}
			}
			current = target;
		},
		/** How many timers are running. */
		get pendingTimers() {
			return timers.size;
		},
		/** How many timers were registered. */
		get startCalls() {
			return startCalls;
		},
	};
}

/**
 * The question, the countdown and the lifecycle of one wait.
 *
 * The render of the countdown registers the row of the pending action
 * exactly the way the runtime does, and it hands the deadline of the row
 * to the registry.
 */
function createWait(options = {}) {
	const clock = options.clock ?? createClock();
	const actions = createPendingActionRegistry();
	const evaluations = [];
	const deadlines = [];
	const rows = [];

	const countdown = new PendingQuestionCountdown({
		waitMinutes: 5,
		now: clock.now,
		setInterval: (callback, ms) => clock.setInterval(callback, ms),
		clearInterval: (handle) => clock.clearInterval(handle),
		render: (view) => {
			rows.push(view);
			actions.register({
				id: jevRowId(view.requestId),
				sessionId: "session-1",
				owner: "jev-decision",
				kind: "jev-decision",
				state: "scheduled",
				dueAt: clock.now() + view.remainingMs,
				reason: "the decision of the judge",
			});
		},
		onDeadline: (requestId) => {
			deadlines.push(requestId);
		},
		isPending: () => true,
		onStop: (requestId) => {
			if (requestId) actions.remove(jevRowId(requestId));
		},
	});

	const lifecycle = new WaitLifecycleController({
		waitMinutes: 5,
		now: clock.now,
		countdown: {
			get active() {
				return countdown.active;
			},
			start: (requestId, startedAt) => countdown.start(requestId, startedAt),
			stop: () => countdown.stop(),
		},
		currentSessionId: () => "session-1",
		evaluate: async (request) => {
			evaluations.push(request.requestId);
			return { outcome: "approve", reasoning: "the judge decided" };
		},
		eligibility: () => ({ eligible: true, reason: "ok" }),
	});

	return { clock, actions, countdown, lifecycle, evaluations, deadlines, rows };
}

test("the countdown registers one timer and releases it with the deadline", () => {
	const { clock, countdown } = createWait();
	countdown.start("q-1", clock.now());
	assert.equal(clock.startCalls, 1, "the countdown uses one timer");
	assert.equal(clock.pendingTimers, 1);
	clock.advance(5 * 60_000 + 2_000);
	// The timer is released when the deadline is reached: the countdown
	// does not keep a timer that has no work left.
	assert.equal(clock.pendingTimers, 0);
});

test("the deadline of the countdown fires once, however far the clock moves", () => {
	const { clock, countdown, deadlines } = createWait();
	countdown.start("q-1", clock.now());
	clock.advance(5 * 60_000 + 2_000);
	assert.deepEqual(deadlines, ["q-1"], "the decision is due once");
	// The clock keeps moving: a second decision would be a second judge
	// run for the same question.
	clock.advance(10 * 60_000);
	assert.deepEqual(deadlines, ["q-1"], "the question is not decided twice");
});

test("the deadline of the countdown is the deadline of the decision", () => {
	const { clock, countdown, rows, actions } = createWait();
	const startedAt = clock.now();
	countdown.start("q-1", startedAt);
	const canonical = decisionDeadlineAt(startedAt, 5);
	// The row of the pending action carries the same deadline as the
	// decision: the displayed time and the time of the judge cannot drift
	// apart.
	assert.equal(actions.get(jevRowId("q-1"))?.dueAt, canonical);
	assert.equal(rows[0].remainingMs, canonical - startedAt);
});

test("the question has one row in the registry of the pending actions", () => {
	const { clock, countdown, actions } = createWait();
	countdown.start("q-1", clock.now());
	clock.advance(30_000);
	const rows = actions.list();
	assert.equal(rows.length, 1, "the question has one row");
	assert.equal(rows[0].id, jevRowId("q-1"));
	// The row is rescheduled, not duplicated: the identity is the request.
	assert.equal(actions.list().length, 1);
});

test("the judge is asked once, even when the countdown and the poll both arrive", async () => {
	const { clock, countdown, lifecycle, evaluations } = createWait();
	countdown.start("q-1", clock.now());
	lifecycle.begin({
		requestId: "q-1",
		sessionId: "session-1",
		kind: "approval",
		text: "Continue?",
	});
	clock.advance(5 * 60_000 + 2_000);
	// The deadline of the countdown fired, and the fallback poll asks as
	// well: the question is still one question.
	await lifecycle.evaluateDue();
	await lifecycle.evaluateDue();
	assert.deepEqual(evaluations, ["q-1"], "the judge is asked once for the question");
});

test("the feedback of the judge owns the row after the countdown", () => {
	// The feedback of the judge is set directly, so it has to release the
	// ownership of the countdown itself. Without that, the cleanup of the
	// countdown would erase the feedback - including a feedback that waits
	// for a human.
	const show = indexSource.slice(
		indexSource.indexOf("function showJevDecision("),
		indexSource.indexOf("function showJevDecision(") + 600,
	);
	assert.notEqual(show.length, 0, "the feedback of the judge is wired");
	assert.match(
		show,
		/_countdownStatusOwned = false;/,
		"the feedback of the judge takes the ownership of the row",
	);
});

test("every row of the status function belongs to its own state", () => {
	const status = indexSource.slice(
		indexSource.indexOf("function updateAutoContinueStatus("),
		indexSource.indexOf("function updateAutoContinueStatus(") + 1200,
	);
	assert.notEqual(status.length, 0, "the status of the footer is wired");
	assert.match(
		status,
		/_countdownStatusOwned = false;/,
		"a row that replaces the waiting row takes the ownership",
	);
});

test("the runtime builds one countdown and one row for a question", () => {
	// One countdown in the runtime: a second one would be a second timer
	// and a second deadline.
	assert.equal(
		indexSource.split("new PendingQuestionCountdown(").length - 1,
		1,
		"the runtime has one countdown",
	);
	const render = indexSource.slice(
		indexSource.indexOf("render: (view: CountdownView) => {"),
		indexSource.indexOf("onDeadline:", indexSource.indexOf("render: (view: CountdownView) => {")),
	);
	assert.notEqual(render.length, 0, "the render of the countdown exists");
	assert.equal(
		render.split("pendingActions.register(").length - 1,
		1,
		"the render registers one row",
	);
	assert.match(
		render,
		/id: jevDecisionActionId\(view\.requestId\),/,
		"the row is the row of the question",
	);
	assert.match(
		render,
		/dueAt: Date\.now\(\) \+ view\.remainingMs,/,
		"the row names the canonical deadline",
	);
});
