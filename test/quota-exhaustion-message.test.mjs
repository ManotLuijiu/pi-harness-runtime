/**
 * The message of an exhausted MiniMax Token Plan.
 *
 * The MiniMax Token Plan answers an exhausted plan with a payload that Pi
 * reads as a rate limit, so Pi retries the failed turn and waits between
 * the attempts. The plan is not a rate limit: it stays exhausted until the
 * window resets, and every attempt spends a request of a plan that has
 * nothing left to give.
 *
 * The harness therefore replaces the finalized message of that turn with a
 * compact one that names the code of the failure. The replacement keeps the
 * role, the identity, the usage and the content of the message, and changes
 * only the error text: that text is what Pi reads, and it decides whether
 * Pi retries.
 *
 * This suite proves the replacement, the fields it keeps, the predicate of
 * Pi, the classification of the harness and the verdict about the retry.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
	MINIMAX_TOKEN_PLAN_CODE,
	MINIMAX_TOKEN_PLAN_QUOTA_MESSAGE,
	buildQuotaExhaustionMessage,
	isMiniMaxTokenPlanExhaustion,
} from "../harness/quota-exhaustion-message.ts";
import { classifyProviderFailure } from "../harness/provider-failure.ts";
import {
	DEFAULT_PI_RETRY_SETTINGS,
	piRetryOutcome,
} from "../harness/pi-retry-policy.ts";

const indexSource = readFileSync(new URL("../index.ts", import.meta.url), "utf8");

/** The payload of the incident: the plan of the account is exhausted. */
const PAYLOAD_2067 = `{"type":"error","error":{"type":"rate_limit_error","code":2067,"message":"The Token Plan usage limit has been reached. Please upgrade your plan or buy credits to continue using the model. (2067)"}}`;

/** A failed turn of the provider, as Pi delivers it. */
function assistantMessage(overrides = {}) {
	return {
		role: "assistant",
		content: [{ type: "text", text: "the answer of the turn" }],
		api: "minimax-chat",
		provider: "minimax",
		model: "minimax-text-01",
		responseId: "resp-2067",
		usage: {
			input: 1200,
			output: 340,
			cacheRead: 0,
			cacheWrite: 0,
			cost: { total: 0.02 },
		},
		stopReason: "error",
		errorMessage: PAYLOAD_2067,
		timestamp: 1735000000000,
		...overrides,
	};
}

test("the payload of the exhausted plan is the failure of the plan", () => {
	assert.equal(MINIMAX_TOKEN_PLAN_CODE, "2067");
	assert.equal(
		MINIMAX_TOKEN_PLAN_QUOTA_MESSAGE,
		"MiniMax Token Plan quota exceeded (2067)",
	);
	assert.equal(isMiniMaxTokenPlanExhaustion(PAYLOAD_2067), true);
});

test("an ordinary rate limit is not the failure of this plan", () => {
	assert.equal(
		isMiniMaxTokenPlanExhaustion("429 Too Many Requests"),
		false,
		"an ordinary 429 keeps the behavior it had",
	);
	assert.equal(
		isMiniMaxTokenPlanExhaustion(
			"503 Service Unavailable: the provider is overloaded",
		),
		false,
		"an overload is not the failure of this plan",
	);
	assert.equal(
		isMiniMaxTokenPlanExhaustion("fetch failed: ECONNRESET"),
		false,
		"a transport failure is not the failure of this plan",
	);
	assert.equal(
		isMiniMaxTokenPlanExhaustion(
			"Invalid API key: the credential of the provider is wrong",
		),
		false,
		"a credential failure is not the failure of this plan",
	);
});

