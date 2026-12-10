/**
 * One reminder system for the reconciliation of the Todos of a request.
 *
 * The harness owns the reminder of a request: it sends the reconciliation
 * instruction of the unified classifier and it records the state the agent
 * was told about. The package keeps the legacy block that rides along with
 * a continuation, and that block stands down when the agent was already
 * told about the state of the list.
 *
 * The tests are behavioural where the behaviour lives: the message that
 * goes out is the message the agent reads, and the message of the
 * reconciliation carries the state of the list instead of one item.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { continuationMessageFor } from "../harness/request-lifecycle.ts";
import { RECONCILIATION_INSTRUCTION_MARKER } from "../packages/jev-judge/dist/todo-reconciliation.js";

const indexSource = readFileSync(
	new URL("../index.ts", import.meta.url),
	"utf8",
);

/** The source around a place, with a window before and after it. */
function around(source, needle, before = 0, after = 1600) {
	const at = source.indexOf(needle);
	if (at === -1) return "";
	return source.slice(Math.max(0, at - before), at + after);
}

const item = { id: 7, subject: "close the verified item", status: "in_progress" };

test("the reconciliation instruction goes out as it is", () => {
	const instruction = `${RECONCILIATION_INSTRUCTION_MARKER} The task list of this request holds open items that need a decision.`;
	const message = continuationMessageFor(instruction, item);

	assert.equal(
		message,
		instruction,
		"the state of the list is the point of that message",
	);
	assert.match(message, /\[harness:request-reconciliation\]/);
});

test("every other instruction names the eligible item", () => {
	const instruction = "[harness:request-work] The request of the user is not finished.";
	const message = continuationMessageFor(instruction, item);

	assert.match(message, /\[harness:request-work\]/);
	assert.match(
		message,
		/close the verified item/,
		"the message names the item the request continues with",
	);
	assert.doesNotMatch(
		message,
		/\[harness:request-reconciliation\]/,
		"a plain continuation is not a reconciliation",
	);
});

test("an instruction without an eligible item goes out as it is", () => {
	const instruction = "[harness:request-work] The request of the user is not finished.";
	assert.equal(continuationMessageFor(instruction, null), instruction);
});

test("the harness tells the controller that the agent was told", () => {
	const region = around(
		indexSource,
		"async function dispatchRequestContinuation(",
		0,
		3200,
	);
	assert.ok(region, "the dispatch of the continuation is defined");
	assert.match(
		region,
		/continuationMessageFor\(instruction, item\)/,
		"the message that goes out is the one the helper builds",
	);
	assert.match(
		region,
		/RECONCILIATION_INSTRUCTION_MARKER/,
		"the reconciliation instruction is recognized",
	);
	assert.match(
		region,
		/controller\.noteReconciliationTold\?\.\(\)/,
		"the controller learns that the agent was told about the list",
	);
});
