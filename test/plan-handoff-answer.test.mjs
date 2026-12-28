/**
 * The answer of the session travels back to the sender of a handoff.
 *
 * The tests use temporary directories: no real session, no real store of
 * the user, no provider.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	HANDOFF_ANSWER_MAX_LENGTH,
	HandoffAnswerTracker,
	spokenText,
} from "../harness/plan-handoff-answer.ts";
import { watchHandoffLifecycles } from "../harness/plan-handoff-lifecycle-watcher.ts";
import {
	createPlanHandoffMessage,
	Mailbox,
	ReplyStore,
} from "../packages/plan-handoff/dist/index.js";

const user = (text, fromHarness = false) => ({ role: "user", text, fromHarness });
const says = (text) => ({ role: "assistant", text });

/** A tracker whose session received the handoff h1. */
function received() {
	const tracker = new HandoffAnswerTracker();
	tracker.noteDelivery("h1", "plan one");
	tracker.noteMessage(user("plan one", true));
	return tracker;
}

/** A store with one message in it. */
function store(action) {
	const base = realpathSync(mkdtempSync(join(tmpdir(), "plan-handoff-answer-")));
	const mailbox = new Mailbox(join(base, "mailbox"));
	const replies = new ReplyStore(join(base, "replies"));
	mailbox.publish(
		createPlanHandoffMessage({
			id: "h1",
			correlationId: "e1",
			sender: { agentId: "claude", sessionId: "claude-1", workspace: base },
			recipient: {
				agentId: "agent-a",
				sessionId: "session-a",
				generation: 1,
				workspace: base,
			},
			action,
			plan: { summary: "a question", payload: "say PONG" },
		}),
	);
	return { mailbox, replies };
}

const done = [
	{ id: 1, subject: "Answer it", status: "completed", metadata: { handoffId: "h1" } },
];

test("the last words of the run are the answer, once the run settled", () => {
	const tracker = received();
	tracker.noteMessage(says("I look at it"));
	tracker.noteMessage(says(""));
	tracker.noteMessage(says("PONG"));
	assert.deepEqual(tracker.answerOf("h1"), { settled: false, text: "PONG" });
	tracker.noteSettled();
	assert.deepEqual(tracker.answerOf("h1"), { settled: true, text: "PONG" });
});

test("what the session says to the human never reaches the sender", () => {
	const tracker = received();
	tracker.noteMessage(says("PONG"));
	tracker.noteMessage(user("a private question of the human"));
	tracker.noteMessage(says("a private answer"));
	tracker.noteSettled();
	assert.deepEqual(tracker.answerOf("h1"), { settled: true, text: "PONG" });
});

test("a reminder of the harness continues the answer", () => {
	const tracker = received();
	tracker.noteMessage(says("half"));
	tracker.noteSettled();
	tracker.noteMessage(user("continue", true));
	tracker.noteMessage(says("whole"));
	assert.equal(tracker.answerOf("h1").settled, false);
	tracker.noteSettled();
	assert.deepEqual(tracker.answerOf("h1"), { settled: true, text: "whole" });
});

test("each handoff keeps its own answer", () => {
	const tracker = received();
	tracker.noteMessage(says("one"));
	tracker.noteDelivery("h2", "plan two");
	tracker.noteMessage(user("plan two", true));
	tracker.noteMessage(says("two"));
	tracker.noteSettled();
	assert.equal(tracker.answerOf("h1").text, "one");
	assert.equal(tracker.answerOf("h2").text, "two");
});

test("a handoff that never arrived has no answer", () => {
	const tracker = new HandoffAnswerTracker();
	tracker.noteDelivery("h1", "plan one");
	tracker.noteMessage(says("something else"));
	tracker.noteSettled();
	assert.equal(tracker.answerOf("h1"), undefined);
});

test("an answer without end is cut and says so", () => {
	const tracker = received();
	tracker.noteMessage(says("x".repeat(HANDOFF_ANSWER_MAX_LENGTH + 1)));
	assert.match(tracker.answerOf("h1").text, /the answer was cut/);
});

test("the thoughts and the tool calls of the session are not its words", () => {
	assert.equal(
		spokenText([
			{ type: "thinking", thinking: "secret", text: "secret" },
			{ type: "toolCall", name: "read" },
			{ type: "text", text: "PONG" },
		]),
		"PONG",
	);
});

test("the completion waits for the answer and carries it", async () => {
	const { mailbox, replies } = store("review");
	let answer = { settled: false };
	const round = () =>
		watchHandoffLifecycles({
			mailbox,
			replies,
			readTodos: () => done,
			answerOf: () => answer,
		});
	await round();
	assert.equal(replies.read("e1").length, 0, "the run still goes");
	answer = { settled: true, text: "PONG" };
	await round();
	await round();
	const written = replies.read("e1");
	assert.equal(written.length, 1);
	assert.equal(written[0].event, "completed");
	assert.match(written[0].detail, /Answer:\nPONG$/);
	assert.doesNotMatch(JSON.stringify(written[0].board), /PONG/);
});

test("a message for information is answered without an item of the list", async () => {
	const { mailbox, replies } = store("inform");
	await watchHandoffLifecycles({
		mailbox,
		replies,
		readTodos: () => [],
		answerOf: () => ({ settled: true, text: "Thank you" }),
	});
	assert.match(replies.read("e1")[0].detail, /Thank you/);
});

test("a review without an item of the list is not finished by its words", async () => {
	const { mailbox, replies } = store("review");
	await watchHandoffLifecycles({
		mailbox,
		replies,
		readTodos: () => [],
		answerOf: () => ({ settled: true, text: "I will do it" }),
	});
	assert.equal(replies.read("e1").length, 0);
});

test("the root entry feeds the tracker and the watcher", () => {
	const source = readFileSync(new URL("../index.ts", import.meta.url), "utf8");
	assert.match(source, /planHandoffAnswers\.noteDelivery\(message\.id, text\)/);
	assert.match(source, /planHandoffAnswers\.noteMessage\(/);
	assert.match(source, /planHandoffAnswers\.noteSettled\(\)/);
	assert.match(source, /answerOf: \(handoffId\) => planHandoffAnswers\.answerOf\(handoffId\)/);
});
