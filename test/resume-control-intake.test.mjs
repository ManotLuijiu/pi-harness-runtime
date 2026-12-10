/**
 * The repair of the resume and the intake of the request.
 *
 * A resume continues the request that runs. It is not a new request of
 * the owner, so it creates no work of its own, it keeps the identity, the
 * checkpoints and the todos of the request that runs, and it does not
 * call for a coverage nudge about its own text.
 *
 * The text of the harness that the session appends to the text of the
 * owner is no work of the owner: it is consumed before the request is
 * read, so the steps of the request are the steps of the owner.
 *
 * This suite drives the real sequence of the harness: the intent of the
 * owner, the steps of the request, the coverage of the request, the
 * capture of the work, the decision of the reminder, and the seams of the
 * session that wire them together.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
	classifyControlDirective,
	isPureControlDirective,
	isResumeDirective,
	ownerIntentOf,
} from "../harness/resume-control.ts";
import {
	captureInstruction,
	stepsOfRequest,
	uncoveredSteps,
} from "../harness/request-capture.ts";
import { createMessageProvenance } from "../harness/harness-message.ts";
import { captureRequestWork } from "../harness/intake-capture.ts";
import { TaskMemoryReminder } from "../harness/task-memory-reminder.ts";
import { RequestScopeTracker } from "../harness/jev-request-scope.ts";
import {
	decideTodoReminder,
	reminderFingerprint,
} from "../harness/todo-reminder.ts";

const indexSource = readFileSync(new URL("../index.ts", import.meta.url), "utf8");

/** The block of the harness that the session writes about the task list. */
const HARNESS_BLOCK = captureInstruction(
	"fix the failing parser test",
	["fix the failing parser test"],
);

/**
 * The footer that the harness appends to the text of the owner.
 *
 * The footer is the instruction of the harness about the task list: it is
 * the shape that reaches the intake as the text of the owner, and it
 * quotes no request.
 */
const HARNESS_FOOTER = HARNESS_BLOCK.slice(HARNESS_BLOCK.indexOf("Use todo ")).trim();

/** The coverage of a request, the way the session reads it. */
function coverageOf(text, todos) {
	const steps = stepsOfRequest(text);
	return uncoveredSteps(steps, todos, { scope: todos });
}

/**
 * A controller of the intake that records what it was asked.
 *
 * The controller is the seam that the session uses: it stops the work,
 * it evaluates the request with the list of the todos and it hands the
 * capture to the session.
 */
function controllerWith(decision = { actionable: true }) {
	const seen = { stopped: false, evaluated: [], handed: [] };
	return {
		seen,
		isStopped: () => seen.stopped,
		evaluateWithTodos: async (request, todos) => {
			seen.evaluated.push({ request, todos });
			return decision;
		},
		requestCapture: async (capture) => {
			seen.handed.push(capture);
			return { ok: true };
		},
	};
}

/**
 * The capture of the work of a request, the way the session reads it.
 *
 * The identity of the request is the one of the request that runs, and
 * the coverage is read twice: once before the evaluation and once after
 * it, so a request that was replaced in between is not captured.
 */
async function captureOf(text, todos = []) {
	const controller = controllerWith();
	const identity = { session: "session-1", request: "request-1", generation: 1 };
	const result = await captureRequestWork({
		controller,
		coverage: async () => ({
			missingSteps: coverageOf(text, todos),
			itemIds: todos.map((todo) => todo.id),
		}),
		identity,
		currentIdentity: () => identity,
		message: text,
		snapshot: async () => ({ todos, requestText: text, items: [] }),
	});
	return { result, controller };
}

// --- The intent of the owner ---------------------------------------------

test("the words of the owner around a block of the harness are kept", () => {
	const intent = ownerIntentOf(`fix the parser\n\n${HARNESS_FOOTER}`);
	assert.equal(intent.text, "fix the parser");
	assert.equal(intent.harnessOnly, false);
});

test("a text that is a block of the harness alone has no intent", () => {
	const intent = ownerIntentOf(HARNESS_BLOCK);
	assert.equal(intent.harnessOnly, true);
	assert.equal(intent.text, "");
});

