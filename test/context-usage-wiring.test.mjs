/**
 * The wiring of the notice of the fill of the context.
 *
 * The notice that the owner reads is rendered by the harness, and the
 * unit of the fill is a percentage and not a fraction. A wiring that
 * multiplies the percentage a second time shows a fill of 75.03% as
 * 7503%, and the owner compacts a window that is at three quarters of
 * its size.
 *
 * The thresholds of the tiers are percentage points and they are
 * correct; only the number that the notice shows was wrong.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const here = new URL(".", import.meta.url).pathname;
const indexSource = readFileSync(join(here, "..", "index.ts"), "utf8");

/** The body of the function that notifies the owner. */
function notifyBody() {
	const start = indexSource.indexOf("function maybeNotifyContextUsage(");
	assert.ok(start >= 0, "the function that notifies the owner exists");
	const region = indexSource.slice(start, start + 1600);
	return region;
}

test("the notice is rendered by the module that owns the fill", () => {
	const body = notifyBody();
	assert.match(body, /contextFillNotice\(pct, "warning"\)/);
	assert.match(body, /contextFillNotice\(pct, "error"\)/);
});

test("the tier of the fill comes from the module too", () => {
	const body = notifyBody();
	assert.match(body, /contextTierOf\(pct\)/);
});

test("the notice of the harness multiplies the percentage never again", () => {
	// The whole file is searched: a second multiplication anywhere would
	// reach the owner as a wrong number.
	const multiplication = indexSource.match(/pct\s*\*\s*100/g);
	assert.equal(
		multiplication,
		null,
		"the percentage of the context is never multiplied again",
	);
});

test("the thresholds of the tiers are the percentage points of the module", () => {
	const body = notifyBody();
	assert.match(body, /CONTEXT_TIER_COMPACT/);
	// The tiers of the module are the thresholds, and they are not restated
	// in the harness, so the tier and the notice cannot drift apart.
	assert.doesNotMatch(indexSource, /const TIER_WARNING\s*=/);
	assert.doesNotMatch(indexSource, /const TIER_ERROR\s*=/);
	assert.doesNotMatch(indexSource, /const TIER_COMPACT\s*=/);
});

test("the fill of the context is read as a percentage", () => {
	const body = notifyBody();
	assert.match(body, /contextFillPercent\(usage\)/);
	assert.match(body, /pct >= CONTEXT_TIER_COMPACT/);
});
