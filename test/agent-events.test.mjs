/**
 * The events of the work.
 *
 * The owner decided on 2026-12-28: one event goes to one function, and
 * the function is the seam. Telegram is the first channel, and the other
 * channels come later. Two rules hold: a channel that fails does not stop
 * the work, and every message passes the filter of secrets.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentEventEmitter } from "../harness/agent-events.ts";
import { AgentCommunicationRuntime } from "../harness/agent-communication/runtime.ts";
import { JobStore } from "../harness/agent-communication/store.ts";
import { AuthorshipRegistry } from "../harness/agent-communication/review/authorship.ts";
import { ReviewRuntime } from "../harness/agent-communication/review/runtime.ts";
import { ReviewStore } from "../harness/agent-communication/review/store.ts";
import { RoundStore } from "../harness/agent-communication/review/rounds.ts";

/**
 * A repository with one commit, so that a change can be written into it.
 */
function repository() {
	const root = mkdtempSync(join(tmpdir(), "agent-events-repo-"));
	const git = (args) =>
		execFileSync("git", args, { cwd: root, encoding: "utf8" });
	mkdirSync(join(root, "src"), { recursive: true });
	git(["init", "-q"]);
	git(["config", "user.email", "review@example.com"]);
	git(["config", "user.name", "review test"]);
	writeFileSync(join(root, "src/app.ts"), "export const value = 1;\n");
	git(["add", "-A"]);
	git(["commit", "-q", "-m", "base"]);
	return { root, revision: git(["rev-parse", "HEAD"]).trim() };
}

/**
 * The stand-in of the worker of the review.
 */
function standIn(dir, name) {
	const path = join(dir, name);
	writeFileSync(
		path,
		`#!/usr/bin/env node
const fs = require("node:fs");
const self = process.argv[1];
if (process.argv[2] === "sandbox") { process.exit(0); }
const mcpAt = process.argv.indexOf("mcp");
if (mcpAt !== -1 && process.argv[mcpAt + 1] === "list") {
	process.stdout.write("[]");
	process.exit(0);
}
let data = "";
process.stdin.on("data", (chunk) => { data += chunk; });
process.stdin.on("end", () => {
	let answer = "";
	if (fs.existsSync(self + ".answer")) answer = fs.readFileSync(self + ".answer", "utf8");
	process.stdout.write(answer);
});
`,
		"utf8",
	);
	chmodSync(path, 0o755);
	return path;
}

/**
 * The answer of the worker: a review of the file that is named.
 */
function codexAnswer(payload) {
	return JSON.stringify({
		type: "item.completed",
		item: { type: "agent_message", text: JSON.stringify(payload) },
		model: "gpt-5-codex",
	});
}

/**
 * A review that passes every rule of the contract.
 */
function reviewPayload(overrides = {}) {
	return {
		verdict: "changes_requested",
		summary: "The change of the task has a defect.",
		coverage: ["src/app.ts"],
		limitations: ["The reviewer did not run the tests."],
		findings: [
			{
				id: "F1",
				severity: "high",
				path: "src/app.ts",
				line: 1,
				evidence: "export const value = 1;",
				fix: "Return the value that the caller asked for.",
			},
		],
		...overrides,
	};
}

test("an event goes to every channel", async () => {
	const first = [];
	const second = [];
	const emitter = new AgentEventEmitter({
		project: "pi-harness-runtime",
		channels: [
			(event) => {
				first.push(event);
			},
			(event) => {
				second.push(event);
			},
		],
	});
	const result = await emitter.send({
		kind: "review-round",
		todo: "task-1",
		round: 1,
		summary: "The reviewer asked for a change.",
		needsOwner: false,
	});
	assert.equal(result.delivered, 2);
	assert.equal(result.failed, 0);
	assert.equal(result.spooled, false);
	assert.equal(first.length, 1);
	assert.equal(second.length, 1);
	const event = first[0];
	assert.equal(event.project, "pi-harness-runtime");
	assert.equal(event.todo, "task-1");
	assert.equal(event.round, 1);
	assert.equal(event.kind, "review-round");
	assert.equal(event.needsOwner, false);
	assert.ok(event.id.length > 0, "the event has an id");
	assert.ok(event.at.length > 0, "the event has a time");
});

test("a channel that fails does not stop the other channels", async () => {
	const seen = [];
	const emitter = new AgentEventEmitter({
		project: "pi-harness-runtime",
		channels: [
			() => {
				throw new Error("the server is down");
			},
			(event) => {
				seen.push(event);
			},
		],
		log: () => undefined,
	});
	const result = await emitter.send({
		kind: "review-round",
		summary: "The round is over.",
		needsOwner: false,
	});
	assert.equal(result.failed, 1);
	assert.equal(result.delivered, 1);
	assert.equal(seen.length, 1, "the other channel took the event");
});

test("an event that no channel took waits in the local file", async () => {
	const root = mkdtempSync(join(tmpdir(), "agent-events-spool-"));
	const spool = join(root, "events", "agent-events.ndjson");
	const emitter = new AgentEventEmitter({
		project: "pi-harness-runtime",
		channels: [
			() => {
				throw new Error("the server is down");
			},
		],
		spoolPath: spool,
	});
	const result = await emitter.send({
		kind: "review-round",
		todo: "task-1",
		summary: "The round is over.",
		needsOwner: false,
	});
	assert.equal(result.spooled, true);
	const lines = readFileSync(spool, "utf8").trim().split("\n");
	assert.equal(lines.length, 1);
	const event = JSON.parse(lines[0]);
	assert.equal(event.kind, "review-round");
	assert.equal(event.todo, "task-1");
	rmSync(root, { recursive: true, force: true });
});

