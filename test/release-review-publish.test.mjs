/**
 * The publisher of the review status of a release candidate.
 *
 * The publisher reads the machine and writes what it read. It never
 * invents an approval: a candidate whose code is not the code of the
 * approval, a candidate that no reviewer saw, and a candidate that no
 * reviewer of the whole task approved are all refused.
 *
 * The release by the rule of the owner is a different thing: it is
 * published when the rule released the candidate, and it never clears
 * the candidate.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	decideOwnerStatus,
	decideReviewerStatus,
	publishReleaseReviewStatus,
	readCandidateFacts,
} from "../scripts/publish-release-review-status.ts";
import {
	OWNER_RULE_CHECK,
	OWNER_RULE_EXTERNAL_ID,
	REVIEW_STATUS_CHECK,
	REVIEW_STATUS_EXTERNAL_ID,
	decodeReviewStatus,
} from "../scripts/lib/release-review-status.mjs";
import { UnreviewedPushStore } from "../harness/agent-communication/review/unreviewed.ts";

const SHA = "a".repeat(40);
const DIGEST = "b".repeat(64);

/**
 * The facts of a candidate whose approval holds.
 */
function facts(overrides = {}) {
	const { review, ...rest } = overrides;
	return {
		sha: SHA,
		review: {
			phase: "approved",
			verdict: "approved",
			source: "reviewer",
			scope: "task-diff",
			digest: DIGEST,
			files: ["a.ts"],
			jobId: "job-1",
			parts: {},
			...(review ?? {}),
		},
		candidateDigest: DIGEST,
		waitingUnreviewed: 0,
		waitingOwnerReleases: 0,
		...rest,
	};
}

/**
 * A client that keeps the runs in memory.
 */
class FakeClient {
	constructor(runs = []) {
		this.runs = runs;
		this.writes = [];
	}

	runsOf(sha) {
		return this.runs.filter((run) => run.head_sha === sha);
	}

	write(body) {
		this.writes.push(body);
		const existing = this.runs.find(
			(run) => run.name === body.name && run.external_id === body.externalId,
		);
		const output = {
			title: body.title,
			summary: body.summary,
			text: body.text,
		};
		if (existing) {
			existing.status = "completed";
			existing.conclusion = body.conclusion;
			existing.output = output;
			return { created: false, id: existing.id };
		}
		const run = {
			id: this.runs.length + 1,
			name: body.name,
			external_id: body.externalId,
			status: "completed",
			conclusion: body.conclusion,
			head_sha: body.sha,
			output,
		};
		this.runs.push(run);
		return { created: true, id: run.id };
	}
}

test("the approval of the reviewer clears the candidate", () => {
	const decision = decideReviewerStatus(facts());
	assert.equal(decision.cleared, true);
	assert.equal(decision.digest, DIGEST);
	assert.equal(decision.reason, null);
});

test("a review that is not approved does not clear the candidate", () => {
	const decision = decideReviewerStatus(
		facts({ review: { phase: "changes_requested", verdict: "changes_requested" } }),
	);
	assert.equal(decision.cleared, false);
	assert.match(decision.reason, /changes_requested/);
});

test("an approval whose verdict is not an approval does not clear the candidate", () => {
	const decision = decideReviewerStatus(
		facts({ review: { verdict: "changes_requested" } }),
	);
	assert.equal(decision.cleared, false);
	assert.match(decision.reason, /changes_requested/);
});

test("a verdict of another source does not clear the candidate", () => {
	const decision = decideReviewerStatus(
		facts({ review: { source: "released-by-owner-rule" } }),
	);
	assert.equal(decision.cleared, false);
	assert.match(decision.reason, /not from the reviewer/);
});

test("an approval of a part does not clear the candidate", () => {
	const decision = decideReviewerStatus(
		facts({ review: { scope: "part-1" } }),
	);
	assert.equal(decision.cleared, false);
	assert.match(decision.reason, /whole task/);
});

