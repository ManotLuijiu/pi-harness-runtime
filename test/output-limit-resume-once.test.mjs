/**
 * The resume of the output limit happens once.
 *
 * The output limit cuts a turn off, and the harness continues it. The
 * continuation can be noticed in three places: the message that ended the
 * turn, the compaction that follows it, and the end of the run. Each of
 * them can queue a resume, so the property that keeps the work going
 * without running it twice is a property of the flags that carry the
 * decision from one place to the next.
 *
 * The flags are the state of the harness, and the tests below read them
 * from the source of the extension, because the extension cannot be
 * imported. The decisions themselves are the exported functions of the
 * repository, and they are exercised as they are.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import {
	OUTPUT_LIMIT_AUTO_RESUME_LIMIT,
	OUTPUT_LIMIT_RESUME_PROMPT,
	decideSettledRecovery,
	humanInputAnnouncesRun,
	shouldQueueOutputLimitResume,
	shouldQueuePostCompactionResume,
} from "../proactive-compact.ts";
import { consumeObsoleteContinuation } from "../harness/obsolete-continuation.ts";
import {
	buildAutoResumeMessage,
	findAutoResumeIndex,
	HARNESS_AUTO_RESUME_TYPE,
} from "../harness/auto-resume-marker.ts";

const here = dirname(fileURLToPath(import.meta.url));
const indexSource = readFileSync(join(here, "..", "index.ts"), "utf8");

/** The source around a place, with a window before and after it. */
function around(needle, before = 0, after = 1200) {
	const at = indexSource.indexOf(needle);
	if (at === -1) return "";
	return indexSource.slice(Math.max(0, at - before), at + after);
}

/**
 * The body of a handler, from its marker to the brace that closes it.
 *
 * A window of characters breaks as soon as the file grows, so the body is
 * read by its braces.
 */
function handlerBodyOf(marker) {
	const start = indexSource.indexOf(marker);
	if (start === -1) return "";
	const open = indexSource.indexOf("{", start);
	let depth = 0;
	for (let i = open; i < indexSource.length; i++) {
		const char = indexSource[i];
		if (char === "{") depth++;
		else if (char === "}") {
			depth--;
			if (depth === 0) return indexSource.slice(start, i + 1);
		}
	}
	return "";
}

/** How often a piece of source appears. */
function occurrences(needle) {
	return indexSource.split(needle).length - 1;
}

/**
 * How often a statement appears.
 *
 * The declaration of a flag reads like the statement that writes it, so
 * the declaration is not counted here.
 */
