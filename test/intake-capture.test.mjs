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

import { captureRequestWork } from "../harness/intake-capture.ts";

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
