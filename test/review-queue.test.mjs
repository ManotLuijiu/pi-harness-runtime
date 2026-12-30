/**
 * The queue of the reviews that could not run.
 *
 * The owner decided on 2026-12-28: when Codex is not available, the
 * review of the task waits in a file outside the repository and runs when
 * Codex is back. The file is shared by the sessions of the machine, and
 * the rules of the queue are the rules of the harness:
 *
 * - A review of another task or of another workspace waits for its own
 *   session. It is neither run nor deleted here: the verdict of a review
 *   has to reach the gate of its own task.
 * - Only Codex runs by itself. Another reviewer is asked for by the
 *   owner, and the entry waits for the owner with the words of the
 *   refusal.
 * - A refusal is not a completion: the entry that cannot run again waits
 *   for the owner and is not tried again by itself.
 * - A review of the queue that fails comes back into the same entry: it
 *   is neither lost nor copied.
 * - A review of the queue that finishes takes the entry with it.
 *
 * The reviewer of these tests is a stand-in: a small program that
 * behaves like the vendored CLI without a network and without a key.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { AgentCommunicationRuntime } from "../harness/agent-communication/runtime.ts";
import { JobStore } from "../harness/agent-communication/store.ts";
import { AuthorshipRegistry } from "../harness/agent-communication/review/authorship.ts";
import { ReviewRuntime } from "../harness/agent-communication/review/runtime.ts";
import { ReviewStore } from "../harness/agent-communication/review/store.ts";
import { AvailabilityTracker } from "../harness/agent-communication/review/availability.ts";
import { ReviewQueue } from "../harness/agent-communication/review/queue.ts";

/**
 * A repository with one commit, so that a change can be written into it.
 */
