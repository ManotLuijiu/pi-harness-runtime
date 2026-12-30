/**
 * The availability of a reviewer and the queue of the reviews that could
 * not run.
 *
 * The owner decided on 2026-12-28: "Not available" means a usage limit,
 * a missing sign-in, no network or a timeout, and a second try that
 * failed as well. An answer of the reviewer is never "not available". The
 * time when the reviewer is back is read from the words of the machine
 * when they name one, and the review waits in a file outside the
 * repository until then.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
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
import {
	AvailabilityTracker,
	availabilityOf,
	backAtOf,
	outcomeOf,
} from "../harness/agent-communication/review/availability.ts";
import {
	QUEUE_RETRY_BASE_MS,
	ReviewQueue,
} from "../harness/agent-communication/review/queue.ts";
import { AgentCommunicationRuntime } from "../harness/agent-communication/runtime.ts";
import { JobStore } from "../harness/agent-communication/store.ts";
import { AuthorshipRegistry } from "../harness/agent-communication/review/authorship.ts";
import { ReviewRuntime } from "../harness/agent-communication/review/runtime.ts";
import { ReviewStore } from "../harness/agent-communication/review/store.ts";

/**
 * A repository with one commit, so that a change can be written into it.
 */
function repository() {
	const root = mkdtempSync(join(tmpdir(), "review-availability-repo-"));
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

test("an answer of the reviewer is never a missing reviewer", () => {
	const answered = availabilityOf("completed", "the reviewer answered");
	assert.equal(answered.unavailable, false);
	const refused = availabilityOf(
		"completed",
		"the answer of the reviewer is not a review",
	);
	assert.equal(refused.unavailable, false);
});

test("the words of the machine name the reason", () => {
	assert.equal(
		availabilityOf("blocked-auth-or-quota", "You have hit your usage limit").reason,
		"usage-limit",
	);
	assert.equal(
		availabilityOf("blocked-auth-or-quota", "codex is installed but not signed in").reason,
		"not-signed-in",
	);
	assert.equal(
		availabilityOf("failed", "getaddrinfo ENOTFOUND api.openai.com").reason,
		"no-network",
	);
	assert.equal(availabilityOf("timed-out", "the worker did not answer in time").reason, "timeout");
	assert.equal(availabilityOf("failed", "something else went wrong").reason, "unknown");
});

test("the state of the job and the words of the machine name an absence", () => {
	// The state of the job is the proof for the quota and the sign-in,
	// and for the time that ran out: the words may be empty.
	assert.equal(outcomeOf("blocked-auth-or-quota", ""), "absent");
	assert.equal(outcomeOf("timed-out", ""), "absent");
	// A plain failure is an absence only when its words name one of the
	// reasons the owner knows.
	assert.equal(outcomeOf("failed", "You have hit your usage limit"), "absent");
	assert.equal(outcomeOf("failed", "codex is not signed in"), "absent");
	assert.equal(outcomeOf("failed", "getaddrinfo ENOTFOUND api.openai.com"), "absent");
	assert.equal(outcomeOf("failed", "the worker did not answer in time"), "absent");
	// A failure that names no reason says nothing about the worker: the
	// same state covers a crash of the worker and an answer that could
	// not be read.
	assert.equal(outcomeOf("failed", "the answer of the reviewer is not a review"), "unknown");
	assert.equal(outcomeOf("failed", "the answer of the reviewer could not be read"), "unknown");
	assert.equal(outcomeOf("failed", "the input of the review is stale"), "unknown");
	assert.equal(outcomeOf("failed", ""), "unknown");
	// A worker that answered is there, even when its answer is not a
	// review: an answer is never a missing worker.
	assert.equal(outcomeOf("completed", ""), "answered");
	assert.equal(outcomeOf("completed", "the answer of the reviewer is not a review"), "answered");
});

test("a failure that names no reason does not poison the count of the failures", () => {
	const tracker = new AvailabilityTracker();
	// Two failures that say nothing about the worker: the count of the
	// failures does not move.
	tracker.observe("codex", "failed", "the answer of the reviewer is not a review");
	tracker.observe("codex", "failed", "the answer of the reviewer could not be read");
	assert.equal(
		tracker.isUnavailable("codex"),
		false,
		"the reviewer is not away",
	);
	// The first absence is still the first one.
	const first = tracker.observe("codex", "blocked-auth-or-quota", "usage limit");
	assert.equal(first.unavailable, false);
	assert.match(first.detail, /first try/);
});

test("a failure that names no reason keeps the count of the failures", () => {
	const tracker = new AvailabilityTracker();
	tracker.observe("codex", "blocked-auth-or-quota", "usage limit");
	// A failure that names no reason between the two absences does not
	// reset the count of the failures.
	tracker.observe("codex", "failed", "the answer of the reviewer is not a review");
	const second = tracker.observe("codex", "blocked-auth-or-quota", "usage limit");
	assert.equal(second.unavailable, true, "the second absence is the second one");
	assert.match(second.detail, /second try/);
});

test("the time of the return is read from the words of the machine", () => {
	const back = backAtOf(
		"You've hit your usage limit. Try again at Dec 29th, 2026 2:00 AM",
	);
	assert.ok(back, "the time is read");
	// The time without a zone is the time of the machine: the worker of
	// the vendor runs here and prints its own local time.
	assert.equal(
		Date.parse(back),
		Date.parse("Dec 29, 2026 2:00 AM"),
		"the time of the return is the time of the machine",
	);
	assert.equal(backAtOf("the usage limit is used up"), undefined);
	assert.equal(backAtOf(""), undefined);
});

test("a crash that reads a connection is not a missing network", () => {
	// The word "connection" alone says nothing: a crash of the worker
	// is not a missing network, and a wrong reason opens the path of the
	// unreviewed push.
	assert.equal(
		availabilityOf("failed", "TypeError: Cannot read properties of undefined (reading 'connection')").reason,
		"unknown",
	);
	assert.equal(
		availabilityOf("failed", "ECONNREFUSED 127.0.0.1:443").reason,
		"no-network",
		"the error of the socket names the network",
	);
	assert.equal(
		availabilityOf("failed", "getaddrinfo ENOTFOUND api.openai.com").reason,
		"no-network",
	);
});

test("a crash that reads a network is not a missing network", () => {
	// The word "network" alone names nothing: a crash of the worker
	// that reads a property of that name is a crash, and the owner
	// decides what happens with the code.
	assert.equal(
		availabilityOf("failed", "TypeError: Cannot read properties of undefined (reading 'network')").reason,
		"unknown",
	);
	assert.equal(
		outcomeOf("failed", "TypeError: Cannot read properties of undefined (reading 'network')"),
		"unknown",
		"a crash is not an absence of the worker",
	);
	// The code of the system names the reason even in a crash.
	assert.equal(
		availabilityOf("failed", "Error: connect ECONNREFUSED 127.0.0.1:443\n    at Socket.onError").reason,
		"no-network",
		"the code of the socket names the network",
	);
	// A phrase that names the network itself is read in every word.
	assert.equal(
		availabilityOf("failed", "the request failed: network unreachable").reason,
		"no-network",
	);
	assert.equal(
		availabilityOf("failed", "the request failed: the network is down").reason,
		"no-network",
	);
	// Two crashes that read a property do not make the worker away.
	const tracker = new AvailabilityTracker();
	tracker.observe("codex", "failed", "TypeError: Cannot read properties of undefined (reading 'network')");
	tracker.observe("codex", "failed", "TypeError: Cannot read properties of undefined (reading 'network')");
	assert.equal(
		tracker.isUnavailable("codex"),
		false,
		"a crash of the worker is not a missing worker",
	);
});

test("the zone of the named time of the return is kept", () => {
	// The words of the machine name the zone in words: dropping it
	// moves the time by the offset of the machine, and the offset of
	// the machine moved the boundary of the six hours.
	assert.equal(
		backAtOf("You've hit your usage limit. Try again at Dec 29th, 2026 2:00 AM UTC"),
		"2026-12-29T02:00:00.000Z",
		"the zone of the named time is read",
	);
	assert.equal(
		backAtOf("You've hit your usage limit. Try again at Dec 29th, 2026 2:00 AM EST"),
		"2026-12-29T07:00:00.000Z",
		"the zone of the named time is read",
	);
	assert.equal(
		backAtOf("You've hit your usage limit. Try again at 29 December 2026 2:00 AM UTC"),
		"2026-12-29T02:00:00.000Z",
		"the zone of the named time is read",
	);
	// A time without a zone stays the time of the machine.
	const local = backAtOf("You've hit your usage limit. Try again at Dec 29th, 2026 2:00 AM");
	assert.equal(
		Date.parse(local),
		Date.parse("Dec 29, 2026 2:00 AM"),
		"the time without a zone is the time of the machine",
	);
});

test("the zone of the time of the return is kept", () => {
	// The fraction of a second and the zone belong to the time: a time
	// whose zone is dropped is read in the zone of the machine.
	assert.equal(
		backAtOf("You've hit your usage limit. Try again at 2026-12-29T02:00:00.123Z"),
		"2026-12-29T02:00:00.123Z",
	);
	assert.equal(
		backAtOf("You've hit your usage limit. Try again at 2026-12-29T02:00:00+07:00"),
		"2026-12-28T19:00:00.000Z",
		"the zone of the time is read",
	);
});

test("the first failure is not a missing reviewer, the second one is", () => {
	const tracker = new AvailabilityTracker();
	const first = tracker.observe("codex", "blocked-auth-or-quota", "usage limit");
	assert.equal(first.unavailable, false);
	assert.match(first.detail, /first try/);
	const second = tracker.observe("codex", "blocked-auth-or-quota", "usage limit");
	assert.equal(second.unavailable, true);
	assert.match(second.detail, /second try/);
	// A worker that answered is available again.
	const answered = tracker.observe("codex", "completed");
	assert.equal(answered.unavailable, false);
	const again = tracker.observe("codex", "blocked-auth-or-quota", "usage limit");
	assert.equal(again.unavailable, false, "the count starts again");
});

test("the queue waits outside the repository and runs the oldest first", () => {
	const root = mkdtempSync(join(tmpdir(), "review-queue-root-"));
	const queue = new ReviewQueue(root);
	const entry = {
		taskId: "task-1",
		target: "codex",
		scope: "chunk",
		chunkId: "chunk-1",
		requirements: "the task adds a value",
		workspace: "/tmp/workspace",
		sender: { agentId: "minimax", sessionId: "s1", generation: 1 },
		reason: "the usage limit is used up",
		backAt: "2026-12-29T02:00:00.000Z",
		queuedAt: "2026-12-28T20:00:00.000Z",
	};
	// The older entry is added first, so that the order of the queue
	// cannot come from the order of the insertion.
	queue.add({
		...entry,
		chunkId: "chunk-2",
		backAt: undefined,
		queuedAt: "2026-12-28T19:00:00.000Z",
	});
	queue.add(entry);
	// The same review is one entry.
	queue.add({ ...entry, queuedAt: "2026-12-28T21:00:00.000Z" });
	assert.equal(
		queue.list().filter((item) => item.chunkId === "chunk-1").length,
		1,
		"the same review is one entry",
	);
	assert.equal(queue.list().length, 2, "the two reviews are two entries");
	// The file is outside the repository.
	assert.ok(queue.file.startsWith(root));
	assert.ok(readFileSync(queue.file, "utf8").includes("task-1"));
	// An entry without a time waits a bounded time and is tried again:
	// the time of the worker is unknown, and the review still has to run
	// when the worker is back.
	assert.equal(
		queue.due(Date.parse("2026-12-28T19:00:30.000Z")).length,
		0,
		"the entry waits before it is tried again",
	);
	assert.equal(
		queue.due(Date.parse("2026-12-28T19:02:00.000Z")).length,
		1,
		"the entry without a time is tried again",
	);
	// The entry with a time of return is due when that time has passed.
	assert.equal(
		queue.due(Date.parse("2026-12-28T22:00:00.000Z")).length,
		1,
		"only the entry without a time of return is due",
	);
	assert.equal(
		queue.due(Date.parse("2026-12-29T03:00:00.000Z")).length,
		2,
		"both entries are due",
	);
	// The oldest entry comes first, and the order is not the order of
	// the insertion.
	const due = queue.due(Date.parse("2030-01-01T00:00:00.000Z"));
	assert.equal(due.length, 2);
	assert.equal(due[0].chunkId, "chunk-2", "the oldest entry comes first");
	assert.equal(due[1].chunkId, "chunk-1");
	// The oldest entry comes first.
	const oldest = queue.list()[0];
	assert.equal(oldest.chunkId, "chunk-2", "the oldest entry is first");
	queue.remove(oldest.id);
	assert.equal(queue.list().length, 1);
	rmSync(root, { recursive: true, force: true });
});

test("a queued review runs when the reviewer is back", async () => {
	const repo = repository();
	const home = mkdtempSync(join(tmpdir(), "review-queued-home-"));
	const clis = mkdtempSync(join(tmpdir(), "review-queued-cli-"));
	const codex = standIn(clis, "codex");
	// The stand-in of the reviewer is named: the resolution of the
	// binary prefers CODEX_BIN, so a test that inherits it may send its
	// prompt to a real Codex.
	const env = {
		...process.env,
		PATH: `${clis}:${process.env.PATH ?? ""}`,
		CODEX_BIN: codex,
	};
	const consult = new AgentCommunicationRuntime({
		store: new JobStore(home),
		env,
		stagingRoot: join(home, "staging"),
		defaultTimeoutMs: 30_000,
		maxTimeoutMs: 120_000,
	});
	const queue = new ReviewQueue(home);
	const review = new ReviewRuntime({
		consult,
		store: new ReviewStore(home),
		authors: new AuthorshipRegistry(home),
		scope: () => ({
			taskId: "task-under-test",
			startRevision: repo.revision,
			baselineFiles: {},
			chunks: [{ id: "chunk-1", files: ["src/app.ts"] }],
		}),
		sessionFamily: () => "minimax",
		defaultTimeoutMs: 30_000,
		availability: new AvailabilityTracker(),
		queue,
		// The workspace of the session: the file of the queue is shared
		// by the sessions of the machine, so a queued review of another
		// workspace waits for its own session.
		workspace: () => repo.root,
	});
	try {
		writeFileSync(
			join(repo.root, "src/app.ts"),
			"export const value = 1;\nexport const extra = 2;\n",
		);
		writeFileSync(
			codex + ".failure",
			"You've hit your usage limit. Try again at Dec 29th, 2026 2:00 AM\n",
			"utf8",
		);
		const request = {
			target: "codex",
			scope: "chunk",
			chunkId: "chunk-1",
			requirements: "the task adds a value to the module",
			workspace: repo.root,
			sender: { agentId: "minimax", sessionId: "s1", generation: 1 },
		};
		await review.wait(review.start(request).jobId, 30_000);
		await review.wait(review.start(request).jobId, 30_000);
		assert.equal(queue.list().length, 1, "the review waits in the queue");
		// The reviewer is back: the queued review runs.
		rmSync(codex + ".failure");
		writeFileSync(
			codex + ".answer",
			JSON.stringify({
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
			}),
			"utf8",
		);
		// The entry runs when the time of the return has passed and the
		// wait of the retry has elapsed. The time is read from the entry
		// itself, so the test does not depend on the clock of the
		// machine.
		const entry = queue.list()[0];
		assert.ok(entry, "the entry waits in the queue");
		const dueAt =
			Math.max(
				entry.backAt ? Date.parse(entry.backAt) : 0,
				Date.parse(entry.queuedAt) + QUEUE_RETRY_BASE_MS,
			) + 1_000;
		assert.equal(
			review.runDueReviews(dueAt - 2_000).length,
			0,
			"the entry waits before it is due",
		);
		const started = review.runDueReviews(dueAt);
		assert.equal(started.length, 1, "the queued review started");
		const record = await review.wait(started[0].jobId, 30_000);
		assert.equal(record.status, "completed");
		assert.equal(record.payload?.verdict, "approved");
		// The review finished: the entry has nothing left to do and
		// leaves the queue.
		assert.equal(queue.list().length, 0, "the entry left the queue");
	} finally {
		rmSync(home, { recursive: true, force: true });
		rmSync(clis, { recursive: true, force: true });
		rmSync(repo.root, { recursive: true, force: true });
	}
});

test("a review that could not be read does not send the reviewer into the queue", async () => {
	const repo = repository();
	const home = mkdtempSync(join(tmpdir(), "review-unreadable-home-"));
	const clis = mkdtempSync(join(tmpdir(), "review-unreadable-cli-"));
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
	const availability = new AvailabilityTracker();
	const review = new ReviewRuntime({
		consult,
		store: new ReviewStore(home),
		authors: new AuthorshipRegistry(home),
		scope: () => ({
			taskId: "task-under-test",
			startRevision: repo.revision,
			baselineFiles: {},
			chunks: [{ id: "chunk-1", files: ["src/app.ts"] }],
		}),
		sessionFamily: () => "minimax",
		defaultTimeoutMs: 30_000,
		availability,
		queue,
	});
	try {
		writeFileSync(
			join(repo.root, "src/app.ts"),
			"export const value = 1;\nexport const extra = 2;\n",
		);
		// The worker answers, but the answer is not a review: the review
		// failed and the worker was there.
		writeFileSync(
			codex + ".answer",
			JSON.stringify({
				type: "item.completed",
				item: {
					type: "agent_message",
					text: JSON.stringify({ summary: "it looks fine" }),
				},
				model: "gpt-5-codex",
			}),
			"utf8",
		);
		const request = {
			target: "codex",
			scope: "chunk",
			chunkId: "chunk-1",
			requirements: "the task adds a value to the module",
			workspace: repo.root,
			sender: { agentId: "minimax", sessionId: "s1", generation: 1 },
		};
		const first = await review.wait(review.start(request).jobId, 30_000);
		assert.equal(first.status, "failed", "the review failed");
		assert.equal(first.payload, undefined);
		// The failure of the review says nothing about the worker.
		assert.equal(
			availability.of("codex")?.unavailable,
			false,
			"the reviewer is not away",
		);
		// A second failure of the same kind does not send the review
		// into the queue of the reviews: the queue holds the reviews
		// that wait for a worker that is known to be away.
		await review.wait(review.start(request).jobId, 30_000);
		assert.equal(queue.list().length, 0, "the review waits for the owner");
		assert.equal(
			availability.of("codex")?.unavailable,
			false,
			"the reviewer is still not away",
		);
	} finally {
		rmSync(home, { recursive: true, force: true });
		rmSync(clis, { recursive: true, force: true });
		rmSync(repo.root, { recursive: true, force: true });
	}
});

test("a review of a reviewer that is not available waits in the queue", async () => {
	const repo = repository();
	const home = mkdtempSync(join(tmpdir(), "review-availability-home-"));
	const clis = mkdtempSync(join(tmpdir(), "review-availability-cli-"));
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
	const review = new ReviewRuntime({
		consult,
		store: new ReviewStore(home),
		authors: new AuthorshipRegistry(home),
		scope: () => ({
			taskId: "task-under-test",
			startRevision: repo.revision,
			baselineFiles: {},
			chunks: [{ id: "chunk-1", files: ["src/app.ts"] }],
		}),
		sessionFamily: () => "minimax",
		defaultTimeoutMs: 30_000,
		availability: new AvailabilityTracker(),
		queue,
	});
	try {
		writeFileSync(
			join(repo.root, "src/app.ts"),
			"export const value = 1;\nexport const extra = 2;\n",
		);
		writeFileSync(
			codex + ".failure",
			"You've hit your usage limit. Try again at Dec 29th, 2026 2:00 AM\n",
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
		assert.notEqual(record.status, "completed");
		// The first failure is not a missing reviewer: nothing waits.
		assert.equal(queue.list().length, 0);
		// The second failure that failed as well: the review waits.
		const second = review.start({
			target: "codex",
			scope: "chunk",
			chunkId: "chunk-1",
			requirements: "the task adds a value to the module",
			workspace: repo.root,
			sender: { agentId: "minimax", sessionId: "s1", generation: 1 },
		});
		assert.equal(second.status, "running");
		await review.wait(second.jobId, 30_000);
		const entries = queue.list();
		assert.equal(entries.length, 1, "the review waits in the queue");
		assert.equal(entries[0].taskId, "task-under-test");
		assert.equal(entries[0].chunkId, "chunk-1");
		assert.ok(entries[0].backAt, "the time of the return is known");
		assert.equal(
			Date.parse(entries[0].backAt),
			Date.parse("Dec 29, 2026 2:00 AM"),
		);
	} finally {
		rmSync(home, { recursive: true, force: true });
		rmSync(clis, { recursive: true, force: true });
		rmSync(repo.root, { recursive: true, force: true });
	}
});
