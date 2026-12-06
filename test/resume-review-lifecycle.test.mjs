/**
 * The lifecycle of a request whose review is still to come.
 *
 * The bug this covers is a turn that never happened: a request whose
 * implementation was done and whose review had not been materialized yet
 * was terminated by a late post-compact resume. The request was ended, its
 * continuations were cancelled and Pi showed "Operation aborted.", while
 * the review of the diff never ran.
 *
 * The tests drive the real modules in the order the handler of index.ts
 * applies them: the phase of the workflow decides whether the review is
 * still to come, the work view of the request turns that into a work
 * state, the lifecycle decides what happens next, and the guard of the
 * resume decides whether the request is over. The wiring of index.ts
 * itself is asserted on its source, because the extension is not loaded as
 * a module by the suite.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import { decideResumeScope } from "../harness/resume-scope.ts";
import {
	RequestLifecycleController,
	readRequestWork,
} from "../harness/request-lifecycle.ts";
import {
	isReviewTodo,
	reviewPendingOf,
} from "../harness/review-pending.ts";
import {
	clearInternalControlTurnStop,
	markInternalControlTurnStop,
	takeInternalControlTurnStop,
} from "../harness/run-stop.ts";
import { classifyRunStop } from "../harness/repetition-guard.ts";
import { consumeObsoleteContinuation } from "../harness/obsolete-continuation.ts";

const here = dirname(fileURLToPath(import.meta.url));
const indexSource = readFileSync(join(here, "..", "index.ts"), "utf8");

/** The source around a place, with a window before and after it. */
function around(needle, before = 0, after = 1200) {
	const at = indexSource.indexOf(needle);
	if (at === -1) return "";
	return indexSource.slice(Math.max(0, at - before), at + after);
}

const todo = (id, status, subject = `task ${id}`, metadata) => ({
	id,
	status,
	subject,
	...(metadata ? { metadata } : {}),
});

/**
 * The snapshot of a request whose implementation is done.
 *
 * The list holds the finished implementation todo and, when the review is
 * materialized, the review todo of the chunk.
 */
function snapshot(options = {}) {
	const items = [todo(1, "completed", "[IMPLEMENT] Repair the resume")];
	if (options.reviewTodo) {
		items.push(todo(2, options.reviewTodo, "[REVIEW] chunk-1 the diff"));
	}
	return {
		available: true,
		items,
		ownItems: items,
		reviewPending: reviewPendingOf(options.phase, items),
	};
}

/**
 * The controller of the lifecycle, with the facts of a request.
 *
 * The state of the request is recorded, so the test can see whether the
 * request was ended and whether its continuations were given back.
 */
function controller(options = {}) {
	const state = { cancelled: [], sent: [], generation: 21 };
	const instance = new RequestLifecycleController({
		readSnapshot: async () => snapshot(options),
		dispatch: (instruction) => {
			state.sent.push(instruction);
		},
		cancel: (generation) => {
			state.cancelled.push(generation);
		},
		generation: () => state.generation,
	});
	return { instance, state };
}

test("the review is still to come while the review todo is not on the list", () => {
	const items = [todo(1, "completed", "[IMPLEMENT] Repair the resume")];
	// The workflow moved the phase to the review as soon as it derived the
	// chunks: the review todo does not exist yet.
	assert.equal(reviewPendingOf("review", items), true);
	assert.equal(reviewPendingOf("review_fixes", items), true);
	assert.equal(reviewPendingOf("implementation", items), true);
	assert.equal(reviewPendingOf("review_pending", items), true);
	// The review todo exists: the review work is on the list.
	const withReview = [...items, todo(2, "pending", "[REVIEW] chunk-1 the diff")];
	assert.equal(reviewPendingOf("review", withReview), false);
	// A confirmed finding of the review is not the review itself.
	const withFix = [...items, todo(2, "pending", "[REVIEW-FIX] the finding")];
	assert.equal(reviewPendingOf("review", withFix), true);
});

test("a review todo is a review todo and a fix todo is not", () => {
	assert.equal(isReviewTodo(todo(1, "pending", "[REVIEW] chunk-1")), true);
	assert.equal(isReviewTodo(todo(1, "pending", "[review] chunk-1")), true);
	assert.equal(isReviewTodo(todo(1, "pending", "[REVIEW]")), true);
	assert.equal(isReviewTodo(todo(1, "pending", "[REVIEW-FIX] the finding")), false);
	assert.equal(isReviewTodo(todo(1, "pending", "[IMPLEMENT] the work")), false);
	assert.equal(isReviewTodo(todo(1, "pending")), false);
});

