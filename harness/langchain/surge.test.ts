/**
 * Surge auto-resume tests — S2/S4 acceptance (wiki/peak-hour-surge-auto-resume.md)
 *
 * All deterministic via injected sleep/rand — no real timers, no API keys.
 *
 * Run:
 *   bun test harness/langchain/surge.test.ts
 */

/**
 * The isolation of this test file: the paths of the test point at
 * temporary directories, so a direct run of the file cannot write into
 * the state of the live session. This import has to be the first one of
 * the file, so the paths are set before the modules of the test read
 * them.
 */
import "./test-isolation.js";

import { describe, it } from "node:test";
import assert from "node:assert";

import {
	classifySurge,
	computeSurgeDelayMs,
	invokeWithSurgeRetry,
	SurgeScheduler,
	type SurgePolicy,
} from "./surge.js";
import type { LoopDeps } from "./graph.js";

// ─── Fixtures ────────────────────────────────────────────────────────────────

/** The exact incident message from the amos-saas E2E failure (2026-08-31). */
const INCIDENT =
	'529 {"type":"error","error":{"type":"overloaded_error","message":"The system is currently experiencing a peak-hour surge, and the server is temporarily busy. It usually recovers within 1–5 minutes. Please try again shortly (2064)"},"request_id":"06e405e2e5965672576925264941a057"}';

const SIGNAL_3MIN = {
	retryAfterMs: 180_000,
	explicit: true,
	sourceText: INCIDENT,
};

const FAST_POLICY: Partial<SurgePolicy> = {
	baseDelayMs: 100,
	multiplier: 2,
	minDelayMs: 10,
	maxDelayMs: 1_000,
	jitterRatio: 0,
	maxAttempts: 3,
};

// ─── T1 Classification ───────────────────────────────────────────────────────

describe("T1 — classifySurge", () => {
	it("classifies the incident message (midpoint of 1–5 min = 3 min)", () => {
		const sig = classifySurge(new Error(INCIDENT));
		assert.ok(sig, "should classify");
		assert.equal(sig?.retryAfterMs, 180_000);
		assert.equal(sig?.explicit, true);
	});

	it("classifies plain 529 status", () => {
		const sig = classifySurge(new Error("HTTP 529"));
		assert.ok(sig);
		assert.equal(sig?.explicit, false); // no stated delay → 2 min default
		assert.equal(sig?.retryAfterMs, 120_000);
	});

	it("parses 'retry after 30 seconds'", () => {
		const sig = classifySurge(
			new Error("overloaded — please retry after 30 seconds"),
		);
		assert.ok(sig);
		assert.equal(sig?.retryAfterMs, 30_000);
	});

	it("parses retry-after milliseconds", () => {
		const sig = classifySurge(new Error("529; retry-after: 45000ms"));
		assert.ok(sig);
		assert.equal(sig?.retryAfterMs, 45_000);
	});

	it("rejects non-surge errors", () => {
		assert.equal(classifySurge(new Error("429 too many requests")), null);
		assert.equal(classifySurge(new Error("ECONNREFUSED")), null);
		assert.equal(classifySurge("file not found"), null);
	});

	it("classifies 'Request timed out.'", () => {
		const sig = classifySurge(new Error("Request timed out."));
		assert.ok(sig, "should classify timeout");
		assert.equal(sig?.explicit, false); // no stated delay → 2 min default
		assert.equal(sig?.retryAfterMs, 120_000);
	});

	it("classifies 'timed out' without 'request' prefix", () => {
		const sig = classifySurge(new Error("timed out"));
		assert.ok(sig, "should classify");
		assert.equal(sig?.retryAfterMs, 120_000);
	});

	it("parses 'timed out after Xms'", () => {
		const sig = classifySurge(new Error("timed out after 30000ms"));
		assert.ok(sig);
		assert.equal(sig?.retryAfterMs, 30_000);
		assert.equal(sig?.explicit, true);
	});

	it("parses 'Request timed out after X seconds'", () => {
		const sig = classifySurge(new Error("Request timed out after 60 seconds"));
		assert.ok(sig);
		assert.equal(sig?.retryAfterMs, 60_000);
		assert.equal(sig?.explicit, true);
	});

	it("parses 'timed out after Xms' (milliseconds keyword)", () => {
		const sig = classifySurge(new Error("command timed out after 15000 milliseconds"));
		assert.ok(sig);
		assert.equal(sig?.retryAfterMs, 15_000);
		assert.equal(sig?.explicit, true);
	});

	it("'Retry failed after 3 attempts: Request timed out.'", () => {
		const sig = classifySurge(
			new Error("Retry failed after 3 attempts: Request timed out."),
		);
		assert.ok(sig, "should classify inner timeout");
		assert.equal(sig?.retryAfterMs, 120_000);
	});
});

