/**
 * The review status of a release candidate.
 *
 * The candidate of a release is released by a machine and by a runner
 * that do not share a state, so the status of the candidate is written
 * as a check run of its exact commit. The reading of that status fails
 * closed: every state that is not a finished approval of the reviewer
 * about that commit refuses the candidate.
 *
 * The rule of the owner is a different thing, and it never clears a
 * candidate: `main` belongs to the owner.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
	OWNER_RULE_CHECK,
	OWNER_RULE_EXTERNAL_ID,
	REVIEW_STATUS_CHECK,
	REVIEW_STATUS_EXTERNAL_ID,
	decodeReviewStatus,
	encodeReviewStatus,
	evaluateOwnerRuleStatus,
	evaluateReleaseClearance,
	evaluateReviewStatus,
} from "../scripts/lib/release-review-status.mjs";

const SHA = "a".repeat(40);
const DIGEST = "b".repeat(64);

/**
 * A run of a status, as GitHub reports it.
 */
function run(overrides = {}) {
	const payload = encodeReviewStatus({
		sha: SHA,
		digest: DIGEST,
		verdict: "approved",
		source: "reviewer",
		jobId: "job-1",
		taskId: "task-1",
		scope: "task-diff",
		files: ["a.ts"],
		at: "2026-12-30T00:00:00.000Z",
		...(overrides.payload ?? {}),
	});
	const {
		payload: _payload,
		...rest
	} = overrides;
	return {
		id: 1,
		name: REVIEW_STATUS_CHECK,
		external_id: REVIEW_STATUS_EXTERNAL_ID,
		status: "completed",
		conclusion: "success",
		head_sha: SHA,
		output: { title: "the status", summary: "the status", text: payload },
		...rest,
	};
}

/**
 * A run of the release by the rule of the owner.
 */
function ownerRun(overrides = {}) {
	const payload = encodeReviewStatus({
		sha: SHA,
		digest: DIGEST,
		verdict: "released-by-owner-rule",
		source: "owner-rule",
		taskId: "task-1",
		at: "2026-12-30T00:00:00.000Z",
		...(overrides.payload ?? {}),
	});
	const { payload: _payload, ...rest } = overrides;
	return {
		id: 2,
		name: OWNER_RULE_CHECK,
		external_id: OWNER_RULE_EXTERNAL_ID,
		status: "completed",
		conclusion: "success",
		head_sha: SHA,
		output: { title: "the release", summary: "the release", text: payload },
		...rest,
	};
}

test("a status that is missing refuses the candidate", () => {
	const status = evaluateReviewStatus({ checkRuns: [], sha: SHA });
	assert.equal(status.approved, false);
	assert.match(status.reason, /missing/);
});

test("a run of another writer refuses the candidate", () => {
	const foreign = run({ external_id: "someone-else" });
	const status = evaluateReviewStatus({ checkRuns: [foreign], sha: SHA });
	assert.equal(status.approved, false);
	assert.match(status.reason, /not written by this harness/);
});

test("a status that has not finished refuses the candidate", () => {
	const status = evaluateReviewStatus({
		checkRuns: [run({ status: "in_progress" })],
		sha: SHA,
	});
	assert.equal(status.approved, false);
	assert.match(status.reason, /has not finished/);
});

test("a status that failed refuses the candidate and names the reason", () => {
	const status = evaluateReviewStatus({
		checkRuns: [
			run({
				conclusion: "failure",
				payload: { verdict: "changes_requested", reason: "the reviewer asked for changes" },
			}),
		],
		sha: SHA,
	});
	assert.equal(status.approved, false);
	assert.equal(status.reason, "the reviewer asked for changes");
});

test("a status of another commit refuses the candidate", () => {
	const status = evaluateReviewStatus({
		checkRuns: [run({ head_sha: "c".repeat(40) })],
		sha: SHA,
	});
	assert.equal(status.approved, false);
	assert.match(status.reason, /another commit/);
});

test("a status about another version of the candidate refuses it", () => {
	const status = evaluateReviewStatus({
		checkRuns: [run({ payload: { sha: "d".repeat(40) } })],
		sha: SHA,
	});
	assert.equal(status.approved, false);
	assert.match(status.reason, /another version/);
});

test("a status that cannot be read refuses the candidate", () => {
	const broken = run({ output: { title: "t", summary: "s", text: "not json" } });
	const status = evaluateReviewStatus({ checkRuns: [broken], sha: SHA });
	assert.equal(status.approved, false);
	assert.match(status.reason, /cannot be read/);
});

test("a status that names no code refuses the candidate", () => {
	const status = evaluateReviewStatus({
		checkRuns: [run({ payload: { digest: null } })],
		sha: SHA,
	});
	assert.equal(status.approved, false);
	assert.match(status.reason, /names no code/);
});

test("a status that is not an approval of the reviewer refuses the candidate", () => {
	const status = evaluateReviewStatus({
		checkRuns: [
			run({ payload: { verdict: "approved", source: "released-by-owner-rule" } }),
		],
		sha: SHA,
	});
	assert.equal(status.approved, false);
});

test("the approval of the reviewer clears the candidate", () => {
	const status = evaluateReviewStatus({ checkRuns: [run()], sha: SHA });
	assert.equal(status.approved, true);
	assert.equal(status.payload.digest, DIGEST);
	assert.equal(status.payload.jobId, "job-1");
});

test("the newest run of the harness is the status", () => {
	const older = run({ id: 1, payload: { verdict: "changes_requested" } });
	const newer = run({ id: 7 });
	const status = evaluateReviewStatus({ checkRuns: [older, newer], sha: SHA });
	assert.equal(status.approved, true);
});

test("the release by the rule of the owner never clears a candidate", () => {
	const clearance = evaluateReleaseClearance({
		checkRuns: [ownerRun()],
		sha: SHA,
	});
	assert.equal(clearance.cleared, false);
	const owner = evaluateOwnerRuleStatus({ checkRuns: [ownerRun()], sha: SHA });
	assert.equal(owner.approved, true);
	assert.match(clearance.reasons.join(" "), /main belongs to the owner/);
});

test("the approval of the reviewer clears the candidate next to a release of the owner", () => {
	const clearance = evaluateReleaseClearance({
		checkRuns: [run(), ownerRun()],
		sha: SHA,
	});
	assert.equal(clearance.cleared, true);
	assert.equal(clearance.source, "reviewer");
});

test("a payload of another version is not a payload", () => {
	assert.equal(decodeReviewStatus(encodeReviewStatus({ sha: SHA })).schema, 1);
	assert.equal(decodeReviewStatus("not json"), null);
	assert.equal(decodeReviewStatus("{}"), null);
	assert.equal(decodeReviewStatus(JSON.stringify({ schema: 2, sha: SHA })), null);
});

test("a status that was written while work without a review was waiting refuses the candidate", () => {
	const status = evaluateReviewStatus({
		checkRuns: [run({ payload: { waitingUnreviewed: 1 } })],
		sha: SHA,
	});
	assert.equal(status.approved, false);
	assert.match(status.reason, /unreviewed push/);
});

test("a status that was written while a release of the owner was waiting refuses the candidate", () => {
	const clearance = evaluateReleaseClearance({
		checkRuns: [run({ payload: { waitingOwnerReleases: 2 } })],
		sha: SHA,
	});
	assert.equal(clearance.cleared, false);
	assert.match(clearance.reasons.join(" "), /release\(s\) of the owner were waiting/);
});