test("the explicit kind of the metadata decides, like the workflow decides", () => {
	// The metadata names the review without a prefix in the subject: the
	// canonical classifier of the workflow calls it a review todo.
	const metadataOnly = todo(1, "completed", "Review chunk-1", { kind: "review" });
	assert.equal(isReviewTodo(metadataOnly), true);
	assert.equal(reviewPendingOf("review", [metadataOnly]), false);
	// The subject names the review but the metadata names another kind: the
	// metadata wins, so the prefix alone is not the proof of the review.
	const conflicting = todo(1, "completed", "[REVIEW] chunk-1", { kind: "implement" });
	assert.equal(isReviewTodo(conflicting), false);
	assert.equal(reviewPendingOf("review", [conflicting]), true);
	// A tombstoned todo is not review work: the agent removed it.
	const removed = todo(1, "deleted", "[REVIEW] chunk-1");
	assert.equal(isReviewTodo(removed), false);
	assert.equal(reviewPendingOf("review", [removed]), true);
});

test("a request whose review is to come is not finished", () => {
	const view = readRequestWork(snapshot({ phase: "review" }));
	assert.equal(view.work, "pending");
	assert.match(view.reason, /review work of the request is still to come/);
});

test("the lifecycle waits for the review instead of ending the request", async () => {
	const { instance, state } = controller({ phase: "review" });
	const decision = await instance.settle();
	assert.equal(decision.action, "wait");
	assert.equal(decision.work, "pending");
	// The request is not over: it keeps its lifecycle and its generation.
	assert.equal(instance.terminal, false);
	assert.equal(instance.generation, 21);
	// The continuations of the request are not given back.
	assert.equal(state.cancelled.length, 0);
	// The agent is not sent a continuation it cannot act on.
	assert.equal(state.sent.length, 0);
});

test("the late resume of a request that waits for the review is not terminal", () => {
	const decision = decideResumeScope({
		work: "pending",
		reason: "post-compact",
	});
	assert.equal(decision.action, "suppress");
	// The request that waits for the review is not over.
	assert.equal(decision.terminal, false);
	assert.match(decision.report ?? "", /waits for the review phase/);
});

test("the late resume of a complete request is terminal", () => {
	const decision = decideResumeScope({
		work: "complete",
		reason: "post-compact",
	});
	assert.equal(decision.action, "suppress");
	assert.equal(decision.terminal, true);
});

test("a complete request ends once and gives its continuations back", async () => {
	const { instance, state } = controller({ phase: "review", reviewTodo: "completed" });
	const decision = await instance.settle();
	assert.equal(decision.action, "idle");
	assert.equal(instance.terminal, true);
	assert.equal(state.cancelled.length, 1);
	assert.equal(state.cancelled[0], 21);
});

test("a request that waits for the review keeps the review and the validation alive", async () => {
	const { instance, state } = controller({ phase: "review" });
	await instance.settle();
	assert.equal(instance.terminal, false);
	assert.equal(state.cancelled.length, 0);
	// The review todo arrives: the request continues with the review work.
	const reviewed = controller({ phase: "review", reviewTodo: "pending" });
	const decision = await reviewed.instance.settle();
	assert.equal(decision.action, "continue");
	assert.equal(reviewed.instance.terminal, false);
	assert.equal(reviewed.state.sent.length, 1);
});

test("an unknown state is not a completion", async () => {
	const instance = new RequestLifecycleController({
		readSnapshot: async () => ({
			available: false,
			items: null,
			reason: "the task list could not be read",
		}),
	});
	const decision = await instance.settle();
	assert.notEqual(decision.action, "idle");
	assert.equal(instance.terminal, false);
});

test("a replaced request does not end the request that replaced it", async () => {
	const { instance, state } = controller({ phase: "review" });
	await instance.settle();
	assert.equal(instance.terminal, false);
	// The human starts a new request: the lifecycle belongs to the new one.
	state.generation = 22;
	instance.beginRequest(22);
	assert.equal(instance.generation, 22);
	assert.equal(instance.terminal, false);
	const decision = await instance.settle();
	assert.notEqual(decision.action, "idle");
	assert.equal(instance.terminal, false);
});

test("the stop of the harness is not the stop of the human", () => {
	// The harness stopped the run itself: the obsolete control turn.
	markInternalControlTurnStop();
	assert.equal(
		classifyRunStop({
			stoppedByGuard: false,
			stoppedInternally: takeInternalControlTurnStop(),
			stopReason: "aborted",
			signalAborted: true,
		}),
		"internal",
	);
	// The human stopped the run with Escape.
	assert.equal(
		classifyRunStop({
			stoppedByGuard: false,
			stoppedInternally: takeInternalControlTurnStop(),
			stopReason: "aborted",
			signalAborted: true,
		}),
		"human",
	);
});

