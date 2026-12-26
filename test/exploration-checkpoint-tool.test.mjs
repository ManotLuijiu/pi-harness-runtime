/**
 * The tool that records the exploration checkpoint of the agent.
 *
 * The tool records what the agent found. It authorises nothing, writes
 * nothing and starts no task.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import {
	EXPLORATION_CHECKPOINT_TOOL,
	explorationCheckpointTool,
} from "../harness/exploration-checkpoint-tool.ts";

/**
 * The recorder of a fixture.
 */
function recorder() {
	const recorded = [];
	return {
		recorded,
		recordCheckpoint(input) {
			recorded.push(input);
			return true;
		},
	};
}

test("the tool records what the agent reported", async () => {
	const calls = [];
	const tool = explorationCheckpointTool({
		current: () => ({
			recordCheckpoint(input) {
				calls.push(input);
				return true;
			},
		}),
	});

	const result = await tool.execute(
		"call-1",
		{
			findings: [
				{ statement: "the reset lives in the provider", locations: ["src/a.ts"] },
			],
			hypotheses: [{ statement: "the cookie is stale", rejected: true }],
			openQuestions: ["where is the reset read?"],
			nextAction: "read the reset parser",
			references: [{ path: "src/a.ts", contentHash: "abc123" }],
		},
		undefined,
		undefined,
		undefined,
	);

	assert.equal(calls.length, 1);
	assert.equal(calls[0].nextAction, "read the reset parser");
	assert.equal(calls[0].findings.length, 1);
	assert.equal(calls[0].hypotheses[0].rejected, true);
	assert.deepEqual(calls[0].openQuestions, ["where is the reset read?"]);
	assert.equal(calls[0].references[0].contentHash, "abc123");
	assert.match(result.content[0].text, /recorded/);
});

test("the tool says so when no request is running", async () => {
	const tool = explorationCheckpointTool({ current: () => null });
	const result = await tool.execute(
		"call-1",
		{ findings: [{ statement: "a finding" }] },
		undefined,
		undefined,
		undefined,
	);
	assert.match(result.content[0].text, /no running request/);
});

test("the tool reports a checkpoint that could not be written", async () => {
	const tool = explorationCheckpointTool({
		current: () => ({
			recordCheckpoint() {
				return false;
			},
		}),
	});
	const result = await tool.execute(
		"call-1",
		{ findings: [{ statement: "a finding" }] },
		undefined,
		undefined,
		undefined,
	);
	assert.match(result.content[0].text, /could not be recorded/);
});

test("the tool authorises nothing", () => {
	const tool = explorationCheckpointTool({ current: () => null });
	assert.equal(tool.name, EXPLORATION_CHECKPOINT_TOOL);
	const text = `${tool.description} ${JSON.stringify(tool.parameters)}`;
	assert.ok(!text.includes("git commit"));
	assert.ok(!text.includes("npm publish"));
	assert.ok(!text.includes("bd close"));
});

test("the checkpoint of a handoff carries the identifiers of the handoff", async () => {
	// The identifiers are the evidence of the work of the handoff: the
	// record of the checkpoint names the issue of the store, the id of
	// the handoff and the correlation of the delivery that brought it,
	// and the result of the tool names the same three.
	const calls = [];
	const tool = explorationCheckpointTool({
		current: () => ({
			recordCheckpoint(input) {
				calls.push(input);
				return true;
			},
		}),
		link: () => ({
			bdIssueId: "bd-1",
			handoffId: "h1",
			correlationId: "c1",
		}),
	});

	const result = await tool.execute(
		"call-1",
		{ findings: [{ statement: "a finding" }] },
		undefined,
		undefined,
		undefined,
	);

	assert.equal(calls.length, 1);
	assert.equal(calls[0].bdIssueId, "bd-1");
	assert.equal(calls[0].handoffId, "h1");
	assert.equal(calls[0].correlationId, "c1");
	assert.equal(result.details.bdIssueId, "bd-1");
	assert.equal(result.details.handoffId, "h1");
	assert.equal(result.details.correlationId, "c1");
	assert.equal(result.details.recorded, true);
});