// ─── T2/T3 Delay computation & escalation ────────────────────────────────────

describe("T2 — computeSurgeDelayMs escalation", () => {
	it("escalates 3 → 6 → 12 min and caps at max", () => {
		const p = { jitterRatio: 0 } as const; // deterministic
		assert.equal(computeSurgeDelayMs(SIGNAL_3MIN, 1, p), 180_000);
		assert.equal(computeSurgeDelayMs(SIGNAL_3MIN, 2, p), 360_000);
		assert.equal(computeSurgeDelayMs(SIGNAL_3MIN, 3, p), 720_000);
		assert.equal(computeSurgeDelayMs(SIGNAL_3MIN, 9, p), 900_000); // 15 min cap
	});

	it("floors at minDelayMs (never hammer)", () => {
		const d = computeSurgeDelayMs({ ...SIGNAL_3MIN, retryAfterMs: 1_000 }, 1, {
			minDelayMs: 30_000,
			jitterRatio: 0,
		});
		assert.equal(d, 30_000);
	});

	it("jitter stays inside ±ratio and within bounds", () => {
		const lo = computeSurgeDelayMs(SIGNAL_3MIN, 1, { jitterRatio: 0.2 }, 0);
		const hi = computeSurgeDelayMs(SIGNAL_3MIN, 1, { jitterRatio: 0.2 }, 1);
		assert.ok(lo >= 180_000 * 0.8 && lo < 180_000);
		assert.ok(hi > 180_000 && hi <= 180_000 * 1.2);
	});
});

describe("T3 — SurgeScheduler attempt cap", () => {
	it("counts 1..maxAttempts then null", () => {
		const s = new SurgeScheduler({ maxAttempts: 3 });
		assert.equal(s.nextAttempt(), 1);
		assert.equal(s.nextAttempt(), 2);
		assert.equal(s.nextAttempt(), 3);
		assert.equal(s.nextAttempt(), null);
		assert.equal(s.attempts, 3);
	});
});

// ─── T-surge-retry Wrapper behavior ─────────────────────────────────────────

describe("invokeWithSurgeRetry", () => {
	it("retries through a 529 and succeeds (the incident scenario)", async () => {
		const sleeps: number[] = [];
		let calls = 0;
		const result = await invokeWithSurgeRetry(
			async () => {
				calls += 1;
				if (calls < 3) throw new Error(INCIDENT);
				return "approved";
			},
			{ policy: FAST_POLICY, sleep: async (ms) => void sleeps.push(ms) },
		);
		assert.equal(result, "approved");
		assert.equal(calls, 3);
		assert.deepEqual(sleeps, [100, 200]); // escalated, no jitter
	});

	it("rethrows non-surge errors immediately (no retry)", async () => {
		const sleeps: number[] = [];
		let calls = 0;
		await assert.rejects(
			invokeWithSurgeRetry(
				async () => {
					calls += 1;
					throw new Error("ECONNREFUSED");
				},
				{ policy: FAST_POLICY, sleep: async (ms) => void sleeps.push(ms) },
			),
			/ECONNREFUSED/,
		);
		assert.equal(calls, 1);
		assert.equal(sleeps.length, 0);
	});

	it("gives up after maxAttempts, fires onExhausted, rethrows last error", async () => {
		const pauses: number[] = [];
		let exhausted = false;
		let calls = 0;
		await assert.rejects(
			invokeWithSurgeRetry(
				async () => {
					calls += 1;
					throw new Error(INCIDENT);
				},
				{
					policy: FAST_POLICY,
					sleep: async (ms) => void pauses.push(ms),
					onSurge: ({ attempt }) => assert.ok(attempt >= 1 && attempt <= 3),
					onExhausted: () => {
						exhausted = true;
					},
				},
			),
			/overloaded_error/,
		);
		assert.equal(calls, 4); // initial + 3 retries
		assert.deepEqual(pauses, [100, 200, 400]);
		assert.equal(exhausted, true);
	});
});

