/**
 * The message of an exhausted MiniMax Token Plan.
 *
 * The MiniMax Token Plan answers an exhausted plan with an HTTP 429 whose
 * error type is `rate_limit_error` and whose code is `2067`. Pi reads that
 * payload as a rate limit, so it retries the call three more times and waits
 * between the attempts. The plan is not a rate limit: it stays exhausted
 * until the window resets, and every retry spends a request of a plan that
 * has nothing left to give.
 *
 * The harness therefore replaces the finalized message of that turn with a
 * compact one. The replacement keeps everything Pi needs (the role, the
 * identity of the message, the usage, the content that was delivered) and
 * changes only the fields that decide the retry: the error text. The new
 * text names the code, so the harness still sees the same failure, and it
 * is not a rate limit any more, so Pi does not enter its retry loop.
 *
 * The rule is deliberately narrow: only the code `2067` of MiniMax is
 * replaced. An ordinary 429, an overload, a transport failure and the quota
 * of every other provider keep the behavior they had.
 */
import { classifyProviderFailure } from "./provider-failure.ts";
import type { ProviderFailure } from "./provider-failure.ts";

/**
 * The code the MiniMax Token Plan reports when the plan is exhausted.
 */
export const MINIMAX_TOKEN_PLAN_CODE = "2067";

/**
 * The compact text of an exhausted MiniMax Token Plan.
 *
 * The text keeps the code, so the classification of the harness stays the
 * same, and it says "quota exceeded", so the predicate of Pi does not read
 * a retryable rate limit into it.
 */
export const MINIMAX_TOKEN_PLAN_QUOTA_MESSAGE =
	"MiniMax Token Plan quota exceeded (2067)";

/**
 * The fields of the finalized assistant message that the replacement needs.
 *
 * The type is deliberately narrow: the replacement must not invent a field
 * that the message did not have, and it must not lose one.
 */
export interface QuotaExhaustionMessage {
	/** The role of the message. Only an assistant message can be replaced. */
	role?: string;
	/** The reason the turn stopped. */
	stopReason?: unknown;
	/** The text of the error of the turn. */
	errorMessage?: unknown;
	/** The identity of the message at the provider. */
	responseId?: string;
	/** The provider that answered. */
	provider?: string;
	/** The model that answered. */
	model?: string;
	/** The content of the message. */
	content?: unknown;
	/** The usage of the turn. */
	usage?: unknown;
}

/**
 * Whether the text is the failure of an exhausted MiniMax Token Plan.
 *
 * The classification of the harness decides the kind of the failure, and
 * the code decides the provider: `2067` belongs to MiniMax and to nothing
 * else. A text without the code is not the failure of this plan, even when
 * it says "quota" or "429".
 */
export function isMiniMaxTokenPlanExhaustion(text: string | undefined): boolean {
	if (!text) return false;
	const failure = classifyProviderFailure(text);
	if (!failure || failure.kind !== "usage-exhausted") return false;
	return failure.code === MINIMAX_TOKEN_PLAN_CODE;
}

/**
 * Build the replacement of a finalized assistant message.
 *
 * The replacement is the message itself with one field changed: the error
 * text. Everything else - the role, the identity, the usage, the content
 * that was delivered - is kept, so Pi still knows which message it is and
 * the history of the session still holds a valid message.
 *
 * `null` means that the message is not the failure of an exhausted MiniMax
 * Token Plan: the caller keeps the message as it is.
 */
export function buildQuotaExhaustionMessage<T extends QuotaExhaustionMessage>(
	message: T,
): (T & { errorMessage: string }) | null {
	if (!message || typeof message !== "object") return null;
	if (message.role !== "assistant") return null;
	const text = typeof message.errorMessage === "string" ? message.errorMessage : "";
	if (!isMiniMaxTokenPlanExhaustion(text)) return null;
	// The copy keeps every field of the message. Only the error text is
	// replaced: it is the field that decides the retry of Pi, and it is the
	// only field that has to change.
	return {
		...message,
		errorMessage: MINIMAX_TOKEN_PLAN_QUOTA_MESSAGE,
	} as T & { errorMessage: string };
}

/**
 * The failure of an exhausted MiniMax Token Plan in a compaction.
 *
 * The compaction of the context asks the provider for a summary, and the
 * exhausted plan answers that request with the same payload as a failed
 * turn. Pi retries the compaction itself, so only the final failure - the
 * one Pi does not retry any more - belongs to the harness: the earlier
 * ones are the handling of Pi.
 *
 * The key of the failure is a key of its own, so the failure of a
 * compaction never collides with the attempts of a turn.
 */
export interface CompactionQuotaFailure {
	/** The failure of the quota. */
	failure: ProviderFailure;
	/** The key of the failure, of its own. */
	failureKey: string;
	/** The provider whose plan is exhausted. */
	provider: string;
}

/**
 * The failure of the quota in a compaction, when there is one.
 *
 * `null` means that the compaction did not fail with the exhaustion of the
 * plan: the caller keeps its own handling.
 */
export function compactionQuotaFailure(options: {
	/** The text of the failure of the compaction. */
	errorMessage?: string;
	/** Does Pi retry the turn after the compaction? */
	willRetry?: boolean;
	/** The session the compaction belongs to. */
	sessionId?: string;
	/**
	 * The number of the compaction of the session.
	 *
	 * The key of the failure needs it: two compactions of one session can
	 * fail with the same exhaustion of the plan, and only the number tells
	 * them apart. A copy of one failure keeps its number, so it stays a
	 * duplicate, and a later compaction brings a new number, so its
	 * failure can start a new recovery cycle.
	 */
	occurrence?: number;
}): CompactionQuotaFailure | null {
	// Pi retries the compaction itself: the harness takes over only the
	// failure that Pi does not retry any more.
	if (options.willRetry) return null;
	const text =
		typeof options.errorMessage === "string" ? options.errorMessage : "";
	if (!isMiniMaxTokenPlanExhaustion(text)) return null;
	const failure = classifyProviderFailure(text);
	if (!failure) return null;
	const provider = (failure.provider ?? "minimax").toLowerCase();
	// The occurrence is a part of the identity of the failure: a number
	// that is not a number is no occurrence. The harness counts the
	// compactions of a session from one, so the first compaction of a
	// session carries the number one. A Pi that never reports the start
	// of a compaction leaves the number at zero, so every compaction of
	// that session then shares one identity.
	const occurrence =
		typeof options.occurrence === "number" &&
		Number.isFinite(options.occurrence) &&
		options.occurrence > 0
			? Math.floor(options.occurrence)
			: 0;
	return {
		failure,
		provider,
		failureKey: `compaction:${options.sessionId ?? ""}:${failure.code ?? "quota"}:${occurrence}`,
	};
}

/**
 * The error text that Pi sees for a message.
 *
 * A message that was replaced carries the compact text, and the retry
 * decision of Pi reads that text: the predicate of Pi is asked about the
 * message that is really there.
 */
export function quotaExhaustionErrorText(
	message: QuotaExhaustionMessage | undefined,
): string | undefined {
	if (!message) return undefined;
	return typeof message.errorMessage === "string" ? message.errorMessage : undefined;
}