test("a part that asks for changes does not clear the candidate", () => {
	const decision = decideReviewerStatus(
		facts({ review: { parts: { "part-1": { verdict: "changes_requested" } } } }),
	);
	assert.equal(decision.cleared, false);
	assert.match(decision.reason, /part "part-1"/);
});

test("an approval that names no code does not clear the candidate", () => {
	const decision = decideReviewerStatus(facts({ review: { digest: undefined } }));
	assert.equal(decision.cleared, false);
	assert.match(decision.reason, /names no code/);
});

test("a candidate whose code is not the code of the approval is refused", () => {
	const decision = decideReviewerStatus(facts({ candidateDigest: "c".repeat(64) }));
	assert.equal(decision.cleared, false);
	assert.match(decision.reason, /not the code of the approval/);
});

test("a candidate whose digest is unknown is refused", () => {
	const decision = decideReviewerStatus(facts({ candidateDigest: undefined }));
	assert.equal(decision.cleared, false);
	assert.match(decision.reason, /digest of the candidate is unknown/);
});

test("a candidate that no reviewer saw is refused", () => {
	const decision = decideReviewerStatus(facts({ waitingUnreviewed: 2 }));
	assert.equal(decision.cleared, false);
	assert.match(decision.reason, /wait for the review of Codex/);
});

test("a candidate whose pushes cannot be read is refused", () => {
	const decision = decideReviewerStatus(
		facts({ unreviewedUnreadable: "the file is damaged" }),
	);
	assert.equal(decision.cleared, false);
	assert.match(decision.reason, /cannot be read/);
});

test("a candidate that waits for the release of the owner is refused", () => {
	const decision = decideReviewerStatus(facts({ waitingOwnerReleases: 1 }));
	assert.equal(decision.cleared, false);
	assert.match(decision.reason, /release\(s\) of the owner/);
});

test("the release by the rule of the owner never clears the candidate", () => {
	const decision = decideOwnerStatus(
		facts({
			ownerRelease: {
				commit: SHA,
				digest: DIGEST,
				taskId: "task-1",
				branch: "develop",
				round: 3,
			},
		}),
	);
	assert.equal(decision.cleared, false);
	assert.equal(decision.verdict, "released-by-owner-rule");
	assert.equal(decideOwnerStatus(facts()), null);
});

test("the publisher writes the status of the reviewer with the digest and the code", () => {
	const client = new FakeClient();
	const result = publishReleaseReviewStatus({ facts: facts(), client });
	assert.equal(result.cleared, true);
	assert.equal(client.writes.length, 1);
	const write = client.writes[0];
	assert.equal(write.name, REVIEW_STATUS_CHECK);
	assert.equal(write.externalId, REVIEW_STATUS_EXTERNAL_ID);
	assert.equal(write.conclusion, "success");
	const payload = decodeReviewStatus(write.text);
	assert.equal(payload.sha, SHA);
	assert.equal(payload.digest, DIGEST);
	assert.equal(payload.verdict, "approved");
	assert.equal(payload.source, "reviewer");
	assert.equal(payload.scope, "task-diff");
	assert.deepEqual(payload.files, ["a.ts"]);
});

test("the publisher refuses a candidate that is not released", () => {
	const client = new FakeClient();
	const result = publishReleaseReviewStatus({
		facts: facts({ waitingUnreviewed: 1 }),
		client,
	});
	assert.equal(result.cleared, false);
	assert.equal(client.writes[0].conclusion, "failure");
	assert.match(client.writes[0].summary, /wait for the review of Codex/);
});

test("the publisher writes the release of the owner when the rule released the candidate", () => {
	const client = new FakeClient();
	publishReleaseReviewStatus({
		facts: facts({
			ownerRelease: {
				commit: SHA,
				digest: DIGEST,
				taskId: "task-1",
				branch: "develop",
				round: 3,
			},
		}),
		client,
	});
	const owner = client.writes.find((write) => write.name === OWNER_RULE_CHECK);
	assert.ok(owner);
	assert.equal(owner.externalId, OWNER_RULE_EXTERNAL_ID);
	const payload = decodeReviewStatus(owner.text);
	assert.equal(payload.verdict, "released-by-owner-rule");
	assert.equal(payload.source, "owner-rule");
	assert.equal(payload.taskId, "task-1");
});