// ─── T8 Daemon-level: graph deps that surge once, then succeed ───────────────

describe("T8 — loop deps surviving a mid-graph 529", () => {
	it("writeStep throws the incident once; retry wrapper completes the loop", async () => {
		const { buildWriteReviewLoop, buildDryRunDeps } = await import("./graph.js");

		const base = buildDryRunDeps({ maxIterations: 1 });
		let writeCalls = 0;
		const deps: LoopDeps = {
			...base,
			write: async (plan, review) => {
				writeCalls += 1;
				if (writeCalls === 1) throw new Error(INCIDENT);
				return base.write(plan, review);
			},
		};

		const loop = buildWriteReviewLoop(deps);
		const sleeps: number[] = [];
		const state = await invokeWithSurgeRetry(
			() =>
				loop.invoke(
					{ request: "surge survival test" },
					{ configurable: { thread_id: "t8-surge" } },
				),
			{ policy: FAST_POLICY, sleep: async (ms) => void sleeps.push(ms) },
		);

		assert.equal(writeCalls, 2); // first surged, retry succeeded
		assert.ok(state.review, "loop produced a review");
		assert.deepEqual(sleeps, [100]);
	});
});

// ─── GLM Quota Tests ─────────────────────────────────────────────────────────

import { classifyGLMQuota, invokeWithGLMRetry } from "./surge.js";

describe("classifyGLMQuota", () => {
	// The reset timestamps are computed RELATIVE to now. A hardcoded date
	// is a time bomb: it was "in the past by < 1 day" when this test was
	// written and is now far in the past, which makes the +1 day shift
	// land in the past as well.
	const stamp = (date: Date): string => date.toISOString().slice(0, 19);
	const inDays = (days: number): Date =>
		new Date(Date.now() + days * 24 * 60 * 60 * 1000);

	it("parses GLM 1308 error with reset timestamp", () => {
		const reset = inDays(2);
		const err = new Error(
			`429: {"code":"1308","message":"Usage limit reached for 5 hour. Your limit will reset at ${stamp(reset)}"}`,
		);
		const sig = classifyGLMQuota(err);
		assert.ok(sig, "should be classified as GLM quota");
		// A reset time in the future is used verbatim.
		assert.ok(sig!.resetAtEpoch > Date.now(), "resetAtEpoch is in the future");
		assert.ok(
			sig!.resetAt.includes(stamp(reset).slice(0, 10)),
			"date preserved verbatim",
		);
		assert.ok(
			sig!.resetAt.includes(stamp(reset).slice(11)),
			"time preserved verbatim",
		);
	});

	it("parses 1308 from plain string error", () => {
		// A reset time in the past is shifted to the NEXT occurrence (+1 day).
		const reset = inDays(-0.5);
		const err = `{"code":"1308","message":"Usage limit reached. Your limit will reset at ${stamp(reset)}"}`;
		const sig = classifyGLMQuota(err);
		assert.ok(sig, "should be classified as GLM quota");
		const shifted = stamp(new Date(reset.getTime() + 24 * 60 * 60 * 1000));
		assert.ok(
			sig!.resetAt.includes(shifted.slice(0, 10)),
			"space normalised and date shifted to the next occurrence",
		);
		assert.ok(sig!.resetAtEpoch > Date.now(), "shifted epoch is in the future");
	});

	it("parses reset time with T separator", () => {
		const reset = inDays(2);
		const err = new Error(
			`{"code":"1308","message":"Usage limit reached. Your limit will reset at ${stamp(reset)}"}`,
		);
		const sig = classifyGLMQuota(err);
		assert.ok(sig, "should be classified as GLM quota");
		assert.ok(
			sig!.resetAt.includes(stamp(reset).slice(0, 10)),
			"date preserved verbatim",
		);
		assert.ok(sig!.resetAt.includes("T"), "T separator preserved verbatim");
		assert.ok(
			sig!.resetAt.includes(stamp(reset).slice(11)),
			"time preserved verbatim",
		);
	});

	it("returns null for non-GLM errors", () => {
		const err = new Error("529: overloaded error");
		assert.equal(classifyGLMQuota(err), null);
	});

	it("returns null for plain errors without 1308", () => {
		const err = new Error("Something went wrong");
		assert.equal(classifyGLMQuota(err), null);
	});

	it("1308 without reset time uses 5-min fallback", () => {
		const err = new Error('{"code":"1308","message":"Usage limit reached"}');
		const sig = classifyGLMQuota(err);
		assert.ok(sig, "should be classified");
		const diffMs = sig!.resetAtEpoch - Date.now();
		// Should be approximately 5 minutes
		assert.ok(diffMs >= 4 * 60_000 && diffMs <= 6 * 60_000, "5-min fallback");
	});
});