function repository() {
	const root = mkdtempSync(join(tmpdir(), "review-queue-repo-"));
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
 *
 * The stand-in answers what the file of its answer says, and it fails
 * with the words of the file of its failure.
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
	const callsFile = self + ".calls";
	let calls = 0;
	try { calls = Number(fs.readFileSync(callsFile, "utf8")) || 0; } catch {}
	calls += 1;
	try { fs.writeFileSync(callsFile, String(calls)); } catch {}
	if (fs.existsSync(self + ".failAfter")) {
		const after = Number(fs.readFileSync(self + ".failAfter", "utf8")) || 0;
		if (calls > after) {
			process.stderr.write("the reviewer failed\\n");
			process.exit(1);
		}
	}
	if (fs.existsSync(self + ".failure")) {
		process.stderr.write(fs.readFileSync(self + ".failure", "utf8"));
		process.exit(1);
	}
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
 * The answer of a stand-in that approves the change.
 */
function approval() {
	return JSON.stringify({
		type: "item.completed",
		item: {
			type: "agent_message",
			text: JSON.stringify({
				verdict: "approved",
				summary: "The change is as the task asked for.",
				coverage: ["src/app.ts"],
				limitations: ["The reviewer did not run the tests."],
				findings: [],
			}),
		},
		model: "gpt-5-codex",
	});
}

/**
 * The world of one test of the queue.
 *
 * The runtime reads the task of the session, the workspace of the
 * session, the queue of the reviews and the availability of the
 * workers. The events of the work are collected, so that a test can read
 * what the harness said about the work.
 */
function world(options = {}) {
	const repo = repository();
	const home = mkdtempSync(join(tmpdir(), "review-queue-home-"));
	const clis = mkdtempSync(join(tmpdir(), "review-queue-cli-"));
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
	const queue = new ReviewQueue(home);
	const events = [];
	const verdicts = [];
	const availability = new AvailabilityTracker();
	const taskId = options.taskId ?? "task-under-test";
	const workspace = options.workspace ?? repo.root;
	const review = new ReviewRuntime({
		consult,
		store: new ReviewStore(home),
		authors: new AuthorshipRegistry(home),
		scope: () => ({
			taskId,
			startRevision: repo.revision,
			baselineFiles: {},
			chunks: options.chunks ?? [{ id: "chunk-1", files: ["src/app.ts"] }],
		}),
		workspace: () => workspace,
		sessionFamily: () => "minimax",
		defaultTimeoutMs: 30_000,
		availability,
		queue,
		patchLimit: options.patchLimit,
		events: (event) => {
			events.push(event);
		},
		gate: (verdict, meta) => {
			verdicts.push({ verdict, meta });
		},
	});
	// The change that the review is about.
	writeFileSync(
		join(repo.root, "src/app.ts"),
		"export const value = 1;\nexport const extra = 2;\n",
		"utf8",
	);
	return {
		repo,
		home,
		clis,
		codex,
		queue,
		events,
		verdicts,
		availability,
		review,
		cleanup: () => {
			rmSync(home, { recursive: true, force: true });
			rmSync(clis, { recursive: true, force: true });
			rmSync(repo.root, { recursive: true, force: true });
		},
	};
}

/**
 * An entry of the queue.
 */
function entry(overrides = {}) {
	return {
		taskId: "task-under-test",
		target: "codex",
		scope: "chunk",
		chunkId: "chunk-1",
		requirements: "the task adds a value to the module",
		workspace: "",
		sender: { agentId: "minimax", sessionId: "s1", generation: 1 },
		reason: "the usage limit is used up",
		backAt: "2026-12-29T02:00:00.000Z",
		queuedAt: "2026-12-28T20:00:00.000Z",
		...overrides,
	};
}

/**
 * The time after which every entry of the queue is due.
 */
const LATER = Date.parse("2027-01-01T00:00:00.000Z");

test("a review of another task waits for its own session", () => {
	const w = world();
	try {
		// The workspace is the workspace of the task: only the task id
		// differs, so the entry is excluded by the task and not by the
		// workspace.
		w.queue.add(
			entry({ taskId: "task-of-another-session", workspace: w.repo.root }),
		);
		const started = w.review.runDueReviews(LATER);
		assert.equal(started.length, 0, "the review of another task does not run");
		assert.equal(
			w.queue.list().length,
			1,
			"the entry of the other task stays in the file",
		);
		assert.equal(w.verdicts.length, 0, "no verdict reaches the gate");
	} finally {
		w.cleanup();
	}
});

test("a review of another workspace waits for its own session", () => {
	const w = world();
	try {
		w.queue.add(entry({ workspace: "/tmp/another-workspace" }));
		const started = w.review.runDueReviews(LATER);
		assert.equal(started.length, 0, "the review of another workspace does not run");
		assert.equal(
			w.queue.list().length,
			1,
			"the entry of the other workspace stays in the file",
		);
		assert.equal(w.verdicts.length, 0, "no verdict reaches the gate");
	} finally {
		w.cleanup();
	}
});

test("the harness never starts another reviewer by itself", () => {
	const w = world();
	try {
		w.queue.add(entry({ target: "claude", workspace: w.repo.root }));
		const started = w.review.runDueReviews(LATER);
		assert.equal(started.length, 0, "Claude is not started by the harness");
		const entries = w.queue.list();
		assert.equal(entries.length, 1, "the entry waits for the owner");
		assert.equal(entries[0].state, "owner", "the entry waits for the owner");
		const parked = w.events.filter((event) => event.kind === "parked");
		assert.equal(parked.length, 1, "the owner is told that a review waits");
		assert.equal(parked[0].needsOwner, true);
		assert.match(parked[0].summary, /claude/);
	} finally {
		w.cleanup();
	}
});

test("an entry that cannot run again waits for the owner", () => {
	const w = world();
	try {
		// The chunk of the entry is not a chunk of the task any more: the
		// review of it can never run.
		w.queue.add(
			entry({ chunkId: "chunk-that-is-gone", workspace: w.repo.root }),
		);
		const started = w.review.runDueReviews(LATER);
		assert.equal(started.length, 0, "the review does not run");
		const entries = w.queue.list();
		assert.equal(entries.length, 1, "the entry stays in the file");
		assert.equal(entries[0].state, "owner", "the entry waits for the owner");
		assert.match(entries[0].reason, /chunk/);
		// The entry is not tried again by itself.
		assert.equal(w.queue.due(LATER).length, 0, "the entry is not due");
		const parked = w.events.filter((event) => event.kind === "parked");
		assert.equal(parked.length, 1, "the owner is told that a review waits");
		assert.equal(parked[0].needsOwner, true);
	} finally {
		w.cleanup();
	}
});

test("the review of the queue runs even when the reviewer was away a moment ago", () => {
	const w = world();
	try {
		// The reviewer failed twice: the tracker says that it is away.
		w.availability.observe("codex", "blocked-auth-or-quota", "usage limit");
		w.availability.observe("codex", "blocked-auth-or-quota", "usage limit");
		assert.equal(w.availability.of("codex").unavailable, true);
		w.queue.add(entry({ workspace: w.repo.root }));
		const started = w.review.runDueReviews(LATER);
		assert.equal(started.length, 1, "the queued review starts");
		assert.equal(started[0].status, "running");
	} finally {
		w.cleanup();
	}
});

test("a review of the queue that finishes takes the entry with it", async () => {
	const w = world();
	try {
		writeFileSync(`${w.codex}.answer`, approval(), "utf8");
		w.queue.add(entry({ workspace: w.repo.root }));
		const started = w.review.runDueReviews(LATER);
		assert.equal(started.length, 1, "the queued review starts");
		const record = await w.review.wait(started[0].jobId, 30_000);
		assert.equal(record.status, "completed");
		assert.equal(record.payload?.verdict, "approved");
		assert.equal(w.queue.list().length, 0, "the entry left the queue");
		assert.equal(w.verdicts.length, 1, "the verdict reaches the gate");
	} finally {
		w.cleanup();
	}
});

test("a review of the queue that fails comes back into the same entry", async () => {
	const w = world();
	try {
		writeFileSync(
			`${w.codex}.failure`,
			"You've hit your usage limit. Try again at Dec 29th, 2026 2:00 AM\n",
			"utf8",
		);
		w.queue.add(entry({ workspace: w.repo.root }));
		const before = w.queue.list()[0];
		const started = w.review.runDueReviews(LATER);
		assert.equal(started.length, 1, "the queued review starts");
		const record = await w.review.wait(started[0].jobId, 30_000);
		assert.equal(
			record?.status,
			"blocked-auth-or-quota",
			"the worker failed because its quota is used up",
		);
		assert.match(
			record?.diagnostic ?? "",
			/usage limit/i,
			"the failure names the usage limit",
		);
		const entries = w.queue.list();
		assert.equal(entries.length, 1, "the entry is not lost");
		assert.equal(entries[0].state, "waiting", "the entry waits for the next try");
		assert.equal(entries[0].id, before.id, "the entry keeps its identity");
		assert.equal(
			entries[0].queuedAt,
			before.queuedAt,
			"the entry keeps the time of its queueing",
		);
		assert.equal(
			entries[0].attempts,
			(before.attempts ?? 0) + 1,
			"the try is counted",
		);
	} finally {
		w.cleanup();
	}
});

test("a poll of the automatic start does not change an entry that waits", () => {
	const w = world();
	try {
		w.queue.add(entry({ workspace: w.repo.root }));
		const before = w.queue.list()[0];
		assert.equal(before.state, "waiting");
		// The poll of the automatic start asks for the review again
		// while the reviewer is away.
		w.queue.add(
			entry({
				workspace: w.repo.root,
				queuedAt: "2026-12-28T20:05:00.000Z",
				reason: "the usage limit is used up",
			}),
		);
		const after = w.queue.list()[0];
		assert.equal(w.queue.list().length, 1, "the poll does not copy the entry");
		assert.equal(after.state, "waiting", "the entry keeps waiting");
		assert.equal(
			after.attempts,
			before.attempts,
			"a poll is not a try: the wait between two tries grows with the tries",
		);
		assert.equal(
			after.lastAttemptAt,
			before.lastAttemptAt,
			"the poll does not move the clock of the entry",
		);
	} finally {
		w.cleanup();
	}
});

test("a poll of the automatic start does not turn a running entry back into waiting", () => {
	const w = world();
	try {
		const queued = w.queue.add(entry({ workspace: w.repo.root }));
		w.queue.markRunning(queued.id);
		w.queue.add(
			entry({
				workspace: w.repo.root,
				queuedAt: "2026-12-28T20:05:00.000Z",
			}),
		);
		const after = w.queue.list()[0];
		assert.equal(
			after.state,
			"running",
			"the entry whose review runs keeps running",
		);
		assert.equal(after.attempts, 0, "the poll is not a try");
	} finally {
		w.cleanup();
	}
});

test("the poll of the automatic start leaves the entry of the queue alone", () => {
	const w = world();
	try {
		// The reviewer failed twice: the tracker says that it is away.
		w.availability.observe("codex", "blocked-auth-or-quota", "usage limit");
		w.availability.observe("codex", "blocked-auth-or-quota", "usage limit");
		const request = {
			target: "codex",
			scope: "chunk",
			chunkId: "chunk-1",
			requirements: "the task adds a value to the module",
			workspace: w.repo.root,
			sender: { agentId: "minimax", sessionId: "s1", generation: 1 },
			automatic: true,
		};
		const first = w.review.start(request);
		assert.equal(first.status, "refused", "the review waits for the reviewer");
		const before = w.queue.list()[0];
		assert.equal(w.queue.list().length, 1, "the review waits in the queue");
		// The next poll of the automatic start asks again.
		w.review.start(request);
		const after = w.queue.list()[0];
		assert.equal(w.queue.list().length, 1, "the poll does not copy the entry");
		assert.equal(after.id, before.id, "the poll keeps the entry of the first poll");
		assert.equal(after.state, "waiting");
		assert.equal(
			after.attempts,
			before.attempts,
			"the poll is not a try",
		);
		assert.equal(after.lastAttemptAt, before.lastAttemptAt);
	} finally {
		w.cleanup();
	}
});

test("two sessions that write the queue at the same time lose nothing", async () => {
	const w = world();
	try {
		// The file of the queue is shared by the sessions of the machine.
		// The sessions write it at the same time, and every entry has to
		// be there afterwards.
		const script = join(w.home, "add-entry.mjs");
		const module = new URL(
			"../harness/agent-communication/review/queue.ts",
			import.meta.url,
		).href;
		writeFileSync(
			script,
			`import { ReviewQueue } from ${JSON.stringify(module)};
const [root, id] = process.argv.slice(2);
const queue = new ReviewQueue(root);
queue.add({
	taskId: "task-" + id,
	target: "codex",
	scope: "chunk",
	chunkId: "chunk-" + id,
	requirements: "the task " + id,
	workspace: root,
	sender: { agentId: "minimax", sessionId: "s" + id, generation: 1 },
	reason: "the reviewer is away",
	queuedAt: new Date().toISOString(),
});
`,
			"utf8",
		);
		const children = [1, 2, 3, 4].map((id) =>
			spawn(process.execPath, [script, w.home, String(id)], {
				stdio: "ignore",
			}),
		);
		const codes = await Promise.all(
			children.map(
				(child) =>
					new Promise((resolve) => {
						child.on("exit", (code) => resolve(code));
					}),
			),
		);
		assert.deepEqual(codes, [0, 0, 0, 0], "every session wrote its entry");
		const entries = w.queue.list();
		assert.equal(entries.length, 4, "no entry is lost");
		const chunks = entries.map((entry) => entry.chunkId).sort();
		assert.deepEqual(
			chunks,
			["chunk-1", "chunk-2", "chunk-3", "chunk-4"],
			"every entry of every session is there",
		);
	} finally {
		w.cleanup();
	}
});

test("a queue that cannot be read is not replaced", () => {
	const w = world();
	try {
		const broken = "{ this is not a list of entries";
		writeFileSync(w.queue.file, broken, "utf8");
		assert.throws(
			() => w.queue.add(entry({ workspace: w.repo.root })),
			/cannot be read/,
			"the session is told that the queue is broken",
		);
		assert.equal(
			readFileSync(w.queue.file, "utf8"),
			broken,
			"the entries of the broken file are not lost",
		);
	} finally {
		w.cleanup();
	}
});

test("an entry without a time of return is tried again after a bounded wait", () => {
	const w = world();
	try {
		w.queue.add(
			entry({ workspace: w.repo.root, backAt: undefined, queuedAt: "2026-12-28T20:00:00.000Z" }),
		);
		assert.equal(
			w.queue.due(Date.parse("2026-12-28T20:00:30.000Z")).length,
			0,
			"the entry waits before it is tried again",
		);
		assert.equal(
			w.queue.due(Date.parse("2026-12-28T20:02:00.000Z")).length,
			1,
			"the entry without a time of return is tried again",
		);
	} finally {
		w.cleanup();
	}
});

test("a time of return that is learned later replaces the old one", () => {
	const w = world();
	try {
		const first = w.queue.add(
			entry({ workspace: w.repo.root, backAt: "2026-12-29T02:00:00.000Z" }),
		);
		const second = w.queue.add(
			entry({
				workspace: w.repo.root,
				backAt: "2026-12-30T02:00:00.000Z",
				queuedAt: "2026-12-28T21:00:00.000Z",
			}),
		);
		assert.equal(second.id, first.id, "the same review is one entry");
		assert.equal(w.queue.list().length, 1);
		assert.equal(
			w.queue.list()[0].backAt,
			"2026-12-30T02:00:00.000Z",
			"the time that is known now is the truth now",
		);
	} finally {
		w.cleanup();
	}
});

/**
 * Wait for a fact of the world.
 *
 * The parts of a split change run one after the other, and the entry of
 * the queue leaves the file when the last part is over: the test waits
 * for that fact instead of guessing its time.
 */
async function until(predicate, timeoutMs) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return true;
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	return predicate();
}