test("the owner that writes the tool line of the task list keeps its own words", () => {
	// The line alone is not a block of the harness: the harness writes the
	// instruction that follows it, and an owner may write the line alone.
	const intent = ownerIntentOf(
		"Use todo (the local Todos list, not bd) to add the item for the work",
	);
	assert.equal(intent.harnessOnly, false);
	assert.match(intent.text, /add the item/i);
});

// --- The steps of the request --------------------------------------------

test("a resume has no step of work", () => {
	assert.deepEqual(stepsOfRequest("resume"), []);
	assert.deepEqual(stepsOfRequest("please resume"), []);
	assert.deepEqual(stepsOfRequest("resume."), []);
});

test("a resume with the footer of the harness has no step of work", () => {
	// The defect of the repair: the footer of the harness became the work
	// of the owner, and the request asked for a task list of its own.
	const text = `resume\n\n${HARNESS_FOOTER}`;
	assert.deepEqual(stepsOfRequest(text), []);
	assert.deepEqual(coverageOf(text, []), []);
});

test("the request of the owner is kept when the block of the harness is around it", () => {
	const text = `fix the failing parser test\n\n${HARNESS_FOOTER}`;
	const steps = stepsOfRequest(text);
	assert.equal(steps.length, 1);
	assert.match(steps[0], /parser/i);
});

test("a request that manages the task list keeps that work", () => {
	// The owner asks for the tool of the list. That is work, and it is not
	// a block of the harness.
	const text =
		"Use todo (the local Todos list, not bd) to add the item for the work of the parser";
	const intent = ownerIntentOf(text);
	assert.equal(intent.harnessOnly, false);
	assert.match(intent.text, /add the item for the work of the parser/i);
	assert.ok(stepsOfRequest(text).length >= 1, "the work of the owner is kept");
});

test("a quote of the harness keeps the text of the owner whole", () => {
	const text =
		'The message says "Use todo (the local Todos list, not bd). Read the pending and the in_progress items first" and I do not want that.';
	const intent = ownerIntentOf(text);
	assert.match(intent.text, /do not want that/i);
});

// --- The rule of the directive -------------------------------------------

test("a directive that carries nothing else is no new work", () => {
	assert.equal(isPureControlDirective("resume"), true);
	assert.equal(isPureControlDirective("please resume"), true);
	assert.equal(isPureControlDirective("continue"), true);
	assert.equal(isPureControlDirective("go ahead"), true);
	assert.equal(isPureControlDirective("resume."), true);
});

test("a directive with an edit beside it carries the edit", () => {
	assert.equal(isPureControlDirective("resume and fix the parser"), false);
	const intent = ownerIntentOf("resume and fix the parser");
	assert.match(intent.text, /fix the parser/i);
});

test("a question about a resume is not a directive", () => {
	// The owner talks about the resume of the session: that is work.
	assert.equal(isPureControlDirective("the resume command is broken"), false);
	assert.equal(isResumeDirective("the resume command is broken"), false);
	assert.equal(classifyControlDirective("the resume command is broken").kind, "none");
});

test("a stop of the owner is not a directive", () => {
	assert.equal(isPureControlDirective("stop"), false);
	assert.equal(isResumeDirective("stop"), false);
});

test("an acknowledgment is not a directive", () => {
	assert.equal(isResumeDirective("okay"), false);
	assert.equal(isResumeDirective("yes"), false);
	assert.equal(isResumeDirective("done"), false);
});

// --- The coverage of the request -----------------------------------------

test("the coverage of a decorated resume names no missing step", () => {
	const missing = coverageOf(`resume\n\n${HARNESS_FOOTER}`, []);
	assert.deepEqual(missing, []);
});

test("the coverage of a request names the step that no item covers", () => {
	const missing = coverageOf("fix the failing parser test", []);
	assert.equal(missing.length, 1);
	assert.match(missing[0], /parser/i);
});

test("a completed item of the request silences its step", () => {
	const todos = [{ id: 1, subject: "fix the failing parser test", status: "completed" }];
	const missing = coverageOf("fix the failing parser test", todos);
	assert.deepEqual(missing, []);
});

// --- The capture of the work ---------------------------------------------

test("a decorated resume sends no advisory", async () => {
	const { controller } = await captureOf(`resume\n\n${HARNESS_FOOTER}`);
	assert.equal(controller.seen.handed.length, 0);
});

