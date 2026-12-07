/**
 * The fill of the context window, in one unit.
 *
 * The installed pi reports a percentage and not a fraction, so the
 * thresholds of the harness are percentage points.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import {
	CONTEXT_TIER_COMPACT,
	CONTEXT_TIER_ERROR,
	CONTEXT_TIER_WARNING,
	contextAtLeast,
	contextFillNotice,
	contextFillPercent,
	contextTierOf,
} from "../harness/context-usage.ts";
import {
	PROACTIVE_COMPACT_THRESHOLD,
	shouldTriggerProactiveCompact,
} from "../proactive-compact.ts";

test("the ratio of the tokens is the measurement of the fill", () => {
	assert.equal(
		contextFillPercent({ tokens: 25_000, contextWindow: 100_000 }),
		25,
	);
	assert.equal(
		contextFillPercent({ tokens: 244_800, contextWindow: 272_000 }),
		90,
	);
});

test("the percentage of the usage is the fallback of the fill", () => {
	assert.equal(contextFillPercent({ percent: 75 }), 75);
});

test("an unknown fill stays unknown", () => {
	assert.equal(contextFillPercent(undefined), undefined);
	assert.equal(contextFillPercent(null), undefined);
	assert.equal(contextFillPercent({ tokens: null, contextWindow: 100 }), undefined);
	assert.equal(contextFillPercent({ tokens: 10, contextWindow: 0 }), undefined);
	assert.equal(contextFillPercent({ tokens: Number.NaN, contextWindow: 100 }), undefined);
	assert.equal(contextFillPercent({ percent: Number.NaN }), undefined);
});

test("a window is only full when it is measured", () => {
	assert.equal(contextAtLeast({ tokens: 10_000, contextWindow: 100_000 }, 75), false);
	assert.equal(contextAtLeast({ tokens: 75_000, contextWindow: 100_000 }, 75), true);
	assert.equal(contextAtLeast(undefined, 75), false);
	assert.equal(contextAtLeast({ tokens: null, contextWindow: 100 }, 75), false);
});

test("the proactive compaction waits for ninety percent", () => {
	assert.equal(PROACTIVE_COMPACT_THRESHOLD, 90);
	// Ten percent of the window is not a reason to compact.
	assert.equal(
		shouldTriggerProactiveCompact({
			tokens: 10_000,
			contextWindow: 100_000,
			percent: 10,
		}),
		false,
	);
	// Seventy-five percent is not a reason either.
	assert.equal(
		shouldTriggerProactiveCompact({
			tokens: 75_000,
			contextWindow: 100_000,
			percent: 75,
		}),
		false,
	);
	// Ninety percent is.
	assert.equal(
		shouldTriggerProactiveCompact({
			tokens: 90_000,
			contextWindow: 100_000,
			percent: 90,
		}),
		true,
	);
});

// --- The notice the owner reads ---------------------------------------------

test("the tiers are percentage points and they do not move", () => {
	assert.equal(CONTEXT_TIER_WARNING, 75);
	assert.equal(CONTEXT_TIER_ERROR, 85);
	assert.equal(CONTEXT_TIER_COMPACT, 90);
});

test("the tier of a fill is the tier of its percentage", () => {
	assert.equal(contextTierOf(undefined), "none");
	assert.equal(contextTierOf(74.9), "none");
	assert.equal(contextTierOf(75), "warning");
	assert.equal(contextTierOf(84.9), "warning");
	assert.equal(contextTierOf(85), "error");
	assert.equal(contextTierOf(89.9), "error");
});

test("the rendered notice reads the percentage once", () => {
	// The fill of 75.03% is a fill of 75.03%, and the owner has to read
	// 75% - a notice that multiplied the percentage again read 7503%.
	assert.equal(
		contextFillNotice(75.03, "warning"),
		"Context at 75% — consider condensing",
	);
	assert.equal(
		contextFillNotice(88.4, "error"),
		"Context at 88% — approaching limit",
	);
});

test("a whole percent is rendered as a whole percent", () => {
	assert.equal(contextFillNotice(75, "warning"), "Context at 75% — consider condensing");
	assert.equal(contextFillNotice(85, "error"), "Context at 85% — approaching limit");
});

test("the rendered notice never shows a hundred times too much", () => {
	for (const pct of [75, 75.03, 80, 85, 88.4, 89.9]) {
		const shown = Number(
			/Context at (\d+)%/.exec(contextFillNotice(pct, "warning"))[1],
		);
		assert.equal(shown, Math.round(pct), `a fill of ${pct}% is read as it is`);
		assert.ok(
			shown <= 100,
			`a fill of ${pct}% never reads as more than the whole window`,
		);
	}
});
