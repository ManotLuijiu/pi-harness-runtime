/**
 * The malformed provider framing stays out of the intake.
 *
 * The marker fragments and the XML-like invoke and command text that a
 * provider delivered as text do not prove that a tool was called or that
 * a command or a test ran. They are not the work of the owner, so the
 * intake must not create an item for them, must not close an item
 * because of them and must not attribute a provider call to them.
 *
 * The repetition guard keeps its own bounded stop and recovery, and the
 * origin of the malformed stream inside the provider stays a question of
 * its own: suppressing a task does not repair that stream.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { stepsOfRequest, uncoveredSteps } from "../harness/request-capture.ts";
import { captureRequestWork } from "../harness/intake-capture.ts";

const indexSource = readFileSync(new URL("../index.ts", import.meta.url), "utf8");
const intakeSource = readFileSync(
	new URL("../harness/intake-capture.ts", import.meta.url),
	"utf8",
);
const resumeControlSource = readFileSync(
	new URL("../harness/resume-control.ts", import.meta.url),
	"utf8",
);

/**
 * The unit of the marker, as it was measured byte by byte.
 *
 * The unit is thirteen ASCII bytes: the three bytes of the fragment and
 * the ten bytes that follow them. It carries no zero-width space.
 */
const MARKER = "5D 3C 5Dminimax[>[";

/** The frame of a provider call that was delivered as text. */
const PROVIDER_FRAME = `<tool_call>{"name":"bash","arguments":{"command":"ls -la"}}</tool_call>`;

/** The invoke frame of a provider that speaks XML. */
const INVOKE_FRAME = `<invoke name="bash">ls -la</invoke>`;

/** The coverage of a request, the way the session reads it. */
function coverageOf(text, todos) {
	const steps = stepsOfRequest(text);
	return uncoveredSteps(steps, todos, { scope: todos });
}

test("the marker of the provider is no step of work", () => {
	assert.deepEqual(stepsOfRequest(MARKER), []);
});

test("the frame of a provider call is no step of work", () => {
	assert.deepEqual(stepsOfRequest(PROVIDER_FRAME), []);
	assert.deepEqual(stepsOfRequest(INVOKE_FRAME), []);
});

test("the framing of the provider is no step of work beside the marker", () => {
	assert.deepEqual(stepsOfRequest(`${MARKER}\n${PROVIDER_FRAME}`), []);
});

test("the owner who pastes the framing keeps only the real request", () => {
	const text = `Here is what the provider sent:\n\n${MARKER}\n${PROVIDER_FRAME}\n\nplease fix it`;
	const steps = stepsOfRequest(text);
	assert.equal(steps.length, 1);
	assert.match(steps[0], /fix it/i);
});

test("the framing creates no item", () => {
	const todos = [];
	assert.deepEqual(coverageOf(`${MARKER}\n${PROVIDER_FRAME}`, todos), []);
});

test("the framing closes no item", async () => {
	const todos = [{ id: 1, subject: "fix the parser", status: "in_progress" }];
	const before = todos.map((todo) => ({ ...todo }));
	const controller = {
		seen: [],
		isStopped: () => false,
		evaluateWithTodos: async () => ({ actionable: true }),
		requestCapture: async (capture) => {
			controller.seen.push(capture);
			return { ok: true };
		},
	};
	const identity = { session: "session-1", request: "request-1", generation: 1 };
	const result = await captureRequestWork({
		controller,
		coverage: async () => ({
			missingSteps: coverageOf(`${MARKER}\n${PROVIDER_FRAME}`, todos),
			itemIds: todos.map((todo) => todo.id),
		}),
		identity,
		currentIdentity: () => identity,
		message: `${MARKER}\n${PROVIDER_FRAME}`,
		snapshot: async () => ({ todos, requestText: "the framing", items: [] }),
	});
	// The capture never writes to the list, so no item of the list changes.
	assert.deepEqual(
		todos.map((todo) => ({ ...todo })),
		before,
		"the list of the todos is unchanged",
	);
	assert.equal(result.sent, false);
	assert.equal(controller.seen.length, 0);
});

test("no provider call is attributed to the framing", () => {
	// The capture of the intake calls no provider and records no failure
	// of a provider: the framing is not an error of the provider.
	assert.doesNotMatch(
		intakeSource,
		/provider/i,
		"the capture of the intake names no provider",
	);
	assert.doesNotMatch(
		resumeControlSource,
		/provider/i,
		"the rule of the control names no provider",
	);
});

test("the capture repair creates no resume of its own", () => {
	const intake = indexSource.slice(
		indexSource.indexOf('pi.on("message_start"'),
		indexSource.indexOf('pi.on("message_start"') + 8000,
	);
	assert.doesNotMatch(
		intake,
		/queueAutoResume\(/,
		"the intake never queues a resume",
	);
	assert.doesNotMatch(
		resumeControlSource,
		/queueAutoResume\(|sendMessage\(/,
		"the rule of the control queues no message",
	);
});