test("a request with real work sends the advisory", async () => {
	const { controller } = await captureOf("fix the failing parser test");
	assert.equal(controller.seen.handed.length, 1);
});

test("a request that was replaced sends no advisory", async () => {
	const controller = controllerWith();
	const result = await captureRequestWork({
		controller,
		coverage: async () => ({ missingSteps: ["fix the parser"], itemIds: [] }),
		identity: { session: "session-1", request: "request-1", generation: 1 },
		currentIdentity: () => ({ session: "session-1", request: "request-2", generation: 2 }),
		message: "fix the failing parser test",
		snapshot: async () => ({ todos: [], requestText: "fix the failing parser test", items: [] }),
	});
	assert.equal(result.sent, false);
	assert.match(result.reason, /another request/i);
	assert.equal(controller.seen.handed.length, 0);
});

// --- The reminder --------------------------------------------------------

test("the same work is not reminded about twice", () => {
	const facts = {
		todos: [],
		occasion: "the request began",
		requiredSteps: ["fix the failing parser test"],
		requestText: "fix the failing parser test",
		now: 1000,
	};
	const first = decideTodoReminder(facts);
	assert.equal(first.remind, true);
	assert.ok(first.fingerprint && first.fingerprint.length > 0);

	// The same work, later, with the text of the request changed: the
	// fingerprint names the steps and not the text around them.
	const second = decideTodoReminder({
		...facts,
		requestText: "fix the failing parser test, and read the log",
		now: 1000 + 10 * 60 * 1000,
		lastReminderAt: 1000,
		lastReminderFingerprint: first.fingerprint,
	});
	assert.equal(second.remind, false);
	assert.match(second.reason, /already/i);
});

test("other work is reminded about again", () => {
	const fingerprint = reminderFingerprint(["fix the failing parser test"]);
	const decision = decideTodoReminder({
		todos: [],
		occasion: "the request began",
		requiredSteps: ["read the log of the receiver"],
		requestText: "read the log of the receiver",
		now: 1000 + 10 * 60 * 1000,
		lastReminderAt: 1000,
		lastReminderFingerprint: fingerprint,
	});
	assert.equal(decision.remind, true);
});

test("a reminder that cannot read the list stays away", () => {
	const decision = decideTodoReminder({
		todos: undefined,
		occasion: "the request began",
		requiredSteps: ["fix the failing parser test"],
		requestText: "fix the failing parser test",
		now: 1000,
	});
	assert.equal(decision.remind, false);
});

test("the block of the harness has no intent of its own", () => {
	// The text that the harness sends is consumed, so a compaction that
	// reads it again cannot capture it as work of the owner.
	const intent = ownerIntentOf(HARNESS_BLOCK);
	assert.equal(intent.text, "");
	assert.equal(intent.harnessOnly, true);
});

test("the state of the reminder remembers the work of the last nudge", () => {
	// The state carries the fingerprint from one nudge to the next, so the
	// same work is not nudged about twice.
	let now = 1000;
	const reminder = new TaskMemoryReminder(() => now);
	const first = reminder.todoNudge(
		[],
		"request-start",
		["fix the failing parser test"],
		"fix the failing parser test",
	);
	assert.ok(first, "the first nudge goes out");
	now += 10 * 60 * 1000;
	const same = reminder.todoNudge(
		[],
		"request-start",
		["fix the failing parser test"],
		"fix the failing parser test",
	);
	assert.equal(same, undefined, "the same work is not nudged about again");
	const other = reminder.todoNudge(
		[],
		"request-start",
		["read the log of the receiver"],
		"read the log of the receiver",
	);
	assert.ok(other, "other work is nudged about");
});

test("the reminder of one request does not silence the reminder of the next", () => {
	// The scope of the reminder carries the generation of the request, so
	// a new request is a new scope. The pause of the nudge belongs to the
	// request that it went out for, and the fingerprint of the nudge
	// belongs to it as well: the same step of another request is another
	// reminder.
	let now = 1000;
	const reminder = new TaskMemoryReminder(() => now);
	reminder.next("session:gen-1", undefined, "gen-1");
	const first = reminder.todoNudge(
		[],
		"request-start",
		["fix the failing parser test"],
		"fix the failing parser test",
	);
	assert.ok(first, "the nudge of the first request goes out");

	reminder.next("session:gen-2", undefined, "gen-2");
	now += 10 * 60 * 1000;
	const second = reminder.todoNudge(
		[],
		"request-start",
		["fix the failing parser test"],
		"fix the failing parser test",
	);
	assert.ok(second, "the nudge of the next request goes out");
});

