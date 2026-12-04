/**
 * The capture of the work of a request.
 *
 * The intake asks the judge whether a request is work, and the capture asks
 * the agent to record it. Between the question and the capture the request
 * can end, another request can begin and the session can change.
 *
 * The suite drives the capture with a deferred judgment: the work of the
 * request changes while the judge thinks. A stale evaluation must send
 * nothing, and the work that is really missing must send one bounded
 * message.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import {
	captureRequestWork,
	dropRecordedIntakeAdvisories,
	filterObsoleteIntakeAdvisories,
} from "../harness/intake-capture.ts";

/** A promise that the test resolves when it wants to. */
function deferred() {
	let resolve;
	const promise = new Promise((res) => {
		resolve = res;
	});
	return { promise, resolve };
}

/**
 * A controller of the intake whose judgment waits for the gate.
 *
 * The gate is the moment the judge thinks: the test changes the world
 * while the promise is pending.
 */
function controllerWith(gate, sent, state = {}) {
	return {
		evaluateWithTodos: async () => {
			state.evaluations = (state.evaluations ?? 0) + 1;
			await gate.promise;
			return {
				actionable: true,
				probability: 0.9,
				isDuplicate: false,
				modifiesExisting: false,
				action: "create",
			};
		},
		requestCapture: async (message, options) => {
			sent.push({ message, options });
		},
		isStopped: () => state.stopped === true,
	};
}

/** The options of a capture with a pending judgment. */
function optionsWith(controller, state) {
	return {
		controller,
		coverage: async () => state.coverage,
		identity: { generation: state.generation, session: state.session },
		currentIdentity: () => ({
			generation: state.generation,
			session: state.session,
		}),
		message: state.message ?? "Please fix the startup parsing",
		snapshot: async () => ({ items: [] }),
	};
}

test("a work that is recorded while the judge thinks sends nothing", async () => {
	const gate = deferred();
	const sent = [];
	const state = {
		generation: 4,
		session: "session-a",
		coverage: { missingSteps: ["Fix the startup parsing"], itemIds: [] },
	};
	const controller = controllerWith(gate, sent, state);
	const capture = captureRequestWork(optionsWith(controller, state));
	// The work of the request is recorded while the judge thinks.
	state.coverage = { missingSteps: [], itemIds: [3] };
	gate.resolve();
	const outcome = await capture;
	assert.equal(outcome.sent, false);
	assert.match(outcome.reason, /recorded/);
	assert.equal(sent.length, 0);
});

test("a request that is replaced while the judge thinks sends nothing", async () => {
	const gate = deferred();
	const sent = [];
	const state = {
		generation: 4,
		session: "session-a",
		coverage: { missingSteps: ["Fix the startup parsing"], itemIds: [] },
	};
	const controller = controllerWith(gate, sent, state);
	const capture = captureRequestWork(optionsWith(controller, state));
	state.generation = 5;
	gate.resolve();
	const outcome = await capture;
	assert.equal(outcome.sent, false);
	assert.match(outcome.reason, /another request/);
	assert.equal(sent.length, 0);
});

test("a session that changes while the judge thinks sends nothing", async () => {
	const gate = deferred();
	const sent = [];
	const state = {
		generation: 4,
		session: "session-a",
		coverage: { missingSteps: ["Fix the startup parsing"], itemIds: [] },
	};
	const controller = controllerWith(gate, sent, state);
	const capture = captureRequestWork(optionsWith(controller, state));
	state.session = "session-b";
	gate.resolve();
	const outcome = await capture;
	assert.equal(outcome.sent, false);
	assert.match(outcome.reason, /another request/);
	assert.equal(sent.length, 0);
});

test("an intake that is paused while the judge thinks sends nothing", async () => {
	const gate = deferred();
	const sent = [];
	const state = {
		generation: 4,
		session: "session-a",
		coverage: { missingSteps: ["Fix the startup parsing"], itemIds: [] },
	};
	const controller = controllerWith(gate, sent, state);
	const capture = captureRequestWork(optionsWith(controller, state));
	state.stopped = true;
	gate.resolve();
	const outcome = await capture;
	assert.equal(outcome.sent, false);
	assert.match(outcome.reason, /stopped/);
	assert.equal(sent.length, 0);
});

