import type { ContextUsage } from "@earendil-works/pi-coding-agent";

import { contextAtLeast } from "./harness/context-usage.ts";

/**
 * The fill of the context window that triggers the compaction.
 *
 * The usage of the pi reports a percentage and not a fraction, so the
 * threshold is ninety and not 0.9.
 */
export const PROACTIVE_COMPACT_THRESHOLD = 90;
export const PROACTIVE_COMPACT_HEADROOM_TOKENS = 15_000;
export const PROACTIVE_COMPACT_COOLDOWN_MS = 10 * 60 * 1000;
export const MAX_PROACTIVE_COMPACT_FAILURES = 3;
export const OUTPUT_LIMIT_AUTO_RESUME_LIMIT = 3;
export const OUTPUT_LIMIT_RESUME_PROMPT =
	"Output token limit hit. Resume directly — no apology, no recap. Pick up mid-thought if the cut happened there. Break remaining work into smaller pieces.";
export const PROVIDER_OVERLOAD_AUTO_RESUME_LIMIT = 100;
export const PROVIDER_OVERLOAD_AUTO_RESUME_MIN_MS = 60_000;
export const PROVIDER_OVERLOAD_AUTO_RESUME_MAX_MS = 5 * 60_000;
export const PROVIDER_OVERLOAD_RESUME_PROMPT = "resume";

export function shouldTriggerProactiveCompact(
	usage: ContextUsage | undefined,
	options?: { threshold?: number; headroomTokens?: number },
): boolean {
	if (!usage) {
		return false;
	}

	const headroomTokens =
		options?.headroomTokens ?? PROACTIVE_COMPACT_HEADROOM_TOKENS;
	if (
		usage.tokens !== null &&
		usage.contextWindow - usage.tokens <= headroomTokens
	) {
		return true;
	}

	const threshold = options?.threshold ?? PROACTIVE_COMPACT_THRESHOLD;
	return contextAtLeast(usage, threshold);
}

export type AssistantStopLike = {
	role?: string;
	stopReason?: unknown;
	errorMessage?: unknown;
	content?: unknown;
};

function readAssistantStopText(message: AssistantStopLike): string {
	const parts: string[] = [];
	if (typeof message.errorMessage === "string") {
		parts.push(message.errorMessage);
	}
	if (typeof message.stopReason === "string") {
		parts.push(message.stopReason);
	}
	if (typeof message.content === "string") {
		parts.push(message.content);
	} else if (Array.isArray(message.content)) {
		for (const part of message.content) {
			if (typeof part === "string") {
				parts.push(part);
			} else if (part && typeof part === "object") {
				const obj = part as { text?: unknown; content?: unknown };
				if (typeof obj.text === "string") {
					parts.push(obj.text);
				} else if (typeof obj.content === "string") {
					parts.push(obj.content);
				}
			}
		}
	}
	return parts.join("\n");
}

export function isOutputLimitAssistantMessage(
	message: AssistantStopLike,
): boolean {
	if (message.role !== "assistant") {
		return false;
	}

	if (
		message.stopReason === "length" ||
		message.stopReason === "max_output_tokens" ||
		message.stopReason === "max_tokens"
	) {
		return true;
	}

	return (
		typeof message.errorMessage === "string" &&
		/reached the maximum output token limit|maximum output token limit|output token limit/i.test(
			message.errorMessage,
		)
	);
}

export function shouldQueueOutputLimitResume(
	message: AssistantStopLike,
	resumeAttempts: number,
	hasPendingMessages: boolean,
	options?: { maxAttempts?: number },
): boolean {
	const maxAttempts = options?.maxAttempts ?? OUTPUT_LIMIT_AUTO_RESUME_LIMIT;
	return (
		isOutputLimitAssistantMessage(message) &&
		resumeAttempts < maxAttempts &&
		!hasPendingMessages
	);
}

/**
 * Check if this is a FRESH 529 overload error (not a "Retry failed" report)
 * Fresh errors should trigger retries; "Retry failed" messages should NOT.
 */
export function isFreshProviderOverloadError(
	message: AssistantStopLike,
): boolean {
	if (message.role !== "assistant") {
		return false;
	}
	const text = readAssistantStopText(message);
	// Fresh overload: contains overload indicator + 529 code
	const isFreshOverload =
		text.includes("overloaded_error") ||
		text.includes("peak-hour surge") ||
		text.includes("temporarily busy") ||
		text.includes("server is temporarily busy") ||
		text.includes("try again shortly") || /timed.s*out/i.test(text); // timeout errors are retryable
	// But NOT if it's a "Retry failed" report (that means our retry already failed)
	const isRetryFailedReport = isProviderRetryFailedReport(text);
	// request_id extracted for future logging use
	// const requestIdMatch = text.match(/request_id[^"]*"([^"]+)"/i) || text.match(/request_id[^"]*([a-f0-9]+)/i);
	if (isFreshOverload) {
		// Debug only - log to file, not TUI
	} else if (text.includes("529") || text.includes("overload")) {
		// Debug only - log to file, not TUI
	}
	return isFreshOverload && !isRetryFailedReport;
}