test("the callback of the handoff may be asynchronous", async () => {
	// The todos of the request are read from the list of the session, and
	// the list is read asynchronously: the callback may answer with a
	// promise, and the identifiers are the ones of the answer.
	const calls = [];
	const tool = explorationCheckpointTool({
		current: () => ({
			recordCheckpoint(input) {
				calls.push(input);
				return true;
			},
		}),
		link: async () => ({ bdIssueId: "bd-2", handoffId: "h2" }),
	});

	await tool.execute(
		"call-1",
		{ findings: [{ statement: "a finding" }] },
		undefined,
		undefined,
		undefined,
	);

	assert.equal(calls.length, 1);
	assert.equal(calls[0].bdIssueId, "bd-2");
	assert.equal(calls[0].handoffId, "h2");
	assert.equal(calls[0].correlationId, undefined);
});

test("a request that works on no handoff names no identifier", async () => {
	// The identifiers of a checkpoint are evidence. A request that works
	// on no handoff carries none, and the record of the checkpoint says
	// so instead of naming the issue of another request.
	const calls = [];
	const tool = explorationCheckpointTool({
		current: () => ({
			recordCheckpoint(input) {
				calls.push(input);
				return true;
			},
		}),
		link: () => null,
	});

	const result = await tool.execute(
		"call-1",
		{ findings: [{ statement: "a finding" }] },
		undefined,
		undefined,
		undefined,
	);

	assert.equal(calls.length, 1);
	assert.equal(calls[0].bdIssueId, undefined);
	assert.equal(calls[0].handoffId, undefined);
	assert.equal(calls[0].correlationId, undefined);
	assert.equal(result.details.bdIssueId, undefined);
	assert.equal(result.details.handoffId, undefined);
	assert.equal(result.details.correlationId, undefined);
	assert.equal(result.details.recorded, true);
});

test("a tool without a callback of a handoff carries no identifier", async () => {
	const calls = [];
	const tool = explorationCheckpointTool({
		current: () => ({
			recordCheckpoint(input) {
				calls.push(input);
				return true;
			},
		}),
	});

	await tool.execute(
		"call-1",
		{ findings: [{ statement: "a finding" }] },
		undefined,
		undefined,
		undefined,
	);

	assert.equal(calls.length, 1);
	assert.equal(calls[0].bdIssueId, undefined);
});

test("the first failure answers at once", async () => {
	// The first call tells the agent that there is nothing to record. The
	// retry that follows waits: a call that waits at once would stall a
	// turn that could have answered.
	const tool = explorationCheckpointTool({
		current: () => null,
		requestIdentity: () => "session-1:7",
		retryWaitMs: 50,
		retryPollMs: 10,
	});

	const started = Date.now();
	const result = await tool.execute(
		"call-1",
		{ findings: [{ statement: "a finding" }] },
		undefined,
		undefined,
		undefined,
	);

	assert.match(result.content[0].text, /no running request/);
	assert.equal(result.details.recorded, false);
	assert.equal(result.details.reason, "no-running-request");
	assert.equal(result.details.waited, false);
	assert.ok(
		Date.now() - started < 50,
		"the first failure answers without waiting",
	);
});

test("a retry waits and lands the checkpoint when a request is confirmed", async () => {
	// The request starts while the agent waits: the findings belong to it
	// and the checkpoint lands.
	const calls = [];
	let recorder = null;
	const tool = explorationCheckpointTool({
		current: () => recorder,
		requestIdentity: () => "session-1:7",
		retryWaitMs: 2000,
		retryPollMs: 10,
	});

	await tool.execute(
		"call-1",
		{ findings: [{ statement: "a finding" }] },
		undefined,
		undefined,
		undefined,
	);

	// The request becomes active shortly after the retry begins.
	setTimeout(() => {
		recorder = {
			recordCheckpoint(input) {
				calls.push(input);
				return true;
			},
		};
	}, 60);

	const result = await tool.execute(
		"call-2",
		{ findings: [{ statement: "the finding of the request" }] },
		undefined,
		undefined,
		undefined,
	);

	assert.equal(calls.length, 1, "the checkpoint was not recorded");
	assert.equal(calls[0].findings[0].statement, "the finding of the request");
	assert.equal(result.details.recorded, true);
});

test("a retry stops at the bound when no request ever runs", async () => {
	// The wait is bounded: a probe that never ends is not a wait.
	const tool = explorationCheckpointTool({
		current: () => null,
		requestIdentity: () => "session-1:7",
		retryWaitMs: 150,
		retryPollMs: 10,
	});

	await tool.execute(
		"call-1",
		{ findings: [{ statement: "a finding" }] },
		undefined,
		undefined,
		undefined,
	);

	const started = Date.now();
	const result = await tool.execute(
		"call-2",
		{ findings: [{ statement: "a finding" }] },
		undefined,
		undefined,
		undefined,
	);
	const elapsed = Date.now() - started;

	assert.equal(result.details.recorded, false);
	assert.equal(result.details.reason, "no-running-request");
	assert.equal(result.details.waited, true);
	assert.ok(elapsed >= 100, `the retry waited ${elapsed}ms, too short to be a wait`);
	assert.ok(elapsed < 3000, `the retry waited ${elapsed}ms, past the bound`);
});