test("an unknown coverage sends nothing", async () => {
	const gate = deferred();
	const sent = [];
	const state = {
		generation: 4,
		session: "session-a",
		coverage: undefined,
	};
	const controller = controllerWith(gate, sent, state);
	const capture = captureRequestWork(optionsWith(controller, state));
	gate.resolve();
	const outcome = await capture;
	assert.equal(outcome.sent, false);
	assert.match(outcome.reason, /unknown/);
	assert.equal(sent.length, 0);
});

test("a request that is replaced before the judgment sends nothing", async () => {
	const gate = deferred();
	const sent = [];
	const state = {
		generation: 4,
		session: "session-a",
		coverage: { missingSteps: ["Fix the startup parsing"], itemIds: [] },
	};
	const controller = controllerWith(gate, sent, state);
	const options = optionsWith(controller, state);
	// The request is replaced before the capture begins: the judgment of
	// another request is not the judgment of this one, so the request is
	// never judged at all.
	state.generation = 5;
	gate.resolve();
	const outcome = await captureRequestWork(options);
	assert.equal(outcome.sent, false);
	assert.equal(sent.length, 0);
	assert.equal(
		state.evaluations ?? 0,
		0,
		"a request that is not the one of the capture is never judged",
	);
});

test("a new request after a complete list is captured", async () => {
	const gate = deferred();
	const sent = [];
	const state = {
		generation: 9,
		session: "session-a",
		coverage: { missingSteps: ["Fix the startup parsing"], itemIds: [] },
	};
	const controller = controllerWith(gate, sent, state);
	const capture = captureRequestWork(optionsWith(controller, state));
	gate.resolve();
	const outcome = await capture;
	assert.equal(outcome.sent, true);
	assert.equal(sent.length, 1);
	assert.deepEqual(outcome.missingSteps, ["Fix the startup parsing"]);
});

test("the capture names the missing steps and the items of the request", async () => {
	const gate = deferred();
	const sent = [];
	const state = {
		generation: 9,
		session: "session-a",
		coverage: {
			missingSteps: ["Fix the startup parsing", "Review the change"],
			itemIds: [11],
		},
	};
	const controller = controllerWith(gate, sent, state);
	const capture = captureRequestWork(optionsWith(controller, state));
	gate.resolve();
	await capture;
	assert.equal(sent.length, 1);
	const { options } = sent[0];
	assert.equal(options.customType, "harness:task-capture");
	assert.deepEqual(options.coverage.missingSteps, [
		"Fix the startup parsing",
		"Review the change",
	]);
	assert.deepEqual(options.coverage.itemIds, [11]);
	assert.ok(options.reference.length > 0);
});

test("the reference of the capture stays bounded with a long diff", async () => {
	const gate = deferred();
	const sent = [];
	const diff = Array.from(
		{ length: 600 },
		(_, index) => `+ diff --git a/file-${index}.ts b/file-${index}.ts`,
	).join("\n");
	const state = {
		generation: 9,
		session: "session-a",
		message: `Please fix the startup parsing\n${diff}`,
		coverage: { missingSteps: ["Fix the startup parsing"], itemIds: [] },
	};
	const controller = controllerWith(gate, sent, state);
	const capture = captureRequestWork(optionsWith(controller, state));
	gate.resolve();
	await capture;
	assert.equal(sent.length, 1);
	const { options } = sent[0];
	// The reference is the short name of the request: the diff of the
	// request belongs to the request, not to the advisory.
	assert.ok(
		options.reference.length < 200,
		`the reference is ${options.reference.length} characters`,
	);
	assert.ok(!options.reference.includes("diff --git"));
});

test("the review of a finished implementation is still captured", async () => {
	const gate = deferred();
	const sent = [];
	const state = {
		generation: 9,
		session: "session-a",
		message: "Implement the parser; review the change",
		coverage: { missingSteps: ["Review the change"], itemIds: [4] },
	};
	const controller = controllerWith(gate, sent, state);
	const capture = captureRequestWork(optionsWith(controller, state));
	gate.resolve();
	const outcome = await capture;
	assert.equal(outcome.sent, true);
	assert.deepEqual(outcome.missingSteps, ["Review the change"]);
	assert.equal(sent.length, 1);
});


