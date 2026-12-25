/**
 * The dispatch boundary of a review has to carry a deadline.
 *
 * A reviewer runs in the background and nothing observes it while it works.
 * A launch that starts without a positive, finite deadline is therefore a
 * run that only ends when the machine is restarted - the reference run of
 * this repository lasted 4h44m with no timeout at all.
 *
 * The guard is the shared module of the review policy
 * (`packages/multi-phase-review`), because the dispatch boundary and the
 * policy of the deadline have to use the same numbers.
 *
 * The test uses the shipped artifact (`dist`), because that artifact is what
 * a consumer of the package loads.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..");
const {
	REVIEW_DEADLINE_MS,
	REVIEW_CHECKPOINT_BEFORE_DEADLINE_MS,
	isPositiveIntegerMs,
	resolveReviewLaunch,
	buildReviewDeadlineInstruction,
	buildReviewDeadlineRequirement,
	REVIEW_SUPERVISOR_SIGNAL_NOTICE,
	REVIEW_RECOVERY_NOTICE,
} = await import(
	join(repoRoot, "packages", "multi-phase-review", "dist", "index.js")
);

const NOW = 1_700_000_000_000;

test("the shipped package exposes the dispatch guard", () => {
	assert.equal(typeof resolveReviewLaunch, "function");
	assert.equal(typeof buildReviewDeadlineInstruction, "function");
	assert.equal(typeof isPositiveIntegerMs, "function");
	assert.equal(typeof buildReviewDeadlineRequirement, "function");
	assert.equal(typeof REVIEW_SUPERVISOR_SIGNAL_NOTICE, "string");
	assert.equal(typeof REVIEW_RECOVERY_NOTICE, "string");
});

test("a positive integer is a usable timeout", () => {
	assert.equal(isPositiveIntegerMs(900_000), true);
	assert.equal(isPositiveIntegerMs(1), true);
});

test("zero, a negative number and a fraction are not timeouts", () => {
	assert.equal(isPositiveIntegerMs(0), false);
	assert.equal(isPositiveIntegerMs(-1), false);
	assert.equal(isPositiveIntegerMs(1.5), false);
	assert.equal(isPositiveIntegerMs(Number.NaN), false);
	assert.equal(isPositiveIntegerMs(Number.POSITIVE_INFINITY), false);
	assert.equal(isPositiveIntegerMs("900000"), false);
	assert.equal(isPositiveIntegerMs(undefined), false);
});

test("a direct launch resolves a positive deadline", () => {
	const result = resolveReviewLaunch({
		kind: "direct",
		requestedTimeoutMs: 900_000,
		now: NOW,
	});
	assert.equal(result.ok, true);
	assert.equal(result.timeoutMs, 900_000);
	assert.equal(result.source, "requested");
	assert.equal(result.deadlineAt, NOW + 900_000);
	assert.equal(result.checkpointAt, NOW + 900_000 - REVIEW_CHECKPOINT_BEFORE_DEADLINE_MS);
	assert.equal(result.launchOptions.timeoutMs, 900_000);
	assert.equal(
		result.launchOptions.checkpointBeforeDeadlineMs,
		REVIEW_CHECKPOINT_BEFORE_DEADLINE_MS,
	);
});

test("a direct launch without a timeout falls back to the policy default", () => {
	const result = resolveReviewLaunch({ kind: "direct", now: NOW });
	assert.equal(result.ok, true);
	assert.equal(result.source, "default");
	assert.equal(result.timeoutMs, REVIEW_DEADLINE_MS);
	assert.equal(result.deadlineAt, NOW + REVIEW_DEADLINE_MS);
});

test("a non-positive requested timeout is refused", () => {
	for (const value of [0, -1]) {
		const result = resolveReviewLaunch({
			kind: "direct",
			requestedTimeoutMs: value,
			now: NOW,
		});
		assert.equal(result.ok, false);
		assert.equal(result.failure, "invalid-timeout");
		assert.match(result.message, /positive integer/);
	}
});

test("a requested timeout that is not an integer is refused", () => {
	for (const value of [1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
		const result = resolveReviewLaunch({
			kind: "direct",
			requestedTimeoutMs: value,
			now: NOW,
		});
		assert.equal(result.ok, false);
		assert.equal(result.failure, "invalid-timeout");
	}
});

test("a resume inherits the absolute deadline of the run it resumes", () => {
	const absoluteDeadlineAt = NOW + 60_000;
	const result = resolveReviewLaunch({
		kind: "resume",
		requestedTimeoutMs: 900_000,
		absoluteDeadlineAt,
		now: NOW,
	});
	assert.equal(result.ok, true);
	assert.equal(result.deadlineAt, absoluteDeadlineAt);
	assert.equal(result.timeoutMs, 60_000);
	assert.ok(result.checkpointAt <= absoluteDeadlineAt);
});

test("a resume names the inherited deadline, not a profile", () => {
	// The bound of a resume comes from the run that is resumed. No profile
	// decides it, so the source has to say that.
	const absoluteDeadlineAt = NOW + 60_000;
	const result = resolveReviewLaunch({
		kind: "resume",
		absoluteDeadlineAt,
		now: NOW,
	});
	assert.equal(result.ok, true);
	assert.equal(result.source, "inherited");
	assert.equal(result.timeoutMs, 60_000);
	assert.equal(result.deadlineAt, absoluteDeadlineAt);
	assert.equal(result.launchOptions.timeoutMs, 60_000);
});

test("a resume names one bound, whatever the caller asked for", () => {
	// The runner prefers the inherited deadline over the timeout of the
	// resume, so the reported bound and the launched option have to be the
	// same number.
	const absoluteDeadlineAt = NOW + 60_000;
	const result = resolveReviewLaunch({
		kind: "resume",
		requestedTimeoutMs: 900_000,
		absoluteDeadlineAt,
		now: NOW,
	});
	assert.equal(result.ok, true);
	assert.equal(result.source, "inherited");
	assert.equal(result.timeoutMs, 60_000);
	assert.equal(result.launchOptions.timeoutMs, 60_000);
});

test("a resume of an expired deadline is refused", () => {
	const result = resolveReviewLaunch({
		kind: "resume",
		absoluteDeadlineAt: NOW - 1,
		now: NOW,
	});
	assert.equal(result.ok, false);
	assert.equal(result.failure, "expired-deadline");
	assert.match(result.message, /absolute deadline expired/);
});

test("a composite child that can carry a deadline resolves one", () => {
	const result = resolveReviewLaunch({
		kind: "composite-child",
		channelCarriesDeadline: true,
		requestedTimeoutMs: 900_000,
		now: NOW,
	});
	assert.equal(result.ok, true);
	assert.equal(result.timeoutMs, 900_000);
	assert.equal(result.deadlineAt, NOW + 900_000);
	assert.equal(result.launchOptions.timeoutMs, 900_000);
});

test("a composite child without a channel deadline takes the profile deadline", () => {
	const result = resolveReviewLaunch({
		kind: "composite-child",
		profileTimeoutMs: 900_000,
		now: NOW,
	});
	assert.equal(result.ok, true);
	assert.equal(result.source, "profile");
	assert.equal(result.timeoutMs, 900_000);
	assert.equal(result.deadlineAt, NOW + 900_000);
	assert.equal(result.launchOptions.timeoutMs, undefined);
});

test("a composite child without any declared deadline reports the gap", () => {
	const result = resolveReviewLaunch({
		kind: "composite-child",
		now: NOW,
	});
	assert.equal(result.ok, false);
	assert.equal(result.failure, "configuration-gap");
	assert.match(result.message, /cannot carry a deadline/);
});

test("the configuration of the run stands in for a missing profile deadline", () => {
	const result = resolveReviewLaunch({
		kind: "composite-child",
		configTimeoutMs: 900_000,
		now: NOW,
	});
	assert.equal(result.ok, true);
	assert.equal(result.source, "config");
	assert.equal(result.timeoutMs, 900_000);
});

test("the effective profile of a composite child decides its deadline", () => {
	const result = resolveReviewLaunch({
		kind: "composite-child",
		profiles: [
			{
				name: "reviewer",
				path: "/project/.agents/reviewer.md",
				scope: "project",
				timeoutMs: 900_000,
			},
			{
				name: "other",
				path: "/home/user/.agents/other.md",
				scope: "user",
				timeoutMs: 60_000,
			},
		],
		agentName: "reviewer",
		now: NOW,
	});
	assert.equal(result.ok, true);
	assert.equal(result.source, "profile");
	assert.equal(result.timeoutMs, 900_000);
});

test("the effective profile decides the deadline across the scopes", () => {
	// The project scope shadows the user scope, so the number of the project
	// profile is the bound of the launch - not the number of the shadowed one.
	const result = resolveReviewLaunch({
		kind: "composite-child",
		profiles: [
			{
				name: "reviewer",
				path: "/home/user/.agents/reviewer.md",
				scope: "user",
				timeoutMs: 900_000,
			},
			{
				name: "reviewer",
				path: "/project/.agents/reviewer.md",
				scope: "project",
				timeoutMs: 60_000,
			},
		],
		agentName: "reviewer",
		now: NOW,
	});
	assert.equal(result.ok, true);
	assert.equal(result.source, "profile");
	assert.equal(result.timeoutMs, 60_000);
	assert.equal(result.deadlineAt, NOW + 60_000);
});

test("a shadowed profile never decides the deadline of a composite child", () => {
	// The effective profile declares no timeout, so the child has no profile
	// deadline. The shadowed profile of the user scope must not stand in for
	// it: the child falls back to the configuration of the run.
	const shadowed = {
		name: "reviewer",
		path: "/home/user/.agents/reviewer.md",
		scope: "user",
		timeoutMs: 900_000,
	};
	const effective = {
		name: "reviewer",
		path: "/project/.agents/reviewer.md",
		scope: "project",
	};

	const withConfiguration = resolveReviewLaunch({
		kind: "composite-child",
		profiles: [shadowed, effective],
		agentName: "reviewer",
		configTimeoutMs: 120_000,
		now: NOW,
	});
	assert.equal(withConfiguration.ok, true);
	assert.equal(withConfiguration.source, "config");
	assert.equal(withConfiguration.timeoutMs, 120_000);

	const withoutDeadline = resolveReviewLaunch({
		kind: "composite-child",
		profiles: [shadowed, effective],
		agentName: "reviewer",
		now: NOW,
	});
	assert.equal(withoutDeadline.ok, false);
	assert.equal(withoutDeadline.failure, "configuration-gap");
});

test("the checkpoint always lies before the deadline", () => {
	for (const timeoutMs of [1, 1000, 120_000, 900_000]) {
		const result = resolveReviewLaunch({
			kind: "direct",
			requestedTimeoutMs: timeoutMs,
			now: NOW,
		});
		assert.equal(result.ok, true);
		assert.ok(result.checkpointAt <= result.deadlineAt);
		assert.ok(result.checkpointAt >= NOW);
	}
});

test("the reviewer is told the deadline, the checkpoint and the recovery", () => {
	const result = resolveReviewLaunch({
		kind: "direct",
		requestedTimeoutMs: 900_000,
		now: NOW,
	});
	const instruction = buildReviewDeadlineInstruction(result);
	assert.match(instruction, /900 seconds/);
	assert.match(instruction, /checkpoint comes 120 seconds before the deadline/);
	assert.match(instruction, /does not extend the deadline/);
	assert.match(instruction, /the review stays open/);
});

test("the requirement names the deadline, the checkpoint and the recovery", () => {
	const requirement = buildReviewDeadlineRequirement();
	assert.match(requirement, /positive finite deadline/);
	assert.match(requirement, /900000 ms/);
	assert.match(requirement, /120000 ms before the deadline/);
	assert.match(requirement, /does not extend the deadline/);
	assert.match(requirement, /the review stays open/);
});

test("the requirement of a resolved launch names its own numbers", () => {
	const requirement = buildReviewDeadlineRequirement({
		timeoutMs: 60_000,
		checkpointBeforeDeadlineMs: 10_000,
	});
	assert.match(requirement, /60000 ms/);
	assert.match(requirement, /10000 ms before the deadline/);
});

test("the instruction of a launch uses the same two notices", () => {
	const result = resolveReviewLaunch({
		kind: "direct",
		requestedTimeoutMs: 900_000,
		now: NOW,
	});
	const instruction = buildReviewDeadlineInstruction(result);
	assert.ok(instruction.includes(REVIEW_SUPERVISOR_SIGNAL_NOTICE));
	assert.ok(instruction.includes(REVIEW_RECOVERY_NOTICE));
});

test("the requirement and the instruction share the vocabulary", () => {
	const requirement = buildReviewDeadlineRequirement();
	assert.ok(requirement.includes(REVIEW_SUPERVISOR_SIGNAL_NOTICE));
	assert.ok(requirement.includes(REVIEW_RECOVERY_NOTICE));
});