test("the findings of a request that ended are not recorded into another request", async () => {
	// The request changed between the two calls: the findings belong to the
	// request that no longer runs, and recording them into the new request
	// would be false evidence.
	const calls = [];
	let identity = "session-1:7";
	let recorder = null;
	const tool = explorationCheckpointTool({
		current: () => recorder,
		requestIdentity: () => identity,
		retryWaitMs: 2000,
		retryPollMs: 10,
	});

	await tool.execute(
		"call-1",
		{ findings: [{ statement: "a finding" }] },
		undefined,
		undefined,
		undefined,
	);

	// Another request runs now, and it has a recorder.
	identity = "session-1:8";
	recorder = {
		recordCheckpoint(input) {
			calls.push(input);
			return true;
		},
	};

	const result = await tool.execute(
		"call-2",
		{ findings: [{ statement: "the finding of the old request" }] },
		undefined,
		undefined,
		undefined,
	);

	assert.equal(calls.length, 0, "the findings of the old request were recorded");
	assert.equal(result.details.recorded, false);
	assert.equal(result.details.reason, "request-changed");
	assert.match(result.content[0].text, /request changed/);
});

test("a retry stops when the request changes while it waits", async () => {
	// The request changes during the wait: the wait ends, and the findings
	// are not recorded into the request that replaced the old one.
	const calls = [];
	let identity = "session-1:7";
	const tool = explorationCheckpointTool({
		current: () => null,
		requestIdentity: () => identity,
		retryWaitMs: 2000,
		retryPollMs: 10,
	});

	await tool.execute(
		"call-1",
		{ findings: [{ statement: "a finding" }] },
		undefined,
		undefined,
		undefined,
	);

	setTimeout(() => {
		identity = "session-1:8";
	}, 60);

	const result = await tool.execute(
		"call-2",
		{ findings: [{ statement: "a finding" }] },
		undefined,
		undefined,
		undefined,
	);

	assert.equal(calls.length, 0);
	assert.equal(result.details.recorded, false);
	assert.equal(result.details.reason, "request-changed");
	assert.equal(result.details.waited, true);
});

test("a wait that found no request is not repeated for the same request", async () => {
	let identity = "session-1:7";
	const tool = explorationCheckpointTool({
		current: () => null,
		requestIdentity: () => identity,
		retryWaitMs: 60,
		retryPollMs: 10,
	});
	const call = () => tool.execute("call", { nextAction: "go on" });
	const waited = [];
	for (let i = 0; i < 4; i += 1) waited.push((await call()).details.waited);
	assert.deepEqual(waited, [false, true, false, false]);

	// Another request gets a wait of its own.
	identity = "session-1:8";
	assert.equal((await call()).details.reason, "request-changed");
	assert.equal((await call()).details.waited, true);
});

test("the stop of the human ends the wait of a retry", async () => {
	const tool = explorationCheckpointTool({
		current: () => null,
		requestIdentity: () => "session-1:7",
		retryWaitMs: 5000,
		retryPollMs: 2000,
	});
	await tool.execute("call-1", {});
	const controller = new AbortController();
	setTimeout(() => controller.abort(), 30);
	const started = Date.now();
	const result = await tool.execute("call-2", {}, controller.signal);
	assert.equal(result.details.recorded, false);
	assert.equal(result.details.reason, "aborted");
	assert.ok(Date.now() - started < 1500, "the wait ends with the run");
});

test("a new request that brings its recorder gets no findings of the old one", async () => {
	const calls = [];
	let identity = "session-1:7";
	let recorder = null;
	const tool = explorationCheckpointTool({
		current: () => recorder,
		requestIdentity: () => identity,
		retryWaitMs: 2000,
		retryPollMs: 40,
	});
	await tool.execute("call-1", { nextAction: "old" });
	setTimeout(() => {
		// Both change between two looks of the wait.
		identity = "session-1:8";
		recorder = {
			recordCheckpoint(input) {
				calls.push(input);
				return true;
			},
		};
	}, 10);
	const result = await tool.execute("call-2", { nextAction: "old" });
	assert.equal(result.details.reason, "request-changed");
	assert.equal(calls.length, 0);
});
