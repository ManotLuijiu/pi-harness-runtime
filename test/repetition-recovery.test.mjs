/**
 * The recovery of a run that repeats itself.
 *
 * The guard of the repetition stops a run whose output repeats itself, and
 * the session may recover that run once: the same request continues with the
 * open todo that it owns.
 *
 * The cases of this suite are the cases of the handoff:
 *
 * - a guard abort with owned open work recovers exactly once,
 * - the markers quoted by the user do not stop anything,
 * - a run that the human stopped is not recovered,
 * - a list that cannot be read and an empty list are not recovered,
 * - a todo of another request is not the work of this one,
 * - a question that waits and a pause are not recovered,
 * - a repetition that comes back after the recovery blocks the run and
 *   leaves the todo open,
 * - the findings of an answer that interleaves the markers survive the
 *   recovery.
 *
 * The tests read the modules of the harness: no program of the machine is
 * called and no model is asked anything.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import {
	RepetitionDetector,
	contextWithoutRepetitiveTail,
} from "../harness/repetition-guard.ts";
import { RepetitionGuardRuntime } from "../harness/repetition-guard-runtime.ts";
import { decideRepetitionRecovery } from "../harness/repetition-recovery.ts";
import {
	captureRequestScope,
	itemsOfRequest,
} from "../harness/jev-request-scope.ts";
import { MALFORMED_FRAMING_MARKER } from "../harness/malformed-framing.ts";

/**
 * The marker of a provider that arrives in pieces.
 *
 * The unit carries a frame on both sides and an invisible control character
 * in the frame that opens it: the token of a provider does not look like a
 * word, and the model does not repeat it on purpose.
 *
 * The marker is the one of the harness, byte for byte: a fixture that
 * writes its own marker is a fixture that can drift away from the output
 * of the provider.
 */
const MARKER = MALFORMED_FRAMING_MARKER;

/**
 * The finding of a review that the answer carries before it degenerates.
 */
const FINDING =
	"FINDING: the recovery of a repetition must not dispatch a second resume.";

/**
 * The answer of the model: the markers arrive again and again, with prose
 * between them, and the findings of the review are in the prose.
 */
function minimaxAnswer(findings = FINDING) {
	let text = "";
	for (let index = 0; index < 40; index += 1) {
		text += `${MARKER} the review of the diff continues `;
	}
	return `${findings}\n${text}`;
}

/**
 * The chunks of a stream: the answer of the model arrives in pieces, and the
 * guard sees the pieces.
 */
function chunksOf(text, size = 37) {
	const chunks = [];
	for (let index = 0; index < text.length; index += size) {
		chunks.push(text.slice(index, index + size));
	}
	return chunks;
}

/**
 * The facts of a session that owns an open todo.
 */
function ownedFacts(overrides = {}) {
	return {
		detected: true,
		stoppedByGuard: true,
		recoveryTried: false,
		requestMatches: true,
		work: "unfinished",
		todosReadable: true,
		ownedOpenTodo: true,
		paused: false,
		questionOpen: false,
		budgetSpent: false,
		...overrides,
	};
}

test("a guard abort with owned open work recovers exactly once", () => {
	const runtime = new RepetitionGuardRuntime({
		identity: {
			sessionId: () => "session-1",
			requestGeneration: () => 1,
		},
	});
	// The run is stopped by the guard: the guard is marked before the run is
	// aborted.
	const state = runtime.observeDelta(minimaxAnswer(), () => {});
	assert.ok(state, "the guard did not find the repetition");
	assert.equal(runtime.stoppedByGuard(), true);
	// The request owns an open todo, so the recovery continues that todo.
	const decision = decideRepetitionRecovery(ownedFacts());
	assert.equal(decision.action, "recover");
	// One recovery per run: the second claim is refused.
	assert.equal(runtime.claimRecovery(), true);
	assert.equal(runtime.claimRecovery(), false);
});

test("the findings of the answer survive the recovery", () => {
	const answer = minimaxAnswer();
	const detector = new RepetitionDetector();
	let finding;
	for (const chunk of chunksOf(answer)) {
		finding = detector.push(chunk) ?? finding;
	}
	assert.ok(finding, "the guard did not find the repetition");
	// The cleanup of the noise keeps the prose between the markers: the
	// findings of the review are the part of the answer that matters.
	const cleaned = contextWithoutRepetitiveTail(
		[{ role: "assistant", content: answer }],
		finding,
	);
	const text = cleaned[0].content;
	assert.ok(text.includes(FINDING), "the findings of the review are gone");
	assert.ok(!text.includes(MARKER), "the noise is still in the context");
	// The note of the guard says that the output repeated itself.
	assert.match(text, /repeated/);
});