/**
 * A controller that records what the capture asked to send.
 *
 * The judgment of this controller never waits: the world changes while
 * the coverage of the request is read, not while the judge thinks.
 */
function recordingController(sent, state) {
	return {
		evaluateWithTodos: async () => ({
			actionable: true,
			probability: 0.9,
			isDuplicate: false,
			modifiesExisting: false,
			action: "create",
		}),
		requestCapture: async (message, options) => {
			sent.push({ message, options });
		},
		isStopped: () => state.stopped === true,
	};
}

/**
 * The options of a capture whose coverage changes the world on its
 * second read: the last coverage of the request is read after the
 * judgment, and the request can be replaced while it is read.
 */
function optionsWithChangingCoverage(controller, state) {
	let reads = 0;
	return {
		controller,
		coverage: async () => {
			reads += 1;
			if (reads === 2) state.change();
			return state.coverage;
		},
		identity: { generation: state.generation, session: state.session },
		currentIdentity: () => ({
			generation: state.generation,
			session: state.session,
		}),
		message: "Please fix the startup parsing",
		snapshot: async () => ({ items: [] }),
	};
}

test("a request that is replaced during the final coverage read sends nothing", async () => {
	const sent = [];
	const state = {
		generation: 4,
		session: "session-a",
		coverage: { missingSteps: ["Fix the startup parsing"], itemIds: [] },
		change: () => {
			state.generation = 5;
		},
	};
	const controller = recordingController(sent, state);
	const outcome = await captureRequestWork(
		optionsWithChangingCoverage(controller, state),
	);
	assert.equal(outcome.sent, false);
	assert.match(outcome.reason, /another request/);
	assert.equal(sent.length, 0);
});

test("a session that changes during the final coverage read sends nothing", async () => {
	const sent = [];
	const state = {
		generation: 4,
		session: "session-a",
		coverage: { missingSteps: ["Fix the startup parsing"], itemIds: [] },
		change: () => {
			state.session = "session-b";
		},
	};
	const controller = recordingController(sent, state);
	const outcome = await captureRequestWork(
		optionsWithChangingCoverage(controller, state),
	);
	assert.equal(outcome.sent, false);
	assert.match(outcome.reason, /another request/);
	assert.equal(sent.length, 0);
});

test("an intake that is stopped during the final coverage read sends nothing", async () => {
	const sent = [];
	const state = {
		generation: 4,
		session: "session-a",
		coverage: { missingSteps: ["Fix the startup parsing"], itemIds: [] },
		change: () => {
			state.stopped = true;
		},
	};
	const controller = recordingController(sent, state);
	const outcome = await captureRequestWork(
		optionsWithChangingCoverage(controller, state),
	);
	assert.equal(outcome.sent, false);
	assert.match(outcome.reason, /stopped/);
	assert.equal(sent.length, 0);
});

test("a request that is replaced during the first coverage read is never judged", async () => {
	const sent = [];
	const state = {
		generation: 4,
		session: "session-a",
		coverage: { missingSteps: ["Fix the startup parsing"], itemIds: [] },
		change: () => {
			state.generation = 5;
		},
	};
	const controller = recordingController(sent, state);
	let judgments = 0;
	const counting = {
		...controller,
		evaluateWithTodos: async (...args) => {
			judgments += 1;
			return controller.evaluateWithTodos(...args);
		},
	};
	const outcome = await captureRequestWork({
		controller: counting,
		coverage: async () => {
			state.change();
			return state.coverage;
		},
		identity: { generation: 4, session: "session-a" },
		currentIdentity: () => ({
			generation: state.generation,
			session: state.session,
		}),
		message: "Please fix the startup parsing",
		snapshot: async () => ({ items: [] }),
	});
	assert.equal(outcome.sent, false);
	assert.match(outcome.reason, /another request/);
	assert.equal(sent.length, 0);
	// The request was replaced before the judge thought: the judgment of
	// another request is not the judgment of this one, and the judge is
	// not asked at all.
	assert.equal(
		judgments,
		0,
		"a request that is not the one of the capture is never judged",
	);
});

