/**
 * The deterministic fixture of the bounded reviewer.
 *
 * The bound of a review is only a fact when the runtime keeps it. This
 * file drives the real runtime of the reviews with a reviewer that never
 * answers, and it proves four things:
 *
 * - The worker is asked for a checkpoint and is told how long it has.
 * - Continued activity does not extend the deadline: the reviewer is busy
 *   until its bound is over, and the bound does not move.
 * - A run that ignores the checkpoint reaches a terminal timeout state
 *   that names the scope that is still open.
 * - A wait for a reply of the supervisor does not extend the deadline
 *   either, and the dispatch tells the reviewer so.
 *
 * The clock is the one of the runtime, injected, so the fixture is
 * deterministic: it never waits for a wall clock.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ReviewRuntime } from "../harness/agent-communication/review/runtime.ts";
import { ReviewStore } from "../harness/agent-communication/review/store.ts";
import { AuthorshipRegistry } from "../harness/agent-communication/review/authorship.ts";
import {
	buildReviewDeadlineInstruction,
	resolveReviewLaunch,
	REVIEW_RECOVERY_NOTICE,
	REVIEW_SUPERVISOR_SIGNAL_NOTICE,
} from "../packages/multi-phase-review/dist/index.js";

const SENDER = {
	agentId: "agent-under-test",
	sessionId: "session-under-test",
	generation: 1,
};

/**
 * A directory that goes away with the test.
 */
function temporary(prefix) {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	return {
		dir,
		cleanup: () => rmSync(dir, { recursive: true, force: true }),
	};
}

/**
 * Run a git command.
 */
function git(root, args) {
	return execFileSync("git", args, {
		cwd: root,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	});
}

/**
 * A repository with one commit.
 *
 * The capture of a review needs a real repository: the state of a file is
 * the difference against the commit of the start of the task.
 */
function repository() {
	const home = temporary("bounded-reviewer-repo-");
	const root = join(home.dir, "workspace");
	mkdirSync(join(root, "src"), { recursive: true });
	git(root, ["init", "-q"]);
	git(root, ["config", "user.email", "review@example.com"]);
	git(root, ["config", "user.name", "review test"]);
	writeFileSync(join(root, "src/app.ts"), "export const value = 1;\n");
	git(root, ["add", "-A"]);
	git(root, ["commit", "-q", "-m", "the state before the task"]);
	const revision = git(root, ["rev-parse", "HEAD"]).trim();
	return {
		root,
		revision,
		cleanup: () => home.cleanup(),
	};
}

/**
 * The clock of the fixture.
 *
 * The runtime reads the time through this clock, so a test decides what
 * "later" means and never waits for a wall clock.
 */
function clock(start = 1_000_000) {
	let value = start;
	return {
		now: () => value,
		advance(ms) {
			value += ms;
			return value;
		},
	};
}

/**
 * A reviewer that never answers.
 *
 * The double is busy on every wait: it reports that it is running and it
 * moves the clock forward. It never answers, so the runtime has to end the
 * review on its own.
 */
function busyReviewer(time, options = {}) {
	const calls = {
		prompts: [],
		timeouts: [],
		waits: 0,
		steps: [],
		cancelled: 0,
	};
	return {
		calls,
		// The runtime reads the result of the start without waiting for it:
		// the start of a consultation is synchronous.
		start(request) {
			calls.prompts.push(request.prompt);
			calls.timeouts.push(request.timeoutMs);
			return { jobId: "job-under-test", status: "running" };
		},
		stagedPath() {
			return undefined;
		},
		async wait(_jobId, remaining) {
			calls.waits += 1;
			calls.steps.push(remaining);
			time.advance(options.stepMs ?? remaining);
			return {
				status: "running",
				// A reviewer that waits for a reply of the supervisor is
				// still running: the runtime does not know the difference
				// and the bound of the review does not move.
				...(options.waitingForSupervisor
					? { waitingForSupervisor: true }
					: {}),
			};
		},
		async cancel() {
			calls.cancelled += 1;
			return true;
		},
	};
}

/**
 * The runtime of a review, with a reviewer that never answers.
 */
function makeReview(time, options = {}) {
	const home = temporary("bounded-reviewer-home-");
	const repo = repository();
	const consult = busyReviewer(time, options);
	const review = new ReviewRuntime({
		consult,
		store: new ReviewStore(home.dir),
		authors: new AuthorshipRegistry(home.dir),
		scope: () => ({
			taskId: "task-under-test",
			startRevision: repo.revision,
			baselineFiles: {},
			chunks: [{ id: "chunk-1", files: ["src/app.ts"] }],
		}),
		sessionFamily: () => "minimax",
		now: time.now,
		defaultTimeoutMs: options.defaultTimeoutMs ?? 30_000,
	});
	// The change of the scope: the capture of the review reads the
	// difference against the commit of the start of the task.
	writeFileSync(
		join(repo.root, "src/app.ts"),
		"export const value = 1;\nexport const extra = 2;\n",
	);
	return {
		consult,
		review,
		repo,
		cleanup: () => {
			home.cleanup();
			repo.cleanup();
		},
	};
}

/**
 * Ask for the review of the chunk and wait for its end.
 */
