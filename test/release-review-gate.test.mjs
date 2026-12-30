/**
 * The authoritative release paths read the review status of the
 * candidate.
 *
 * The release of this repository happens on the machine of the owner
 * and on a runner of GitHub, and the two do not share a state. The
 * approval of a reviewer lives in the blackboard of the project, so the
 * status of the candidate is written as a check run of the exact commit
 * of the candidate, and the merge and the tag read it there.
 *
 * The manual path of the release is the same script as the path of the
 * pull request, so it cannot bypass a gate.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parse as parseYaml } from "yaml";
import {
	REVIEW_STATUS_CHECK,
	REVIEW_STATUS_EXTERNAL_ID,
} from "../scripts/lib/release-review-status.mjs";

const script = (name) =>
	readFileSync(new URL(`../scripts/${name}`, import.meta.url), "utf8");
const workflow = (name) =>
	parseYaml(
		readFileSync(new URL(`../.github/workflows/${name}`, import.meta.url), "utf8"),
	);

test("the release script publishes the review status of the pushed candidate", () => {
	const source = script("release-all.ts");
	const push = source.indexOf("git push origin develop");
	const publish = source.indexOf("publish-release-review-status.ts");
	const dispatch = source.indexOf("dispatchReleaseWorkflow();");
	assert.ok(push > 0, "the release pushes develop");
	assert.ok(publish > push, "the status is published after the push");
	assert.ok(dispatch > publish, "the workflow is dispatched after the status");
});

test("the release script refuses the dispatch when the candidate has no approval", () => {
	const source = script("release-all.ts");
	const publish = source.indexOf("publish-release-review-status.ts");
	const refusal = source.indexOf(
		"The release is refused: the candidate carries no approval of the reviewer",
	);
	assert.ok(refusal > publish, "the refusal follows the publication");
});

test("the merge reads the review status of the head commit of the pull request", () => {
	const source = script("auto-merge.mjs");
	assert.match(source, /evaluateReleaseClearance/);
	assert.match(source, /fetchCheckRuns\(\{ repo: repository, sha: headSha, token \}\)/);
	assert.match(source, /if \(!clearance \|\| !clearance\.cleared\)/);
});

test("the tag reads the review status of the merged release head", () => {
	const source = script("tag-main-release.mjs");
	assert.match(source, /evaluateReleaseClearance/);
	assert.match(
		source,
		/evaluateReleaseClearance\(\{ checkRuns: checks, sha: release\.head\.sha \}\)/,
	);
	assert.match(source, /does not carry the approval of the reviewer/);
});

test("the manual release path runs the same merger as the pull request path", () => {
	const autoMerge = workflow("auto-merge.yml");
	const manual = autoMerge.jobs["open-release-pr"];
	const pullRequest = autoMerge.jobs.merge;
	const steps = (job) =>
		job.steps.map((step) => step.run).filter((run) => typeof run === "string");
	assert.ok(
		steps(manual).some((run) => run.includes("node scripts/auto-merge.mjs")),
		"the manual path runs the merger",
	);
	assert.ok(
		steps(pullRequest).some((run) => run.includes("node scripts/auto-merge.mjs")),
		"the pull request path runs the merger",
	);
	assert.equal(
		autoMerge.on.workflow_dispatch.inputs.open_release_pr.default,
		false,
	);
});

test("the workflow may read the checks of the candidate", () => {
	const autoMerge = workflow("auto-merge.yml");
	assert.equal(autoMerge.permissions.checks, "read");
	assert.equal(autoMerge.jobs.merge.permissions.checks, "read");
	assert.equal(autoMerge.jobs["open-release-pr"].permissions.checks, "read");
});

test("the status of the candidate is a run of this harness", () => {
	assert.equal(REVIEW_STATUS_CHECK, "Release review status");
	assert.equal(
		REVIEW_STATUS_EXTERNAL_ID,
		"pi-harness-runtime/release-review-status",
	);
});