test("a directive keeps the identity and the generation of the request that runs", () => {
	// The scope of the request: a new request has its own generation and
	// its own token, and the todos of the earlier request are history.
	const tracker = new RequestScopeTracker({ readTodos: async () => [] });
	tracker.begin();
	const running = { generation: tracker.generation, request: tracker.request };
	assert.ok(running.generation > 0, "the request that runs has a generation");
	assert.ok(running.request.length > 0, "the request that runs has a token");

	// A directive that carries nothing else does not begin a new request:
	// the seam calls beginHumanRequest only for a text that carries work.
	// The lock of the seam below proves the order, and this proves what a
	// new request would change.
	tracker.begin();
	assert.notEqual(
		tracker.generation,
		running.generation,
		"a new request has its own generation",
	);
	assert.notEqual(tracker.request, running.request, "a new request has its own token");
});

// --- The provenance of the message ---------------------------------------

test("a text that the human used keeps the human as its origin", () => {
	const provenance = createMessageProvenance();
	provenance.noteHuman(`resume\n\n${HARNESS_FOOTER}`);
	const origin = provenance.originOf(`resume\n\n${HARNESS_FOOTER}`);
	assert.equal(origin, "human");
});

test("the block of the harness is a message of the harness", () => {
	const provenance = createMessageProvenance();
	const origin = provenance.originOf(HARNESS_BLOCK);
	assert.equal(origin, "harness");
});

// --- The seams of the session --------------------------------------------

test("the intake seam reads the intent of the owner and consumes a directive", () => {
	assert.match(
		indexSource,
		/ownerIntentOf\(/,
		"the intake seam reads the intent of the owner",
	);
	const intake = indexSource.slice(
		indexSource.indexOf('pi.on("message_start"'),
		indexSource.indexOf('pi.on("message_start"') + 8000,
	);
	assert.match(
		intake,
		/isPureControlDirective\(intent\)\) \{[\s\S]{0,400}?return;\s*\}/,
		"a directive that carries nothing else is consumed before it enters the batch",
	);
});

test("the batch of the intake holds the intent and not the raw content", () => {
	assert.match(
		indexSource,
		/pendingPromptContents\.push\(intent\)/,
		"the batch holds the intent of the owner",
	);
});

test("the intake consumes a message with no intent of the owner", () => {
	// A message that is empty, or that is a block of the harness, carries
	// no work: it is consumed before it enters the batch of the intake and
	// before it can ask for an item of the task list.
	const start = indexSource.indexOf('pi.on("message_start"');
	const block = indexSource.slice(start, indexSource.indexOf("\n\t});", start));
	const guard = block.indexOf("if (intent.length === 0)");
	const push = block.indexOf("pendingPromptContents.push(intent)");
	assert.ok(guard >= 0, "the message with no intent is read");
	assert.ok(guard < push, "the message with no intent is consumed before the batch");
});

test("the input seam begins no new request for a directive", () => {
	const input = indexSource.slice(indexSource.indexOf('pi.on("input"'));
	const block = input.slice(0, input.indexOf("\n\t});"));
	assert.match(
		block,
		/isPureControlDirective\(intent\)/,
		"the input seam reads the directive",
	);
	const guard = block.indexOf("isPureControlDirective(intent)");
	const begin = block.indexOf("beginHumanRequest()");
	assert.ok(
		guard >= 0 && begin > guard,
		"the new request begins after the directive was read",
	);
});

test("the resume path reads the directive on the intent of the owner", () => {
	assert.match(
		indexSource,
		/detectResume\(ownerIntentOf\(userMessage\)\.text\)/,
		"the pause reads the directive on the intent",
	);
});

test("the pause and the intake read the same rule of the directive", () => {
	assert.match(
		indexSource,
		/return classifyControlDirective\(text\)\.kind === "resume";/,
		"the rule of the directive lives in one place",
	);
});