async function runReview(fixture, options = {}) {
	const started = fixture.review.start({
		target: "codex",
		scope: "chunk",
		chunkId: "chunk-1",
		requirements: "the task adds a value to the module",
		question: "does the change of src/app.ts keep the value of the module?",
		workspace: fixture.repo.root,
		sender: SENDER,
		timeoutMs: options.timeoutMs ?? 1_000,
	});
	assert.equal(started.status, "running", "the review has to start");
	const record = await fixture.review.wait(started.jobId, 30_000);
	assert.ok(record, "the review has to end with a record");
	return record;
}

test("a reviewer that is busy until its bound is over ends in a timeout", async () => {
	const time = clock();
	const fixture = makeReview(time, { stepMs: 1_000 });
	try {
		const record = await runReview(fixture, { timeoutMs: 1_000 });
		assert.equal(record.status, "timed-out");
		// A timeout leaves the review open: the scope that was not read is
		// named, so the next review covers exactly that.
		assert.equal(record.payload, undefined);
		assert.equal(record.stale, false);
		assert.deepEqual(record.outstandingFiles, ["src/app.ts"]);
		assert.match(record.diagnostic ?? "", /the review stays open/);
		// The bound reached the worker, and it is the bound of the request.
		assert.deepEqual(fixture.consult.calls.timeouts, [1_000]);
		// The deadline did not move while the reviewer was busy: the
		// review ended exactly at the bound of the request, and the busy
		// reviewer was given the rest of it in steps.
		const bound = 1_000 + 5_000;
		assert.equal(record.finishedAt - record.startedAt, bound);
		assert.equal(fixture.consult.calls.waits, 6);
		// The worker was given the rest of the bound in slices that
		// shrink: the bound is the sum of the slices, and it is not
		// recomputed while the reviewer is busy.
		const steps = fixture.consult.calls.steps;
		assert.equal(steps.at(-1), 1_000);
		assert.ok(
			steps.every((step, index) => index === 0 || step < steps[index - 1]),
			"the remaining time has to shrink while the reviewer is busy",
		);
	} finally {
		fixture.cleanup();
	}
});

test("the worker is asked for a checkpoint and is told how long it has", async () => {
	const time = clock();
	const fixture = makeReview(time, { stepMs: 1_000 });
	try {
		await runReview(fixture, { timeoutMs: 1_000 });
		const prompt = fixture.consult.calls.prompts[0];
		assert.ok(prompt, "the worker has to receive a prompt");
		assert.match(prompt, /Give a short checkpoint first/);
		assert.match(prompt, /You have 1 seconds\./);
		assert.ok(prompt.includes(REVIEW_RECOVERY_NOTICE));
	} finally {
		fixture.cleanup();
	}
});

test("a run that ignores the checkpoint reaches a terminal timeout state", async () => {
	const time = clock();
	const fixture = makeReview(time, { stepMs: 1_000 });
	try {
		const record = await runReview(fixture, { timeoutMs: 1_000 });
		assert.equal(record.status, "timed-out");
		// The checkpoint was asked for and no checkpoint came: the scope
		// that was not read is named, and nothing else is claimed.
		assert.equal(record.payload, undefined);
		assert.equal(record.coveredFiles, undefined);
		assert.deepEqual(record.outstandingFiles, ["src/app.ts"]);
	} finally {
		fixture.cleanup();
	}
});

test("a wait for a reply of the supervisor does not extend the deadline", async () => {
	const time = clock();
	const fixture = makeReview(time, {
		stepMs: 1_000,
		waitingForSupervisor: true,
	});
	try {
		const record = await runReview(fixture, { timeoutMs: 1_000 });
		assert.equal(record.status, "timed-out");
		// The reviewer waited for the supervisor until the bound was over,
		// and the bound was the bound of the request.
		const bound = 1_000 + 5_000;
		assert.equal(record.finishedAt - record.startedAt, bound);
		assert.equal(fixture.consult.calls.waits, 6);
	} finally {
		fixture.cleanup();
	}
});

test("the dispatch resolves an absolute deadline that a late reply cannot move", () => {
	const now = 1_000_000;
	const resolution = resolveReviewLaunch({
		kind: "direct",
		requestedTimeoutMs: 900_000,
		checkpointBeforeDeadlineMs: 120_000,
		now,
	});
	assert.equal(resolution.ok, true);
	assert.equal(resolution.timeoutMs, 900_000);
	assert.equal(resolution.source, "requested");
	assert.equal(resolution.deadlineAt, now + 900_000);
	assert.equal(resolution.checkpointAt, now + 780_000);
	assert.deepEqual(resolution.launchOptions, {
		timeoutMs: 900_000,
		checkpointBeforeDeadlineMs: 120_000,
	});
	// The instruction tells the reviewer what it has, and it tells it
	// that the wait for the supervisor is outside the bound.
	const instruction = buildReviewDeadlineInstruction(resolution);
	assert.match(instruction, /You have 900 seconds\./);
	assert.ok(instruction.includes(REVIEW_SUPERVISOR_SIGNAL_NOTICE));
	assert.ok(instruction.includes(REVIEW_RECOVERY_NOTICE));
});
