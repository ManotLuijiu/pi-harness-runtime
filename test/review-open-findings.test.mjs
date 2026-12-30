/**
 * The open findings of the own reviewer of a task.
 *
 * A finding of a round is open until the agent decides about it. Every
 * round of the task counts: a later round that does not repeat a finding
 * does not close it, and the answer of the agent belongs to the job
 * that delivered the finding.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ReviewRuntime } from "../harness/agent-communication/review/runtime.ts";
import { ReviewStore } from "../harness/agent-communication/review/store.ts";

const TASK = "task-under-test";

/**
 * A runtime with a store of reviews and nothing else.
 */
function runtime() {
	const home = mkdtempSync(join(tmpdir(), "review-open-findings-"));
	const store = new ReviewStore(home);
	const review = new ReviewRuntime({
		consult: undefined,
		store,
		authors: undefined,
	});
	return {
		store,
		review,
		cleanup: () => rmSync(home, { recursive: true, force: true }),
	};
}

/**
 * A record of a review that is over and carries a finding.
 */
function record(jobId, round, findings, startedAt) {
	return {
		jobId,
		correlationId: `correlation-${jobId}`,
		target: "codex",
		taskId: TASK,
		scopeId: "task-diff",
		scopeFiles: ["src/app.ts"],
		digest: `digest-${jobId}`,
		independence: "verified",
		authors: [],
		status: "completed",
		payload: {
			verdict: findings.length > 0 ? "changes_requested" : "approved",
			summary: "the review of the task",
			coverage: ["src/app.ts"],
			limitations: ["none"],
			findings,
		},
		durationMs: 10,
		startedAt,
		stale: false,
	};
}

/**
 * A finding of a review.
 */
function finding(id) {
	return {
		id,
		severity: "high",
		path: "src/app.ts",
		line: 1,
		evidence: "export const value = 1;",
		fix: "Return the value that the caller asked for.",
	};
}

test("a finding of an earlier round stays open when a later round does not repeat it", () => {
	const ctx = runtime();
	try {
		ctx.store.write(record("job-1", 1, [finding("F1")], 1_000));
		ctx.store.write(record("job-2", 2, [], 2_000));
		assert.deepEqual(
			ctx.review.openFindingsOf(TASK),
			["F1"],
			"the finding of the first round is still open",
		);
	} finally {
		ctx.cleanup();
	}
});

test("the answer of the agent closes the finding of the job that delivered it", () => {
	const ctx = runtime();
	try {
		ctx.store.write(record("job-1", 1, [finding("F1")], 1_000));
		ctx.store.write(record("job-2", 2, [finding("F1")], 2_000));
		ctx.store.writeDisposition({
			jobId: "job-1",
			findingId: "F1",
			disposition: "confirmed",
			note: "the repair is a work item of the task",
		});
		assert.deepEqual(
			ctx.review.openFindingsOf(TASK),
			["F1"],
			"the finding of the second round is a finding of its own",
		);
		ctx.store.writeDisposition({
			jobId: "job-2",
			findingId: "F1",
			disposition: "confirmed",
			note: "the repair is a work item of the task",
		});
		assert.deepEqual(ctx.review.openFindingsOf(TASK), []);
	} finally {
		ctx.cleanup();
	}
});

test("a task without a review has no open finding", () => {
	const ctx = runtime();
	try {
		assert.deepEqual(ctx.review.openFindingsOf(TASK), []);
		assert.deepEqual(ctx.review.openFindingsOf("another-task"), []);
	} finally {
		ctx.cleanup();
	}
});
