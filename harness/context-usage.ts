/**
 * The fill of the context window, in one unit.
 *
 * The installed pi computes `percent = (tokens / contextWindow) * 100`:
 * the number of the usage is a percentage and not a fraction. A caller
 * that compares it with 0.9 fires at one percent, and a caller that
 * compares it with 90 never fires.
 *
 * The ratio of the tokens is the source of truth, because it is the
 * measurement and not a derived number of a provider. A usage without
 * tokens stays unknown: an unknown fill is not a full window.
 */

/**
 * The part of the usage of the context that the harness reads.
 */
export interface ContextUsageLike {
	/** The tokens of the context. */
	tokens?: number | null;
	/** The size of the context window. */
	contextWindow?: number | null;
	/** The percentage of the window, as the pi reports it. */
	percent?: number | null;
}

/**
 * The fill of the context window in percent, or undefined when it is
 * unknown.
 */
export function contextFillPercent(
	usage: ContextUsageLike | undefined | null,
): number | undefined {
	if (!usage) return undefined;
	const tokens = usage.tokens;
	const window = usage.contextWindow;
	if (
		typeof tokens === "number" &&
		Number.isFinite(tokens) &&
		typeof window === "number" &&
		Number.isFinite(window) &&
		window > 0
	) {
		return (tokens / window) * 100;
	}
	const percent = usage.percent;
	if (typeof percent === "number" && Number.isFinite(percent)) return percent;
	return undefined;
}

/**
 * Is the context window at least this full?
 *
 * An unknown fill answers false: the window is not known to be full,
 * and a compaction that nobody measured is a compaction without a
 * reason.
 */
export function contextAtLeast(
	usage: ContextUsageLike | undefined | null,
	percent: number,
): boolean {
	const fill = contextFillPercent(usage);
	if (fill === undefined) return false;
	return fill >= percent;
}

/**
 * The tier of the fill of the window.
 *
 * The tiers are percentage points, like the fill: 75 percent is an amber
 * row, 85 percent is a red row and 90 percent is the point where the
 * proactive compaction takes over.
 */
export const CONTEXT_TIER_WARNING = 75;
export const CONTEXT_TIER_ERROR = 85;
export const CONTEXT_TIER_COMPACT = 90;

/**
 * The tier that a fill belongs to.
 */
export type ContextTier = "none" | "warning" | "error";

export function contextTierOf(pct: number | undefined): ContextTier {
	if (pct === undefined) return "none";
	if (pct >= CONTEXT_TIER_ERROR) return "error";
	if (pct >= CONTEXT_TIER_WARNING) return "warning";
	return "none";
}

/**
 * The notice that the owner reads when the window fills up.
 *
 * The fill is a percentage and not a fraction, so the number of the
 * notice is the number of the percentage. A notice that multiplies it
 * again shows a hundred times too much: a fill of 75.03 percent would be
 * read as 7503 percent, and the owner would compact a window that is at
 * three quarters of its size.
 */
export function contextFillNotice(pct: number, tier: "warning" | "error"): string {
	const shown = `${Math.round(pct)}%`;
	return tier === "error"
		? `Context at ${shown} — approaching limit`
		: `Context at ${shown} — consider condensing`;
}
