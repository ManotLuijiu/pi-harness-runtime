/**
 * The wiring of the guard of a repeated output in the harness.
 *
 * The detector, the guard, the runtime and the gate of the recovery have
 * their own suite. This one protects the four seams that put them into the
 * lifecycle of the session:
 *
 * - the stream of the answer is observed, and the run is stopped only
 *   after the guard was marked,
 * - the tail of the noise is kept out of the context of the next call of
 *   the model, and the transcript of the session keeps it,
 * - the recovery is decided at the boundary of the run, and it happens
 *   once,
 * - the stop of the guard is never the stop of the human.
 *
 * The tests read the source of the harness: no program of the machine is
 * called, no model is asked anything.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const indexSource = readFileSync(new URL("../index.ts", import.meta.url), "utf8");

/**
 * The body of a callback: from its head to its closing brace.
 *
 * A window of characters breaks when the body grows: the line the check
 * is about leaves the window and the check fails for a reason that has
 * nothing to do with the behaviour. The body of the callback ends where
 * the callback ends.
 */
function callbackBody(needle) {
	const at = indexSource.indexOf(needle);
	if (at === -1) return "";
	const lineStart = indexSource.lastIndexOf("\n", at) + 1;
	const indent = /^\t*/.exec(indexSource.slice(lineStart))[0].length;
	const lines = indexSource.slice(at).split("\n");
	for (let i = 1; i < lines.length; i++) {
		const line = lines[i];
		const lineIndent = /^\t*/.exec(line)[0].length;
		if (lineIndent === indent && line.trim() === "},") {
			return lines.slice(0, i + 1).join("\n");
		}
	}
	return lines.join("\n");
}