test("the markers quoted by the user do not stop the run", () => {
	// The guard only sees the delta of the answer: a user message and a
	// tool result may quote the same markers.
	const detector = new RepetitionDetector();
	assert.equal(detector.push(`the marker is ${MARKER}`), undefined);
	const answer = minimaxAnswer();
	let finding;
	for (const chunk of chunksOf(answer)) {
		finding = detector.push(chunk) ?? finding;
	}
	assert.ok(finding, "the guard did not find the repetition");
	// The cleanup leaves the evidence of the human and of the tools alone.
	const messages = [
		{ role: "user", content: `why does the output carry ${MARKER}?` },
		{ role: "assistant", content: answer },
		{ role: "toolResult", content: `the file carries ${MARKER}` },
	];
	const cleaned = contextWithoutRepetitiveTail(messages, finding);
	assert.equal(cleaned[0], messages[0]);
	assert.equal(cleaned[2], messages[2]);
});

test("a run that the human stopped is not recovered", () => {
	const decision = decideRepetitionRecovery(ownedFacts({ stoppedByGuard: false }));
	assert.equal(decision.action, "skip");
	assert.match(decision.reason, /guard/);
});

test("a list that cannot be read and an empty list are not recovered", () => {
	const unreadable = decideRepetitionRecovery(
		ownedFacts({ todosReadable: false, ownedOpenTodo: false }),
	);
	assert.equal(unreadable.action, "skip");
	assert.match(unreadable.reason, /could not be read/);
	const empty = decideRepetitionRecovery(ownedFacts({ ownedOpenTodo: false }));
	assert.equal(empty.action, "skip");
	assert.match(empty.reason, /no open todo/);
});

test("a todo of another request is not the work of this one", () => {
	// The list of the session when the request started: the todo of the
	// earlier request was already open, and this request did not touch it.
	const items = [
		{ id: 1, subject: "the work of the earlier request", status: "pending" },
		{ id: 2, subject: "the work of this request", status: "in_progress" },
	];
	const scope = captureRequestScope([items[0]], 2);
	const own = itemsOfRequest(items, scope);
	assert.deepEqual(
		own.map((item) => item.id),
		[2],
		"the todo of the earlier request belongs to the earlier request",
	);
	// The request of the human owns the open todo of its own work, so the
	// recovery continues that one.
	const decision = decideRepetitionRecovery(ownedFacts());
	assert.equal(decision.action, "recover");
});

test("a question that waits and a pause are not recovered", () => {
	const question = decideRepetitionRecovery(ownedFacts({ questionOpen: true }));
	assert.equal(question.action, "skip");
	assert.match(question.reason, /question/);
	const paused = decideRepetitionRecovery(ownedFacts({ paused: true }));
	assert.equal(paused.action, "skip");
	assert.match(paused.reason, /paused/);
});

test("a repetition that comes back after the recovery blocks the run", () => {
	const runtime = new RepetitionGuardRuntime({
		identity: {
			sessionId: () => "session-1",
			requestGeneration: () => 1,
		},
	});
	assert.ok(runtime.observeDelta(minimaxAnswer(), () => {}));
	// The recovery of the run is claimed and used.
	assert.equal(runtime.claimRecovery(), true);
	assert.equal(runtime.recoveryTried(), true);
	// The next run repeats itself again: the retry is used, the run is not
	// recovered a second time, and the todo of the request stays open.
	const blocked = decideRepetitionRecovery(
		ownedFacts({ recoveryTried: true }),
	);
	assert.equal(blocked.action, "block");
	assert.match(blocked.reason, /after the recovery/);
});

test("the unknown state of the work is not a work", () => {
	// The state of the work is read from another seam, and it may be
	// unknown while the request owns an open todo.
	const unknown = decideRepetitionRecovery(ownedFacts({ work: "unknown" }));
	assert.equal(unknown.action, "recover");
	assert.doesNotMatch(unknown.reason, /unfinished/);
	// Without an open todo of the request there is nothing to continue.
	const withoutTodo = decideRepetitionRecovery(
		ownedFacts({ work: "unknown", ownedOpenTodo: false }),
	);
	assert.equal(withoutTodo.action, "skip");
	assert.match(withoutTodo.reason, /no open todo/);
});
