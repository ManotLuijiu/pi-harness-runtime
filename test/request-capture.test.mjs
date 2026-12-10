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
	canonicalRequest,
	captureInstruction,
	originOfRequest,
	stepsOfRequest,
	uncoveredSteps,
} from "../harness/request-capture.ts";
import {
	RequestScopeTracker,
	itemsOfRequest,
} from "../harness/jev-request-scope.ts";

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
test("a reminder that quotes the request is not decomposed again", () => {
	// The harness writes the reminder of the list as a message of its
	// own. A reference that is decomposed again turns one request into
	// instructions about recording the request.
	const reminder = [
		"The task list of this session does not hold the work of this request.",
		"This request is the work to record: Deploy the runtime reader on the server and verify the installation.",
		"These steps of it have no item in the task list yet: Deploy the runtime reader on the server; verify the installation.",
		"Use todo (the local Todos list, not bd). Read the pending and the in_progress items first; reuse the existing items and avoid duplicates.",
		"Add one item per missing step, the subject in the imperative, and the description with what the step is and how it is checked.",
		"Give every item you create its own completion condition in the metadata key completionCondition: the check that decides it, in the words of the step.",
		"Put an external blocker in the metadata key blockedReason, with the reason, who can clear it and the exact next action; an item that waits for someone else stays open with that blocker.",
		"Update progress, blockers and the exact next action, and mark an item completed only when its required validation has passed.",
		"Do not start unrelated backlog work.",
	].join(" ");
	const steps = stepsOfRequest(reminder);
	// The two steps of the request of the human, and nothing else.
	assert.equal(steps.length, 2);
	assert.match(steps[0], /Deploy the runtime reader/i);
	assert.match(steps[1], /verify the installation/i);
	assert.ok(
		!steps.some((step) => /pending and the in_progress/i.test(step)),
		"the instruction about reading the list is not a step",
	);
	assert.ok(
		!steps.some((step) => /one item per missing step/i.test(step)),
		"the instruction about adding an item is not a step",
	);
});
test("the request of the capture is the request of the human", () => {
	// The harness asks the agent to record the work of a request with
	// a sentence of its own. The request is what follows the arrow.
	const capture =
		"Please record the work of this request in the task list (todo): also don't forget to implement this -> Deploy the runtime reader on the server and verify the installation";
	const steps = stepsOfRequest(capture);
	assert.equal(steps.length, 2);
	assert.match(steps[0], /Deploy the runtime reader/i);
	assert.match(steps[1], /verify the installation/i);
});
test("the request and the message that quotes it have one identity", () => {
	const request = "Deploy the runtime reader on the server";
	const reminder = `This request is the work to record: ${request} These steps of it have no item in the task list yet: ${request}. Use todo (the local Todos list, not bd).`;
	const canonical = canonicalRequest(reminder);
	assert.equal(canonical.quoted, true);
	assert.equal(canonical.request, request);
	// The identity of the request is the identity of the reference to it.
	assert.equal(canonical.origin, originOfRequest(request));
	assert.equal(canonicalRequest(request).quoted, false);
});
test("the reminder quotes the request and not another reminder", () => {
	// A reminder that quotes a reminder would grow with every round.
	const reminder =
		"This request is the work to record: Deploy the runtime reader on the server These steps of it have no item in the task list yet: Deploy the runtime reader on the server. Use todo (the local Todos list, not bd).";
	const instruction = captureInstruction(reminder, ["Deploy the runtime reader on the server"]);
	assert.ok(
		!instruction.includes("This request is the work to record: This request is the work to record:"),
		"the reminder does not quote a reminder",
	);
});
test("a status statement is not a step of the request", () => {
	// The probes of the review of the coverage of the request steps.
	assert.deepEqual(stepsOfRequest("Validation: 98 OmniGraph tests"), []);
	assert.deepEqual(stepsOfRequest("Honcho now connects in 85 ms"), []);
	assert.deepEqual(stepsOfRequest("No reboot is required"), []);
	assert.deepEqual(
		stepsOfRequest(
			"Validation passed with 98 OmniGraph tests and the root TypeScript check",
		),
		[],
	);
});
test("the work of a request stays a step", () => {
	const steps = stepsOfRequest(
		"Ensure implementation of persistent OmniGraph settings, environment variables still override the files, the runtime reader change still needs deployment, and record the notes in wiki/minimax-omnigraph-check.md",
	);
	assert.ok(steps.length >= 4, "the work of the request is named");
	assert.ok(
		steps.some((step) => /needs deployment/i.test(step)),
		"the deployment is named",
	);
	assert.ok(
		steps.some((step) => /record the notes/i.test(step)),
		"the recording is named",
	);
});
test("the work the human reports is a step of the request", () => {
	// A human that asks for the work it did to be recorded names it.
	const steps = stepsOfRequest(
		"I documented the complete Minimax plan (wiki/minimax-plan.md) and I added a setup prompt to README.md",
	);
	assert.equal(steps.length, 2);
	assert.match(steps[0], /documented/i);
	assert.match(steps[1], /added/i);
});
test("an item that covers a step through its description covers it", () => {
	const steps = stepsOfRequest("Deploy the runtime reader on the server");
	const todos = [
		{
			subject: "",
			description:
				"Deploy the runtime reader on the server and verify the installation of the published version",
			status: "pending",
		},
	];
	assert.deepEqual(uncoveredSteps(steps, todos), []);
});
test("a removed item covers no step", () => {
	// A removed item stands for no work: the reminder stays alive for
	// the step it would have covered.
	const steps = stepsOfRequest("Deploy the runtime reader on the server");
	const removed = [
		{
			subject: "Deploy the runtime reader on the server",
			status: "deleted",
		},
	];
	assert.equal(uncoveredSteps(steps, removed).length, 1);
	const kept = [
		{
			subject: "Deploy the runtime reader on the server",
			status: "completed",
		},
	];
	assert.deepEqual(uncoveredSteps(steps, kept), []);
});
test("a clause that asks for the work and names a fact beside it is a step", () => {
	// The deployment is work, and the note about the reboot beside it
	// is a fact: the clause asks for the work.
	const steps = stepsOfRequest(
		"The runtime reader change is local and still needs deployment. No reboot is required.",
	);
	assert.equal(steps.length, 1);
	assert.match(steps[0], /deployment/i);
});
test("a subject with a predicate beside it reports", () => {
	// A clause that opens with a gerund names a subject, and a subject
	// with a predicate reports instead of asking for work.
	const steps = stepsOfRequest(
		"Descriptions already count toward coverage; matching every phrase in subjects is unnecessary.",
	);
	assert.deepEqual(steps, []);
});
test("the review of a round holds no step of the work", () => {
	// The report of a review names the gaps, the facts and the state of
	// the work. None of them is a step of the work, and the request
	// that quotes the report is decomposed once.
	const report = [
		'still have some fixable -> The bookkeeping improved, but "zero uncovered steps" proves text coverage-not completion.',
		"",
		"Two P2 gaps remain:",
		"",
		"- Status statements and quoted reminders become artificial tasks.",
		"- Deleted Todos still count as covered.",
		"",
		"Descriptions already count toward coverage; matching every phrase in subjects is unnecessary.",
		"",
		"Also, the reader is committed in f7db049b. A reload only suffices if the installed runtime already contains that change.",
		"",
		"Details: review report (wiki/minimax-request-capture-coverage-review-2026-12-04.md). All 23 focused tests passed. Live Todo IDs and deployment remain unverified; no code changed.",
	].join("\n");
	const steps = stepsOfRequest(report);
	assert.deepEqual(
		steps.filter((step) => /status statement/i.test(step)),
		[],
		"a status statement is no step of the work",
	);
	assert.equal(
		steps.length,
		2,
		"the report holds the gap of the removed items and the correction of the blocker",
	);
	assert.match(steps[0], /Deleted Todos/i);
	assert.match(steps[1], /reader/i);
});
test("a polite request for work on a file is a step", () => {
	// The name of the file is the target of the work, and it is read
	// before the words are stripped: the review of the file is work that
	// is asked for.
	const steps = stepsOfRequest(
		"Please review README.md; please test startup.ts",
	);
	assert.equal(steps.length, 2);
	assert.match(steps[0], /review README\.md/i);
	assert.match(steps[1], /startup\.ts/i);
});