test("the capture carries the identity of the request that was captured", async () => {
	const sent = [];
	const state = {
		generation: 9,
		session: "session-a",
		request: "token-a",
		coverage: { missingSteps: ["Fix the startup parsing"], itemIds: [] },
	};
	const controller = recordingController(sent, state);
	const outcome = await captureRequestWork({
		controller,
		coverage: async () => state.coverage,
		identity: { generation: 9, session: "session-a", request: "token-a" },
		currentIdentity: () => ({
			generation: state.generation,
			session: state.session,
		}),
		message: "Please fix the startup parsing",
		snapshot: async () => ({ items: [] }),
	});
	assert.equal(outcome.sent, true);
	assert.equal(sent.length, 1);
	// The advisory belongs to the request that was captured: a capture
	// that was decided for one request must not be attributed to the
	// request that runs when it is sent.
	assert.equal(sent[0].options.generation, 9);
	assert.equal(sent[0].options.session, "session-a");
	// The token of the request travels with the capture as well: it is the
	// part of the identity that no counter of another process can repeat.
	assert.equal(sent[0].options.request, "token-a");
	// The steps of the request travel with the advisory, so the boundary
	// can tell whether the work of the advisory is still missing.
	assert.deepEqual(sent[0].options.steps, ["Fix the startup parsing"]);
});

test("an advisory of a replaced request is removed before the provider is called", () => {
	const messages = [
		{ role: "user", content: "Please fix the startup parsing" },
		{
			role: "custom",
			customType: "harness:task-capture",
			content: "Record the work of the old request.",
			details: { session: "session-a", request: "token-a", generation: 3 },
		},
		{
			role: "custom",
			customType: "harness:task-capture",
			content: "Record the work of this request.",
			details: { session: "session-a", request: "token-b", generation: 4 },
		},
		{
			role: "custom",
			customType: "harness:auto-resume",
			content: "Continue.",
			details: { scope: "request" },
		},
	];
	const filtered = filterObsoleteIntakeAdvisories(messages, {
		session: "session-a",
		request: "token-b",
		generation: 4,
	});
	assert.equal(filtered.removed, 1);
	assert.equal(filtered.messages.length, 3);
	// The typed input of the owner and every other queued message stay.
	assert.equal(filtered.messages[0].role, "user");
	assert.equal(filtered.messages[1].details.request, "token-b");
	assert.equal(filtered.messages[2].customType, "harness:auto-resume");
});

test("an advisory of another session with an equal number is removed", () => {
	const messages = [
		{
			role: "custom",
			customType: "harness:task-capture",
			content: "Record the work of the other session.",
			details: { session: "session-old", request: "token-old", generation: 1 },
		},
	];
	// The number of the request is one in both processes, because the
	// number starts again in every process. The session and the token are
	// what tell the two requests apart.
	const filtered = filterObsoleteIntakeAdvisories(messages, {
		session: "session-new",
		request: "token-new",
		generation: 1,
	});
	assert.equal(filtered.removed, 1);
	assert.equal(filtered.messages.length, 0);
});

test("an advisory of a restarted process is removed when the request is new", () => {
	const messages = [
		{
			role: "custom",
			customType: "harness:task-capture",
			content: "Record the work of the old request.",
			details: { session: "session-a", request: "token-old", generation: 2 },
		},
	];
	// The process was restarted: the number of the request starts again,
	// and the request that runs now has a token of its own.
	const filtered = filterObsoleteIntakeAdvisories(messages, {
		session: "session-a",
		request: "token-new",
		generation: 2,
	});
	assert.equal(filtered.removed, 1);
	assert.equal(filtered.messages.length, 0);
});