/**
 * A change that is too large for one review.
 */
function largeChange(root) {
	writeFileSync(
		join(root, "src/app.ts"),
		`${Array.from(
			{ length: 20 },
			(_, index) => `export const value${index} = ${index};`,
		).join("\n")}\n`,
		"utf8",
	);
}

test("the entry of a split change stays until the last part is over", async () => {
	const w = world({ patchLimit: 300 });
	try {
		writeFileSync(`${w.codex}.answer`, approval(), "utf8");
		largeChange(w.repo.root);
		w.queue.add(entry({ workspace: w.repo.root }));
		const started = w.review.runDueReviews(LATER);
		assert.equal(started.length, 1, "the queued review starts");
		const first = await w.review.wait(started[0].jobId, 30_000);
		assert.equal(first.status, "completed");
		assert.ok(
			(first.part?.total ?? 1) > 1,
			"the change was too large for one review",
		);
		assert.equal(
			w.queue.list().length,
			1,
			"the entry of the change stays while a part is left",
		);
		// The parts run one after the other: the entry leaves the queue
		// when the last part is over.
		const gone = await until(() => w.queue.list().length === 0, 30_000);
		assert.equal(gone, true, "the entry left the queue after the last part");
	} finally {
		w.cleanup();
	}
});

test("a part of a split change that fails keeps the entry in the queue", async () => {
	const w = world({ patchLimit: 300 });
	try {
		writeFileSync(`${w.codex}.answer`, approval(), "utf8");
		// The second part of the change fails.
		writeFileSync(`${w.codex}.failAfter`, "1\n", "utf8");
		largeChange(w.repo.root);
		w.queue.add(entry({ workspace: w.repo.root }));
		const started = w.review.runDueReviews(LATER);
		assert.equal(started.length, 1, "the queued review starts");
		const first = await w.review.wait(started[0].jobId, 30_000);
		assert.equal(first.status, "completed");
		// The change was not read completely: the entry waits for the next
		// try, and it is not lost.
		const waiting = await until(
			() => w.queue.list()[0]?.state === "waiting",
			30_000,
		);
		assert.equal(waiting, true, "the entry waits for the next try");
		assert.equal(w.queue.list().length, 1, "the entry is not lost");
	} finally {
		w.cleanup();
	}
});