test("a review that was made is not a step", () => {
	// The pair of the request above: a review that is reported is a fact
	// about the work, and it asks for nothing.
	assert.deepEqual(stepsOfRequest("README.md was reviewed"), []);
});

test("a validation that asks for the tests is a step", () => {
	// The label names the kind of the section, and the section decides
	// what it is.
	const steps = stepsOfRequest(
		"Add logging; Validation: run the focused tests",
	);
	assert.equal(steps.length, 2);
	assert.match(steps[0], /Add logging/i);
	assert.match(steps[1], /run the focused tests/i);
	assert.deepEqual(
		stepsOfRequest("Validation: 98 tests passed"),
		[],
		"a validation that reports its outcome is not a step",
	);
});

test("an untagged item covers no step when the caller vouches for no scope", () => {
	// The owner of an untagged item is unknown, and an unknown owner
	// must not silence the reminder about the work of this request.
	const steps = stepsOfRequest("Deploy the runtime reader on the server");
	const untagged = [
		{
			subject: "Deploy the runtime reader on the server",
			status: "completed",
		},
	];
	assert.equal(
		uncoveredSteps(steps, untagged, {
			origin: originOfRequest(steps[0]),
		}).length,
		1,
		"an untagged item of an earlier request covers no step",
	);
	assert.deepEqual(
		uncoveredSteps(steps, untagged, {
			origin: originOfRequest(steps[0]),
			scope: untagged,
		}),
		[],
		"the scope of the request vouches for the items of it",
	);
});

