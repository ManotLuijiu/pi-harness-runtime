/**
 * The boundary between a message of the human and a message of the harness.
 *
 * A message of the harness is not an answer of the human: it must not close
 * a pending question, it must not end a wait and it must not count as the
 * activity of the human. The judge reads the activity of the human to know
 * whether the human is there, and a reminder of the harness says nothing
 * about that.
 *
 * The origin of a message is decided where the message is sent: the message
 * that Pi delivers carries no marker of its own, and the input event of Pi
 * cannot tell a message of the harness from a message that a channel
 * relayed. The harness has one seam for the messages that it writes itself
 * and one for the words of the human that a channel relays.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import { userReplyEffect } from "../harness/pending-question-state.ts";
import {
	createMessageProvenance,
	harnessMessageText,
} from "../harness/harness-message.ts";

const here = dirname(fileURLToPath(import.meta.url));
const indexSource = readFileSync(join(here, "..", "index.ts"), "utf8");

test("a reply of the human closes the question and ends the wait", () => {
	assert.equal(
		userReplyEffect({ waiting: true, questionOpen: true }),
		"cancelled-wait-and-question",
	);
	assert.equal(
		userReplyEffect({ waiting: false, questionOpen: true }),
		"cancelled-question",
	);
	assert.equal(
		userReplyEffect({ waiting: false, questionOpen: false }),
		"none",
	);
});

test("a message of the harness closes nothing", () => {
	assert.equal(
		userReplyEffect({
			waiting: true,
			questionOpen: true,
			fromHarness: true,
		}),
		"none",
		"the wait of the question survives the reminder of the harness",
	);
	assert.equal(
		userReplyEffect({
			waiting: false,
			questionOpen: true,
			fromHarness: true,
		}),
		"none",
		"the question survives the reminder of the harness",
	);
});

test("the origin of a message is the seam that sent it", () => {
	const provenance = createMessageProvenance();
	provenance.noteHarness("continue the work");
	assert.equal(provenance.originOf("continue the work"), "harness");
	assert.equal(
		provenance.originOf("something else"),
		"human",
		"a message that nobody sent is the message of the human",
	);
});

test("the words of the human keep their precedence", () => {
	const provenance = createMessageProvenance();
	// The harness sends a message, and the human writes the same words.
	provenance.noteHarness("resume");
	provenance.noteHuman("resume");
	assert.equal(
		provenance.originOf("resume"),
		"harness",
		"the message of the harness arrives first",
	);
	assert.equal(
		provenance.originOf("resume"),
		"human",
		"the message of the human that repeats the words of the harness is the message of the human",
	);
});

test("the history of a session gives the human the precedence", () => {
	const provenance = createMessageProvenance();
	provenance.noteHarness("resume");
	assert.equal(provenance.isHarnessText("resume"), true);
	provenance.noteHuman("resume");
	assert.equal(
		provenance.isHarnessText("resume"),
		false,
		"a text that the human used is the text of the human",
	);
});

test("the reminder of the task list is a message of the harness", () => {
	const provenance = createMessageProvenance();
	assert.equal(
		provenance.isHarnessText(
			"Please record the work of this request in the task list (todo): do the thing",
		),
		true,
	);
	assert.equal(
		provenance.isHarnessText("Please add all tasks to task list todo"),
		true,
	);
});

test("the history of the messages is bounded", () => {
	const provenance = createMessageProvenance(2);
	provenance.noteHarness("first");
	provenance.noteHarness("second");
	provenance.noteHarness("third");
	assert.equal(
		provenance.isHarnessText("first"),
		false,
		"the oldest text is dropped",
	);
	assert.equal(provenance.isHarnessText("second"), true);
	assert.equal(provenance.isHarnessText("third"), true);
});

test("the text of a message is built the way the handler reads it", () => {
	assert.equal(harnessMessageText("hello"), "hello");
	assert.equal(
		harnessMessageText([
			{ type: "text", text: "first" },
			{ type: "text", text: "second" },
		]),
		"first\nsecond",
	);
	assert.equal(harnessMessageText([{ type: "image" }]), "");
	assert.equal(harnessMessageText(42), "");
});

test("the harness sends through the two seams", () => {
	assert.ok(
		indexSource.includes("function sendHarnessMessage("),
		"the messages of the harness have their own seam",
	);
	assert.ok(
		indexSource.includes("function sendHumanMessage("),
		"the words of the human that a channel relays have their own seam",
	);
	const hostCalls = indexSource.match(/pi\.sendUserMessage\(/g) ?? [];
	assert.equal(
		hostCalls.length,
		2,
		"the host is called in the two seams only: the seams that know the origin",
	);
	assert.match(
		indexSource,
		/messageProvenance\.noteHarness\(harnessMessageText\(content\)\)/,
		"the text of the message of the harness is remembered before it is sent",
	);
	assert.match(
		indexSource,
		/messageProvenance\.noteHuman\(harnessMessageText\(content\)\)/,
		"the text of the words of the human is remembered before they are sent",
	);
});

test("the words of the human travel through the human seam", () => {
	for (const needle of [
		'sendHumanMessage(pi, message, { deliverAs: "steer" })',
		'sendHumanMessage(pi, text, { deliverAs: "steer" })',
		'sendHumanMessage(pi, cmd.text, { deliverAs: "steer" })',
	]) {
		assert.ok(
			indexSource.includes(needle),
			`the words of the human are not the traffic of the harness: ${needle}`,
		);
	}
});

test("the handler of the messages respects the boundary", () => {
	assert.match(
		indexSource,
		/const fromHarness = messageProvenance\.originOf\(content\) === "harness";/,
		"the message is classified before it is handled",
	);
	assert.match(
		indexSource,
		/questionOpen: hasOpenQuestion\(\),\s*fromHarness,/,
		"the reply effect knows that the message is a message of the harness",
	);
	assert.match(
		indexSource,
		/if \(!fromHarness\) \{[\s\S]{0,200}lastUserMessage = new Date\(\);/,
		"the activity of the human is not the activity of the harness",
	);
});

test("the input of the human is remembered before the message arrives", () => {
	assert.match(
		indexSource,
		/messageProvenance\.noteHuman\(event\.text \?\? ""\);/,
		"the words of the human are remembered when Pi reports the input",
	);
	assert.match(
		indexSource,
		/if \(event\.source === "extension"\) return;/,
		"the traffic of the harness is not the input of the human",
	);
});
