/**
 * The dispatch boundary of the write-review package.
 *
 * The review of a written iteration is launched in the background, and
 * nothing observes it while it works. A dispatch that starts without a
 * positive, finite deadline is therefore a run that only ends when the
 * machine is restarted.
 *
 * The boundary has to decide the bound before the launch: a direct launch
 * and a resume carry their own timeout, and every child of a composite
 * carries its own bound, because the bound of the composite does not bound
 * its children. A child whose channel cannot carry a deadline and whose
 * profile declares none is a configuration gap, and the gap is reported
 * before the dispatch.
 *
 * The test uses the shipped artifact (`dist`), because that artifact is
 * what a consumer of the package loads.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..");
const {
	resolveReviewDispatch,
	resolveCompositeReviewDispatch,
	buildReviewTask,
	buildParallelReviewPrompt,
} = await import(
	join(repoRoot, "packages", "write-review", "dist", "index.js")
);

const NOW = 1_700_000_000_000;

const status = {
	projectPath: "/tmp/project",
	phase: "review",
	writerDone: true,
	iteration: 2,
	codeFiles: ["packages/write-review/src/review.ts"],
	updatedAt: "2026-12-24T00:00:00.000Z",
	createdAt: "2026-12-24T00:00:00.000Z",
};

test("a direct launch is only dispatched with a positive deadline", () => {
	const dispatch = resolveReviewDispatch({
		kind: "direct",
		requestedTimeoutMs: 900_000,
		now: NOW,
	});
	assert.equal(dispatch.ok, true);
	assert.equal(dispatch.launch.timeoutMs, 900_000);
	assert.equal(dispatch.launch.deadlineAt, NOW + 900_000);
	assert.equal(dispatch.launch.checkpointAt, NOW + 780_000);
	assert.equal(dispatch.launch.launchOptions.timeoutMs, 900_000);
	assert.equal(
		dispatch.launch.launchOptions.checkpointBeforeDeadlineMs,
		120_000,
	);
});

test("a launch without a requested timeout falls back to the policy default", () => {
	const dispatch = resolveReviewDispatch({ kind: "direct", now: NOW });
	assert.equal(dispatch.ok, true);
	assert.equal(dispatch.launch.timeoutMs, 900_000);
	assert.equal(dispatch.launch.source, "default");
});

test("a timeout that is not a positive integer is refused before the dispatch", () => {
	for (const requestedTimeoutMs of [0, -1, 1.5, Number.NaN]) {
		const dispatch = resolveReviewDispatch({
			kind: "direct",
			requestedTimeoutMs,
			now: NOW,
		});
		assert.equal(dispatch.ok, false);
		assert.equal(dispatch.failure, "invalid-timeout");
	}
});

test("a resume inherits the deadline of the run it resumes", () => {
	const dispatch = resolveReviewDispatch({
		kind: "resume",
		requestedTimeoutMs: 900_000,
		absoluteDeadlineAt: NOW + 300_000,
		now: NOW,
	});
	assert.equal(dispatch.ok, true);
	assert.equal(dispatch.launch.deadlineAt, NOW + 300_000);
	assert.equal(dispatch.launch.timeoutMs, 300_000);
});

test("a resume of an expired run is refused", () => {
	const dispatch = resolveReviewDispatch({
		kind: "resume",
		requestedTimeoutMs: 900_000,
		absoluteDeadlineAt: NOW - 1,
		now: NOW,
	});
	assert.equal(dispatch.ok, false);
	assert.equal(dispatch.failure, "expired-deadline");
});

test("every child of a composite is bounded on its own", () => {
	const dispatch = resolveCompositeReviewDispatch({
		composite: { kind: "direct", requestedTimeoutMs: 900_000, now: NOW },
		children: [
			{
				kind: "composite-child",
				requestedTimeoutMs: 120_000,
				channelCarriesDeadline: true,
				now: NOW,
			},
			{
				kind: "composite-child",
				requestedTimeoutMs: 180_000,
				channelCarriesDeadline: true,
				now: NOW,
			},
		],
	});
	assert.equal(dispatch.ok, true);
	assert.equal(dispatch.children.length, 2);
	assert.equal(dispatch.children[0].launch.timeoutMs, 120_000);
	assert.equal(dispatch.children[1].launch.timeoutMs, 180_000);
	assert.equal(dispatch.children[0].launch.deadlineAt, NOW + 120_000);
	assert.equal(dispatch.children[1].launch.deadlineAt, NOW + 180_000);
});

test("a child whose channel cannot carry a deadline falls back to the profile", () => {
	const dispatch = resolveCompositeReviewDispatch({
		composite: { kind: "direct", requestedTimeoutMs: 900_000, now: NOW },
		children: [
			{
				kind: "composite-child",
				profiles: [
					{
						name: "reviewer",
						path: "/home/user/.agents/reviewer.md",
						scope: "user",
						timeoutMs: 600_000,
					},
				],
				agentName: "reviewer",
				now: NOW,
			},
		],
	});
	assert.equal(dispatch.ok, true);
	assert.equal(dispatch.children[0].launch.timeoutMs, 600_000);
	assert.equal(dispatch.children[0].launch.source, "profile");
});

test("a child whose channel cannot carry a deadline names the configuration of the run as its source", () => {
	const dispatch = resolveCompositeReviewDispatch({
		composite: { kind: "direct", requestedTimeoutMs: 900_000, now: NOW },
		children: [
			{
				kind: "composite-child",
				configTimeoutMs: 450_000,
				now: NOW,
			},
		],
	});
	assert.equal(dispatch.ok, true);
	assert.equal(dispatch.children[0].launch.source, "config");
	assert.equal(dispatch.children[0].launch.timeoutMs, 450_000);
	assert.equal(dispatch.children[0].launch.launchOptions.timeoutMs, undefined);
});

test("the prompt names the real source of a bound that the channel cannot carry", () => {
	const fromProfile = resolveCompositeReviewDispatch({
		composite: { kind: "direct", requestedTimeoutMs: 900_000, now: NOW },
		children: [
			{
				kind: "composite-child",
				profiles: [
					{
						name: "reviewer",
						path: "/home/user/.agents/reviewer.md",
						scope: "user",
						timeoutMs: 600_000,
					},
				],
				agentName: "reviewer",
				now: NOW,
			},
		],
	});
	const fromConfig = resolveCompositeReviewDispatch({
		composite: { kind: "direct", requestedTimeoutMs: 900_000, now: NOW },
		children: [
			{ kind: "composite-child", configTimeoutMs: 450_000, now: NOW },
		],
	});
	const profilePrompt = buildParallelReviewPrompt(
		["packages/write-review/src/review.ts"],
		"/tmp/project",
		fromProfile,
	);
	const configPrompt = buildParallelReviewPrompt(
		["packages/write-review/src/review.ts"],
		"/tmp/project",
		fromConfig,
	);
	assert.match(
		profilePrompt,
		/none \(the bound comes from the profile of the reviewer\)/,
	);
	assert.match(
		configPrompt,
		/none \(the bound comes from the configuration of the run\)/,
	);
	assert.doesNotMatch(
		configPrompt,
		/none \(the bound comes from the profile/,
	);
});

test("a child without a deadline is a configuration gap, reported before the dispatch", () => {
	const dispatch = resolveCompositeReviewDispatch({
		composite: { kind: "direct", requestedTimeoutMs: 900_000, now: NOW },
		children: [{ kind: "composite-child", now: NOW }],
	});
	assert.equal(dispatch.ok, false);
	assert.equal(dispatch.failure, "configuration-gap");
});

test("the review task names the deadline, the checkpoint and the recovery", () => {
	const dispatch = resolveReviewDispatch({
		kind: "direct",
		requestedTimeoutMs: 900_000,
		now: NOW,
	});
	const task = buildReviewTask(status, "/tmp/project", dispatch);
	assert.match(task, /Effective deadline: 900000 ms/);
	assert.match(task, /checkpointBeforeDeadlineMs=120000/);
	assert.match(task, /900 seconds/);
	assert.match(task, /does not extend the deadline/);
	assert.match(task, /the review stays open/);
});

test("the parallel prompt names the composite and every child", () => {
	const dispatch = resolveCompositeReviewDispatch({
		composite: { kind: "direct", requestedTimeoutMs: 900_000, now: NOW },
		children: [
			{
				kind: "composite-child",
				requestedTimeoutMs: 120_000,
				channelCarriesDeadline: true,
				now: NOW,
			},
			{
				kind: "composite-child",
				requestedTimeoutMs: 180_000,
				channelCarriesDeadline: true,
				now: NOW,
			},
		],
	});
	const prompt = buildParallelReviewPrompt(
		["packages/write-review/src/review.ts"],
		"/tmp/project",
		dispatch,
	);
	assert.match(prompt, /Effective deadline: 900000 ms/);
	assert.match(prompt, /child 1: effective deadline 120000 ms/);
	assert.match(prompt, /child 2: effective deadline 180000 ms/);
	assert.match(
		prompt,
		/The bound of the composite does not bound its children/,
	);
	assert.match(prompt, /positive finite deadline/);
});