test("the finished item of an earlier request covers no step of the new one", async () => {
	// The scope of the request is the snapshot of the tracker: the items
	// that the request created or changed. The text of the request is the
	// same, and the identity of it is the same, but the work of the
	// earlier request is not the work of this one.
	const request = "Deploy the runtime reader on the server";
	const list = [{ id: 1, subject: request, status: "completed" }];
	const tracker = new RequestScopeTracker({
		readTodos: async () => list,
	});
	tracker.begin();
	await tracker.read();
	// The human asks for the same work again.
	tracker.begin();
	const read = await tracker.read();
	const scoped = itemsOfRequest(list, read.scope);
	assert.deepEqual(
		scoped,
		[],
		"the finished item is not the work of the running request",
	);
	const steps = stepsOfRequest(request);
	assert.equal(
		uncoveredSteps(steps, scoped, {
			origin: originOfRequest(request),
			scope: scoped,
		}).length,
		1,
		"the work of the earlier request covers no step of the new one",
	);
});

test("the item that the request changed covers its step", async () => {
	// The finished work of this request stays in the list, and it covers
	// the step of it, so the agent does not record it a second time.
	const request = "Deploy the runtime reader on the server";
	const list = [{ id: 1, subject: request, status: "pending" }];
	const tracker = new RequestScopeTracker({
		readTodos: async () => list,
	});
	tracker.begin();
	await tracker.read();
	list[0] = { id: 1, subject: request, status: "completed" };
	const read = await tracker.read();
	const scoped = itemsOfRequest(list, read.scope);
	assert.equal(
		scoped.length,
		1,
		"the item that the request changed belongs to the request",
	);
	const steps = stepsOfRequest(request);
	assert.deepEqual(
		uncoveredSteps(steps, scoped, {
			origin: originOfRequest(request),
			scope: scoped,
		}),
		[],
		"the completed item of this request covers its step",
	);
});

test("an item of another request covers no step", () => {
	const steps = stepsOfRequest("Deploy the runtime reader on the server");
	const foreign = [
		{
			subject: "Deploy the runtime reader on the server",
			status: "completed",
			metadata: { requestOrigin: "another-request" },
		},
	];
	assert.equal(
		uncoveredSteps(steps, foreign, { origin: "this-request" }).length,
		1,
		"an item of another request does not cover the step",
	);
	assert.deepEqual(
		uncoveredSteps(steps, foreign, { origin: "another-request" }),
		[],
		"an item of its own request covers the step",
	);
});
