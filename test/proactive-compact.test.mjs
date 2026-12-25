/**
 * Tests for proactive compact threshold decisions.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

const {
	getProviderOverloadResumeDelayMs,
	isProviderOverloadAssistantMessage,
	isProviderOverloadText,
	isProviderRetryFailedReport,
	isOutputLimitAssistantMessage,
	shouldQueueOutputLimitResume,
	shouldQueueProviderOverloadResume,
	shouldQueuePostCompactionResume,
	shouldTriggerProactiveCompact,
	createStopReasonTracker,
} = await import("../proactive-compact.ts");

test("shouldTriggerProactiveCompact returns false when usage is unavailable", () => {
	assert.equal(shouldTriggerProactiveCompact(undefined), false);
	assert.equal(
		shouldTriggerProactiveCompact({
			tokens: null,
			contextWindow: 272000,
			percent: null,
		}),
		false,
	);
});

test("shouldTriggerProactiveCompact returns false below threshold", () => {
	assert.equal(
		shouldTriggerProactiveCompact({
			tokens: 200000,
			contextWindow: 272000,
			percent: 0.89,
		}),
		false,
	);
});

test("shouldTriggerProactiveCompact returns true when token headroom is low", () => {
	assert.equal(
		shouldTriggerProactiveCompact({
			tokens: 258000,
			contextWindow: 272000,
			percent: 0.88,
		}),
		true,
	);
});

test("shouldTriggerProactiveCompact returns true at threshold", () => {
	assert.equal(
		shouldTriggerProactiveCompact({
			tokens: 244800,
			contextWindow: 272000,
			percent: 0.9,
		}),
		true,
	);
});

test("isOutputLimitAssistantMessage detects length stop and provider text", () => {
	assert.equal(
		isOutputLimitAssistantMessage({ role: "assistant", stopReason: "length" }),
		true,
	);
	assert.equal(
		isOutputLimitAssistantMessage({
			role: "assistant",
			stopReason: "max_output_tokens",
		}),
		true,
	);
	assert.equal(
		isOutputLimitAssistantMessage({
			role: "assistant",
			stopReason: "max_tokens",
		}),
		true,
	);
	assert.equal(
		isOutputLimitAssistantMessage({
			role: "assistant",
			stopReason: "error",
			errorMessage:
				"Model stopped because it reached the maximum output token limit.",
		}),
		true,
	);
	assert.equal(
		isOutputLimitAssistantMessage({ role: "user", stopReason: "length" }),
		false,
	);
});

test("shouldQueueOutputLimitResume honors pending messages and attempt limit", () => {
	const message = { role: "assistant", stopReason: "length" };
	assert.equal(shouldQueueOutputLimitResume(message, 0, false), true);
	assert.equal(shouldQueueOutputLimitResume(message, 0, true), false);
	assert.equal(
		shouldQueueOutputLimitResume(message, 3, false, { maxAttempts: 3 }),
		false,
	);
});

test("isProviderOverloadAssistantMessage detects transient 529 overload text", () => {
	assert.equal(
		isProviderOverloadAssistantMessage({
			role: "assistant",
			stopReason: "error",
			errorMessage:
				"Retry failed after 3 attempts: 529 {\"type\":\"error\",\"error\":{\"type\":\"overloaded_error\",\"message\":\"The system is currently experiencing a peak-hour surge, and the server is temporarily busy. It usually recovers within 1-5 minutes. Please try again shortly (2064) (529)\"}}",
		}),
		true,
	);
	assert.equal(
		isProviderOverloadAssistantMessage({
			role: "assistant",
			content: [{ type: "text", text: "Error: 529 temporarily busy" }],
		}),
		true,
	);
	assert.equal(
		isProviderOverloadAssistantMessage({ role: "assistant", stopReason: "stop" }),
		false,
	);
	assert.equal(
		isProviderOverloadAssistantMessage({ role: "user", errorMessage: "529" }),
		false,
	);
});

test("shouldQueueProviderOverloadResume honors pending messages and attempt limit", () => {
	const message = {
		role: "assistant",
		errorMessage: "overloaded_error: server is temporarily busy (529)",
	};
	assert.equal(shouldQueueProviderOverloadResume(message, 0, false), true);
	assert.equal(shouldQueueProviderOverloadResume(message, 0, true), false);
	assert.equal(
		shouldQueueProviderOverloadResume(message, 3, false, { maxAttempts: 3 }),
		false,
	);
});

test("an overload that the classification found is an overload", () => {
	// The error of the turn is not always repeated in the answer, so the
	// classification may know an overload that the text does not mention.
	const message = { role: "assistant", content: "I am sorry." };
	assert.equal(shouldQueueProviderOverloadResume(message, 0, false), false);
	assert.equal(
		shouldQueueProviderOverloadResume(message, 0, false, { detected: true }),
		true,
	);
	assert.equal(
		shouldQueueProviderOverloadResume(message, 0, false, { detected: false }),
		false,
		"a classification that found no overload does not schedule one",
	);
});

test("the report of exhausted retries of the SDK is not a fresh failure", () => {
	assert.equal(
		isProviderRetryFailedReport("Retry failed after 3 attempts: overloaded_error"),
		true,
	);
	assert.equal(isProviderRetryFailedReport("overloaded_error"), false);

	const message = {
		role: "assistant",
		content: "Retry failed after 3 attempts: overloaded_error",
	};
	assert.equal(shouldQueueProviderOverloadResume(message, 0, false), false);
});

test("getProviderOverloadResumeDelayMs returns bounded jitter", () => {
	assert.equal(
		getProviderOverloadResumeDelayMs({
			minMs: 60_000,
			maxMs: 300_000,
			random: () => 0,
		}),
		60_000,
	);
	assert.equal(
		getProviderOverloadResumeDelayMs({
			minMs: 60_000,
			maxMs: 300_000,
			random: () => 1,
		}),
		300_000,
	);
	assert.equal(
		getProviderOverloadResumeDelayMs({
			minMs: 60_000,
			maxMs: 300_000,
			random: () => 0.5,
		}),
		180_000,
	);
});

test("shouldQueuePostCompactionResume respects reason, retry, and pending messages", () => {
	assert.equal(
		shouldQueuePostCompactionResume(
			{ willRetry: false, reason: "manual" },
			false,
		),
		false,
	);
	assert.equal(
		shouldQueuePostCompactionResume(
			{ willRetry: false, reason: "overflow" },
			false,
		),
		true,
	);
	assert.equal(
		shouldQueuePostCompactionResume(
			{ willRetry: false, reason: "threshold" },
			false,
		),
		true,
	);
	assert.equal(
		shouldQueuePostCompactionResume(
			{ willRetry: true, reason: "overflow" },
			false,
		),
		false,
	);
	assert.equal(
		shouldQueuePostCompactionResume(
			{ willRetry: true, reason: "manual" },
			false,
			{ lastStopReason: "stop" },
		),
		false,
	);
	assert.equal(
		shouldQueuePostCompactionResume(
			{ willRetry: false, reason: "threshold" },
			false,
			{ newPromptPending: true },
		),
		false,
	);
	assert.equal(
		shouldQueuePostCompactionResume(
			{ willRetry: false, reason: "overflow" },
			true,
		),
		false,
	);
});

test("the resume after a compaction follows the reason the assistant stopped with", () => {
	// A compaction in the middle of a run does not end the run: Pi goes on
	// by itself after the summary, so a resume for it is a duplicate.
	assert.equal(
		shouldQueuePostCompactionResume(
			{ willRetry: false, reason: "threshold" },
			false,
			{ lastStopReason: "toolUse" },
		),
		false,
	);
	// A run that really stopped needs the resume.
	assert.equal(
		shouldQueuePostCompactionResume(
			{ willRetry: false, reason: "threshold" },
			false,
			{ lastStopReason: "stop" },
		),
		true,
	);
	// A compaction that belongs to the prompt of the human queues no
	// resume: Pi compacts before it sends that prompt and sends it itself.
	assert.equal(
		shouldQueuePostCompactionResume(
			{ willRetry: false, reason: "threshold" },
			false,
			{ lastStopReason: "stop", newPromptPending: true },
		),
		false,
	);
	// An unknown stop is treated as a stop: the work of the request may
	// still be open.
	assert.equal(
		shouldQueuePostCompactionResume(
			{ willRetry: false, reason: "threshold" },
			false,
			{ lastStopReason: undefined },
		),
		true,
	);
	// A compaction the human asked for never queues a resume.
	assert.equal(
		shouldQueuePostCompactionResume(
			{ willRetry: false, reason: "manual" },
			false,
			{ lastStopReason: "stop" },
		),
		false,
	);
	// Pi retries the run itself: a resume would be a second run.
	assert.equal(
		shouldQueuePostCompactionResume(
			{ willRetry: true, reason: "overflow" },
			false,
			{ lastStopReason: "toolUse" },
		),
		false,
	);
	// A message of the human is waiting: it is the turn of the human.
	assert.equal(
		shouldQueuePostCompactionResume(
			{ willRetry: false, reason: "threshold" },
			true,
			{ lastStopReason: "stop" },
		),
		false,
	);
});

test("the tracker of the stop reason belongs to the run", () => {
	const tracker = createStopReasonTracker();
	assert.equal(tracker.lastStopReason, undefined);
	tracker.noteAssistantStop("toolUse");
	assert.equal(tracker.lastStopReason, "toolUse");
	tracker.reset();
	assert.equal(tracker.lastStopReason, undefined);
});

test("three compactions during one active run queue no resume", () => {
	const tracker = createStopReasonTracker();
	// The assistant asked for a tool, so the run goes on.
	tracker.noteAssistantStop("toolUse");
	let queued = 0;
	for (let index = 0; index < 3; index += 1) {
		if (
			shouldQueuePostCompactionResume(
				{ willRetry: false, reason: "threshold" },
				false,
				{ lastStopReason: tracker.lastStopReason },
			)
		) {
			queued += 1;
		}
	}
	assert.equal(queued, 0);
});

test("the stop reason of an old run does not suppress the recovery of a new run", () => {
	const tracker = createStopReasonTracker();
	tracker.noteAssistantStop("toolUse");
	// The new run of the human begins: the tracker forgets the old reason.
	tracker.reset();
	assert.equal(
		shouldQueuePostCompactionResume(
			{ willRetry: false, reason: "threshold" },
			false,
			{ lastStopReason: tracker.lastStopReason },
		),
		true,
	);
});

test("the text of a compaction failure says whether it is an overload", () => {
	assert.equal(isProviderOverloadText("HTTP 529 overloaded_error"), true);
	assert.equal(isProviderOverloadText("529 Too Many Requests"), true);
	assert.equal(
		isProviderOverloadText("overloaded_error: peak-hour surge"),
		true,
	);
	assert.equal(
		isProviderOverloadText("the server is temporarily busy"),
		true,
	);
	assert.equal(isProviderOverloadText("401 unauthorized"), false);
	assert.equal(isProviderOverloadText("context length exceeded"), false);
	assert.equal(isProviderOverloadText(""), false);
	assert.equal(isProviderOverloadText(undefined), false);
});
