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
	framingRequestMatches,
	MALFORMED_FRAMING_MARKER,
	MALFORMED_FRAMING_MAX_RECOVERIES,
	decideMalformedFramingRecovery,
	detectMalformedFraming,
	withoutStreamedInvocation,
} from "../harness/malformed-framing.ts";
import { DeliveredRequestTracker } from "../harness/delivered-request.ts";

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

test("a run that the guard stopped goes on although a question is open", () => {
	// 2026-12-28 12:54: a background result woke the agent behind the pause of
	// a question, the guard stopped the run, and nothing continued it.
	const decision = decideMalformedFramingRecovery(
		facts({
			stoppedByStream: true,
			paused: true,
			pauseOwner: "question",
			questionOpen: true,
		}),
	);
	assert.equal(decision.action, "recover");
});

test("a run that the guard stopped still respects the human", () => {
	for (const pauseOwner of ["user", "refusal", null, undefined]) {
		const decision = decideMalformedFramingRecovery(
			facts({ stoppedByStream: true, paused: true, pauseOwner }),
		);
		assert.equal(decision.action, "skip", String(pauseOwner));
	}
	const escaped = decideMalformedFramingRecovery(
		facts({ stoppedByStream: true, abortedByHuman: true }),
	);
	assert.equal(escaped.action, "skip");
	const spent = decideMalformedFramingRecovery(
		facts({ stoppedByStream: true, budgetSpent: true }),
	);
	assert.equal(spent.action, "block");
});

