/**
 * The wiring of the trace of the session.
 *
 * The trace is only worth something when the chain is really written at
 * the seams where it happens. This file proves the wiring:
 *
 *   - every link of the chain has a name in the contract and a place in
 *     the runtime,
 *   - the links are recorded at the seams where the thing they name
 *     happens (the question, the wait, the evaluation, the dispatch),
 *   - the chain belongs to the session of the runtime,
 *   - the local log line of a transition stays exactly as it was,
 *   - the startup row of the trace is placed next to the rows of the
 *     services and is refreshed when the delivery state changes.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import {
	SESSION_DIAGNOSTIC_EVENTS,
} from "../packages/logging/dist/index.js";
import {
	SESSION_DIAGNOSTICS_LABEL,
	sessionDiagnosticsRow,
} from "../harness/session-diagnostics-startup.ts";

const here = dirname(fileURLToPath(import.meta.url));
const indexSource = readFileSync(join(here, "..", "index.ts"), "utf8");
const transportSource = readFileSync(
	join(here, "..", "packages", "logging", "src", "session-diagnostics-transport.ts"),
	"utf8",
);
const harnessSource = readFileSync(
	join(here, "..", "harness", "session-diagnostics.ts"),
	"utf8",
);

/** The source around a place, with a window before and after it. */
function around(source, needle, before = 0, after = 1600) {
	const at = source.indexOf(needle);
	if (at === -1) return "";
	return source.slice(Math.max(0, at - before), at + after);
}

