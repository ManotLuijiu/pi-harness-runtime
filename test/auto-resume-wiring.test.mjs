/**
 * The wiring of the automatic resume.
 *
 * The resume is a message of the harness, and it carries a marker. The
 * marker is what the guard of a late resume recognizes, so the resume that
 * is queued and the guard that consumes it have to agree on it.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const indexSource = readFileSync(join(here, "..", "index.ts"), "utf8");

/** The source around a place, with a window before and after it. */
function around(needle, before = 0, after = 1200) {
	const at = indexSource.indexOf(needle);
	if (at === -1) return "";
	return indexSource.slice(Math.max(0, at - before), at + after);
}

test("the resume is queued as a marked message of the harness", () => {
	const region = around("async function queueAutoResume(", 0, 3200);
	assert.ok(region, "the executor of the resume is registered");
	assert.match(
		region,
		/pi\.sendMessage\(\s*buildAutoResumeMessage\(\{/,
		"the resume carries the marker",
	);
	assert.match(
		region,
		/scope: options\.scope \?\? "request",/,
		"the resume names what it continues",
	);
	assert.match(
		region,
		/reason,\s*scope: options\.scope \?\? "request",\s*nonce: nextResumeNonce\(\),/,
		"the resume names why it was queued and what it continues",
	);
});

test("the resume starts a turn of its own", () => {
	const region = around("async function queueAutoResume(", 0, 3200);
	assert.match(
		region,
		/\{ deliverAs, triggerTurn: true \}/,
		"a resume that does not start a turn would wait for the next prompt of the human",
	);
});

test("the resume names the request it belongs to", () => {
	const region = around("async function queueAutoResume(", 0, 3200);
	assert.match(
		region,
		/requestGeneration: requestScopeTracker\.generation,/,
		"the guard knows which request the resume belongs to",
	);
});

test("the guard of a late resume is a public boundary of Pi", () => {
	assert.match(
		indexSource,
		/pi\.on\("context", async \(event, ctx\) => \{/,
		"the guard runs before the provider is called",
	);
	const region = around('pi.on("context", async (event, ctx) => {', 0, 7000);
	assert.match(
		region,
		/findAutoResumeIndex\(messages\)/,
		"the guard looks for the marker",
	);
	assert.match(
		region,
		/decideResumeScope\(\{/,
		"the guard asks whether the request still has work",
	);
	assert.match(
		region,
		/consumeObsoleteContinuation\(\{/,
		"the guard consumes the obsolete continuation instead of replacing it with a prompt",
	);
});

test("the guard aborts the run only when it carried the continuation alone", () => {
	const region = around('pi.on("context", async (event, ctx) => {', 0, 7000);
	assert.match(
		region,
		/if \(consumption\.abort\) \{/,
		"the abort follows the decision of the consumption",
	);
	assert.match(region, /ctx\.abort\(\);/, "the run is stopped");
});

test("a resume of a cut turn is not guarded", () => {
	const region = around('pi.on("context", async (event, ctx) => {', 0, 7000);
	assert.match(
		region,
		/details\?\.scope !== "request"/,
		"a turn that was cut off is unfinished by definition",
	);
});

test("a resume of a replaced request is consumed", () => {
	const region = around('pi.on("context", async (event, ctx) => {', 0, 7000);
	assert.match(
		region,
		/details\.requestGeneration !== generation/,
		"the guard compares the request of the resume with the running one",
	);
	assert.match(
		region,
		/return consume\(report\);/,
		"a stale resume is consumed instead of continued",
	);
});

test("the resumes of the output limit keep the scope of the turn", () => {
	for (const needle of ['"output-limit-settled",']) {
		const region = around(needle, 0, 400);
		assert.ok(region, `the resume is registered: ${needle}`);
		assert.match(
			region,
			/scope: "turn"/,
			`the resume of a cut turn is not guarded: ${needle}`,
		);
	}
});

test("the tracker of the stop reason lives in the scope of the extension", () => {
	const declared = indexSource.indexOf(
		"const stopReasonTracker = createStopReasonTracker();",
	);
	assert.notEqual(declared, -1, "the tracker is declared once");
	assert.equal(
		indexSource.split("const stopReasonTracker = createStopReasonTracker();").length - 1,
		1,
		"the tracker is declared once",
	);
	assert.ok(
		declared > indexSource.indexOf("export default async function"),
		"the tracker belongs to the extension and not to a handler of its own",
	);
});

test("the assistant message writes the reason the run stopped with", () => {
	const region = around(
		"const effectiveMessage = quotaExhaustion ?? event.message;",
		0,
		1400,
	);
	assert.ok(region, "the message of the turn is read");
	assert.match(
		region,
		/stopReasonTracker\.noteAssistantStop\(/,
		"the reason of the stop is written",
	);
	assert.match(
		region,
		/effectiveMessage\.role === "assistant"/,
		"only the assistant writes the reason",
	);
});

test("the tracker is cleared at the boundaries of a run", () => {
	for (const needle of [
		'pi.on("before_agent_start", (_event, ctx) => {',
		'pi.on("agent_end", () => {',
	]) {
		const region = around(needle, 0, 900);
		assert.ok(region, `the boundary exists: ${needle}`);
		assert.match(
			region,
			/stopReasonTracker\.reset\(\);/,
			`the reason of the run before is forgotten: ${needle}`,
		);
	}
});

test("the start of the agent loop does not clear the reason of the run", () => {
	const region = around('pi.on("agent_start"', 0, 900);
	assert.ok(region, "the start of the agent loop exists");
	assert.equal(
		region.includes("stopReasonTracker.reset()"),
		false,
		"Pi emits the start of the agent loop for the continuation of a run as well, so a reset there would erase the signal of the run that is going on",
	);
});

test("the compaction reads the reason the run stopped with", () => {
	const region = around(
		"!shouldQueuePostCompactionResume(event, ctx.hasPendingMessages(), {",
		0,
		600,
	);
	assert.ok(region, "the guard of the resume is called");
	assert.match(
		region,
		/lastStopReason: stopReasonTracker\.lastStopReason,/,
		"the guard knows whether the run really stopped",
	);
	assert.equal(
		indexSource.split("shouldQueuePostCompactionResume(event").length - 1,
		1,
		"the guard of the resume has a single place",
	);
});

test("a compaction the guard refuses queues no resume", () => {
	const region = around(
		"!shouldQueuePostCompactionResume(event, ctx.hasPendingMessages(), {",
		0,
		1600,
	);
	assert.ok(region, "the guard of the resume is called");
	assert.match(
		region,
		/\)\s*\{\s*return;\s*\}/,
		"the handler returns before it queues a resume",
	);
	const guarded = region.slice(
		0,
		region.indexOf("queueAutoResume(") === -1
			? region.length
			: region.indexOf("queueAutoResume("),
	);
	assert.equal(
		guarded.includes("queueAutoResume("),
		false,
		"no resume is queued before the guard has spoken",
	);
});

test("the resume of the request keeps the scope of the request", () => {
	const region = around('"post-compact",', 0, 400);
	assert.ok(region, "the resume after a compaction is registered");
	assert.equal(
		region.includes('scope: "turn"'),
		false,
		"the resume after a compaction continues the request",
	);
});