test("a run that ended on its own waits for the open question", () => {
	const decision = decideMalformedFramingRecovery(
		facts({ stoppedByStream: false, paused: true, pauseOwner: "question" }),
	);
	assert.equal(decision.action, "skip");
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

/**
 * The seams of the guard, driven in the order in which Pi and the human
 * produce them.
 *
 * The tracker holds the requests that wait for their message, the guard
 * holds the request that the run answers, and the decision is the gate of
 * the settlement.
 */
function seams() {
	const tracker = new DeliveredRequestTracker();
	const guard = new MalformedFramingGuard();
	return { tracker, guard };
}

/**
 * The decision of the settlement of a run that carried a framing.
 *
 * The newest accepted request is the request that the session runs, the
 * mark carries the request that the run answered, and the guard holds the
 * request that the run answers now. The comparison of the three is the
 * rule of the harness, not a rule of the test.
 */
function settle(state, newestAccepted, guard) {
	return decideMalformedFramingRecovery({
		detected: true,
		recoveryTried: false,
		requestMatches: framingRequestMatches(
			state,
			{
				sessionId: "session-1",
				requestGeneration: newestAccepted,
			},
			{
				requestGeneration: guard.currentRequestGeneration(),
			},
		),
		work: "unfinished",
		paused: false,
		questionOpen: false,
		budgetSpent: false,
		abortedByHuman: false,
	});
}

test("a queued user message of the same run carries the generation of its request", () => {
	const { tracker, guard } = seams();
	// The human writes a prompt and the run that answers it starts.
	tracker.accept(3, "the first request");
	guard.noteRunStart(3);
	// The human writes a second prompt while the answer arrives: it is
	// queued, Pi drains it inside the run that goes, and no run of its own
	// starts for it.
	tracker.accept(4, "the queued message");
	// Pi delivers the queued message into the run that goes.
	const generation = tracker.generationOf("the queued message");
	assert.notEqual(generation, undefined);
	if (generation !== undefined) {
		guard.noteDeliveredUserMessage(generation);
	}
	assert.equal(guard.currentRequestGeneration(), 4);
	// MiniMax leaks a tool call while it answers the queued message.
	const state = guard.mark({
		sessionId: "session-1",
		reason: "MiniMax streamed a tool invocation as text",
	});
	// The mark carries the request that the run answers.
	assert.equal(state.requestGeneration, 4);
	// The settlement: the request that carried the framing is the request
	// that runs, so the continuation is not refused.
	assert.equal(settle(state, 4, guard).action, "recover");
});

test("a queued message that arrives while a newer request waits keeps its own request", () => {
	const { tracker, guard } = seams();
	tracker.accept(3, "the first request");
	guard.noteRunStart(3);
	// Two prompts wait in the queue of Pi: the older one and the newer
	// one.
	tracker.accept(4, "the older queued message");
	tracker.accept(5, "the newer queued message");
	// Pi delivers the older one first.
	guard.noteDeliveredUserMessage(
		tracker.generationOf("the older queued message"),
	);
	const state = guard.mark({
		sessionId: "session-1",
		reason: "MiniMax streamed a tool invocation as text",
	});
	// The leak belongs to the request of the message that arrived, and not
	// to the request that the human wrote later and that Pi has not
	// delivered yet.
	assert.equal(state.requestGeneration, 4);
	// The human replaced that request with the newer one, so the
	// continuation of the replaced request is refused.
	assert.equal(settle(state, 5, guard).action, "skip");
});

test("a message of the harness that starts no request leaves the request of the run alone", () => {
	const { tracker, guard } = seams();
	tracker.accept(3, "the first request");
	guard.noteRunStart(3);
	// The human writes a prompt that Pi has not delivered yet.
	tracker.accept(4, "the queued message");
	// The harness steers a message that starts no request of its own.
	const generation = tracker.generationOf("a message of the harness");
	assert.equal(generation, undefined);
	if (generation !== undefined) {
		guard.noteDeliveredUserMessage(generation);
	}
	const state = guard.mark({
		sessionId: "session-1",
		reason: "MiniMax streamed a tool invocation as text",
	});
	// The leak belongs to the request that the run answers.
	assert.equal(state.requestGeneration, 3);
	assert.equal(settle(state, 4, guard).action, "skip");
});

test("a request that the harness starts is delivered with its own generation", () => {
	const { tracker, guard } = seams();
	tracker.accept(3, "the first request");
	guard.noteRunStart(3);
	// The harness starts a request and writes the message of it right
	// after: the words of that message are not known when the request
	// begins.
	tracker.accept(4);
	// The harness queues that message by name, so the request waits for
	// those words and not for any message.
	tracker.noteQueuedMessage("a message of the harness", "steer", 4);
	// A message that names no request takes nothing: the request of the
	// harness waits for the words of its own message.
	assert.equal(tracker.generationOf("a message of another kind"), undefined);
	const generation = tracker.generationOf("a message of the harness");
	assert.equal(generation, 4);
	if (generation !== undefined) {
		guard.noteDeliveredUserMessage(generation);
	}
	const state = guard.mark({
		sessionId: "session-1",
		reason: "MiniMax streamed a tool invocation as text",
	});
	assert.equal(state.requestGeneration, 4);
	assert.equal(settle(state, 4, guard).action, "recover");
});

test("two queued messages of the same words are answered in the order of Pi", () => {
	const { tracker, guard } = seams();
	tracker.accept(3, "the first request");
	guard.noteRunStart(3);
	// The human writes a prompt that waits as a follow-up and then a
	// prompt of the same words that waits as a steering message.
	tracker.accept(4, "the same words", "followUp");
	tracker.accept(5, "the same words", "steer");
	// Pi drains the steering queue before the follow-up queue, so the
	// steering message is the one that arrives first.
	const generation = tracker.generationOf("the same words");
	assert.notEqual(generation, undefined);
	if (generation !== undefined) {
		guard.noteDeliveredUserMessage(generation);
	}
	assert.equal(guard.currentRequestGeneration(), 5);
	// MiniMax leaks a tool call while it answers the steering message.
	const state = guard.mark({
		sessionId: "session-1",
		reason: "MiniMax streamed a tool invocation as text",
	});
	// The mark carries the request of the message that arrived, and not
	// the request of the other message of the same words.
	assert.equal(state.requestGeneration, 5);
	// The request that the run answers is the newest one, so the
	// continuation is not refused.
	assert.equal(settle(state, 5, guard).action, "recover");
});

test("a framing of the answer that came before the queued message keeps the old request", () => {
	const { tracker, guard } = seams();
	tracker.accept(3, "the first request");
	guard.noteRunStart(3);
	// The leak belongs to the answer of the request that ran before the
	// queued message was delivered.
	const state = guard.mark({
		sessionId: "session-1",
		reason: "MiniMax streamed a tool invocation as text",
	});
	assert.equal(state.requestGeneration, 3);
	// The human replaced that request with the queued message, so the
	// continuation of the old request is refused.
	assert.equal(settle(state, 4, guard).action, "skip");
});

test("a queued prompt that Pi expands carries the generation of its request", () => {
	const { tracker, guard } = seams();
	tracker.accept(3, "the first request");
	guard.noteRunStart(3);
	// The human types a skill command while the answer arrives: Pi
	// expands the command before it queues the message, so the words that
	// arrive are not the words the human wrote.
	tracker.accept(4, "/skill:review the diff");
	// Pi delivers the expanded message into the run that goes.
	const generation = tracker.generationOf(
		'<skill name="review" location="/tmp/review.md">\nbody\n</skill>',
	);
	assert.notEqual(generation, undefined);
	if (generation !== undefined) {
		guard.noteDeliveredUserMessage(generation);
	}
	assert.equal(guard.currentRequestGeneration(), 4);
	// MiniMax leaks a tool call while it answers the queued message.
	const state = guard.mark({
		sessionId: "session-1",
		reason: "MiniMax streamed a tool invocation as text",
	});
	// The mark carries the request of the message that arrived.
	assert.equal(state.requestGeneration, 4);
	// The settlement: the request that carried the framing is the request
	// that runs, so the continuation is not refused.
	assert.equal(settle(state, 4, guard).action, "recover");
});

test("a queued message without words carries the generation of its request", () => {
	const { tracker, guard } = seams();
	tracker.accept(3, "the first request");
	guard.noteRunStart(3);
	// The human sends a prompt that carries no words: a prompt with an
	// image alone. The words of the message are empty.
	tracker.accept(4, "");
	// Pi delivers the message without words into the run that goes.
	const generation = tracker.generationOf("");
	assert.notEqual(generation, undefined);
	if (generation !== undefined) {
		guard.noteDeliveredUserMessage(generation);
	}
	assert.equal(guard.currentRequestGeneration(), 4);
	// MiniMax leaks a tool call while it answers the queued message.
	const state = guard.mark({
		sessionId: "session-1",
		reason: "MiniMax streamed a tool invocation as text",
	});
	assert.equal(state.requestGeneration, 4);
	// The settlement: the request that carried the framing is the request
	// that runs, so the continuation is not refused.
	assert.equal(settle(state, 4, guard).action, "recover");
});

test("a prompt that the human writes again is not the request of the message that Pi withdrew", () => {
	const { tracker, guard } = seams();
	// The human queues a prompt while a run goes: the request waits for
	// its message.
	tracker.accept(4, "the words of the human", "steer");
	guard.noteRunStart(3);
	// Pi returns the message of its queue to the editor without
	// delivering it, and the human writes the same words again: the
	// prompt starts a run.
	tracker.withdrawQueued();
	tracker.accept(5, "the words of the human");
	// The delivery of the prompt claims the request of the prompt and not
	// the request of the message that Pi never delivered.
	const generation = tracker.generationOf("the words of the human");
	assert.equal(generation, 5);
	guard.noteDeliveredUserMessage(generation);
	// The leak that follows carries the request of the prompt, and the
	// settlement does not refuse its recovery. The mark takes the request
	// that the guard holds, the way the production does.
	const state = guard.mark({
		sessionId: "session-1",
		reason: "the marker of the provider arrived as text",
	});
	assert.equal(settle(state, 5, guard).action, "recover");
});

test("a message that the human writes again into the queue of Pi is not the request of the message that Pi withdrew", () => {
	const { tracker, guard } = seams();
	// The human queues a prompt while a run goes: the request waits for
	// its message in the queue of Pi.
	tracker.accept(4, "the words of the human", "steer");
	guard.noteRunStart(3);
	// Pi returns the message of its queue to the editor without
	// delivering it, and the human writes the same words again while the
	// run goes: the words of the human are the words of the human now.
	tracker.withdrawQueued();
	tracker.accept(5, "the words of the human", "steer");
	// The delivery of the message claims the request of the words that the
	// human wrote now.
	const generation = tracker.generationOf("the words of the human");
	assert.equal(generation, 5);
	guard.noteDeliveredUserMessage(generation);
	// The recovery of the leak that follows is not refused.
	const state = guard.mark({
		sessionId: "session-1",
		reason: "the marker of the provider arrived as text",
	});
	assert.equal(settle(state, 5, guard).action, "recover");
});

test("a framing that a delivery made stale is refused", () => {
	const { tracker, guard } = seams();
	tracker.accept(3, "the first request");
	guard.noteRunStart(3);
	// Two prompts wait in the queue of Pi: a follow-up and a steering
	// message.
	tracker.accept(4, "the follow-up message", "followUp");
	tracker.accept(5, "the steering message", "steer");
	// The run answers the steering message and MiniMax leaks a tool call.
	guard.noteDeliveredUserMessage(tracker.generationOf("the steering message"));
	const state = guard.mark({
		sessionId: "session-1",
		reason: "MiniMax streamed a tool invocation as text",
	});
	assert.equal(state.requestGeneration, 5);
	// Then Pi delivers the follow-up message and the run answers it.
	guard.noteDeliveredUserMessage(tracker.generationOf("the follow-up message"));
	assert.equal(guard.currentRequestGeneration(), 4);
	// The mark keeps the request that carried the framing: the delivery
	// does not rewrite it. The mark is read the way the settlement reads
	// it.
	const kept = guard.takeState();
	assert.notEqual(kept, undefined);
	assert.equal(kept?.requestGeneration, 5);
	// The settlement reads the mark that the guard keeps.
	// The newest accepted request is still the steering one, but the run
	// answers the follow-up now: the framing of the answer before the
	// delivery is not the framing of the answer now.
	assert.equal(settle(kept ?? state, 5, guard).action, "skip");
});

test("the session was replaced: the request of the old session is history", () => {
	const guard = new MalformedFramingGuard();
	guard.noteRunStart(3);
	// The session was replaced: the generation that the old session
	// answered is not the generation of the new one.
	guard.reset();
	assert.equal(guard.currentRequestGeneration(), 0);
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
