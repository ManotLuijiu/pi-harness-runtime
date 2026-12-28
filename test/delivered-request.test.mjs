/**
 * The requests that wait for their message.
 *
 * Pi reports the input of the human before the message arrives, and a
 * message that is queued while a run goes is drained inside that run: the
 * message of a request arrives later than the request itself. The tracker
 * holds the requests that wait, so the delivery of a message knows the
 * request that the message carries.
 */
import test from "node:test";
import assert from "node:assert/strict";

import { DeliveredRequestTracker } from "../harness/delivered-request.ts";

test("the message of a request carries the generation of that request", () => {
	const tracker = new DeliveredRequestTracker();
	tracker.accept(3, "the first request");
	assert.equal(tracker.generationOf("the first request"), 3);
});

test("a message that no request names carries no request", () => {
	const tracker = new DeliveredRequestTracker();
	tracker.accept(3, "the first request");
	assert.equal(tracker.generationOf("a message of the harness"), undefined);
});

test("the oldest request of the same words is the one that arrives first", () => {
	const tracker = new DeliveredRequestTracker();
	tracker.accept(3, "the same words");
	tracker.accept(4, "the same words");
	assert.equal(tracker.generationOf("the same words"), 3);
	assert.equal(tracker.generationOf("the same words"), 4);
});

test("two requests of the same words are delivered the way Pi delivers them", () => {
	const tracker = new DeliveredRequestTracker();
	// The human writes a prompt that waits as a follow-up and then a
	// prompt of the same words that waits as a steering message.
	tracker.accept(3, "the same words", "followUp");
	tracker.accept(4, "the same words", "steer");
	// Pi drains the steering queue before the follow-up queue, and it
	// takes the first message of the same words from the queue it checks.
	assert.equal(tracker.generationOf("the same words"), 4);
	assert.equal(tracker.generationOf("the same words"), 3);
});

test("the words of a request can be named after the request was accepted", () => {
	const tracker = new DeliveredRequestTracker();
	// The helper that begins a request does not know the words of the
	// message: the seam of the input knows them and names the request.
	tracker.accept(3);
	tracker.accept(3, "the words of the human");
	assert.equal(tracker.generationOf("the words of the human"), 3);
	// The request keeps one message and not two: no accept of it waits
	// without words.
	assert.equal(tracker.generationOf("a message of the harness"), undefined);
});

test("the queue of a request can be named after the request was accepted", () => {
	const tracker = new DeliveredRequestTracker();
	// The helper that begins a request does not know the words of the
	// message nor the queue it waits in: the seam of the input knows
	// both. The request waits as a follow-up.
	tracker.accept(3);
	tracker.accept(3, "the words of the human", "followUp");
	// The human writes a prompt of the same words that waits as a
	// steering message, and it is the one that Pi delivers first.
	tracker.accept(4, "the words of the human", "steer");
	// Pi drains the steering queue before the follow-up queue, so the
	// steering request is the one that arrives first.
	assert.equal(tracker.generationOf("the words of the human"), 4);
	assert.equal(tracker.generationOf("the words of the human"), 3);
	// The request keeps one message and not two: no accept of it waits
	// without words.
	assert.equal(tracker.generationOf("a message of the harness"), undefined);
});

test("a request whose message has no words keeps one accept and not two", () => {
	const tracker = new DeliveredRequestTracker();
	// The helper that begins a request does not know the words of the
	// message: the seam of the input knows them, and they are empty.
	tracker.accept(3);
	tracker.accept(3, "");
	// The request keeps one accept: the accept of the helper was named.
	assert.equal(tracker.generationOf(""), 3);
	// No accept of it waits without words.
	assert.equal(tracker.generationOf("a message of the harness"), undefined);
});

test("a request of the harness has no words and is taken by the next unnamed message", () => {
	const tracker = new DeliveredRequestTracker();
	tracker.accept(3, "the first request");
	// The harness starts a request and writes the message of it right
	// after: the words of that message are not known when the request
	// begins.
	tracker.accept(4);
	assert.equal(tracker.generationOf("a message of the harness"), 4);
	// The request of the human is still waiting for its message.
	assert.equal(tracker.generationOf("the first request"), 3);
});

test("a message that names a request does not take the request of the harness", () => {
	const tracker = new DeliveredRequestTracker();
	tracker.accept(4);
	tracker.accept(5, "the words of the human");
	assert.equal(tracker.generationOf("the words of the human"), 5);
	assert.equal(tracker.generationOf("a message of the harness"), 4);
});

test("a prompt that Pi expands claims its request", () => {
	const tracker = new DeliveredRequestTracker();
	// The human types a skill command while a run answers another
	// request: Pi expands the command before it queues the message, so
	// the words that arrive are not the words the human wrote.
	tracker.accept(4, "/skill:review the diff");
	const generation = tracker.generationOf(
		'<skill name="review" location="/tmp/review.md">\nbody\n</skill>',
	);
	assert.equal(generation, 4);
});

test("a message of the harness does not take the message of an expanded prompt", () => {
	const tracker = new DeliveredRequestTracker();
	tracker.accept(4, "/skill:review the diff", "steer");
	// The harness queues a message of its own: the harness knows its
	// words, so the message names no request and takes none.
	tracker.noteQueuedMessage("a message of the harness", "steer", 3);
	assert.equal(tracker.generationOf("a message of the harness"), undefined);
	// The expanded prompt still claims its request.
	assert.equal(
		tracker.generationOf(
			'<skill name="review" location="/tmp/review.md">\nbody\n</skill>',
		),
		4,
	);
});