describe("invokeWithGLMRetry", () => {
	it("succeeds immediately when fn succeeds", async () => {
		const result = await invokeWithGLMRetry(() => Promise.resolve("ok"));
		assert.equal(result, "ok");
	});

	it("throws non-GLM errors immediately", async () => {
		await assert.rejects(
			() =>
				invokeWithGLMRetry(() => {
					throw new Error("not a GLM error");
				}),
			/not a GLM error/,
		);
	});

	it("waits until reset time before retry", async () => {
		const sleeps: number[] = [];
		// The fake sleep must yield to the event loop: the countdown loop
		// waits for the WALL CLOCK, so a sleep that returns immediately
		// turns the countdown into a busy loop.
		const sleep = async (ms: number) => {
			sleeps.push(ms);
			await new Promise((resolve) => setTimeout(resolve, 1));
		};
		// Use a reset time in the future. The reset time is parsed with
		// SECOND precision, so it has to be far enough in the future that
		// the truncation cannot push it into the past (a past reset time is
		// shifted by a whole day).
		const resetIn = 1500;
		const resetAt = new Date(Date.now() + resetIn).toISOString();

		let attempts = 0;
		const result = await invokeWithGLMRetry(
			async () => {
				attempts++;
				if (attempts === 1) {
					throw new Error(
						`{"code":"1308","message":"Usage limit. Reset at ${resetAt}"}`,
					);
				}
				return "success after retry";
			},
			{ sleep, tickMs: 10 },
		);

		assert.equal(result, "success after retry");
		assert.equal(attempts, 2, "retried after wait");
		assert.ok(sleeps.length >= 1, "slept at least once during countdown");
		assert.ok(
			sleeps.every((ms) => ms === 10),
			"tick interval used",
		);
	});

	it("fires onGLMQuota callback during countdown", async () => {
		const ticks: string[] = [];
		const sleep = async (ms: number) => {
			ticks.push(`sleep:${ms}`);
			await new Promise((resolve) => setTimeout(resolve, 1));
		};
		// The reset time is parsed with SECOND precision, so it has to be
		// far enough in the future that the truncation cannot push it into
		// the past (a past reset time is shifted by a whole day).
		const resetAt = new Date(Date.now() + 1500).toISOString();

		let attempts = 0;
		await invokeWithGLMRetry(
			async () => {
				attempts++;
				if (attempts === 1) {
					throw new Error(
						`{"code":"1308","message":"Usage limit. Reset at ${resetAt}"}`,
					);
				}
				return "done";
			},
			{
				sleep,
				tickMs: 10,
				onGLMQuota: (sig) => ticks.push(`quota:${sig.resetAtEpoch}`),
			},
		);

		assert.ok(
			ticks.some((t) => t.startsWith("quota:")),
			"onGLMQuota was called at least once",
		);
	});

	it("fires onGLMRetry callback after countdown expires", async () => {
		const events: string[] = [];
		const sleep = async (_ms: number) => {
			await new Promise((resolve) => setTimeout(resolve, 1));
		};
		// Same as above: second precision, so stay safely in the future.
		const resetAt = new Date(Date.now() + 1200).toISOString();

		let attempts = 0;
		await invokeWithGLMRetry(
			async () => {
				attempts++;
				if (attempts === 1) {
					throw new Error(
						`{"code":"1308","message":"Usage limit. Reset at ${resetAt}"}`,
					);
				}
				return "done";
			},
			{
				sleep,
				tickMs: 10,
				onGLMQuota: () => events.push("quota"),
				onGLMRetry: () => events.push("retry"),
			},
		);

		assert.ok(events.includes("quota"), "quota fired");
		assert.ok(events.includes("retry"), "retry fired");
		// retry fires AFTER quota
		assert.ok(
			events.indexOf("retry") > events.indexOf("quota"),
			"retry after quota",
		);
	});
});