test("the advisory of the restored request stays", () => {
	const messages = [
		{
			role: "custom",
			customType: "harness:task-capture",
			content: "Record the work of this request.",
			details: { session: "session-a", request: "token-a", generation: 2 },
		},
	];
	// The session was resumed and the owner of the request was restored:
	// the advisory belongs to the request that runs now.
	const filtered = filterObsoleteIntakeAdvisories(messages, {
		session: "session-a",
		request: "token-a",
		generation: 2,
	});
	assert.equal(filtered.removed, 0);
	assert.equal(filtered.messages.length, 1);
});

test("an advisory whose owner cannot be told stays", () => {
	const messages = [
		{ role: "custom", customType: "harness:task-capture", content: "unknown" },
		{
			role: "custom",
			customType: "harness:task-capture",
			content: "legacy",
			details: { generation: 5 },
		},
	];
	const filtered = filterObsoleteIntakeAdvisories(messages, {
		session: "session-a",
		request: "token-a",
		generation: 5,
	});
	// The advisory without an owner stays: unknown stays unknown. The
	// advisory of the older version carries no session and no token, so
	// only the number of the request can be compared, and it is the same.
	assert.equal(filtered.removed, 0);
	assert.equal(filtered.messages.length, 2);
});

test("an advisory of an older request is removed without a token", () => {
	const messages = [
		{
			role: "custom",
			customType: "harness:task-capture",
			content: "legacy",
			details: { generation: 2 },
		},
	];
	const filtered = filterObsoleteIntakeAdvisories(messages, {
		session: "session-a",
		request: "token-a",
		generation: 5,
	});
	assert.equal(filtered.removed, 1);
	assert.equal(filtered.messages.length, 0);
});

test("every advisory stays when the current owner cannot be told", () => {
	const messages = [
		{
			role: "custom",
			customType: "harness:task-capture",
			content: "old",
			details: { session: "session-a", request: "token-a", generation: 2 },
		},
	];
	const filtered = filterObsoleteIntakeAdvisories(messages, undefined);
	assert.equal(filtered.removed, 0);
	assert.equal(filtered.messages.length, 1);
});

test("an advisory of a request stays when the running request has no token", () => {
	const messages = [
		{
			role: "custom",
			customType: "harness:task-capture",
			content: "Record the work of this request.",
			details: { session: "session-a", request: "token-a", generation: 3 },
		},
	];
	// The running request has no token: the owner is unknown, and an
	// unknown field is not a difference. The advisory stays.
	const filtered = filterObsoleteIntakeAdvisories(messages, {
		session: "session-a",
		request: undefined,
		generation: 3,
	});
	assert.equal(filtered.removed, 0);
	assert.equal(filtered.messages.length, 1);
});

test("an advisory whose work is recorded is removed before it is consumed", async () => {
	const messages = [
		{
			role: "custom",
			customType: "harness:task-capture",
			content: "Record the work of this request.",
			details: {
				session: "session-a",
				request: "token-a",
				generation: 3,
				steps: ["fix the parser of the capture"],
			},
		},
		{ role: "user", content: "Please fix the startup parsing" },
	];
	const dropped = await dropRecordedIntakeAdvisories(messages, async (steps) =>
		steps.includes("fix the parser of the capture"),
	);
	assert.equal(dropped.dropped, 1);
	// The typed input of the owner stays untouched.
	assert.equal(dropped.messages.length, 1);
	assert.equal(dropped.messages[0].role, "user");
});

test("an advisory whose work is missing stays", async () => {
	const messages = [
		{
			role: "custom",
			customType: "harness:task-capture",
			content: "Record the work of this request.",
			details: {
				session: "session-a",
				request: "token-a",
				generation: 3,
				steps: ["fix the parser of the capture"],
			},
		},
	];
	const dropped = await dropRecordedIntakeAdvisories(messages, async () => false);
	assert.equal(dropped.dropped, 0);
	assert.equal(dropped.messages.length, 1);
});

test("an advisory without steps stays when the work cannot be told", async () => {
	const messages = [
		{
			role: "custom",
			customType: "harness:task-capture",
			content: "Record the work of this request.",
			details: { session: "session-a", request: "token-a", generation: 3 },
		},
	];
	const dropped = await dropRecordedIntakeAdvisories(messages, async () => true);
	assert.equal(dropped.dropped, 0);
	assert.equal(dropped.messages.length, 1);
});
