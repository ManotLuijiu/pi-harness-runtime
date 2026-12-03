/**
 * The exhaustion of an allowance that a capture observed.
 *
 * A capture of the console of a provider is an observation of its quota: it
 * names the used percentage of the five-hour window and of the weekly
 * window, and it names the moments of their resets. When such a capture
 * shows an empty window, the account of the provider is blocked until that
 * window resets - and the harness knows it without waiting for a rejected
 * request.
 *
 * The failure-bound selectors (`harness/provider-quota-reset.ts` and
 * `harness/weekly-quota-exhaustion.ts`) answer a different question: they
 * read the capture that a failure made necessary. They stay untouched here.
 * This module reads a capture that succeeded on its own, and it is
 * deliberately stricter: it accepts a window only when the capture observed
 * it, and it accepts the capture only when the capture is fresh.
 *
 * The rules are the rules of the failure-bound path, so both windows use the
 * same exhaustion semantics: a window is empty when nothing of its
 * allowance is left, and a window that is nearly empty is not empty.
 */

import type { ProviderMirrorRecord } from "../mirror.ts";
import {
	MAX_RESET_EVIDENCE_AGE_MS,
	normalizeProviderIdentity,
	type RecoveryResetEvidence,
} from "./provider-recovery.ts";
import { quotaWindowState } from "./quota-threshold.ts";

/** The name of a quota window of the provider. */
export type QuotaWindowName = "h5" | "weekly";

/**
 * The sources of a mirror row that observed the quota of a provider.
 *
 * A capture of the console ("scrape") observed the quota. A signal of the
 * TUI ("tui-signal") reports a limit the provider hit; it names no window
 * and it is not an observation of the quota. A manual row ("manual") is
 * what a human wrote down, and the harness did not verify it.
 */
export const CAPTURE_SOURCES: readonly string[] = ["scrape"];

/**
 * Did the row come from a capture of the quota?
 */
export function isCaptureSource(source: string | undefined): boolean {
	return typeof source === "string" && CAPTURE_SOURCES.includes(source);
}

/**
 * The windows of a row, with the reset each of them names.
 */
function windowsOf(
	mirror: ProviderMirrorRecord,
): { window: QuotaWindowName; used: number | undefined; resetAt: number | undefined }[] {
	return [
		{
			window: "h5",
			used: mirror.h5_used_pct,
			resetAt: mirror.h5_resets_at_epoch,
		},
		{
			window: "weekly",
			used: mirror.weekly_used_pct,
			resetAt: mirror.weekly_resets_at_epoch,
		},
	];
}

/**
 * The moment the row was observed, when the row is fresh enough.
 *
 * A row that is hours old describes a quota that may already have been paid
 * for, and a row that claims a moment in the future is not an observation.
 */
function freshObservation(
	mirror: ProviderMirrorRecord,
	now: number,
): number | undefined {
	const observedAt = Date.parse(mirror.synced_at);
	if (!Number.isFinite(observedAt)) return undefined;
	if (observedAt > now) return undefined;
	if (now - observedAt > MAX_RESET_EVIDENCE_AGE_MS) return undefined;
	return observedAt;
}

/**
 * The empty windows of a row.
 */
function exhaustedWindows(
	mirror: ProviderMirrorRecord,
): { window: QuotaWindowName; resetAt: number | undefined }[] {
	return windowsOf(mirror)
		.filter(({ used }) => quotaWindowState(used) === "exhausted")
		.map(({ window, resetAt }) => ({ window, resetAt }));
}

/**
 * The reset the work has to wait for.
 *
 * When both windows are empty, the deadline is the later of the two resets:
 * the account is usable again only when both of them have reset. An empty
 * window without a usable reset cannot say when the account becomes usable,
 * and another window cannot say it either, so the bounded recovery keeps its
 * budget.
 */
function latestReset(
	exhausted: { window: QuotaWindowName; resetAt: number | undefined }[],
	now: number,
): { window: QuotaWindowName; resetAt: number } | undefined {
	let latest: { window: QuotaWindowName; resetAt: number } | undefined;
	for (const { window, resetAt } of exhausted) {
		if (!Number.isFinite(resetAt) || (resetAt as number) <= now) return undefined;
		const reset = resetAt as number;
		if (!latest || reset > latest.resetAt) latest = { window, resetAt: reset };
	}
	return latest;
}

/**
 * The reset that a capture of the quota observed.
 *
 * The evidence is the same shape as the evidence of a failed request, so the
 * countdown that waits for it is the same countdown: the work waits for the
 * reset of the empty allowance instead of spending the budget of the short
 * retries on a provider whose account is blocked.
 *
 * The row decides, and the row has to prove four things:
 *
 * - it belongs to this provider,
 * - it came from a capture and not from a signal or from a human,
 * - it is fresh enough to describe the quota of this moment,
 * - and it names an empty window with a reset that is still ahead.
 */
export function capturedQuotaReset(
	provider: string,
	mirror: ProviderMirrorRecord | null | undefined,
	now: number,
): RecoveryResetEvidence | undefined {
	if (
		!mirror ||
		normalizeProviderIdentity(mirror.provider) !==
			normalizeProviderIdentity(provider)
	) {
		return undefined;
	}
	if (!isCaptureSource(mirror.source)) return undefined;
	const observedAt = freshObservation(mirror, now);
	if (observedAt === undefined) return undefined;
	const exhausted = exhaustedWindows(mirror);
	if (exhausted.length === 0) return undefined;
	const latest = latestReset(exhausted, now);
	if (!latest) return undefined;
	return {
		provider: normalizeProviderIdentity(provider),
		window: latest.window,
		resetAt: latest.resetAt,
		observedAt,
		source: mirror.source,
	};
}
