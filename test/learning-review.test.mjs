/**
 * Tests for the review queue of the drafts.
 *
 * A draft is published because somebody read it and decided, not because
 * it exists. The tests prove that the queue needs a named reviewer,
 * that a model may not waive the review of its own draft, and that a
 * rejected draft does not come back by accident.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { buildDraft, writeDraft } from "../harness/learning/drafts.ts";
import {
	decideReview,
	listApproved,
	listQueue,
	submitForReview,
} from "../harness/learning/review.ts";

/** A workspace of the learning. */
function workspace() {
	return mkdtempSync(join(tmpdir(), "learning-review-"));
}

/** A valid draft of a skill. */
function draftOf(draftId = "draft-1") {
	return buildDraft(
		{
			skillId: "release-notes",
			namespace: "drafts/owner",
			title: "Release notes",
			summary: "The notes of a release come from the real changelog.",
			body: "---\nname: release-notes\ndescription: Derive the notes.\n---\n\nRead the changelog.",
			provenance: ["event-0001"],
		},
		{ draftId, revision: "rev-1", createdAt: "2026-12-04T10:00:00.000Z" },
	);
}

test("a draft enters the queue and waits there", () => {
	const dir = workspace();
	const draft = draftOf();
	assert.ok(draft);
	writeDraft(dir, draft);
	assert.equal(listQueue(dir).length, 0);
	const queued = submitForReview(dir, "draft-1");
	assert.equal(queued?.state, "in_review");
	assert.equal(listQueue(dir).length, 1);
	rmSync(dir, { recursive: true, force: true });
});

test("the approval of a named reviewer is accepted", () => {
	const dir = workspace();
	const draft = draftOf();
	assert.ok(draft);
	writeDraft(dir, draft);
	submitForReview(dir, "draft-1");
	const outcome = decideReview(dir, {
		draftId: "draft-1",
		decision: "approved",
		reviewer: "owner",
		reason: "the mechanism is general",
	});
	assert.equal(outcome.state, "approved");
	assert.equal(outcome.draft?.review?.reviewer, "owner");
	assert.equal(listApproved(dir).length, 1);
	rmSync(dir, { recursive: true, force: true });
});

test("the rejection of a reviewer keeps the draft unpublished", () => {
	const dir = workspace();
	const draft = draftOf();
	assert.ok(draft);
	writeDraft(dir, draft);
	submitForReview(dir, "draft-1");
	const outcome = decideReview(dir, {
		draftId: "draft-1",
		decision: "rejected",
		reviewer: "owner",
		reason: "the text carries the incident, not the mechanism",
	});
	assert.equal(outcome.state, "rejected");
	assert.equal(listApproved(dir).length, 0);
	assert.equal(listQueue(dir).length, 0);
	rmSync(dir, { recursive: true, force: true });
});

test("a model may not waive the review of its own draft", () => {
	const dir = workspace();
	const draft = draftOf();
	assert.ok(draft);
	writeDraft(dir, draft);
	submitForReview(dir, "draft-1");
	const outcome = decideReview(dir, {
		draftId: "draft-1",
		decision: "approved",
		reviewer: "jev",
	});
	assert.equal(outcome.state, "refused");
	assert.equal(listApproved(dir).length, 0);
	rmSync(dir, { recursive: true, force: true });
});

test("a decision without a reviewer is refused", () => {
	const dir = workspace();
	const draft = draftOf();
	assert.ok(draft);
	writeDraft(dir, draft);
	submitForReview(dir, "draft-1");
	const outcome = decideReview(dir, {
		draftId: "draft-1",
		decision: "approved",
		reviewer: "  ",
	});
	assert.equal(outcome.state, "refused");
	rmSync(dir, { recursive: true, force: true });
});

test("a draft that was never in the queue is not decided", () => {
	const dir = workspace();
	const draft = draftOf();
	assert.ok(draft);
	writeDraft(dir, draft);
	const outcome = decideReview(dir, {
		draftId: "draft-1",
		decision: "approved",
		reviewer: "owner",
	});
	assert.equal(outcome.state, "refused");
	rmSync(dir, { recursive: true, force: true });
});