test("an event of a machine without a channel is not thrown away", async () => {
	const root = mkdtempSync(join(tmpdir(), "agent-events-nochannel-"));
	const spool = join(root, "events", "agent-events.ndjson");
	const emitter = new AgentEventEmitter({
		project: "pi-harness-runtime",
		spoolPath: spool,
	});
	const result = await emitter.send({
		kind: "review-round",
		todo: "task-1",
		round: 1,
		summary: "The round is over.",
		needsOwner: false,
	});
	assert.equal(result.delivered, 0);
	assert.equal(result.failed, 0);
	assert.equal(result.spooled, true, "the event waits in the local file");
	const lines = readFileSync(spool, "utf8").trim().split("\n");
	assert.equal(lines.length, 1);
	const event = JSON.parse(lines[0]);
	assert.equal(event.kind, "review-round");
	assert.equal(event.todo, "task-1");
	assert.equal(event.round, 1);
	rmSync(root, { recursive: true, force: true });
});

test("an event that a channel took is not written in the local file twice", async () => {
	const root = mkdtempSync(join(tmpdir(), "agent-events-mixed-"));
	const spool = join(root, "events", "agent-events.ndjson");
	const seen = [];
	const emitter = new AgentEventEmitter({
		project: "pi-harness-runtime",
		channels: [
			() => {
				throw new Error("the server is down");
			},
			(event) => {
				seen.push(event);
			},
		],
		spoolPath: spool,
	});
	const result = await emitter.send({
		kind: "review-round",
		summary: "The round is over.",
		needsOwner: false,
	});
	assert.equal(result.delivered, 1);
	assert.equal(result.failed, 1);
	assert.equal(result.spooled, false, "a channel took the event");
	assert.equal(seen.length, 1);
	assert.equal(
		existsSync(spool),
		false,
		"the event is not written in the local file",
	);
	rmSync(root, { recursive: true, force: true });
});

test("the summary of an event passes the filter of secrets", async () => {
	const seen = [];
	const emitter = new AgentEventEmitter({
		project: "pi-harness-runtime",
		channels: [
			(event) => {
				seen.push(event);
			},
		],
	});
	await emitter.send({
		kind: "review-round",
		summary:
			"The reviewer needs the token sk-abcdefghijklmnopqrstuvwxyz123456 to read the change.",
		needsOwner: false,
	});
	const summary = seen[0].summary;
	assert.doesNotMatch(summary, /sk-abcdefghijklmnopqrstuvwxyz123456/);
	assert.match(summary, /The reviewer needs the token/);
});

test("the rounds of a review go out as events", async () => {
	const repo = repository();
	const home = mkdtempSync(join(tmpdir(), "agent-events-home-"));
	const clis = mkdtempSync(join(tmpdir(), "agent-events-cli-"));
	const codex = standIn(clis, "codex");
	const env = { ...process.env, PATH: `${clis}:${process.env.PATH ?? ""}` };
	delete env.CODEX_BIN;
	delete env.CLAUDE_BIN;
	const consult = new AgentCommunicationRuntime({
		store: new JobStore(home),
		env,
		stagingRoot: join(home, "staging"),
		defaultTimeoutMs: 30_000,
		maxTimeoutMs: 120_000,
	});
	const events = [];
	const review = new ReviewRuntime({
		consult,
		store: new ReviewStore(home),
		authors: new AuthorshipRegistry(home),
		rounds: new RoundStore(home),
		scope: () => ({
			taskId: "task-under-test",
			startRevision: repo.revision,
			baselineFiles: {},
			chunks: [{ id: "chunk-1", files: ["src/app.ts"] }],
		}),
		sessionFamily: () => "minimax",
		defaultTimeoutMs: 30_000,
		events: (event) => {
			events.push(event);
		},
	});
	try {
		writeFileSync(
			join(repo.root, "src/app.ts"),
			"export const value = 1;\nexport const extra = 2;\n",
		);
		writeFileSync(
			codex + ".answer",
			codexAnswer(reviewPayload()),
			"utf8",
		);
		const started = review.start({
			target: "codex",
			scope: "chunk",
			chunkId: "chunk-1",
			requirements: "the task adds a value to the module",
			workspace: repo.root,
			sender: { agentId: "minimax", sessionId: "s1", generation: 1 },
		});
		assert.equal(started.status, "running");
		const record = await review.wait(started.jobId, 30_000);
		assert.equal(record.status, "completed");
		// The round starts and the round ends: two events of the work.
		assert.equal(events.length, 2);
		assert.equal(events[0].kind, "review-round");
		assert.equal(events[0].round, 1);
		assert.match(events[0].summary, /started/);
		assert.equal(events[0].needsOwner, false);
		assert.equal(events[1].kind, "review-round");
		assert.equal(events[1].round, 1);
		assert.match(events[1].summary, /asked for a change/);
		assert.match(events[1].summary, /1 finding/);
		// The event names the task and never asks the owner in this
		// plan: the card of the owner comes later.
		assert.equal(events[1].todo, "task-under-test");
		assert.equal(events[1].needsOwner, false);
	} finally {
		rmSync(home, { recursive: true, force: true });
		rmSync(clis, { recursive: true, force: true });
		rmSync(repo.root, { recursive: true, force: true });
	}
});