function statements(needle) {
	return (
		indexSource.match(
			new RegExp(`(?<!let )${needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "g"),
		) ?? []
	).length;
}

/** The assistant message of a turn that hit the output limit. */
function outputLimitMessage() {
	return { role: "assistant", stopReason: "length" };
}

test("the resume of the output limit is bounded by the attempts", () => {
	assert.equal(
		shouldQueueOutputLimitResume(outputLimitMessage(), 0, false),
		true,
		"the first interruption continues the turn",
	);
	assert.equal(
		shouldQueueOutputLimitResume(
			outputLimitMessage(),
			OUTPUT_LIMIT_AUTO_RESUME_LIMIT - 1,
			false,
		),
		true,
		"the last attempt of the cycle continues the turn",
	);
	assert.equal(
		shouldQueueOutputLimitResume(
			outputLimitMessage(),
			OUTPUT_LIMIT_AUTO_RESUME_LIMIT,
			false,
		),
		false,
		"the cycle of the recovery ends with its limit",
	);
	assert.equal(
		shouldQueueOutputLimitResume(outputLimitMessage(), 0, true),
		false,
		"a run that carries messages of its own is not interrupted",
	);
});

test("a compaction in the middle of a run queues no resume", () => {
	assert.equal(
		shouldQueuePostCompactionResume(
			{ reason: "threshold", willRetry: false },
			false,
			{ lastStopReason: "toolUse" },
		),
		false,
		"Pi goes on by itself after a compaction between two tool calls",
	);
	assert.equal(
		shouldQueuePostCompactionResume(
			{ reason: "threshold", willRetry: false },
			false,
			{ lastStopReason: "stop" },
		),
		true,
		"a run that really stopped needs the resume",
	);
});

test("the compaction of the output limit queues no resume of its own", () => {
	const region = around(
		"const outputLimitCompaction = pendingOutputLimitResumeAfterCompact;",
		0,
		900,
	);
	assert.ok(region, "the compaction reads the flag of the output limit");
	assert.match(
		region,
		/if \(outputLimitCompaction\) \{\s*return;/,
		"the compaction of the output limit queues no resume: Pi owns the retry of the turn it cut off",
	);
	assert.equal(
		occurrences('queueAutoResume(\n\t\t\t"post-compact-output-limit",'),
		0,
		"the recovery of the output limit has no place at the compaction",
	);
	assert.equal(
		occurrences('queueAutoResume(\n\t\t\t"post-compact",'),
		1,
		"the ordinary resume of a compaction has one place",
	);
});

test("the takeover of the output limit happens once at the settled boundary", () => {
	const region = around("const decision = decideSettledRecovery({", 1400, 1800);
	assert.ok(region, "the settled boundary decides about the takeover");
	assert.match(
		region,
		/pi\.on\("agent_settled", async \(event, ctx\) => \{/,
		"the decision is made where the run is over",
	);
	assert.match(
		region,
		/owed: pendingOutputLimitResumeAfterSettled,/,
		"the takeover waits for the flag of the owed recovery",
	);
	const cleared = region.indexOf(
		"pendingOutputLimitResumeAfterSettled = false;",
	);
	const queued = region.indexOf('queueAutoResume(\n\t\t\t"output-limit-settled",');
	assert.notEqual(cleared, -1, "the flag is cleared");
	assert.notEqual(queued, -1, "the takeover is queued");
	assert.ok(
		cleared < queued,
		"the flag is cleared before the takeover is queued, so the takeover happens once",
	);
});

test("the settled takeover names every reason that stops it", () => {
	assert.equal(
		decideSettledRecovery({ owed: false, aborted: false }).dispatch,
		false,
		"a run that needs no recovery gets none",
	);
	assert.equal(
		decideSettledRecovery({ owed: true, aborted: true }).dispatch,
		false,
		"the stop of the human is never overridden",
	);
	assert.equal(
		decideSettledRecovery({
			owed: true,
			aborted: false,
			newPromptPending: true,
		}).dispatch,
		false,
		"the prompt of the human replaces the interrupted run",
	);
	assert.equal(
		decideSettledRecovery({
			owed: true,
			aborted: false,
			headroom: "insufficient",
		}).dispatch,
		false,
		"a context without room stops the recovery",
	);
	assert.equal(
		decideSettledRecovery({
			owed: true,
			aborted: false,
			headroom: "unknown",
		}).dispatch,
		true,
		"the absence of a measurement does not stop the recovery",
	);
	assert.equal(
		decideSettledRecovery({
			owed: true,
			aborted: false,
			headroom: "enough",
		}).dispatch,
		true,
		"the recovery of an owed run goes out",
	);
});

test("a compaction before the prompt of the human queues no resume", () => {
	assert.equal(
		shouldQueuePostCompactionResume(
			{ reason: "threshold", willRetry: false },
			false,
			{ lastStopReason: "stop", newPromptPending: true },
		),
		false,
		"Pi sends the prompt of the human itself after the compaction",
	);
	const input = handlerBodyOf('pi.on("input", (event, ctx) => {');
	assert.match(
		input,
		/humanPromptPending = true;/,
		"the input of the human announces the prompt that is on its way",
	);
	const start = handlerBodyOf('pi.on("before_agent_start", (_event, ctx) => {');
	assert.match(
		start,
		/humanPromptPending = false;/,
		"the prompt reached the run, so a compaction from now on belongs to the run",
	);
});

test("the flag of the compaction has one writer and one consumer", () => {
	assert.equal(
		statements("pendingOutputLimitResumeAfterCompact = true;"),
		1,
		"the flag is written in one place",
	);
	// The count is a floor: a clear that is missing is a defect, a clear
	// that is added is not.
	assert.ok(
		statements("pendingOutputLimitResumeAfterCompact = false;") >= 2,
		"the flag is cleared at the compaction and at the end of the run, so a compaction of the next run is not the recovery of this one",
	);
	const writer = around("pendingOutputLimitResumeAfterCompact = true;", 600, 200);
	assert.match(
		writer,
		/shouldQueueOutputLimitResume\(/,
		"the flag is written where the output limit was noticed",
	);
	const consumer = around(
		"const outputLimitCompaction = pendingOutputLimitResumeAfterCompact;",
		0,
		200,
	);
	assert.match(
		consumer,
		/pendingOutputLimitResumeAfterCompact = false;/,
		"the flag is cleared before it is used, so a second compaction does not repeat the resume",
	);
});

test("the state of the run is remembered before the boundary that decides", () => {
	const region = around('pi.on("agent_end", () => {', 0, 700);
	assert.ok(region, "the end of the run exists");
	assert.match(
		region,
		/lastRunAborted = activeRunAbortSignal\?\.aborted === true;/,
		"the state of the run is read while the signal of the run is still there",
	);
	assert.equal(
		region.includes("output-limit-settled"),
		false,
		"the end of the run queues no resume: the settled boundary decides once",
	);
});

test("a resume that reached the run clears the flag of the settled resume", () => {
	const region = around(
		"if (isOutputLimitResumePromptMessage(effectiveMessage)) {",
		0,
		300,
	);
	assert.ok(region, "the message of the resume is recognized");
	assert.match(
		region,
		/pendingOutputLimitResumeAfterSettled = false;/,
		"a resume that the run answered leaves no settled resume behind",
	);
});

test("the flag of the settled resume has one writer and one consumer", () => {
	assert.equal(
		statements("pendingOutputLimitResumeAfterSettled = true;"),
		1,
		"the flag is written in one place",
	);
	assert.equal(
		statements("pendingOutputLimitResumeAfterSettled = false;"),
		5,
		"the flag is cleared where the resume ran, where the turn completed, where pi took the recovery over, where pi exhausted its retry and where the run ended",
	);
});

test("the follow-up of the output limit waits for the settled boundary", () => {
	const writer = around("pendingOutputLimitResumeAfterSettled = true;", 200, 1200);
	assert.ok(writer, "the debt of the recovery is written");
	assert.match(
		writer,
		/shouldQueueOutputLimitResume\(/,
		"the debt is written where the output limit was noticed",
	);
	assert.equal(
		writer.includes('queueAutoResume(\n\t\t\t"output-limit",'),
		false,
		"the follow-up is not enqueued there: an early follow-up is delivered in the middle of the retry of pi",
	);
	assert.equal(
		occurrences('queueAutoResume(\n\t\t\t"output-limit",'),
		0,
		"the follow-up of the output limit has one place: the settled boundary",
	);
});

test("the settled takeover measures the room before it continues anything", () => {
	const region = around("const measurement = measureSettledHeadroom(ctx);", 200, 1800);
	assert.ok(region, "the room is measured at the settled boundary");
	assert.match(
		region,
		/headroom,\n\t\t\theadroomTokens: measurement\.headroomTokens,/,
		"the measurement of the room is part of the decision",
	);
	assert.match(
		region,
		/if \(headroom === "insufficient" \|\| retryExhausted\) \{\n\t\t\t\tpublishContextWait\(/,
		"a recovery that has no room is published as a wait",
	);
});

test("the wait of a recovery names the row of the footer", () => {
	assert.match(
		indexSource,
		/const CONTEXT_WAIT_STATUS_KEY = "harness-context-wait";/,
		"the wait has a row of its own",
	);
	assert.match(
		indexSource,
		/setContextWaitStatus = ctx\.ui\.setStatus\.bind\(/,
		"the row is bound when the session starts",
	);
	assert.match(
		indexSource,
		/publishContextWait\(\s*measurement, \{ retryExhausted \},?\s*\)/,
		"the wait is published with the measurement and the exhausted retry",
	);
});

test("the terminal truncation failure of pi invalidates the pending recovery", () => {
	const region = around("if (isTerminalTruncationFailure(errorMessage)) {", 0, 700);
	assert.ok(region, "the failure of the retry of pi is recognized");
	assert.match(
		region,
		/piRetryExhausted = true;/,
		"the exhausted retry is remembered",
	);
	assert.match(
		region,
		/pendingOutputLimitResumeAfterSettled = false;/,
		"the pending recovery is invalidated before any dispatch",
	);
});

test("a stale resume never reaches the provider twice", () => {
	const resume = buildAutoResumeMessage({
		content: OUTPUT_LIMIT_RESUME_PROMPT,
		reason: "output-limit",
		scope: "request",
		nonce: "nonce-output-limit-once",
	});
	assert.equal(resume.customType, HARNESS_AUTO_RESUME_TYPE);
	const messages = [
		{ role: "user", content: "the request of the human" },
		resume,
	];
	const index = findAutoResumeIndex(messages);
	assert.notEqual(index, -1, "the pending resume is found");
	const consumption = consumeObsoleteContinuation({
		messages,
		index,
		isHarnessText: () => true,
	});
	assert.equal(
		consumption.messages.some((message) => message === resume),
		false,
		"the obsolete continuation is removed from the run",
	);
	assert.equal(
		consumption.abort,
		true,
		"a run that carried the continuation alone costs no provider call",
	);
});

test("the resume of the output limit is a marked message of the harness", () => {
	const region = around(
		'queueAutoResume(\n\t\t\t"output-limit-settled",',
		0,
		400,
	);
	assert.ok(region, "the resume of the output limit is registered");
	assert.match(
		region,
		/scope: "turn"/,
		"the turn that the output limit cut off is unfinished, so the guard of a completed request does not apply to it",
	);
	assert.match(
		region,
		/"followUp"/,
		"the takeover of the harness starts a turn of its own: the turn that pi cut off is over",
	);
});

test("a message that is queued into the run starts no run of its own", () => {
	assert.equal(
		humanInputAnnouncesRun(undefined),
		true,
		"a prompt that is sent right away announces a run",
	);
	assert.equal(
		humanInputAnnouncesRun("followUp"),
		false,
		"pi drains a queued follow-up inside the run that goes",
	);
	assert.equal(
		humanInputAnnouncesRun("steer"),
		false,
		"a steered message is injected into the run that goes and starts no run",
	);
	const input = handlerBodyOf('pi.on("input", (event, ctx) => {');
	assert.match(
		input,
		/humanInputAnnouncesRun\(event\.streamingBehavior\)/,
		"the handler asks the decision",
	);
	for (const queued of ["steer", "followUp"]) {
		assert.equal(
			decideSettledRecovery({
				owed: true,
				aborted: false,
				newPromptPending: humanInputAnnouncesRun(queued),
				headroom: "sufficient",
			}).dispatch,
			true,
			`a ${queued} message leaves the recovery of the run alone`,
		);
	}
	const settled = around("const decision = decideSettledRecovery({", 0, 1600);
	assert.match(
		settled,
		/humanPromptPending = false;/,
		"the settled run leaves no flag behind",
	);
});

test("every provider call since the compaction measures the room again", () => {
	const usage = around("lastProviderInputTokens = inputTokens;", 0, 400);
	assert.match(usage, /postCompactionProviderInputTokens = inputTokens;/);
	assert.doesNotMatch(
		indexSource,
		/compactionSinceLastUsage/,
		"the measurement is not frozen at the first call",
	);
	assert.match(
		indexSource,
		/postCompactionProviderInputTokens = undefined;/,
		"a compaction clears the measurement of the context before it",
	);
});
