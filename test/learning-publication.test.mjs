/**
 * Tests for the publication of a reviewed revision.
 *
 * The publication is the only path that leaves the private namespace.
 * The tests prove that a draft without an approval is never published,
 * that a revision is written with the publisher identity and read back
 * before it counts as published, that a server without a scoped write
 * stages the revision locally instead, and that the index is idempotent
 * and that a rollback leaves a tombstone.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	resolveOmnigraphPermissions,
} from "../harness/omnigraph/permissions.ts";
import { buildDraft, writeDraft } from "../harness/learning/drafts.ts";
import {
	indexRevision,
	publishDraft,
	readIndex,
	readPublications,
	revisionOfContent,
	rollbackPublication,
} from "../harness/learning/publication.ts";
import { submitForReview, decideReview } from "../harness/learning/review.ts";

/** A workspace of the learning. */
function workspace() {
	return mkdtempSync(join(tmpdir(), "learning-publication-"));
}

/** The publisher identity of a machine. */
function publisher() {
	const home = mkdtempSync(join(tmpdir(), "learning-publisher-"));
	const permissions = resolveOmnigraphPermissions({
		HOME: home,
		OMNIGRAPH_PUBLISHER_TOKEN: "publisher-secret",
	});
	rmSync(home, { recursive: true, force: true });
	return permissions.publisher;
}

/** An approved draft in the workspace. */
function approvedDraft(dir) {
	const draft = buildDraft(
		{
			skillId: "release-notes",
			namespace: "drafts/owner",
			title: "Release notes",
			summary: "The notes of a release come from the real changelog.",
			body: "---\nname: release-notes\ndescription: Derive the notes.\n---\n\nRead the changelog.",
			provenance: ["event-0001"],
		},
		{ draftId: "draft-1", revision: "rev-1", createdAt: "2026-12-04T10:00:00.000Z" },
	);
	assert.ok(draft);
	writeDraft(dir, draft);
	submitForReview(dir, "draft-1");
	decideReview(dir, {
		draftId: "draft-1",
		decision: "approved",
		reviewer: "owner",
	});
	return draft;
}

test("a draft without an approval is never published", async () => {
	const dir = workspace();
	const draft = buildDraft(
		{
			skillId: "release-notes",
			namespace: "drafts/owner",
			title: "Release notes",
			summary: "The notes of a release come from the real changelog.",
			body: "---\nname: release-notes\ndescription: Derive the notes.\n---\n\nRead the changelog.",
			provenance: ["event-0001"],
		},
		{ draftId: "draft-1", revision: "rev-1", createdAt: "2026-12-04T10:00:00.000Z" },
	);
	assert.ok(draft);
	writeDraft(dir, draft);
	const record = await publishDraft({ workspace: dir, draftId: "draft-1" });
	assert.equal(record.state, "failed");
	assert.ok(record.reason?.includes("approved"));
	rmSync(dir, { recursive: true, force: true });
});

test("without a publisher the revision is staged and not published", async () => {
	const dir = workspace();
	approvedDraft(dir);
	const record = await publishDraft({ workspace: dir, draftId: "draft-1" });
	assert.equal(record.state, "staged");
	assert.equal(record.via, "local");
	assert.equal(readIndex(dir).skills["release-notes"], undefined);
	rmSync(dir, { recursive: true, force: true });
});

test("a server without a scoped write stages the revision", async () => {
	const dir = workspace();
	approvedDraft(dir);
	const identity = publisher();
	assert.ok(identity);
	const record = await publishDraft({
		workspace: dir,
		draftId: "draft-1",
		publisher: {
			identity,
			url: "https://graph.invalid",
			graph: "skills",
			writePath: "graphs/skills/mutate",
			fetchImpl: async () => new Response("{}", { status: 404 }),
		},
	});
	assert.equal(record.state, "staged");
	assert.ok(record.reason);
	rmSync(dir, { recursive: true, force: true });
});

test("a revision is published only after the server read it back", async () => {
	const dir = workspace();
	approvedDraft(dir);
	const identity = publisher();
	assert.ok(identity);
	const seen = [];
	const expected = revisionOfContent({
		skillId: "release-notes",
		namespace: "published",
		title: "Release notes",
		summary: "The notes of a release come from the real changelog.",
		body: "---\nname: release-notes\ndescription: Derive the notes.\n---\n\nRead the changelog.",
	});
	const record = await publishDraft({
		workspace: dir,
		draftId: "draft-1",
		publisher: {
			identity,
			url: "https://graph.invalid",
			graph: "skills",
			writePath: "graphs/skills/mutate",
			fetchImpl: async (url, init) => {
				if (String(url).includes("mutate")) {
					seen.push("write");
					const body = JSON.parse(init.body);
					return new Response(JSON.stringify({ revision: body.revision }), {
						status: 200,
					});
				}
				seen.push("read");
				return new Response(
					JSON.stringify({
						columns: ["revision"],
						rows: [[expected]],
						row_count: 1,
					}),
					{ status: 200 },
				);
			},
		},
	});
	assert.equal(record.state, "confirmed");
	assert.equal(record.via, "graph");
	assert.deepEqual(seen, ["write", "read"]);
	assert.equal(readIndex(dir).skills["release-notes"]?.revision, record.revision);
	rmSync(dir, { recursive: true, force: true });
});