/** The map of the transitions of the runtime. */
function transitionMap() {
	const region = around(indexSource, "const DIAGNOSTIC_TRANSITIONS:");
	const body = region.slice(region.indexOf("{"), region.indexOf("};") + 1);
	const entries = new Map();
	for (const match of body.matchAll(/["']?([\w-]+)["']?:\s*SESSION_DIAGNOSTIC_EVENTS\.(\w+)/g)) {
		entries.set(match[1], match[2]);
	}
	return entries;
}

// --- the map of the transitions ----------------------------------------------

test("every link of the chain has a name in the contract", () => {
	const entries = transitionMap();
	assert.ok(entries.size >= 15, `the map of the transitions is too small: ${entries.size}`);
	for (const [state, event] of entries) {
		const name = SESSION_DIAGNOSTIC_EVENTS[event];
		assert.ok(name, `the transition ${state} names an event of no contract`);
		assert.match(name, /^session\.diagnostics\./);
	}
});

test("the chain names the whole decision", () => {
	const entries = transitionMap();
	for (const state of [
		"detected",
		"options",
		"wait-scheduled",
		"deadline-reached",
		"evaluation-started",
		"evaluation-result",
		"policy-override",
		"dispatch-queued",
		"dispatch-sent",
		"dispatch-failed",
		"applied",
		"settled",
	]) {
		assert.ok(entries.has(state), `the transition ${state} is missing`);
	}
});

test("the transition of the local log line is still a link of the chain", () => {
	const entries = transitionMap();
	// The local line names the state of the machine; "eligible" and
	// "jev-outcome" are states of the local log, not links of the chain.
	// They must not appear in the map: an unknown link would look like a
	// link and would make the chain unreconstructable.
	assert.equal(entries.has("eligible"), false);
	assert.equal(entries.has("jev-outcome"), false);
});

// --- the seams ----------------------------------------------------------------

test("the question and its options are two links", () => {
	const detected = around(indexSource, 'logQuestionTransition(question.requestId, "detected"');
	assert.ok(detected, "the question is logged as detected");
	assert.match(detected, /recordDecisionChain\("options",\s*\{/);

	const options = around(indexSource, 'recordDecisionChain("options", {');
	assert.match(options, /askType: result\.askType,/);
	assert.match(options, /askKind: questionKind,/);
	assert.match(options, /alternatives: result\.alternatives,/);
});

test("the wait and its deadline are two links", () => {
	const scheduled = around(indexSource, 'recordDecisionChain("wait-scheduled", {');
	assert.ok(scheduled, "the wait is recorded when it is scheduled");
	assert.match(scheduled, /deadlineAt:/);

	const expired = around(indexSource, 'recordDecisionChain("deadline-reached", {');
	assert.ok(expired, "the deadline is recorded when it is reached");
	assert.match(expired, /elapsedMs: waitedMs,/);
});

test("the evaluation, the policy and the outcome stay apart", () => {
	const result = around(indexSource, 'recordDecisionChain("evaluation-result", {');
	assert.ok(result, "the result of the evaluation is recorded");
	assert.match(result, /fields: evaluationFacts\(decision\),/);

	const override = around(indexSource, 'recordDecisionChain("policy-override", {');
	assert.ok(override, "the rule of the code is recorded as a link of its own");
	assert.match(override, /policyRule: decision\.policyApplied,/);
	assert.match(override, /outcomeAfter:/);
});

test("the three judgments of a decision are three different facts", () => {
	// The judgment of the source lives in the facts of the evaluation.
	const facts = around(indexSource, "function evaluationFacts(", 0, 900);
	assert.ok(facts, "the facts of the evaluation exist");
	assert.match(facts, /recommendationKind: decision\.optionRecommendation\?\.kind,/);
	assert.match(facts, /recommendationCondition:/);
	// The rule of the code is a fact of the policy link, not of the
	// evaluation: the model does not decide the rule.
	assert.equal(/policyRule/.test(facts), false);

	// The outcome of the application is a fact of the dispatch links.
	const dispatch = around(indexSource, "function dispatchFacts(", 0, 900);
	assert.ok(dispatch, "the facts of the dispatch exist");
	assert.match(dispatch, /applicationOutcome,/);
	assert.equal(/recommendationKind/.test(dispatch), false);

	// The rule of the code is recorded at the link of its own.
	const override = around(indexSource, 'recordDecisionChain("policy-override", {');
	assert.match(override, /policyRule: decision\.policyApplied,/);
});

test("the dispatch is three links, not one", () => {
	for (const state of ["dispatch-queued", "dispatch-sent", "dispatch-failed"]) {
		const region = around(indexSource, `recordDecisionChain("${state}", {`);
		assert.ok(region, `the link ${state} is recorded`);
	}
	const failed = around(indexSource, 'recordDecisionChain("dispatch-failed", {');
	assert.match(failed, /dispatchFacts\("failed", undefined, detail\),/);
});

test("a failure of the trace never breaks the work", () => {
	const region = around(indexSource, "function recordDecisionChain(", 0, 1400);
	assert.match(region, /try \{/, "the record is guarded");
	assert.match(region, /catch \{/, "the failure of the trace is swallowed");
});

// --- the correlation ---------------------------------------------------------

test("the chain belongs to the session of the runtime", () => {
	const region = around(indexSource, "function recordDecisionChain(", 0, 1400);
	// The module scope cannot reach the factory-scoped _sessionId, so the
	// chain correlates on the session of the runtime.
	assert.match(region, /sessionId: activeSessionId \|\| `pi-\$\{process\.pid\}`,/);
});

test("the runtime of the harness owns the singleton", () => {
	assert.match(harnessSource, /export function recordSessionDiagnostic\(/);
	assert.match(harnessSource, /export function sessionDiagnosticsStatus\(/);
	assert.match(harnessSource, /export function inspectSessionDiagnostics\(/);
	// The runtime imports the built artifact of the package, never the
	// source of a package that is not built.
	assert.match(harnessSource, /from "\.\.\/packages\/logging\/dist\/index\.js";/);
});

// --- the lifecycle of the session ---------------------------------------------

test("the lifecycle links are the ones of the contract", () => {
	assert.equal(
		SESSION_DIAGNOSTIC_EVENTS.sessionStart,
		"session.diagnostics.session.start",
	);
	assert.equal(
		SESSION_DIAGNOSTIC_EVENTS.sessionResume,
		"session.diagnostics.session.resume",
	);
	assert.equal(
		SESSION_DIAGNOSTIC_EVENTS.sessionEnd,
		"session.diagnostics.session.end",
	);
});

test("the chain of the session starts with the session", () => {
	const region = around(indexSource, "// The chain of the trace starts with the session", 0, 700);
	assert.ok(region, "the start of the session is recorded");
	// The first session of the process is a start, and every session after
	// it is a resume: the process continues in another session, and the
	// trace continues with it.
	assert.match(
		region,
		/sessionLifecycleStarted\s*\?\s*SESSION_DIAGNOSTIC_EVENTS\.sessionResume\s*:\s*SESSION_DIAGNOSTIC_EVENTS\.sessionStart,/,
	);
	assert.match(region, /sessionLifecycleStarted = true;/);
});

test("the chain of the session ends with the session", () => {
	const region = around(
		indexSource,
		"recordSessionLifecycle(SESSION_DIAGNOSTIC_EVENTS.sessionEnd)",
		0,
		300,
	);
	assert.ok(region, "the end of the session is recorded");
});

test("the lifecycle of the session is written at the session seams", () => {
	const startAt = indexSource.indexOf(
		"// The chain of the trace starts with the session",
	);
	assert.ok(startAt > 0, "the start of the session is recorded");
	const beforeStart = indexSource.slice(Math.max(0, startAt - 20000), startAt);
	assert.match(
		beforeStart,
		/pi\.on\("session_start"/,
		"the start is written at the seam of the session",
	);

	const endAt = indexSource.indexOf(
		"recordSessionLifecycle(SESSION_DIAGNOSTIC_EVENTS.sessionEnd)",
	);
	assert.ok(endAt > 0, "the end of the session is recorded");
	const beforeEnd = indexSource.slice(Math.max(0, endAt - 20000), endAt);
	assert.match(
		beforeEnd,
		/pi\.on\("session_shutdown"/,
		"the end is written at the seam of the shutdown",
	);
});

test("a failure of the lifecycle never breaks the work", () => {
	const region = around(indexSource, "function recordSessionLifecycle(", 0, 900);
	assert.ok(region, "the lifecycle of the session is recorded");
	assert.match(region, /try \{/, "the record is guarded");
	assert.match(region, /catch \{/, "the failure of the trace is swallowed");
});

// --- the local line ----------------------------------------------------------

test("the local log line of a transition stays as it was", () => {
	const region = around(indexSource, "function logQuestionTransition(", 0, 1200);
	assert.match(region, /logToFile\(\s*"\[PendingQuestion\]",/);
	assert.match(
		region,
		/`\$\{requestId\} \$\{state\}\$\{reason \? ` \(\$\{reason\}\)` : ""\}`,/,
		"the local line keeps its shape",
	);
	// The transition is ALSO a link of the chain.
	assert.match(region, /recordDecisionChain\(state, \{ requestId \}\);/);
});

test("the reason of the local line is not the reason of the event", () => {
	// The reason of the local line may be a sentence of a human; the
	// trace carries codes. The local line passes only the state.
	const region = around(indexSource, "function logQuestionTransition(", 0, 1200);
	assert.equal(/recordDecisionChain\(state, \{ requestId, reason/.test(region), false);
});

// --- the automatic retry ------------------------------------------------------

test("the retry of the queue never resumes the work of the agent", () => {
	// The armed retry may only send the queue. It must not touch the
	// continuation of the agent, because a retry is not a turn.
	const region = around(transportSource, "private armRetry(", 0, 1200);
	assert.ok(region, "the retry is armed");
	assert.match(region, /startDrain\(\)/);
	assert.equal(/continuation|mayContinue|resume|dispatch/i.test(region), false);
});

test("the retry of the queue is cancelled when the session ends", () => {
	// The transport is disposed at the shutdown of the session, so a
	// session that ends does not leave a timer behind.
	assert.match(
		indexSource,
		/disposeSessionDiagnostics\(\);/,
		"the session disposes the transport",
	);
	assert.match(
		transportSource,
		/dispose\(\): void \{[\s\S]{0,200}cancelRetry\(\)/,
		"the disposal cancels the armed retry",
	);
});

// --- the startup row ---------------------------------------------------------

test("the row of the trace is placed next to the rows of the services", () => {
	const region = around(indexSource, "function reportSessionDiagnostics(", 0, 2200);
	assert.ok(region, "the row of the trace is built");
	assert.match(region, /startupStatus\.updateAfter\(\s*"Qdrant",/);
	assert.match(region, /SESSION_DIAGNOSTICS_LABEL,/);
});

test("the label of the row is the name of the trace", () => {
	// The owner asked for the row of Logging, so the label says so.
	assert.equal(SESSION_DIAGNOSTICS_LABEL, "Logging");
});

test("the row is refreshed when the delivery state changes", () => {
	const listener = around(indexSource, "setSessionDiagnosticsDeliveryListener(");
	assert.ok(listener, "the listener of the delivery state is registered");
	assert.match(listener, /setSessionDiagnosticsDeliveryListener\(\(\) => reportSessionDiagnostics\(\)\);/);
	// The runtime tells the listener after every attempt, so the row
	// learns about the first acknowledgement without polling.
	assert.match(harnessSource, /notifyDeliveryListener\(\)/);
});

test("the row of a local machine offers the optional server setup and no warning", () => {
	const row = sessionDiagnosticsRow({
		storage: "local",
		archiveWritable: true,
		recorded: 5,
		archived: 5,
		shipped: 0,
		failed: 0,
		dropped: 0,
		deliveryVerified: false,
	});
	assert.equal(row.status, "ok");
	const text = [row.text, ...row.details].join(" ");
	// The machine is healthy. The offer of the server is optional, so it
	// names the environment and the credential without a warning that
	// something is missing.
	assert.match(text, /export PI_SESSION_DIAGNOSTICS="both"/);
	assert.match(text, /export PI_SESSION_DIAGNOSTICS_URL="\{logs_server_url\}"/);
	assert.match(text, /PI_LOG_WEBHOOK_TOKEN/);
	assert.equal(
		/server.*(?:missing|not configured)/i.test(text),
		false,
		"a local machine is not warned about a server it never asked for",
	);
});

test("the row never claims a delivery that was not acknowledged", () => {
	const row = sessionDiagnosticsRow({
		storage: "server",
		archiveWritable: false,
		recorded: 2,
		archived: 0,
		shipped: 0,
		failed: 0,
		dropped: 0,
		deliveryVerified: false,
	});
	assert.equal(row.status, "wait");
	assert.match(row.text, /waiting for the first acknowledgement/);
	assert.equal(/delivered/.test(row.text), false);
});