test("the publisher writes no release of the owner when the rule did not release the candidate", () => {
	const client = new FakeClient();
	publishReleaseReviewStatus({ facts: facts(), client });
	assert.equal(
		client.writes.find((write) => write.name === OWNER_RULE_CHECK),
		undefined,
	);
});

test("the publisher withdraws an earlier release of the owner", () => {
	const client = new FakeClient([
		{
			id: 5,
			name: OWNER_RULE_CHECK,
			external_id: OWNER_RULE_EXTERNAL_ID,
			status: "completed",
			conclusion: "success",
			head_sha: SHA,
			output: { title: "t", summary: "s", text: "{}" },
		},
	]);
	publishReleaseReviewStatus({ facts: facts(), client });
	const owner = client.writes.find((write) => write.name === OWNER_RULE_CHECK);
	assert.ok(owner);
	assert.equal(owner.conclusion, "failure");
	assert.match(owner.summary, /did not release this candidate/);
	assert.equal(
		client.runs.filter((run) => run.name === OWNER_RULE_CHECK).length,
		1,
	);
});

test("the publisher replaces its own earlier run instead of writing a second one", () => {
	const client = new FakeClient([
		{
			id: 9,
			name: REVIEW_STATUS_CHECK,
			external_id: REVIEW_STATUS_EXTERNAL_ID,
			status: "completed",
			conclusion: "failure",
			head_sha: SHA,
			output: { title: "t", summary: "s", text: "{}" },
		},
	]);
	publishReleaseReviewStatus({ facts: facts(), client });
	assert.equal(client.runs.length, 1);
	assert.equal(client.runs[0].conclusion, "success");
});

test("the facts of the machine are read from the blackboard and the stores", () => {
	const home = mkdtempSync(join(tmpdir(), "release-status-home-"));
	const project = mkdtempSync(join(tmpdir(), "release-status-project-"));
	try {
		mkdirSync(join(project, ".write-review"), { recursive: true });
		writeFileSync(
			join(project, ".write-review", "status.json"),
			JSON.stringify({
				projectPath: project,
				phase: "approved",
				writerDone: true,
				iteration: 1,
				verdict: "approved",
				verdictSource: "reviewer",
				verdictScope: "task-diff",
				verdictDigest: DIGEST,
				verdictFiles: ["a.ts"],
				verdictJobId: "job-1",
				updatedAt: "2026-12-30T00:00:00.000Z",
				createdAt: "2026-12-30T00:00:00.000Z",
			}),
		);
		new UnreviewedPushStore(home).add({
			commit: "c".repeat(40),
			digest: DIGEST,
			reason: "Codex is not available",
			time: "2026-12-30T00:00:00.000Z",
			risk: { dangerous: false, reasons: [], files: 1, lines: 1 },
			todoId: "task-1",
		});
		const read = readCandidateFacts({ root: project, sha: SHA, home });
		assert.equal(read.review?.phase, "approved");
		assert.equal(read.review?.scope, "task-diff");
		assert.equal(read.waitingUnreviewed, 1);
		assert.equal(read.waitingOwnerReleases, 0);
		const decision = decideReviewerStatus(read);
		assert.equal(decision.cleared, false);
	} finally {
		rmSync(home, { recursive: true, force: true });
		rmSync(project, { recursive: true, force: true });
	}
});

test("a state of the pushes that cannot be read is not an empty state", () => {
	const home = mkdtempSync(join(tmpdir(), "release-status-broken-"));
	const project = mkdtempSync(join(tmpdir(), "release-status-project-"));
	try {
		writeFileSync(join(home, "unreviewed-pushes.json"), "not json");
		const read = readCandidateFacts({ root: project, sha: SHA, home });
		assert.ok(read.unreviewedUnreadable);
		assert.equal(decideReviewerStatus(read).cleared, false);
	} finally {
		rmSync(home, { recursive: true, force: true });
		rmSync(project, { recursive: true, force: true });
	}
});
