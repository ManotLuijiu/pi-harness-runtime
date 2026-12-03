/**
 * The capture of the work of a request.
 *
 * A request that asks for two things asks for two items of the task list.
 * One item of the list does not stand for the work that the request asks
 * for besides it, so the steps of the request are reconciled with the
 * list: the work that has no item is named.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import {
	captureInstruction,
	stepsOfRequest,
	uncoveredSteps,
} from "../harness/request-capture.ts";

test("the steps of a request are the work it names", () => {
	const steps = stepsOfRequest(
		"Fix the failing test of the parser, add the missing documentation, and update the changelog",
	);
	assert.equal(steps.length, 3);
	assert.match(steps[0], /parser/i);
	assert.match(steps[1], /documentation/i);
	assert.match(steps[2], /changelog/i);
});

test("a request of one thing has one step", () => {
	assert.deepEqual(stepsOfRequest("Fix the failing test of the parser"), [
		"Fix the failing test of the parser",
	]);
});

test("a clause that continues the one before it is not a step", () => {
	const steps = stepsOfRequest(
		"Fix the failing test of the parser, which fails on an empty input",
	);
	assert.equal(steps.length, 1);
	assert.match(steps[0], /parser/i);
});

test("a request without work has no steps", () => {
	assert.deepEqual(stepsOfRequest(""), []);
	assert.deepEqual(stepsOfRequest(undefined), []);
	assert.deepEqual(stepsOfRequest("Thanks!"), []);
});

test("one item of the list does not cover the other steps", () => {
	const steps = stepsOfRequest(
		"Inspect the code of the parser, add the missing tests, and update the documentation",
	);
	// The agent recorded one item of the three steps.
	const todos = [{ subject: "Inspect the code", status: "in_progress" }];
	const missing = uncoveredSteps(steps, todos);
	assert.equal(missing.length, 2);
	assert.ok(
		missing.some((step) => /tests/i.test(step)),
		"the missing tests are named",
	);
	assert.ok(
		missing.some((step) => /documentation/i.test(step)),
		"the missing documentation is named",
	);
});

test("an item that names the step covers it", () => {
	const steps = stepsOfRequest(
		"Add the missing tests of the parser, and update the documentation",
	);
	const todos = [
		{ subject: "Add the missing tests of the parser", status: "pending" },
		{
			subject: "Update the documentation",
			description: "the documentation of the parser is outdated",
		},
	];
	assert.deepEqual(uncoveredSteps(steps, todos), []);
});

test("a list that cannot be read covers nothing", () => {
	const steps = stepsOfRequest("Add the missing tests");
	assert.equal(uncoveredSteps(steps, undefined).length, 1);
});

test("the instruction names the request and the steps that have no item", () => {
	const instruction = captureInstruction("Add the missing tests", [
		"Add the missing tests",
	]);
	assert.match(instruction, /Add the missing tests/);
	assert.match(instruction, /no item in the task list yet/i);
	assert.match(instruction, /todo/i);
	// The instruction asks for the work of this request and nothing else.
	assert.match(instruction, /Do not start unrelated backlog work/i);
});

test("the status line of the session is not a step of the request", () => {
	// The host appends the status of the session to the prompt of the
	// human. It is a status and not work, so no item of the task list
	// can cover it.
	assert.deepEqual(stepsOfRequest("  Worked for 1m 52s • 10:56 AM"), []);
	assert.deepEqual(stepsOfRequest("Worked for 3m 11s • 10:56 AM"), []);
	assert.deepEqual(stepsOfRequest("Worked for 1h 2m 3s • 9:07 AM"), []);
	assert.deepEqual(stepsOfRequest("Worked for 6s - 10:58 AM"), []);
	assert.deepEqual(stepsOfRequest("Worked for 45s – 10:58 PM"), []);
});

test("the request that follows a status line keeps its steps", () => {
	// The status line runs directly into the text that follows it.
	const steps = stepsOfRequest(
		"  Worked for 6s • 10:58 AM then fix the Jev habit and add these new tasks to the task list",
	);
	// The two requests of the sentence are two steps, and the status
	// line belongs to neither of them.
	assert.equal(steps.length, 2);
	assert.match(steps[0], /fix the Jev habit/i);
	assert.match(steps[1], /new tasks/i);
	assert.ok(
		!steps.some((step) => /worked for/i.test(step)),
		"the status line is not part of the step",
	);
});

test("a status line inside a batch of requests leaves the real steps", () => {
	const steps = stepsOfRequest(
		"please read the report\n  Worked for 1m 52s • 10:56 AM and fix the parser",
	);
	assert.equal(steps.length, 2);
	assert.match(steps[0], /read the report/i);
	assert.match(steps[1], /fix the parser/i);
});

test("a sentence that mentions a duration is a step", () => {
	// The filter recognises the format of the host and not the word
	// "worked" alone.
	const steps = stepsOfRequest("I worked for 3 hours on the parser");
	assert.equal(steps.length, 1);
	assert.match(steps[0], /parser/i);
});

test("the status line of the session covers no step of the reminder", () => {
	// The reminder named the status line as work that has no item.
	// It is not work, so the reminder stays quiet about it.
	const steps = stepsOfRequest(
		"  Worked for 1m 52s • 10:56 AM then fix the Jev habit",
	);
	const todos = [
		{
			subject: "Fix the Jev habit: one countdown and the recommended choice",
			status: "in_progress",
		},
	];
	assert.deepEqual(uncoveredSteps(steps, todos), []);
});
