/**
 * Tests for the feedback of the retrieval of a published skill.
 *
 * The workflow is only useful when the published knowledge is used, and
 * the use is an observation, not a conclusion. The tests prove that the
 * retrieved revision, the invocation, the outcome and the correction are
 * recorded, and that a non-use is not counted as a failure.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	readFeedback,
	recordRetrieval,
	usageOf,
} from "../harness/learning/feedback.ts";

/** A workspace of the learning. */
function workspace() {
	return mkdtempSync(join(tmpdir(), "learning-feedback-"));
}

test("a retrieval is recorded with its revision", () => {
	const dir = workspace();
	recordRetrieval(dir, {
		correlationId: "corr-0001",
		skillId: "release-notes",
		revision: "rev-1",
		invoked: true,
		outcome: "the notes were derived from the changelog",
		at: "2026-12-04T10:00:00.000Z",
	});
	const records = readFeedback(dir);
	assert.equal(records.length, 1);
	assert.equal(records[0].revision, "rev-1");
	assert.equal(records[0].invoked, true);
	rmSync(dir, { recursive: true, force: true });
});

test("a non-use is not a failure", () => {
	const dir = workspace();
	recordRetrieval(dir, {
		correlationId: "corr-0001",
		skillId: "release-notes",
		revision: "rev-1",
		invoked: false,
		at: "2026-12-04T10:00:00.000Z",
	});
	const usage = usageOf(dir, "release-notes");
	assert.equal(usage.retrieved, 1);
	assert.equal(usage.invoked, 0);
	assert.equal(usage.corrected, 0);
	rmSync(dir, { recursive: true, force: true });
});

test("a correction of the user is counted", () => {
	const dir = workspace();
	recordRetrieval(dir, {
		correlationId: "corr-0001",
		skillId: "release-notes",
		revision: "rev-1",
		invoked: true,
		correction: "the notes must come from the tagged changelog",
		at: "2026-12-04T10:00:00.000Z",
	});
	recordRetrieval(dir, {
		correlationId: "corr-0002",
		skillId: "release-notes",
		revision: "rev-2",
		invoked: true,
		at: "2026-12-04T10:05:00.000Z",
	});
	const usage = usageOf(dir, "release-notes");
	assert.equal(usage.retrieved, 2);
	assert.equal(usage.invoked, 2);
	assert.equal(usage.corrected, 1);
	assert.deepEqual(usage.revisions, ["rev-1", "rev-2"]);
	rmSync(dir, { recursive: true, force: true });
});

test("the feedback of another skill is not counted", () => {
	const dir = workspace();
	recordRetrieval(dir, {
		correlationId: "corr-0001",
		skillId: "other-skill",
		revision: "rev-9",
		invoked: true,
		at: "2026-12-04T10:00:00.000Z",
	});
	assert.equal(usageOf(dir, "release-notes").retrieved, 0);
	rmSync(dir, { recursive: true, force: true });
});

test("a machine without feedback has no record", () => {
	const dir = workspace();
	assert.deepEqual(readFeedback(dir), []);
	rmSync(dir, { recursive: true, force: true });
});