/**
 * Whether the text is the report of an exhausted retry of the provider SDK.
 *
 * The SDK already made its own attempts. The harness does not start
 * another attempt on top of them, and it does not report a fresh failure
 * for them either.
 */
export function isProviderRetryFailedReport(text: string): boolean {
	return /Retry failed after \d+ attempts:/i.test(text);
}

/**
 * Whether the text is the report of an overload of the provider.
 *
 * The compaction is a request of its own, and it fails with the same
 * overload as a turn. The text of such a failure names the number of the
 * status (529) or one of the words that name an overload.
 *
 * The predicate reads the text only: the report of a failed compaction has
 * no role and no stop reason, so the predicates of the assistant messages
 * cannot read it.
 */
export function isProviderOverloadText(text: string | undefined | null): boolean {
	if (typeof text !== "string" || text.trim().length === 0) {
		return false;
	}
	if (/\b529\b/.test(text)) return true;
	return /overloaded_error|peak-hour surge|temporarily busy|server is temporarily busy|try again shortly/i.test(
		text,
	);
}

/**
 * Legacy check - returns true for BOTH fresh overloads AND "Retry failed" reports
 * @deprecated Use isFreshProviderOverloadError for retry logic
 */
export function isProviderOverloadAssistantMessage(
	message: AssistantStopLike,
): boolean {
	if (message.role !== "assistant") {
		return false;
	}

	return /overloaded_error|peak-hour surge|temporarily busy|server is temporarily busy|try again shortly|\b529\b|\b2064\b|timed.s*out/i.test(
		readAssistantStopText(message),
	);
}

export function shouldQueueProviderOverloadResume(
	message: AssistantStopLike,
	resumeAttempts: number,
	hasPendingMessages: boolean,
	options?: { maxAttempts?: number; detected?: boolean },
): boolean {
	const maxAttempts =
		options?.maxAttempts ?? PROVIDER_OVERLOAD_AUTO_RESUME_LIMIT;
	// The classification of the failure may know an overload that the text
	// of the answer does not mention: the error of the turn is not always
	// repeated in the answer.
	const isFresh = options?.detected ?? isFreshProviderOverloadError(message);
	const underLimit = resumeAttempts < maxAttempts;
	const noPending = !hasPendingMessages;
	const shouldQueue = isFresh && underLimit && noPending;

	// Debug only - removed console.error that was showing in TUI

	return shouldQueue;
}

export function getProviderOverloadResumeDelayMs(options?: {
	minMs?: number;
	maxMs?: number;
	random?: () => number;
}): number {
	const minMs = options?.minMs ?? PROVIDER_OVERLOAD_AUTO_RESUME_MIN_MS;
	const maxMs = options?.maxMs ?? PROVIDER_OVERLOAD_AUTO_RESUME_MAX_MS;
	const random = options?.random ?? Math.random;
	const clampedRandom = Math.max(0, Math.min(1, random()));
	return Math.round(minMs + clampedRandom * (maxMs - minMs));
}

/**
 * Does the input of the human announce a run of its own?
 *
 * A steered message is injected into the run that goes: it starts no run,
 * so nothing would clear the flag of a prompt that is on its way, and the
 * recovery of that run would be lost.
 *
 * A prompt that is sent right away is sent by Pi itself: Pi compacts
 * before it sends that prompt, so a compaction that arrives now belongs
 * to that prompt and a resume would start a second run for the same
 * prompt.
 *
 * A queued follow-up is a prompt of the human of its own: Pi sends it
 * later, when the run that goes has ended, and it starts a run of its
 * own. It announces a run as well, and it announces one that is not the
 * run that goes.
 */
export function humanInputAnnouncesRun(
	streamingBehavior: "steer" | "followUp" | undefined,
): boolean {
	return streamingBehavior !== "steer";
}

export function shouldQueuePostCompactionResume(
	event: {
		willRetry?: boolean;
		reason?: "manual" | "threshold" | "overflow" | string;
	},
	hasPendingMessages: boolean,
	options?: {
		lastStopReason?: string;
		newPromptPending?: boolean;
	},
): boolean {
	if (event.reason === "manual") {
		return false;
	}

	// A compaction that belongs to the prompt of the human is Pi's own work:
	// Pi compacts before it sends that prompt and it sends the prompt itself,
	// so a resume would start a second run for the same prompt.
	if (options?.newPromptPending === true) {
		return false;
	}

	// A compaction between two tool calls does not end the run: Pi continues on
	// its own after the summary, so a queued resume is a duplicate. Only a run
	// that really stopped (or an unknown stop) needs the resume.
	if (options?.lastStopReason === "toolUse") {
		return false;
	}

	return event.willRetry !== true && !hasPendingMessages;
}

