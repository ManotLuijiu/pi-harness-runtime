/**
 * The guard of a malformed provider framing in the answer of a model.
 *
 * The tests use the shape of the leak that was measured: the provider
 * delivered the frame of its own tool invocation as text, the turn ended
 * without an error, and the work of the request was stranded.
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
	MalformedFramingGuard,
	MALFORMED_FRAMING_MARKER,
	MALFORMED_FRAMING_MAX_RECOVERIES,
	decideMalformedFramingRecovery,
	detectMalformedFraming,
	withoutStreamedInvocation,
} from "../harness/malformed-framing.ts";

/**
 * The answer of the provider that carried the framing as text.
 */
const LEAKED_ANSWER = `${MALFORMED_FRAMING_MARKER}\n<invoke name="bash">ls -la</invoke>`;

test("a split MiniMax checkpoint stops as soon as the opening invocation is complete", () => {
	const guard = new MalformedFramingGuard();
	assert.equal(guard.observeTextDelta("Let me record the checkpoint. ]<]mini"), false);
	assert.equal(guard.observeTextDelta("max[>[<invoke\n name=\"exploration_"), false);
	assert.equal(guard.observeTextDelta('checkpoint">'), true);
	guard.noteStreamStop();
	assert.equal(guard.observeTextDelta(LEAKED_ANSWER), false);
	assert.equal(guard.stoppedStream(), true);
	guard.clearStreamStop();
	assert.equal(guard.stoppedStream(), false);
	assert.equal(guard.observeTextDelta(LEAKED_ANSWER), true);
});

test("partial frames do not cross text blocks and isolated markers do not stop streaming", () => {
	const guard = new MalformedFramingGuard();
	assert.equal(guard.observeTextDelta(MALFORMED_FRAMING_MARKER), false);
	guard.startMessage();
	assert.equal(guard.observeTextDelta('<invoke name="exploration_checkpoint">'), false);
});

test("rendering preserves prose before the leak and prose quoting an isolated marker", () => {
	assert.equal(withoutStreamedInvocation(`Checkpoint next. ${LEAKED_ANSWER}`), "Checkpoint next.");
	const quotation = `The marker is \`${MALFORMED_FRAMING_MARKER}\`.`;
	assert.equal(withoutStreamedInvocation(quotation), quotation);
});

test("the stop of a marked run survives the start of the next run", () => {
	const guard = new MalformedFramingGuard();
	guard.mark({
		sessionId: "session-1",
		requestGeneration: 3,
		reason: "the marker of the provider arrived as text",
	});
	guard.noteStreamStop();
	// Pi can start the next loop of the session before the settlement of
	// the run that leaked.
	guard.clearStreamStop();
	assert.equal(guard.stoppedStream(), false);
	assert.equal(guard.stoppedMarkedRun(), true);
	const state = guard.takeState();
	assert.equal(state?.stoppedByStream, true);
	// The settlement read the cause of the stop, and the run that follows
	// does not inherit it.
	assert.equal(guard.stoppedMarkedRun(), false);
	assert.equal(guard.takeState(), undefined);
});

test("a continuation that was not sent releases the claim and the budget", () => {
	const guard = new MalformedFramingGuard();
	assert.equal(guard.claimRecovery(3), true);
	assert.equal(guard.recoveryTried(), true);
	assert.equal(guard.recoveriesOf(3), 1);
	guard.releaseRecovery(3);
	assert.equal(guard.recoveryTried(), false);
	assert.equal(guard.recoveriesOf(3), 0);
	assert.equal(guard.claimRecovery(3), true);
	assert.equal(guard.budgetSpent(3), false);
});

test("rendering removes the whole run of the markers of a leak", () => {
	const run = `${MALFORMED_FRAMING_MARKER}${MALFORMED_FRAMING_MARKER}<invoke name="bash">ls -la</invoke>`;
	assert.equal(
		withoutStreamedInvocation(`Checkpoint next. ${run}`),
		"Checkpoint next.",
	);
	const apart = `The marker is ${MALFORMED_FRAMING_MARKER}. Then the leak: ${MALFORMED_FRAMING_MARKER}<invoke name="bash">ls</invoke>`;
	assert.equal(
		withoutStreamedInvocation(apart),
		`The marker is ${MALFORMED_FRAMING_MARKER}. Then the leak:`,
	);
});

/**
 * The facts of a session that may continue.
 */
function facts(overrides = {}) {
	return {
		detected: true,
		recoveryTried: false,
		requestMatches: true,
		work: "unfinished",
		paused: false,
		questionOpen: false,
		budgetSpent: false,
		abortedByHuman: false,
		...overrides,
	};
}

test("the frame of an invocation that arrived as text is found", () => {
	const finding = detectMalformedFraming({
		text: LEAKED_ANSWER,
		hadToolCall: false,
	});
	assert.equal(finding.detected, true);
	assert.equal(finding.frame, true);
	assert.equal(finding.marker, true);
	assert.match(finding.reason ?? "", /frame of an invocation/);
});

test("the marker of the provider that arrived as text is found", () => {
	const finding = detectMalformedFraming({
		text: "Continue the review.]<]minimax[>[]<]minimax[>[Record the result.",
		hadToolCall: false,
	});
	assert.equal(finding.detected, true);
	assert.equal(finding.marker, true);
	assert.equal(finding.frame, false);
});

test("an answer that called a tool is not a failure", () => {
	// The work ran: the framing beside it is at most noise.
	const finding = detectMalformedFraming({
		text: LEAKED_ANSWER,
		hadToolCall: true,
	});
	assert.equal(finding.detected, false);
});