test("the stream of the answer is observed and the run is stopped after the mark", () => {
	const body = callbackBody('pi.on("message_update"');
	assert.ok(body, "the harness does not observe the stream of the answer");
	// Only the text of the answer is observed: the thinking and the
	// arguments of a tool call are not the output that repeats itself.
	assert.match(body, /textDeltaOf\(event\.assistantMessageEvent\)/);
	// The run is stopped inside the callback of the runtime, and the
	// runtime marks the guard before it calls it.
	assert.match(body, /observeDelta\(delta, \(\) => \{/);
	assert.match(body, /ctx\.abort\(\)/);
	// The order matters: the abort is inside the callback of the runtime,
	// and the runtime marks the guard before it calls that callback.
	const runtime = readFileSync(
		new URL("../harness/repetition-guard-runtime.ts", import.meta.url),
		"utf8",
	);
	const mark = runtime.indexOf("this.guard.mark(");
	const stopped = runtime.indexOf("this.stopped = true;");
	const interrupt = runtime.indexOf("interrupt(state)");
	assert.ok(mark !== -1 && stopped !== -1 && interrupt !== -1);
	assert.ok(
		mark < stopped && stopped < interrupt,
		"the guard has to be marked, and the stop recorded, before the run is stopped",
	);
});

test("the tail of the noise is kept out of the context of the model", () => {
	const body = callbackBody('pi.on("context"');
	assert.ok(body, "the harness does not touch the context of the model");
	// The messages the handler returns are the quarantined ones.
	assert.match(body, /repetitionGuard\.quarantine\(/);
	// The transcript of the session is not touched: the handler replaces
	// the messages it returns and nothing else.
	assert.ok(
		!/event\.messages\s*=\s*/.test(body),
		"the handler must not write into the messages of the event",
	);
});

test("the recovery is decided at the boundary of the run and it happens once", () => {
	const body = callbackBody(
		'pi.on("agent_settled", async () => {\n\t\t// The live repetition is consumed',
	);
	assert.ok(body, "the harness does not decide the recovery of a repetition");
	assert.match(body, /decideRepetitionRecovery\(/);
	// The facts of the session are the ones of the gate: the stop of the
	// guard, the request that repeated itself, the work, the open todo of
	// the request, the pause, the question and the budget.
	assert.match(body, /stoppedByGuard/);
	assert.match(body, /requestMatches:/);
	assert.match(body, /work: await currentRequestWorkState\(\)/);
	assert.match(body, /todosReadable: owned\.readable/);
	assert.match(body, /ownedOpenTodo: owned\.open\.length > 0/);
	assert.match(body, /paused: /);
	assert.match(body, /questionOpen: /);
	assert.match(body, /budgetSpent: await repetitionBudgetSpent\(\)/);
	// The claim of the recovery is taken before the work starts again.
	assert.match(body, /claimRecovery\(\)/);
	// The recovery waits for the boundary of the run: it is a resume of the
	// turn that was cut off, and it goes through the guarded path of the
	// todos instead of a raw steer.
	assert.match(body, /dispatchRequestContinuation\(/);
	assert.doesNotMatch(
		body,
		/queueAutoResume\(\s*"repetition-guard"/,
		"the recovery of the repetition must not bypass the guarded path",
	);
	// The candidates of the continuation are the open todos of the request:
	// the message names the item that may run.
	assert.match(body, /candidates: owned\.open/);
	// The row of the guard leaves on both paths: the promise of one
	// recovery is kept or the work is blocked, and the row never stays
	// with a promise that the session does not keep.
	const removes = body.match(/pendingActions\.remove\(/g) ?? [];
	assert.ok(
		removes.length >= 1,
		"the row of the guard must leave with the decision",
	);
	// The outcome of the recovery is recorded: the row and the log say
	// whether the resume was queued or skipped, and why.
	assert.match(body, /the recovery was queued/);
	assert.match(body, /the recovery was skipped/);
});

test("the recovery of the repetition and the general continuation do not dispatch twice", () => {
	// The continuation of the request work is sent for a run that ended
	// normally: a run that the guard stopped is aborted, so the general
	// continuation is not sent for it.
	const at = indexSource.indexOf("await continueRequestWork();");
	assert.ok(at !== -1, "the request work does not continue the request");
	const before = indexSource.slice(Math.max(0, at - 4000), at);
	assert.match(
		before,
		/else if \(m\.stopReason === "stop"\)/,
		"the general continuation must stay on the path of a run that ended normally",
	);
});

test("the helper of the stops reads both of them", () => {
	// The call sites name the helper, so the body of the helper has to be
	// proved on its own: a helper that always answers false would leave
	// every call site green while the repetition and the leaked framing
	// of a stream would never stop a run.
	assert.match(
		indexSource,
		/function stoppedByOutputGuard\(\): boolean \{\s*return repetitionGuard\.stoppedByGuard\(\) \|\| malformedFramingGuard\.stoppedStream\(\);\s*\}/,
		"the helper reads the stop of the repetition and the stop of a leaked stream",
	);
});

test("the stop of the guard is never the stop of the human", () => {
	const body = callbackBody('pi.on("message_end", async (event, ctx) => {');
	assert.ok(body, "the harness does not look at the end of the message");
	// The stop is classified with the state of the guard, not with the
	// signal alone.
	assert.match(body, /classifyRunStop\(\{/);
	// The fact is read by the boundary of the run: the end of the run
	// reads it too, because it has to tell a stop of the harness from the
	// Escape of the human. The start of the next run forgets it, so the
	// next run of the model does not inherit the stop of the guard.
	assert.match(body, /stoppedByGuard: stoppedByOutputGuard\(\)/);
	const start = callbackBody('pi.on("agent_start", async () => {');
	assert.ok(start, "the harness knows the start of a run");
	assert.match(
		start,
		/repetitionGuard\.clearStoppedByGuard\(\)/,
		"the stop of the guard belongs to the run that is going",
	);
	// The two stops are two different branches.
	assert.match(body, /if \(stop === "guard"\)/);
	assert.match(body, /if \(stop === "human"\)/);
	// The recovery of the provider does not start for a run that the guard
	// stopped: the provider is not at fault. The human cancelled nothing,
	// so a quota that is exhausted keeps waiting for its reset.
	const guard = body.slice(body.indexOf('if (stop === "guard")'));
	const human = body.indexOf('if (stop === "human")');
	assert.ok(guard.length > 0 && human > 0);
	assert.match(
		guard.slice(0, human),
		/providerRecoveryRuntime\?\.cancelProviderResumes\(\)/,
		"the recovery of the provider must not fight the guard, and the recovery of the quota keeps waiting for its reset",
	);
});

test("the facts of the gate are read from the controllers that have them", () => {
	const body = callbackBody(
		'pi.on("agent_settled", async () => {\n\t\t// The live repetition is consumed',
	);
	assert.ok(body, "the harness does not decide the recovery of a repetition");
	// The pause of the human belongs to the controller of the todos. The
	// controller of the questions of the notification has no such method,
	// and the call would throw before the decision is made.
	assert.match(body, /paused: todoContinuationHandle\?\.isExplicitlyPaused\(\)/);
	assert.doesNotMatch(
		body,
		/pqController\?\.isExplicitlyPaused/,
		"the controller of the questions does not know the pause",
	);
	// The question of the human belongs to the controller of the questions.
	assert.match(body, /pqController\?\.getCurrentQuestion/);
});

test("the budget of the work is read from the controller of the todos", () => {
	// The budget is a fact of the continuation of the todos: the
	// controller of the questions of the notification does not know it, and
	// the budget of the work would never be read.
	const budget = indexSource.slice(
		indexSource.indexOf("async function repetitionBudgetSpent()"),
		indexSource.indexOf("async function repetitionBudgetSpent()") + 900,
	);
	assert.ok(budget, "the harness does not read the budget of the work");
	assert.match(budget, /sharedState\.todoContinuationController/);
	assert.doesNotMatch(
		budget,
		/pqController as \{/,
		"the controller of the questions does not know the budget",
	);
});

test("the guard belongs to the session and to the request", () => {
	// A new session starts with a clean guard.
	const session = callbackBody(
		'pi.on("session_start", () => {\n\t\ttaskTracking.reset();',
	);
	assert.ok(session, "the harness does not watch the start of the session");
	assert.match(session, /repetitionGuard\.reset\(\)/);
	// A new request of the human is a new run.
	assert.match(indexSource, /repetitionGuard\.reset\(\)/);
});
