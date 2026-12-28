/**
 * The bound of the automatic resume.
 *
 * An automatic resume is a recovery of a proven failure, and it is a
 * separate action: it is never the answer to a reminder of the capture.
 * The bound is what the code of the tree already enforces, and this
 * suite locks it instead of inventing a new mechanism:
 *
 * - the resume continues the request that runs and nothing else: a
 *   request that is complete or that waits for the review phase of its
 *   workflow suppresses the resume,
 * - an unknown state is not a completion: the uncertainty is preserved,
 * - one recovery per run: a repetition that survives its recovery is not
 *   recovered a second time,
 * - the dispatch is acknowledged: the caller knows whether the resume
 *   went out, and the resume stays away while the user is typing or
 *   while the session is busy,
 * - the repair of the capture creates no resume of its own.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { decideResumeScope } from "../harness/resume-scope.ts";
import { GenerationLoopGuard } from "../harness/repetition-guard.ts";

const indexSource = readFileSync(new URL("../index.ts", import.meta.url), "utf8");
const resumeControlSource = readFileSync(
	new URL("../harness/resume-control.ts", import.meta.url),
	"utf8",
);

/** The source around a place, with a window before and after it. */
function around(needle, before = 0, after = 3200) {
	const at = indexSource.indexOf(needle);
	if (at === -1) return "";
	return indexSource.slice(Math.max(0, at - before), at + after);
}

test("the resume is suppressed when the work of the request is complete", () => {
	const decision = decideResumeScope({
		work: "complete",
		reason: "the output of the request was cut",
	});
	assert.equal(decision.action, "suppress");
	assert.equal(decision.terminal, true);
	assert.match(decision.reason, /complete/i);
	assert.ok(decision.report, "the owner is told that the resume stayed away");
});

test("the resume is suppressed while the request waits for its review phase", () => {
	const decision = decideResumeScope({
		work: "pending",
		reason: "the context was compacted",
	});
	assert.equal(decision.action, "suppress");
	assert.equal(decision.terminal, false);
	assert.match(decision.reason, /review phase/i);
});

test("the resume goes on while the work of the request is unfinished", () => {
	const decision = decideResumeScope({
		work: "unfinished",
		reason: "the output of the request was cut",
	});
	assert.equal(decision.action, "continue");
	assert.equal(decision.terminal, false);
});

test("an unknown state is not a completion", () => {
	const decision = decideResumeScope({
		work: "unknown",
		reason: "the output of the request was cut",
	});
	assert.equal(decision.action, "continue");
	assert.match(decision.reason, /unknown/i);
});

test("the guard of the late resume consumes the resume of a replaced request", () => {
	const region = around('pi.on("context", async (event, ctx) => {', 0, 7000);
	assert.match(
		region,
		/details\.requestGeneration !== generation/,
		"the resume of another request is consumed",
	);
	assert.match(region, /return consume\(report\);/, "it is consumed, not continued");
});

test("one recovery per run", () => {
	const guard = new GenerationLoopGuard();
	guard.mark({
		sessionId: "session-1",
		requestGeneration: 1,
		finding: {
			kind: "repetition",
			repeats: 200,
			motif: "the same line",
		},
	});
	assert.equal(guard.claimRecovery(), true);
	assert.equal(guard.claimRecovery(), false);
});

test("the dispatch of the resume is acknowledged", () => {
	const region = around("async function queueAutoResume(", 0, 3400);
	assert.match(
		region,
		/return \{ dispatched: true \};/,
		"the caller learns that the resume went out",
	);
	assert.match(
		region,
		/return \{\s*dispatched: false,\s*reason: decision\.reason,\s*kind: "suppressed",\s*\};/,
		"a suppressed resume is acknowledged as well",
	);
	assert.match(
		region,
		/await nc\("ResumeScheduled", \{/,
		"the resume is recorded with its trigger",
	);
});

test("the resume stays away while the user is typing or the session is busy", () => {
	const region = around("overloadMaxAttempts: PROVIDER_OVERLOAD_AUTO_RESUME_LIMIT", 0, 2000);
	assert.match(
		region,
		/hasPendingMessages\(\)/,
		"a resume that injects itself while the user types competes with the user",
	);
	assert.match(region, /isIdle\?\.\(\) === false/, "a busy session keeps its request");
});

test("the capture repair creates no resume of its own", () => {
	assert.doesNotMatch(
		resumeControlSource,
		/queueAutoResume\(|sendMessage\(|buildAutoResumeMessage\(/,
		"the rule of the control queues no resume",
	);
	const intake = around('pi.on("message_start"', 0, 8000);
	assert.doesNotMatch(
		intake,
		/queueAutoResume\(/,
		"the intake never queues a resume",
	);
});
