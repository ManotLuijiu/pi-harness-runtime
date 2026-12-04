/**
 * The bounded synthesis of the drafts.
 *
 * The synthesis turns the candidates of the journal into drafts. It is
 * the step that costs tokens, so it is the step with the tightest
 * bounds of the workflow:
 *
 *   - it does not run after every turn: a debounce holds it back,
 *   - it processes one candidate at a time, because the concurrency
 *     starts at one,
 *   - it stops at the bound of the events, the candidates, the tokens,
 *     the wall time and the cost of the run,
 *   - a candidate that fails is counted and isolated: one broken
 *     candidate never stops the run,
 *   - the cursor of the journal moves with the batch, so a restart
 *     continues instead of starting over.
 *
 * The synthesizer itself is injected. The workflow does not decide what
 * a model says, and the tests of the bounds do not need a model.
 */

import {
	appendCandidate,
	claimBatch,
	completeBatch,
	readJournalState,
	recordRun,
	releaseLease,
	takeLease,
} from "./journal.ts";
import { candidatesFromEvents } from "./evidence.ts";
import type {
	LearningCandidate,
	SkillDraft,
} from "./types.ts";
import type { SessionDiagnosticEvent } from "../../packages/logging/dist/index.js";

/** The bounds of one run. */
export interface SynthesisLimits {
	/** How many events one run reads, at most. */
	maxEvents: number;
	/** How many candidates one run processes, at most. */
	maxCandidates: number;
	/** How many tokens one run may spend, at most. */
	maxTokens: number;
	/** How long one run may take, in milliseconds. */
	maxWallTimeMs: number;
	/** How many candidates run at the same time. */
	concurrency: number;
	/** How long a run holds the next one back, in milliseconds. */
	debounceMs: number;
}

/** The default bounds of a run. */
export const DEFAULT_SYNTHESIS_LIMITS: SynthesisLimits = {
	maxEvents: 500,
	maxCandidates: 10,
	maxTokens: 40_000,
	maxWallTimeMs: 120_000,
	concurrency: 1,
	debounceMs: 1_800_000,
};

/** The options of one run. */
export interface SynthesisOptions {
	/** The directory of the journal. */
	dir: string;
	/** The events of the sessions, already sanitized. */
	events: SessionDiagnosticEvent[];
	/** The bounds of the run. */
	limits?: Partial<SynthesisLimits>;
	/** The owner of the lease of the run. */
	owner?: string;
	/** The synthesizer that turns a candidate into a draft. */
	synthesize: (
		candidate: LearningCandidate,
	) => Promise<{ draft?: SkillDraft; tokens?: number } | undefined>;
	/** The clock of the run, for the debounce and the wall time. */
	now?: () => number;
	/** The moment of the run, as an ISO string. */
	nowIso?: () => string;
}

/** What one run did. */
export interface SynthesisRun {
	/** The candidates that were observed. */
	observed: number;
	/** The candidates that were processed. */
	processed: number;
	/** The drafts that were written. */
	drafts: SkillDraft[];
	/** The candidates that were skipped. */
	skipped: number;
	/** The candidates that failed, isolated from the run. */
	failures: number;
	/** Why the run stopped early, when it did. */
	reason?: string;
	/** The tokens the run spent. */
	tokens: number;
}

/**
 * Run the synthesis once.
 *
 * The function never throws for the failure of a candidate: a broken
 * candidate is a count, not a broken run.
 */
export async function runSynthesis(
	options: SynthesisOptions,
): Promise<SynthesisRun> {
	const limits = { ...DEFAULT_SYNTHESIS_LIMITS, ...options.limits };
	const now = options.now ?? (() => Date.now());
	const nowIso = options.nowIso ?? (() => new Date(now()).toISOString());
	const owner = options.owner ?? `worker-${now()}`;
	const state = readJournalState(options.dir);

	// The debounce: a run that just happened holds the next one back. A
	// journal without a run yet is never debounced: the first run of a
	// machine is the run that learns.
	const lastAt = state?.lastRunAt;
	const last = lastAt ? Date.parse(lastAt) : Number.NaN;
	if (Number.isFinite(last) && now() - last < limits.debounceMs) {
		return {
			observed: 0,
			processed: 0,
			drafts: [],
			skipped: 0,
			failures: 0,
			reason: "debounced",
			tokens: 0,
		};
	}

	const events = options.events.slice(0, limits.maxEvents);
	const observed = candidatesFromEvents(events, {
		maxCandidates: limits.maxCandidates,
	});
	for (const candidate of observed) {
		appendCandidate(options.dir, candidate);
	}

	if (!takeLease(options.dir, owner, nowIso())) {
		return {
			observed: observed.length,
			processed: 0,
			drafts: [],
			skipped: 0,
			failures: 0,
			reason: "another worker holds the journal",
			tokens: 0,
		};
	}

	const started = now();
	const batch = claimBatch(options.dir, { limit: limits.maxCandidates });
	const run: SynthesisRun = {
		observed: observed.length,
		processed: 0,
		drafts: [],
		skipped: 0,
		failures: 0,
		tokens: 0,
	};
	try {
		for (const candidate of batch) {
			if (run.tokens >= limits.maxTokens) {
				run.reason = "the token budget of the run is spent";
				break;
			}
			if (now() - started >= limits.maxWallTimeMs) {
				run.reason = "the wall time of the run is spent";
				break;
			}
			try {
				const result = await options.synthesize(candidate);
				run.tokens += result?.tokens ?? 0;
				if (result?.draft) run.drafts.push(result.draft);
				else run.skipped += 1;
				run.processed += 1;
			} catch {
				// The isolation of a failure: the run continues with the
				// next candidate, and the failure is counted.
				run.failures += 1;
				run.processed += 1;
			}
		}
		completeBatch(options.dir, batch);
		recordRun(options.dir, nowIso());
	} finally {
		releaseLease(options.dir, owner);
	}
	return run;
}