test("the exhausted message keeps every field but the error text", () => {
	const original = assistantMessage();
	const replacement = buildQuotaExhaustionMessage(original);

	assert.ok(replacement, "the message of the exhausted plan is replaced");
	assert.equal(
		replacement.errorMessage,
		MINIMAX_TOKEN_PLAN_QUOTA_MESSAGE,
		"the error text is the compact one",
	);
	assert.equal(replacement.role, "assistant", "the role is kept");
	assert.equal(replacement.responseId, "resp-2067", "the identity is kept");
	assert.equal(replacement.provider, "minimax", "the provider is kept");
	assert.equal(replacement.model, "minimax-text-01", "the model is kept");
	assert.equal(replacement.api, "minimax-chat", "the api is kept");
	assert.equal(replacement.stopReason, "error", "the stop reason is kept");
	assert.equal(replacement.timestamp, 1735000000000, "the timestamp is kept");
	assert.deepEqual(
		replacement.usage,
		original.usage,
		"the usage is kept",
	);
	assert.deepEqual(
		replacement.content,
		original.content,
		"the content that was delivered is kept",
	);
	assert.equal(
		original.errorMessage,
		PAYLOAD_2067,
		"the original message is not changed",
	);
});

test("a message that is not the failure of the plan is not replaced", () => {
	assert.equal(
		buildQuotaExhaustionMessage(
			assistantMessage({ errorMessage: "429 Too Many Requests" }),
		),
		null,
		"an ordinary 429 is not replaced",
	);
	assert.equal(
		buildQuotaExhaustionMessage(
			assistantMessage({ errorMessage: undefined }),
		),
		null,
		"a turn that did not fail is not replaced",
	);
	assert.equal(
		buildQuotaExhaustionMessage({
			role: "user",
			content: [{ type: "text", text: "a message of the user" }],
		}),
		null,
		"only an assistant message can be replaced",
	);
});

test("the harness still sees the same failure after the replacement", () => {
	const before = classifyProviderFailure(PAYLOAD_2067);
	const after = classifyProviderFailure(MINIMAX_TOKEN_PLAN_QUOTA_MESSAGE);

	assert.equal(before.kind, "usage-exhausted", "the plan is exhausted");
	assert.equal(after.kind, "usage-exhausted", "the plan is still exhausted");
	assert.equal(after.code, "2067", "the code is kept");
	assert.equal(after.provider, "MiniMax", "the provider is kept");
	assert.equal(after.retryable, true, "the failure is still recoverable");
	assert.equal(
		after.recovery,
		before.recovery,
		"the recovery of the failure is the same",
	);
});

test("Pi does not retry the replacement, and it does retry the payload", () => {
	const original = assistantMessage();
	const replacement = buildQuotaExhaustionMessage(original);

	assert.equal(
		piRetryOutcome(DEFAULT_PI_RETRY_SETTINGS, 1, PAYLOAD_2067),
		"cancelled",
		"the payload of the plan reads as a rate limit, so Pi retries it",
	);
	assert.equal(
		piRetryOutcome(
			DEFAULT_PI_RETRY_SETTINGS,
			1,
			replacement?.errorMessage ?? undefined,
		),
		"not-retried",
		"the compact message is not retryable, so the run is not a cancelled delay",
	);
	assert.equal(
		piRetryOutcome(
			DEFAULT_PI_RETRY_SETTINGS,
			1,
			"429 Too Many Requests",
		),
		"cancelled",
		"an ordinary 429 keeps the retry of Pi",
	);
	assert.equal(
		piRetryOutcome(
			DEFAULT_PI_RETRY_SETTINGS,
			1,
			"fetch failed: ECONNRESET",
		),
		"cancelled",
		"a transport failure keeps the retry of Pi",
	);
});

test("the handler of the turn replaces the message and returns it", () => {
	assert.match(
		indexSource,
		/const quotaExhaustion = buildQuotaExhaustionMessage\(event\.message\)/,
		"the replacement of the turn is built from the message of the event",
	);
	assert.match(
		indexSource,
		/const effectiveMessage = quotaExhaustion \?\? event\.message/,
		"the message that is really there is the replacement",
	);
	assert.match(
		indexSource,
		/const replacement = quotaExhaustion \? \{ message: quotaExhaustion \} : undefined/,
		"the replacement travels back to Pi",
	);
	assert.match(
		indexSource,
		/const m = effectiveMessage as \{/,
		"the message that the policy reads is the one that is really there",
	);
	assert.match(
		indexSource,
		/piRetryOutcome\(\s*readPiRetrySettings\(\{ cwd: ctx\.cwd \}\),\s*providerFailureAttemptsInRun,[\s\S]{0,240}?m\.errorMessage/,
		"the verdict about the retry reads the error text of that message",
	);
});