test("a server that does not read the revision back does not publish it", async () => {
	const dir = workspace();
	approvedDraft(dir);
	const identity = publisher();
	assert.ok(identity);
	const record = await publishDraft({
		workspace: dir,
		draftId: "draft-1",
		publisher: {
			identity,
			url: "https://graph.invalid",
			graph: "skills",
			writePath: "graphs/skills/mutate",
			fetchImpl: async (url) => {
				if (String(url).includes("mutate")) {
					return new Response("{}", { status: 200 });
				}
				return new Response(
					JSON.stringify({
						columns: ["revision"],
						rows: [["other"]],
						row_count: 1,
					}),
					{ status: 200 },
				);
			},
		},
	});
	assert.equal(record.state, "failed");
	assert.equal(readIndex(dir).skills["release-notes"], undefined);
	rmSync(dir, { recursive: true, force: true });
});

test("a conflict of the server does not publish the revision", async () => {
	const dir = workspace();
	approvedDraft(dir);
	const identity = publisher();
	assert.ok(identity);
	const record = await publishDraft({
		workspace: dir,
		draftId: "draft-1",
		publisher: {
			identity,
			url: "https://graph.invalid",
			graph: "skills",
			writePath: "graphs/skills/mutate",
			fetchImpl: async () => new Response("{}", { status: 409 }),
		},
	});
	assert.equal(record.state, "failed");
	assert.ok(record.reason?.includes("parent"));
	assert.equal(readIndex(dir).skills["release-notes"], undefined);
	rmSync(dir, { recursive: true, force: true });
});

test("a failed indexing leaves the index pending and the publication confirmed", async () => {
	const dir = workspace();
	approvedDraft(dir);
	// A directory in the place of the index makes the derived write fail
	// while the record of the publication is written.
	mkdirSync(join(dir, "index.json"), { recursive: true });
	const identity = publisher();
	assert.ok(identity);
	const expected = revisionOfContent({
		skillId: "release-notes",
		namespace: "published",
		title: "Release notes",
		summary: "The notes of a release come from the real changelog.",
		body: "---\nname: release-notes\ndescription: Derive the notes.\n---\n\nRead the changelog.",
	});
	const record = await publishDraft({
		workspace: dir,
		draftId: "draft-1",
		publisher: {
			identity,
			url: "https://graph.invalid",
			graph: "skills",
			writePath: "graphs/skills/mutate",
			fetchImpl: async (url) => {
				if (String(url).includes("mutate")) {
					return new Response("{}", { status: 200 });
				}
				return new Response(
					JSON.stringify({
						columns: ["revision"],
						rows: [[expected]],
						row_count: 1,
					}),
					{ status: 200 },
				);
			},
		},
	});
	assert.equal(record.state, "confirmed");
	assert.equal(readIndex(dir).skills["release-notes"], undefined);
	rmSync(dir, { recursive: true, force: true });
});

test("the index holds a revision once", () => {
	const dir = workspace();
	const record = {
		draftId: "draft-1",
		skillId: "release-notes",
		namespace: "published",
		revision: "rev-1",
		state: "confirmed",
		via: "graph",
		at: "2026-12-04T10:00:00.000Z",
	};
	indexRevision(dir, record);
	indexRevision(dir, { ...record, at: "2026-12-05T10:00:00.000Z" });
	const index = readIndex(dir);
	assert.equal(index.skills["release-notes"]?.revision, "rev-1");
	// The same revision is not written again, so its moment stays the
	// moment of the first indexing.
	assert.equal(index.skills["release-notes"]?.at, "2026-12-04T10:00:00.000Z");
	assert.equal(index.tombstones.length, 0);
	rmSync(dir, { recursive: true, force: true });
});

test("a rollback removes the revision and leaves a tombstone", () => {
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
	assert.equal(rollbackPublication(dir, "release-notes"), true);
	const index = readIndex(dir);
	assert.equal(index.skills["release-notes"], undefined);
	assert.equal(index.tombstones.length, 1);
	assert.equal(index.tombstones[0].revision, "rev-1");
	assert.equal(rollbackPublication(dir, "unknown-skill"), false);
	rmSync(dir, { recursive: true, force: true });
});

test("the records of the publications are readable", async () => {
	const dir = workspace();
	approvedDraft(dir);
	await publishDraft({ workspace: dir, draftId: "draft-1" });
	const records = readPublications(dir);
	assert.equal(records.length, 1);
	assert.equal(records[0].draftId, "draft-1");
	rmSync(dir, { recursive: true, force: true });
});
