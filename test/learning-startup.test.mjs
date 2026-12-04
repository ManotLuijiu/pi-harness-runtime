/**
 * Tests for the startup row of the reviewed learning workflow.
 *
 * The row tells the owner what the workflow of the machine really does.
 * The tests prove that the row names the state that was measured, that
 * a configured endpoint is never a learning, and that the row carries no
 * private path of the machine.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { buildDraft, writeDraft } from "../harness/learning/drafts.ts";
import {
	learningRow,
	measureLearning,
} from "../harness/learning/startup.ts";
import {
	decideReview,
	submitForReview,
} from "../harness/learning/review.ts";
import { indexRevision } from "../harness/learning/publication.ts";

/** A workspace of the learning. */
function workspace() {
	return mkdtempSync(join(tmpdir(), "learning-startup-"));
}

/** A valid draft in the workspace. */
function draftOf(dir, draftId = "draft-1") {
	const draft = buildDraft(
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
	assert.ok(draft);
	writeDraft(dir, draft);
	return draft;
}

test("a machine without the workflow says that it is off", () => {
	const dir = workspace();
	const state = measureLearning(dir);
	assert.equal(state.readiness, "disabled");
	const row = learningRow(state);
	assert.equal(row.status, "info");
	assert.ok(row.text.includes("off"));
	rmSync(dir, { recursive: true, force: true });
});

test("a workflow that is turned off says so", () => {
	const dir = workspace();
	draftOf(dir);
	const state = measureLearning(dir, { enabled: false });
	assert.equal(state.readiness, "disabled");
	rmSync(dir, { recursive: true, force: true });
});

test("a draft that waits for a review is named", () => {
	const dir = workspace();
	draftOf(dir);
	submitForReview(dir, "draft-1");
	const state = measureLearning(dir);
	assert.equal(state.readiness, "review-pending");
	assert.equal(state.pending, 1);
	const row = learningRow(state);
	assert.ok(row.text.includes("review"));
	rmSync(dir, { recursive: true, force: true });
});

test("an approved draft stays a local draft", () => {
	const dir = workspace();
	draftOf(dir);
	submitForReview(dir, "draft-1");
	decideReview(dir, {
		draftId: "draft-1",
		decision: "approved",
		reviewer: "owner",
	});
	const state = measureLearning(dir);
	assert.equal(state.readiness, "local-drafts");
	const row = learningRow(state);
	assert.ok(row.text.includes("private namespace"));
	rmSync(dir, { recursive: true, force: true });
});

test("a published revision without an index entry is pending", () => {
	const dir = workspace();
	writeFileSync(
		join(dir, "publications.json"),
		JSON.stringify([
			{
				draftId: "draft-1",
				skillId: "release-notes",
				namespace: "published",
				revision: "rev-1",
				state: "confirmed",
				via: "graph",
				at: "2026-12-04T10:00:00.000Z",
			},
		]),
	);
	const state = measureLearning(dir);
	assert.equal(state.readiness, "index-pending");
	assert.equal(state.published, 1);
	const row = learningRow(state);
	assert.ok(row.text.includes("index"));
	rmSync(dir, { recursive: true, force: true });
});

test("an index entry alone is not a published revision", () => {
	const dir = workspace();
	indexRevision(dir, {
		draftId: "draft-1",
		skillId: "release-notes",
		namespace: "published",
		revision: "rev-1",
		state: "confirmed",
		via: "graph",
		at: "2026-12-04T10:00:00.000Z",
	});
	const state = measureLearning(dir);
	assert.notEqual(state.readiness, "published");
	rmSync(dir, { recursive: true, force: true });
});

test("the row names the ability of the graph of the machine", () => {
	const dir = workspace();
	draftOf(dir);
	submitForReview(dir, "draft-1");
	const readOnly = learningRow(measureLearning(dir, { graph: "read-only" }));
	assert.ok(
		readOnly.details.some((detail) => detail.includes("read-only")),
	);
	const publisher = learningRow(measureLearning(dir, { graph: "publisher" }));
	assert.ok(
		publisher.details.some((detail) => detail.includes("promote")),
	);
	const writer = learningRow(measureLearning(dir, { graph: "draft-writer" }));
	assert.ok(writer.details.some((detail) => detail.includes("own namespace")));
	rmSync(dir, { recursive: true, force: true });
});

test("the row never names a private path of the machine", () => {
	const dir = workspace();
	draftOf(dir);
	submitForReview(dir, "draft-1");
	const row = learningRow(measureLearning(dir));
	for (const detail of row.details) {
		assert.ok(!detail.includes(dir));
		assert.ok(!detail.includes("/home/"));
	}
	rmSync(dir, { recursive: true, force: true });
});