test("a prompt that Pi expands in the steering queue is delivered before the follow-up", () => {
	const tracker = new DeliveredRequestTracker();
	// The human queues a prompt template that waits as a follow-up and a
	// skill command that waits as a steering message. Pi drains the
	// steering queue first.
	tracker.accept(4, "/compact", "followUp");
	tracker.accept(5, "/skill:review", "steer");
	// The steering message arrives first, with the words that Pi wrote.
	const generation = tracker.generationOf("<skill name=\"review\">\nbody\n</skill>");
	assert.equal(generation, 5);
	// The follow-up message arrives after it, with the words that Pi
	// wrote for the template.
	assert.equal(tracker.generationOf("the compacted summary"), 4);
});

test("two prompts that Pi expands in one queue are delivered in the order of Pi", () => {
	const tracker = new DeliveredRequestTracker();
	// The human queues two skill commands: Pi delivers the oldest first.
	tracker.accept(4, "/skill:first");
	tracker.accept(5, "/skill:second");
	assert.equal(tracker.generationOf('<skill name="first">'), 4);
	assert.equal(tracker.generationOf('<skill name="second">'), 5);
});

test("a cleared queue withdraws every message that waited in it", () => {
	const tracker = new DeliveredRequestTracker();
	tracker.accept(3, "the first words", "steer");
	tracker.accept(4, "the second words", "followUp");
	// Pi returned both messages to the editor, and the human sends them
	// again one by one. Only the first input sees the empty queue.
	tracker.withdrawQueued();
	tracker.accept(5, "the first words", "steer");
	tracker.accept(6, "the second words", "steer");
	assert.equal(tracker.generationOf("the first words"), 5);
	assert.equal(tracker.generationOf("the second words"), 6);
});

test("a cleared queue keeps what never waited in it", () => {
	const tracker = new DeliveredRequestTracker();
	// A prompt that starts a run, a message of the harness and a request
	// whose words are not known yet.
	tracker.accept(3, "a prompt that starts a run");
	tracker.noteQueuedMessage("a message of the harness", "steer", 9);
	tracker.accept(4);
	tracker.withdrawQueued();
	assert.equal(tracker.generationOf("a prompt that starts a run"), 3);
	assert.equal(tracker.generationOf("a message of the harness"), undefined);
	assert.equal(tracker.generationOf("other words"), 4);
});

test("words that name a waiting request put it into the queue", () => {
	const tracker = new DeliveredRequestTracker();
	// The harness begins the request without words, and the input names it.
	tracker.accept(3);
	tracker.accept(3, "the words of the human", "steer");
	tracker.withdrawQueued();
	assert.equal(tracker.generationOf("the words of the human"), undefined);
});

test("a prompt that Pi refused to start does not win the same words", () => {
	const tracker = new DeliveredRequestTracker();
	tracker.accept(3, "the words of the human");
	tracker.accept(4, "other words");
	tracker.withdrawRewritten("the words of the human");
	tracker.accept(5, "the words of the human");
	assert.equal(tracker.generationOf("the words of the human"), 5);
	assert.equal(tracker.generationOf("other words"), 4);
});

test("a steering message that Pi expands comes before a follow-up of the same words", () => {
	const tracker = new DeliveredRequestTracker();
	// Pi delivers a follow-up only when no steering message waits.
	tracker.accept(4, "/triage", "steer");
	tracker.accept(5, "the expanded words", "followUp");
	assert.equal(tracker.generationOf("the expanded words"), 4);
	assert.equal(tracker.generationOf("the expanded words"), 5);
});

test("a prompt that starts a run does not take the words of a follow-up", () => {
	const tracker = new DeliveredRequestTracker();
	tracker.accept(4, "/skill:review");
	tracker.accept(5, "the exact words", "followUp");
	assert.equal(tracker.generationOf("the exact words"), 5);
});

test("a template that Pi refused to start does not take a later template", () => {
	const tracker = new DeliveredRequestTracker();
	// The login was not valid, so this prompt never arrives.
	tracker.accept(4, "/review");
	tracker.accept(5, "a plain prompt");
	assert.equal(tracker.generationOf("a plain prompt"), 5);
	tracker.accept(6, "/triage", "steer");
	assert.equal(tracker.generationOf("the expanded triage"), 6);
	assert.equal(tracker.generationOf("other words"), undefined);
});

test("a template that starts a run arrives before a template that was queued after it", () => {
	const tracker = new DeliveredRequestTracker();
	tracker.accept(4, "/review");
	tracker.accept(5, "/triage", "steer");
	assert.equal(tracker.generationOf("the expanded review"), 4);
	assert.equal(tracker.generationOf("the expanded triage"), 5);
});

test("words of a channel that are sent again belong to the new request", () => {
	const tracker = new DeliveredRequestTracker();
	tracker.accept(4);
	tracker.noteQueuedMessage("run the canary", "steer", 4);
	// Pi returned the message to the editor, and Telegram sends it again.
	tracker.accept(5);
	tracker.noteQueuedMessage("run the canary", "steer", 5);
	tracker.noteQueuedMessage("other words", "steer", 5);
	tracker.withdrawOlderCopies("run the canary");
	assert.equal(tracker.generationOf("run the canary"), 5);
	assert.equal(tracker.generationOf("run the canary"), undefined);
});

test("the history of the session is bounded", () => {
	const tracker = new DeliveredRequestTracker(2);
	tracker.accept(1, "one");
	tracker.accept(2, "two");
	tracker.accept(3, "three");
	// The oldest request is history: it cannot be the one that arrives.
	assert.equal(tracker.generationOf("one"), undefined);
	assert.equal(tracker.generationOf("two"), 2);
});

test("the session was replaced: the requests that wait are history", () => {
	const tracker = new DeliveredRequestTracker();
	tracker.accept(3, "the first request");
	tracker.reset();
	assert.equal(tracker.generationOf("the first request"), undefined);
});