/**
 * What the measured headroom says about another attempt.
 *
 * "enough" and "insufficient" are measurements, and "unknown" is the absence
 * of a measurement. The difference matters: a measurement that says the
 * context has no room stops the recovery, and the absence of a measurement
 * does not.
 */
export type RecoveryHeadroom = "enough" | "insufficient" | "unknown";

export interface SettledRecoveryInput {
	/** The recovery of the interrupted run is still owed. */
	owed: boolean;
	/** The human aborted the run: the decision of the human is never overridden. */
	aborted: boolean;
	/** A prompt of the human is on its way: it replaces the interrupted run. */
	newPromptPending?: boolean;
	/** What the headroom says about another attempt. */
	headroom?: RecoveryHeadroom;
	/** The tokens of the room that is left, for the report. */
	headroomTokens?: number;
	/** Where the numbers of the headroom came from. */
	headroomSource?: string;
	/**
	 * Pi reported the terminal truncation failure: its own retry of the
	 * truncated turn is over, so the recovery of that run is over with it.
	 */
	retryExhausted?: boolean;
}

export interface SettledRecoveryDecision {
	/** Whether the harness dispatches the resume. */
	dispatch: boolean;
	/** Why the decision came out the way it did. */
	reason: string;
}

/**
 * Whether the harness takes over the recovery of an interrupted run.
 *
 * The decision is made once, at the boundary of the settled run: the run is
 * over, the retry of Pi is over, and nothing else will continue the work.
 * Every reason that forbids the resume is named, so the report says why the
 * work stops.
 */
export function decideSettledRecovery(
	input: SettledRecoveryInput,
): SettledRecoveryDecision {
	if (!input.owed) {
		return { dispatch: false, reason: "the run needs no recovery" };
	}
	if (input.aborted) {
		return { dispatch: false, reason: "the human aborted the run" };
	}
	if (input.newPromptPending === true) {
		return {
			dispatch: false,
			reason: "the prompt of the human replaces the interrupted run",
		};
	}
	if (input.headroom === "insufficient") {
		const detail =
			input.headroomTokens !== undefined
				? ` (${input.headroomTokens} tokens of headroom left)`
				: "";
		return {
			dispatch: false,
			reason: `the context has no room for another attempt${detail}`,
		};
	}
	if (input.retryExhausted === true) {
		return {
			dispatch: false,
			reason: "pi exhausted its own retry of the truncated turn",
		};
	}
	return { dispatch: true, reason: "the run settled without a recovery" };
}

/**
 * Whether the text is the report of the terminal truncation failure of Pi.
 *
 * Pi retries a truncated turn once. When that retry is over, Pi reports the
 * exhaustion of its attempt with one of these two texts, and the recovery of
 * that run is over with it: the pending recovery is invalidated before any
 * dispatch, because the harness must not start a second recovery of a turn
 * that Pi already recovered and could not finish.
 *
 * A compaction that failed for another reason (the summary of the
 * compaction did not arrive, for example) is not this text: the turn is not
 * recovered by Pi in that case, so the debt of the harness stays and the
 * measured room decides what happens.
 */
export function isTerminalTruncationFailure(text: string | undefined | null): boolean {
	if (typeof text !== "string" || text.trim().length === 0) {
		return false;
	}
	return /recovery failed after one compact-and-retry attempt/i.test(text);
}

/**
 * The tracker of the reason the last assistant message stopped with.
 *
 * A compaction between two tool calls does not end the run: Pi continues on
 * its own after the summary, so a resume that is queued for that compaction
 * is a duplicate of the work Pi does anyway. The reason of the last
 * assistant message tells the two apart: "toolUse" means the run asked for
 * a tool and goes on.
 *
 * The tracker belongs to a run. A run that ends and a run that begins
 * forget the reason of the run before, so a reason of an old run can never
 * suppress the recovery of a later one.
 */
export interface StopReasonTracker {
	/** The reason the last assistant message of the run stopped with. */
	readonly lastStopReason: string | undefined;
	/** Remember the reason an assistant message stopped with. */
	noteAssistantStop(reason: string | undefined): void;
	/** Forget the reason: the run ended, or a new run begins. */
	reset(): void;
}

/**
 * The tracker of the reason the last assistant message stopped with.
 *
 * The tracker is the memory of the run. It is written when an assistant
 * message ends and cleared at the boundaries of a run, so the reason it
 * holds always describes the run that is going.
 */
export function createStopReasonTracker(): StopReasonTracker {
	let lastStopReason: string | undefined;
	return {
		get lastStopReason(): string | undefined {
			return lastStopReason;
		},
		noteAssistantStop(reason: string | undefined): void {
			lastStopReason = reason;
		},
		reset(): void {
			lastStopReason = undefined;
		},
	};
}
