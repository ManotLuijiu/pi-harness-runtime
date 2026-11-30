/**
 * The quota capture that a provider recovery needs.
 *
 * The recovery decides when to continue from a capture of the quota, and
 * the row of the mirror can be hours old. A capture that is forced before
 * the decision refreshes that row.
 *
 * The capture is the one of the harness: it refreshes the mirror and
 * nothing else. It never charges an attempt of the recovery and it never
 * schedules anything.
 *
 * A capture that failed is remembered as a failure: the row of the mirror
 * is the old one then, and an old row cannot prove a deadline.
 */

/** The time a capture of the same failure may be reused. */
export const QUOTA_CAPTURE_REUSE_MS = 2 * 60_000;

/** The time the recovery waits for the capture. */
export const QUOTA_CAPTURE_WAIT_MS = 15_000;

/** What the last capture did. */
export interface QuotaCaptureOutcome {
	/** The provider the capture was about. */
	provider: string;
	/** Did the capture work? */
	ok: boolean;
	/** When the capture ended. */
	at: number;
	/** When this capture began; older successful evidence can remain usable. */
	startedAt: number;
}

/** The dependencies of the controller. */
export interface QuotaCaptureOptions {
	/**
	 * Capture the quota of a provider.
	 *
	 * The result says whether the capture worked. A capture that throws is
	 * a failed capture, not a crash of the harness.
	 */
	capture(provider: string): Promise<boolean>;
	/** The clock of the controller. */
	now?(): number;
	/** The log of the controller. */
	log?(message: string): void;
	/** The time the recovery waits for the capture. */
	waitMs?: number;
	/** The time a capture of the same failure may be reused. */
	reuseMs?: number;
}

/**
 * The capture of the quota of a provider failure.
 *
 * One capture at a time: the browser of the harness is not a resource that
 * is spent twice for one failure.
 */
export class QuotaCaptureController {
	private readonly options: QuotaCaptureOptions;
	private readonly now: () => number;
	private readonly waitMs: number;
	private readonly reuseMs: number;
	private pending: {
		provider: string;
		promise: Promise<boolean>;
		startedAt: number;
		/** Whether the capture has ended. */
		state: { settled: boolean };
	} | null = null;
	/** The outcome of the last capture of every provider. */
	private readonly outcomes = new Map<string, QuotaCaptureOutcome>();
	/** The outcome of the capture that ended last. */
	private last: QuotaCaptureOutcome | null = null;

	constructor(options: QuotaCaptureOptions) {
		this.options = options;
		this.now = options.now ?? (() => Date.now());
		this.waitMs = options.waitMs ?? QUOTA_CAPTURE_WAIT_MS;
		this.reuseMs = options.reuseMs ?? QUOTA_CAPTURE_REUSE_MS;
	}

	/** The outcome of the last capture. */
	get outcome(): QuotaCaptureOutcome | null {
		return this.last;
	}

	/**
	 * Did the last capture of this provider fail?
	 *
	 * A failed capture means that the row of the mirror is the old one, so
	 * it cannot prove a deadline. Every provider keeps its own outcome: a
	 * capture of one provider says nothing about another one.
	 */
	failed(provider: string): boolean {
		const outcome = this.outcomes.get(provider.toLowerCase());
		if (!outcome) return false;
		return !outcome.ok;
	}

	/** A failed refresh must not erase a prior observation or certify its own partial write. */
	allowsEvidence(provider: string, syncedAt: string | undefined): boolean {
		const outcome = this.outcomes.get(provider.toLowerCase());
		if (!outcome || outcome.ok) return true;
		const observedAt = Date.parse(syncedAt ?? "");
		return Number.isFinite(observedAt) && observedAt < outcome.startedAt;
	}

	/**
	 * Remember that a capture of the provider worked.
	 *
	 * The refresh of the footer captures the quota without the controller.
	 * Its row is the newest observation of the provider, so it replaces the
	 * outcome of an earlier failed capture: a capture that worked is not
	 * refused because an older one failed.
	 */
	noteSuccess(provider: string): void {
		const key = provider.toLowerCase();
		this.record(key, true, this.now());
	}

	/**
	 * Start the capture of a quota failure.
	 *
	 * A capture that is running for the same provider is not started again,
	 * and a capture that ended recently is not repeated: its row is fresh
	 * enough for the decision.
	 */
	begin(provider: string): void {
		const key = provider.toLowerCase();
		const current = this.pending;
		if (current && current.provider === key) {
			// A capture that is still running is not started again: the
			// browser of the harness is not a resource that is spent twice
			// for one failure.
			if (!current.state.settled) return;
			// A capture that ended recently is not repeated: its row is
			// fresh enough for the decision.
			if (current.startedAt > this.now() - this.reuseMs) return;
		}
		const startedAt = this.now();
		const state = { settled: false };
		const promise = (async () => {
			try {
				const ok = await this.options.capture(key);
				this.record(key, ok, startedAt);
				return ok;
			} catch (error) {
				this.options.log?.(
					`The forced quota capture of ${key} failed: ${
						error instanceof Error ? error.message : String(error)
					}`,
				);
				this.record(key, false, startedAt);
				return false;
			} finally {
				state.settled = true;
			}
		})();
		this.pending = { provider: key, promise, startedAt, state };
	}

	/**
	 * Remember the outcome of a capture.
	 *
	 * The outcome belongs to the provider of the capture: a capture of one
	 * provider must not answer for another one.
	 */
	private record(provider: string, ok: boolean, startedAt: number): void {
		const outcome: QuotaCaptureOutcome = { provider, ok, at: this.now(), startedAt };
		this.outcomes.set(provider, outcome);
		this.last = outcome;
	}

	/**
	 * Wait for the capture, within a bound.
	 *
	 * A capture that takes too long is given up: the recovery keeps the
	 * bounded cycle, and the capture that finishes later only refreshes
	 * the mirror.
	 */
	async wait(): Promise<void> {
		const current = this.pending;
		if (!current) return;
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			await Promise.race([
				current.promise,
				new Promise<void>((resolve) => {
					timer = setTimeout(resolve, this.waitMs);
				}),
			]);
		} finally {
			if (timer) clearTimeout(timer);
		}
	}
}