test("the fact of an internal stop belongs to the run that is going", () => {
	markInternalControlTurnStop();
	assert.equal(takeInternalControlTurnStop(), true);
	// The next run of the model does not inherit the fact.
	assert.equal(takeInternalControlTurnStop(), false);
	// A run that ended without an assistant message leaves the fact behind;
	// the start of the next run forgets it.
	markInternalControlTurnStop();
	clearInternalControlTurnStop();
	assert.equal(takeInternalControlTurnStop(), false);
});

test("a request of the human after the continuation keeps the run alive", () => {
	const consumption = consumeObsoleteContinuation({
		messages: [
			{
				role: "custom",
				customType: "harness:auto-resume",
				content: "continue",
				details: { reason: "post-compact", scope: "request", nonce: "n1" },
			},
			{ role: "user", content: [{ type: "text", text: "and now the logs" }] },
		],
		index: 0,
	});
	assert.equal(consumption.abort, false);
	assert.match(consumption.reason, /request of the human/);
});

test("a pending workflow steer is not dropped by the cleanup of the resume", () => {
	// The workflow persisted the phase of the review and sent its steer.
	// The steer reaches the provider in this turn, and the cleanup of the
	// obsolete resume must not abort the run that carries it: the
	// workflow does not send that steer a second time.
	const steer = {
		role: "user",
		content: [
			{
				type: "text",
				text: "[harness:two-phase] The implementation todos of this request are done. Phase 2 (review) starts now.",
			},
		],
	};
	const resume = {
		role: "custom",
		customType: "harness:auto-resume",
		content: "continue",
		details: { reason: "post-compact", scope: "request", nonce: "n1" },
	};
	const assistant = {
		role: "assistant",
		content: [{ type: "text", text: "the implementation is done" }],
	};
	// The steer precedes the obsolete resume: the order in the tail is
	// irrelevant.
	const before = consumeObsoleteContinuation({
		messages: [assistant, steer, resume],
		index: 2,
		isHarnessText: (text) => text.startsWith("[harness:"),
	});
	assert.equal(before.abort, false);
	assert.match(before.reason, /instruction of the workflow/);
	assert.equal(before.messages.length, 2);
	// The steer follows the obsolete resume: the same answer.
	const after = consumeObsoleteContinuation({
		messages: [assistant, resume, steer],
		index: 1,
		isHarnessText: (text) => text.startsWith("[harness:"),
	});
	assert.equal(after.abort, false);
	assert.match(after.reason, /instruction of the workflow/);
	// The steer is gone from the messages of the aborted run: the run
	// that carried the continuation alone is still aborted.
	const alone = consumeObsoleteContinuation({
		messages: [assistant, resume],
		index: 1,
		isHarnessText: (text) => text.startsWith("[harness:"),
	});
	assert.equal(alone.abort, true);
});

test("an advisory message of the harness does not keep the run alive", () => {
	const advice = {
		role: "user",
		content: [
			{
				type: "text",
				text: "[harness:task-memory-reminder] Keep this request's work and findings durable.",
			},
		],
	};
	const resume = {
		role: "custom",
		customType: "harness:auto-resume",
		content: "continue",
		details: { reason: "post-compact", scope: "request", nonce: "n1" },
	};
	const assistant = {
		role: "assistant",
		content: [{ type: "text", text: "the implementation is done" }],
	};
	const consumption = consumeObsoleteContinuation({
		messages: [assistant, advice, resume],
		index: 2,
		isHarnessText: (text) => text.startsWith("[harness:"),
	});
	assert.equal(consumption.abort, true);
	assert.match(consumption.reason, /obsolete continuation only/);
});

test("the handler ends the request only on a proven completion", () => {
	const region = around("const decision = decideResumeScope({", 0, 2400);
	assert.ok(region, "the guard of the resume is registered");
	assert.match(
		region,
		/if \(decision\.terminal\) \{\s*requestLifecycle\?\.markTerminal\(decision\.reason\);\s*\}/,
		"the request ends only when the decision proves the completion",
	);
});

test("the handler tells the internal stop from the stop of the human", () => {
	const region = around("The stop is the one of the harness", 0, 900);
	assert.ok(region, "the obsolete control turn is stopped");
	assert.match(
		region,
		/markInternalControlTurnStop\(\);/,
		"the stop of the harness is marked for the boundary of the run",
	);
	// The fact is set before the abort: a host that ends the run while
	// the abort is still on the stack would let the boundary read an
	// empty fact and would classify the stop as the stop of the human.
	const marked = region.indexOf("markInternalControlTurnStop();");
	const aborted = region.indexOf("ctx.abort();");
	assert.ok(marked !== -1 && aborted !== -1, "the abort and the mark are both there");
	assert.ok(
		marked < aborted,
		"the fact of the internal stop is set before the abort that stops the run",
	);
	const start = around('pi.on("agent_start"', 0, 600);
	assert.match(
		start,
		/clearInternalControlTurnStop\(\);/,
		"the next run does not inherit the fact of an internal stop",
	);
});