test("an ordinary answer does not fire the guard", () => {
	const finding = detectMalformedFraming({
		text: "The parser is fixed and the tests pass.",
		hadToolCall: false,
	});
	assert.equal(finding.detected, false);
});

test("an answer without text does not fire the guard", () => {
	const finding = detectMalformedFraming({ text: undefined, hadToolCall: false });
	assert.equal(finding.detected, false);
});

test("a continuation is allowed for an unfinished request", () => {
	const decision = decideMalformedFramingRecovery(facts());
	assert.equal(decision.action, "recover");
});

test("the stop of the human is never overridden", () => {
	const decision = decideMalformedFramingRecovery(facts({ abortedByHuman: true }));
	assert.equal(decision.action, "skip");
	assert.match(decision.reason, /human stopped the run/);
});

test("a request that the human replaced is not continued", () => {
	const decision = decideMalformedFramingRecovery(facts({ requestMatches: false }));
	assert.equal(decision.action, "skip");
	assert.match(decision.reason, /replaced by a newer request/);
});

test("a framing that came back after the continuation is blocked", () => {
	const decision = decideMalformedFramingRecovery(facts({ recoveryTried: true }));
	assert.equal(decision.action, "block");
	assert.match(decision.reason, /came back after the continuation/);
});

test("the paused work is not continued", () => {
	const decision = decideMalformedFramingRecovery(facts({ paused: true }));
	assert.equal(decision.action, "skip");
	assert.match(decision.reason, /paused/);
});

test("a question of the human holds the continuation back", () => {
	const decision = decideMalformedFramingRecovery(facts({ questionOpen: true }));
	assert.equal(decision.action, "skip");
	assert.match(decision.reason, /question of the human/);
});

test("the spent budget of the continuations is respected", () => {
	const decision = decideMalformedFramingRecovery(facts({ budgetSpent: true }));
	assert.equal(decision.action, "block", "the human hears that open work is stranded");
	assert.match(decision.reason, /budget/);
	assert.equal(
		decideMalformedFramingRecovery(
			facts({ budgetSpent: true, work: "complete" }),
		).action,
		"skip",
		"complete work is not reported as stranded",
	);
});

test("a third leak after two recoveries that made progress is reported", () => {
	const guard = new MalformedFramingGuard();
	const actions = [];
	for (let leak = 0; leak < 3; leak += 1) {
		const { action } = decideMalformedFramingRecovery(
			facts({
				recoveryTried: guard.recoveryTried(),
				budgetSpent: guard.budgetSpent(3),
			}),
		);
		actions.push(action);
		if (action === "recover") guard.claimRecovery(3);
		guard.noteSuccessfulToolResult();
	}
	assert.deepEqual(actions, ["recover", "recover", "block"]);
});

test("the complete work of the request is not continued", () => {
	const decision = decideMalformedFramingRecovery(facts({ work: "complete" }));
	assert.equal(decision.action, "skip");
	assert.match(decision.reason, /work of the request is complete/);
});

test("a request that waits for its review phase is continued", () => {
	// The request waits for the review phase of its workflow, and the
	// framing is the reason why its work was never done: the continuation
	// is what lets the agent record the work and do it.
	const decision = decideMalformedFramingRecovery(facts({ work: "pending" }));
	assert.equal(decision.action, "recover");
	assert.match(decision.reason, /review phase/);
});

test("an unknown state of the work is not a completion", () => {
	const decision = decideMalformedFramingRecovery(facts({ work: "unknown" }));
	assert.equal(decision.action, "recover");
	assert.match(decision.reason, /unknown/);
});

test("the state of the run is consumed by the decision", () => {
	const guard = new MalformedFramingGuard();
	guard.mark({
		sessionId: "session-1",
		requestGeneration: 3,
		reason: "the frame of an invocation of the provider arrived as text",
	});
	const state = guard.takeState();
	assert.ok(state);
	assert.equal(state?.requestGeneration, 3);
	assert.equal(guard.takeState(), undefined);
});

test("one continuation is claimed per run", () => {
	const guard = new MalformedFramingGuard();
	guard.mark({
		sessionId: "session-1",
		requestGeneration: 3,
		reason: "the marker of the provider arrived as text",
	});
	assert.equal(guard.claimRecovery(3), true);
	assert.equal(guard.claimRecovery(3), false);
	assert.equal(guard.recoveryTried(), true);
});

test("the budget of the continuations belongs to the request", () => {
	const guard = new MalformedFramingGuard();
	assert.equal(MALFORMED_FRAMING_MAX_RECOVERIES, 2);
	for (let attempt = 0; attempt < MALFORMED_FRAMING_MAX_RECOVERIES; attempt += 1) {
		assert.equal(guard.claimRecovery(3), true);
		assert.equal(guard.claimRecovery(3), false);
		guard.noteSuccessfulToolResult();
		assert.equal(guard.recoveryTried(), false);
	}
	assert.equal(guard.budgetSpent(3), true);
	assert.equal(guard.claimRecovery(3), false);
	assert.equal(guard.budgetSpent(4), false);
});

test("a new request starts with a clean claim and a clean budget", () => {
	const guard = new MalformedFramingGuard();
	guard.mark({
		sessionId: "session-1",
		requestGeneration: 3,
		reason: "the marker of the provider arrived as text",
	});
	guard.claimRecovery(3);
	guard.resetRun();
	assert.equal(guard.recoveryTried(), false);
	assert.equal(guard.budgetSpent(3), false);
});
