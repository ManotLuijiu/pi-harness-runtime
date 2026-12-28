/**
 * The runtime of the automatic resumes after a provider failure.
 *
 * The runtime owns the sequence of a failure:
 *
 * ```text
 * failure -> candidate -> (the run settles) -> attempt -> dispatch
 * ```
 *
 * Two boundaries matter, and both were missing before.
 *
 * **The settled boundary.** Pi retries a failed turn internally, and it
 * emits the events of the failed attempt before it decides to retry. A
 * recovery that starts at the message of the failed attempt is therefore a
 * competing continuation: while the internal retries run, the harness
 * injects its own resume. The runtime keeps the failure as a candidate and
 * starts the countdown when the run settles, which is the moment the
 * internal retries are over.
 *
 * **The ownership of the dispatch.** The injected message is the literal
 * `resume`, and that message clears an explicit pause of the user. A timer
 * that does not look at the state of the session therefore overrides the
 * decision of the user. Before every dispatch the runtime checks that the
 * session is the same, that the user did not pause, and that no question
 * waits for an answer.
 *
 * The runtime never owns the execution: it hands the resume to the
 * dispatcher, which is the existing executor of the harness.
 */
import type { ProviderFailure } from "./provider-failure.ts";
import type { PiRetryOutcome } from "./pi-retry-policy.ts";
import type { PendingAction, PendingActionRegistry } from "./pending-actions.ts";
import type {
	ProviderRecoveryController,
	RecoveryResetEvidence,
} from "./provider-recovery.ts";
import { MAX_RESET_EVIDENCE_AGE_MS, normalizeProviderIdentity } from "./provider-recovery.ts";
import { QUOTA_RESET_BUFFER_MS } from "./provider-quota-reset.ts";
import type { WeeklyQuotaExhaustion } from "./weekly-quota-exhaustion.ts";
import type { PauseOwner } from "../packages/jev-judge/dist/continuation-controller.js";

/**
 * The question that waits for the answer of the user.
 *
 * The identity of the question tells the operator which question blocks
 * the work, and the path tells where the answer may be given. A question
 * without an identity is still a question: it blocks the work all the
 * same.
 */
export interface ProviderRecoveryPendingQuestion {
	/** The identity of the question. */
	id: string;
	/** The session or the request the question belongs to. */
	owner?: string;
	/** The path on which the question can be answered. */
	answerPath?: string;
}

/**
 * The state of the session, read when a resume would run.
 */
export interface ProviderRecoverySessionState {
	/** The session that is current now. */
	sessionId: string;
	/** The user paused the work explicitly. */
	explicitlyPaused: boolean;
	/**
	 * The owner of the current pause.
	 *
	 * The owner tells a stop of the human (`user`) apart from a wait for an
	 * answer (`question`). A pause without an owner is a pause of the human:
	 * a caller that does not know the owner must not continue the work on its
	 * own.
	 */
	pauseOwner?: PauseOwner | null;
	/** A question waits for the answer of the user. */
	questionPending: boolean;
	/**
	 * The question that waits for the answer of the user.
	 *
	 * The identity of the question and the path on which it can be answered
	 * are what the operator needs: a row that says only "a question waits"
	 * does not say which question blocks the work and does not say where
	 * to answer it.
	 */
	pendingQuestion?: ProviderRecoveryPendingQuestion | null;
	/**
	 * The session is busy: a request of the user is running.
	 *
	 * A resume that queues itself while a request runs lands on top of
	 * that request, and the work continues twice. The queued messages do
	 * not show this: a message that Pi already picked up is not queued
	 * anymore, so the fact that the session is busy is its own fact.
	 */
	sessionBusy: boolean;
}

/**
 * The decision about a dispatch.
 */
export type ProviderRecoveryDecision =
	| { allowed: true }
	| { allowed: false; reason: string };
/**
 * The outcome of a dispatch of a resume.
 *
 * A dispatcher that says nothing has dispatched: the older contract of the
 * dispatcher is a `void`, and a dispatcher that keeps that shape must keep
 * working. A dispatcher that refuses says so, and the refusal keeps the
 * recovery instead of losing it.
 */
export type ProviderRecoveryDispatchResult =
	| {
			dispatched: true;
			/** A dispatch that happened carries no reason and no kind. */
			reason?: undefined;
			kind?: undefined;
	  }
	| {
			dispatched: false;
			reason: string;
			/**
			 * Why the dispatch refused.
			 *
			 * A suppressed resume and a stale one are not a failure of the
			 * dispatch: the work was done, or the request was replaced. A
			 * failure is a fault, and the caller that owns the recovery has
			 * to report it.
			 */
			kind?: "suppressed" | "stale" | "failed";
	  };

/**
 * The identity of the question that waits for the answer of the user.
 *
 * The question of the session is read from the controller of the pending
 * questions, and the identity is what the operator needs: the question
 * that blocks the work and the path on which it can be answered.
 *
 * A direct reply in Pi always answers the question. The buttons of a
 * channel exist only when the delivery of the question is proven, so the
 * path never names a channel that did not receive the question.
 */
export function pendingQuestionIdentity(
	question: unknown,
): ProviderRecoveryPendingQuestion | null {
	if (!question || typeof question !== "object") return null;
	const pending = question as {
		requestId?: unknown;
		sessionId?: unknown;
		state?: unknown;
		deliveryState?: {
			telegram?: { delivered?: unknown };
			line?: { delivered?: unknown };
		};
	};
	if (pending.state !== "pending") return null;
	const id = typeof pending.requestId === "string" ? pending.requestId : "";
	if (!id) return null;
	const paths = ["answer it in Pi"];
	if (pending.deliveryState?.telegram?.delivered === true) {
		paths.push("the buttons in Telegram");
	}
	if (pending.deliveryState?.line?.delivered === true) {
		paths.push("the buttons in Line");
	}
	return {
		id,
		...(typeof pending.sessionId === "string" && pending.sessionId
			? { owner: pending.sessionId }
			: {}),
		answerPath: paths.join(", "),
	};
}

/**
 * The reason of a blocker that is a question.
 *
 * The reason names the question and the path on which it can be answered,
 * so the row of the pending action and the log of the recovery tell the
 * operator what to do. A question without an identity keeps the plain
 * reason: the blocker is real either way.
 */
export function questionBlockerReason(
	question: ProviderRecoveryPendingQuestion | null | undefined,
): string {
	if (!question || !question.id) return "a question waits for the user";
	const owner = question.owner ? ` of ${question.owner}` : "";
	const path = question.answerPath ? `: ${question.answerPath}` : "";
	return `a question waits for the user (${question.id}${owner})${path}`;
}

/**
 * Whether a scheduled resume may still be dispatched.
 *
 * The resume is the literal `resume` message, and that message clears an
 * explicit pause of the user. A resume that ignores a pause overrides the
 * decision of the user, so the pause stops it. A changed session stops it
 * too: a resume of the previous session belongs to nobody.
 */
export function mayDispatchResume(state: {
	/** The session the resume was scheduled in. */
	scheduledSessionId: string;
	/** The state of the session now. */
	current: ProviderRecoverySessionState;
}): ProviderRecoveryDecision {
	if (state.scheduledSessionId !== state.current.sessionId) {
		return { allowed: false, reason: "the session changed" };
	}
	if (state.current.explicitlyPaused) {
		const owner = state.current.pauseOwner ?? "user";
		if (owner === "user") {
			return { allowed: false, reason: "the user paused the work" };
		}
		if (owner === "refusal") {
			// A refusal is not a wait for an answer: nobody answers it, and it
			// is never released automatically. It blocks the dispatch until the
			// human releases it.
			return { allowed: false, reason: "a refusal waits for the human" };
		}
		// A wait for an answer only blocks while the answer is missing. A wait
		// whose question is closed is a wait that is over, and it must not keep
		// the work frozen forever.
		if (state.current.questionPending) {
			return {
				allowed: false,
				reason: questionBlockerReason(state.current.pendingQuestion),
			};
		}
	}
	if (state.current.questionPending) {
		return {
			allowed: false,
			reason: questionBlockerReason(state.current.pendingQuestion),
		};
	}
	if (state.current.sessionBusy) {
		return { allowed: false, reason: "the session is busy" };
	}
	return { allowed: true };
}

/**
 * The decision about the quota reset that reached its deadline.
 *
 * The decision has three outcomes, because a deadline is not the same as a
 * permission:
 *
 * - `dispatch` continues the request that the quota interrupted.
 * - `cancel` ends the recovery: the work is over, or the human stopped it.
 * - `defer` keeps the recovery for later: something else owns the session
 *   right now, and the recovery waits for it.
 */
export type QuotaExpiryDecision =
	| { action: "dispatch" }
	| { action: "cancel"; reason: string }
	| { action: "defer"; reason: string };

/**
 * What happens when the countdown of the quota reaches its deadline.
 *
 * The decision is made from the state of the session, and it never asks the
 * judge: the reset of a quota is a fact of the provider, and the work that
 * waits for it continues on its own.
 *
 * A pause of the human cancels the recovery, because a resume that ignores a
 * stop of the human overrides the decision of the human. A pause that waits
 * for an answer only defers the recovery while the answer is missing.
 */
export function decideQuotaExpiry(state: {
	/** The session the countdown was scheduled in. */
	scheduledSessionId: string;
	/** The state of the session now. */
	current: ProviderRecoverySessionState;
}): QuotaExpiryDecision {
	if (state.scheduledSessionId !== state.current.sessionId) {
		return { action: "cancel", reason: "the session changed" };
	}
	if (state.current.explicitlyPaused) {
		const owner = state.current.pauseOwner ?? "user";
		if (owner === "user") {
			return { action: "cancel", reason: "the user paused the work" };
		}
		if (owner === "refusal") {
			// A refusal is not a stop of the user, so the recovery is not
			// cancelled. It waits for the human that may release it, and it
			// stays visible while it waits.
			return { action: "defer", reason: "a refusal waits for the human" };
		}
	}
	if (state.current.questionPending) {
		return {
			action: "defer",
			reason: questionBlockerReason(state.current.pendingQuestion),
		};
	}
	if (state.current.sessionBusy) {
		return { action: "defer", reason: "the session is busy" };
	}
	return { action: "dispatch" };
}

/**
 * The number of times a deferred recovery may be reconsidered.
 *
 * The deferral is not a timer: the recovery is reconsidered when the session
 * settles, when the question is answered, and when the human resumes the
 * work. The bound keeps a deferral from repeating forever, and the row of the
 * pending action stays visible when the bound is reached.
 */
export const MAX_QUOTA_DEFERRALS = 8;
/**
 * The number of the dispatched recoveries that are remembered.
 *
 * The claim keeps a duplicate timer event, a second capture or a second
 * reconsideration from launching the same recovery twice. The claims are
 * bounded, and a claim that fell out of the window does not block a
 * recovery of a later deadline.
 */
export const MAX_QUOTA_DISPATCH_CLAIMS = 32;

/**
 * A quota recovery that waits for its next chance.
 */
interface DeferredQuotaRecovery {
	/** The session the countdown was scheduled in. */
	sessionId: string;
	/** The provider whose quota was exhausted. */
	provider?: string;
	/** The code of the failure that started the countdown. */
	code?: string;
	/** Why the recovery waits. */
	reason: string;
	/** The number of the reconsiderations that ran. */
	attempts: number;
	/** The deadline of the countdown that started the recovery. */
	dueAt?: number;
}

/**
 * A failure that waits for the settled boundary.
 */
export interface ProviderFailureCandidate {
	/** The classified failure. */
	failure: ProviderFailure;
	/** The identity of the failed turn. */
	failureKey: string;
	/** The provider that rejected the request. */
	provider: string;
	/**
	 * Whether the overload executor may resume this failure.
	 *
	 * The overload has its own executor, and it never joins the cycle: one
	 * failure has one executor.
	 */
	overloadEligible: boolean;
	/**
	 * Whether the bounded recovery cycle may resume this failure.
	 *
	 * The classification decides: a rate limit and an exhausted plan join
	 * the cycle, an overload keeps its own executor, and a credential
	 * failure joins neither.
	 */
	boundedEligible: boolean;
	/**
	 * What the attempts of the run say about the retry of Pi.
	 *
	 * A failure that Pi retries has a retry delay, and the user can cancel
	 * that delay. A failure that Pi does not retry has no delay, so no
	 * cancellation can be read into it.
	 *
	 * The verdict comes from the policy of the retry
	 * (`harness/pi-retry-policy.ts`): `cancelled` means that Pi stopped
	 * before its budget was spent, which only a cancellation of the delay
	 * does. The other two verdicts mean that the harness may recover.
	 */
	piRetryOutcome?: PiRetryOutcome;
}

/**
 * The options of the runtime.
 */
export interface ProviderRecoveryRuntimeOptions {
	/** The controller of the cycle. It decides the deadlines. */
	controller: ProviderRecoveryController;
	/** The registry of the pending actions. */
	actions: PendingActionRegistry;
	/** The identity of the pending action of an attempt of the cycle. */
	recoveryActionId: string;
	/** The identity of the pending action of a blocked provider. */
	blockedActionId: string;
	/** The identity of the pending action of the overload resume. */
	overloadActionId: string;
	/** The state of the session, read when a resume would run. */
	context: () => ProviderRecoverySessionState;
	/**
	 * The dispatcher. It sends the resume through the existing executor.
	 *
	 * The dispatcher may report the outcome of the send: a dispatcher that
	 * refuses says so, and the recovery waits instead of being lost. A
	 * dispatcher that says nothing has dispatched.
	 */
	dispatch: (
		reason: string,
	) => void | ProviderRecoveryDispatchResult | Promise<void | ProviderRecoveryDispatchResult>;
	/** The clock. It is injected, so the tests are exact. */
	now?: () => number;
	/** The timer that starts a resume. */
	setTimeout?: (callback: () => void | Promise<void>, delayMs: number) => unknown;
	/** The timer that stops a resume. */
	clearTimeout?: (handle: unknown) => void;
	/** The reset evidence of the provider, when the harness observed one. */
	resetEvidence?: (failure: ProviderFailure) => RecoveryResetEvidence | undefined;
	/** Fresh evidence that quota is fully consumed, including for generic 2067 errors. */
	quotaResetEvidence?: (failure: ProviderFailure, provider: string) => RecoveryResetEvidence | undefined;
	/**
	 * The evidence of an empty allowance that a capture observed.
	 *
	 * A capture needs no failure: a refresh that shows an empty window is
	 * the same fact as a rejected request. The evidence has the same shape,
	 * so the countdown that waits for it is the same countdown.
	 */
	captureResetEvidence?: (provider: string) => RecoveryResetEvidence | undefined;
	/** Count down automatically when fresh weekly exhaustion has a usable reset. */
	automaticWeeklyReset?: boolean;
	/** Additional reset delay; omit to retain the legacy ten-minute buffer. */
	quotaResetBufferMs?: number;
	/** Informational notification after a distinct quota countdown is scheduled. */
	onQuotaResetScheduled?: (evidence: RecoveryResetEvidence, dueAt: number) => void;
	/**
	 * The evidence of an empty weekly allowance.
	 *
	 * The weekly window lasts days: no bounded cycle of retries reaches its
	 * end, and the work stays paused until the human decides what happens.
	 * The runtime asks for the evidence before it schedules anything.
	 */
	weeklyExhaustionEvidence?: (
		failure: ProviderFailure,
		provider: string,
	) => WeeklyQuotaExhaustion | undefined;
	/**
	 * The notification of an empty weekly allowance.
	 *
	 * The runtime owns no channel: it hands the evidence to the caller,
	 * which owns the messages to the user.
	 */
	onWeeklyExhaustion?: (exhaustion: WeeklyQuotaExhaustion) => void;
	/** The number of attempts the cycle allows. */
	maxAttempts: number;
	/** The wait of the overload executor, in milliseconds. */
	overloadDelayMs?: () => number;
	/** The number of attempts the overload executor allows. */
	overloadMaxAttempts?: number;
	/** The log of the runtime. */
	log?: (message: string) => void;
}

/**
 * The runtime of the automatic resumes after a provider failure.
 */
export class ProviderRecoveryRuntime {
	private readonly options: ProviderRecoveryRuntimeOptions;
	private readonly now: () => number;
	private readonly setTimer: (
		callback: () => void | Promise<void>,
		delayMs: number,
	) => unknown;
	private readonly clearTimer: (handle: unknown) => void;
	/** The failure that waits for the settled boundary. */
	private candidate: ProviderFailureCandidate | null = null;
	/** The timer of the pending attempt of the cycle. */
	private recoveryTimer: unknown = null;
	/** The timer of the pending overload resume. */
	private overloadTimer: unknown = null;
	/** The number of the overload resumes that ran. */
	private overloadAttempts = 0;
	/** The quota recovery that waits for its next chance. */
	private deferredQuota: DeferredQuotaRecovery | null = null;
	/** The recoveries of a quota that were dispatched already. */
	private readonly quotaDispatchClaims = new Set<string>();
	/** A dispatch of a recovery of a quota that runs right now. */
	private quotaDispatchInFlight = false;

	constructor(options: ProviderRecoveryRuntimeOptions) {
		this.options = options;
		this.now = options.now ?? (() => Date.now());
		this.setTimer =
			options.setTimeout ??
			((callback, delayMs) => setTimeout(callback, delayMs) as unknown);
		this.clearTimer =
			options.clearTimeout ??
			((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
	}

	/**
	 * Note a failure of a turn.
	 *
	 * The failure is a candidate: the countdown starts when the run
	 * settles, because Pi retries a failed turn internally first.
	 */
	noteFailure(
		failure: ProviderFailure,
		failureKey: string,
		options: {
			provider?: string;
			overloadEligible?: boolean;
			boundedEligible?: boolean;
			piRetryOutcome?: PiRetryOutcome;
		} = {},
	): void {
		this.candidate = {
			failure,
			failureKey,
			provider: (options.provider ?? failure.provider ?? "provider").toLowerCase(),
			overloadEligible: options.overloadEligible === true,
			boundedEligible: options.boundedEligible === true,
			piRetryOutcome: options.piRetryOutcome,
		};
	}

	/**
	 * The failure that waits for the settled boundary.
	 *
	 * The caller reads it to prepare what the recovery needs before it
	 * picks a deadline - a fresh quota capture, for example. Reading it
	 * changes nothing: the candidate stays where it is until the run
	 * settles.
	 */
	pendingQuotaFailure(): { provider: string; kind: string } | null {
		const candidate = this.candidate;
		if (!candidate) return null;
		if (
			candidate.failure.kind !== "usage-exhausted" &&
			candidate.failure.kind !== "rate-limit"
		) {
			return null;
		}
		return { provider: candidate.provider, kind: candidate.failure.kind };
	}

	/**
	 * The run settled.
	 *
	 * The internal retries of Pi are over, so the failure is final. The
	 * recovery starts now, and its deadline is measured from this moment.
	 */
	noteSettled(): void {
		const candidate = this.candidate;
		this.candidate = null;
		if (!candidate) return;

		if (candidate.piRetryOutcome === "cancelled") {
			// Pi would retry this failure and made fewer attempts than its
			// budget allows: the delay of the retry was cancelled, and the
			// user decided that. An automatic resume would fight that
			// decision.
			this.log(
				`Pi's internal retry was cancelled: no recovery for ${candidate.failure.kind}`,
			);
			return;
		}

		if (candidate.overloadEligible) {
			this.scheduleOverloadResume();
			return;
		}
		if (!candidate.boundedEligible) {
			// The failure has no executor: the classification says that no
			// automatic retry can fix it. Nothing is scheduled.
			this.log(
				`Provider failure has no automatic executor: ${candidate.failure.kind}`,
			);
			return;
		}
		this.startRecovery(candidate);
	}

	/**
	 * A successful turn ends the cycle and clears the blocked row.
	 */
	noteSuccess(provider: string | undefined): void {
		this.cancelPending();
		// The provider works again: the counter of the overload resumes
		// starts at zero, so the next overload gets the full budget.
		this.overloadAttempts = 0;
		// The cycle is keyed by the provider, so a turn without a known
		// provider ends no cycle. It still ends the pending resumes above.
		const known =
			typeof provider === "string" && provider.trim().length > 0;
		if (known) {
			this.options.controller.noteSuccess({
				sessionId: this.options.context().sessionId,
				provider: provider.toLowerCase(),
			});
		}
		this.options.actions.removeWhere(
			(action) => action.owner === "provider" && action.state === "blocked",
		);
	}

	/**
	 * A user intervention cancels the pending resumes.
	 *
	 * A resume that runs after the user took over is a resume that
	 * overrides the decision of the user.
	 */
	cancel(): void {
		this.cancelPending();
	}

	/**
	 * Cancel the pending resumes without touching the cycle.
	 *
	 * The cycle keeps its budget: a cancelled attempt is not an attempt of
	 * the budget, but the failure that caused it is still the failure of
	 * the cycle.
	 *
	 * The deadline of the controller is cancelled with the timer of the
	 * runtime. A deadline that nobody waits for must not own the next
	 * attempt: the next failure of the cycle has to schedule its own
	 * countdown, or the recovery would answer "already scheduled" to a
	 * failure that has no timer.
	 */
	cancelPending(): void {
		this.candidate = null;
		// A deferred recovery is a pending resume too: an intervention of the
		// human ends it, and it does not come back on its own.
		this.deferredQuota = null;
		this.cancelRecoveryAttempt();
		this.cancelOverloadResume();
		this.options.controller.invalidatePending({
			sessionId: this.options.context().sessionId,
		});
	}

	/**
	 * Cancel the automatic resumes of the provider and keep the recovery
	 * of a quota that waits for its reset.
	 *
	 * A run that the harness stopped itself (the obsolete continuation) or
	 * that the guard of a repetition stopped is not a stop of the human:
	 * the human cancelled nothing, so a quota that is exhausted keeps
	 * waiting for its reset and the recovery of that quota stays owed.
	 * Only the automatic resumes of the provider die here, and the
	 * recovery of the quota is untouched: its timer, its action and a
	 * deferred recovery of it stay.
	 */
	cancelProviderResumes(): void {
		this.candidate = null;
		this.cancelOverloadResume();
		this.options.controller.invalidatePending({
			sessionId: this.options.context().sessionId,
		});
	}

	/**
	 * The session ended: every pending resume dies with it.
	 */
	reset(): void {
		this.cancel();
		this.overloadAttempts = 0;
		this.options.controller.clear();
	}

	/**
	 * Whether a resume of the cycle is pending.
	 */
	get hasPendingRecovery(): boolean {
		return this.recoveryTimer !== null;
	}

	/**
	 * Whether an overload resume is pending.
	 */
	get hasPendingOverload(): boolean {
		return this.overloadTimer !== null;
	}

	/**
	 * Whether a quota recovery waits for its next chance.
	 */
	get hasDeferredQuotaRecovery(): boolean {
		return this.deferredQuota !== null;
	}

	/**
	 * Reconsider a quota recovery that was deferred.
	 *
	 * A deferral is not a refusal and not a cancellation: the recovery of the
	 * quota is still owed, and the action of the pending actions stays
	 * visible while it waits.
	 *
	 * The method is called when the session settles, when the question of the
	 * human is answered, and when the human resumes the work. There is no
	 * timer behind it: the recovery waits for the event that unblocks it, and
	 * the number of the reconsiderations is bounded.
	 *
	 * The method reports whether a resume was dispatched.
	 */
	async reconsiderDeferredQuota(): Promise<boolean> {
		const deferred = this.deferredQuota;
		if (!deferred) return false;
		const decision = decideQuotaExpiry({
			scheduledSessionId: deferred.sessionId,
			current: this.options.context(),
		});
		if (decision.action === "defer") {
			const attempts = deferred.attempts + 1;
			this.deferredQuota = { ...deferred, attempts, reason: decision.reason };
			if (attempts > MAX_QUOTA_DEFERRALS) {
				// The bound is reached: the row stays visible, and the
				// recovery waits for a human instead of repeating itself.
				this.showDeferredQuota(deferred.sessionId, decision.reason);
				this.log(
					`Provider quota recovery stays deferred: ${decision.reason} (${attempts} attempts)`,
				);
				return false;
			}
			this.showDeferredQuota(deferred.sessionId, decision.reason);
			this.log(
				`Provider quota recovery deferred: ${decision.reason} (attempt ${attempts})`,
			);
			return false;
		}
		this.deferredQuota = null;
		this.options.actions.remove(this.options.recoveryActionId);
		if (decision.action === "cancel") {
			this.log(`Provider quota recovery cancelled: ${decision.reason}`);
			return false;
		}
		if (deferred.provider) {
			this.options.controller.cancel({
				sessionId: deferred.sessionId,
				provider: deferred.provider,
			});
		}
		return this.dispatchQuotaRecovery({
			sessionId: deferred.sessionId,
			...(deferred.provider ? { provider: deferred.provider } : {}),
			...(deferred.code ? { code: deferred.code } : {}),
			...(deferred.dueAt !== undefined ? { dueAt: deferred.dueAt } : {}),
		});
	}

	/**
	 * Keep the recovery of the quota for later.
	 *
	 * The action of the pending actions stays visible: the row of a deferred
	 * recovery says that the reset is over and that the work waits for the
	 * blocker, and it never shows a countdown that is not running.
	 */
	private deferQuotaRecovery(params: {
		sessionId: string;
		provider?: string;
		code?: string;
		reason: string;
		/** The deadline of the countdown that started the recovery. */
		dueAt?: number;
		/** The number of the deferrals that ran already. */
		attempts?: number;
	}): void {
		const attempts = params.attempts ?? (this.deferredQuota?.attempts ?? 0) + 1;
		this.deferredQuota = {
			sessionId: params.sessionId,
			...(params.provider ? { provider: params.provider } : {}),
			...(params.code ? { code: params.code } : {}),
			...(params.dueAt !== undefined ? { dueAt: params.dueAt } : {}),
			reason: params.reason,
			attempts,
		};
		this.showDeferredQuota(params.sessionId, params.reason);
		this.log(`Provider quota recovery deferred: ${params.reason}`);
	}

	/**
	 * Show the row of a deferred recovery.
	 *
	 * The row has no deadline: a recovery that waits for an event does not
	 * count down, and a row that counts down to zero would claim that a
	 * recovery is running while nothing runs.
	 */
	private showDeferredQuota(sessionId: string, reason: string): void {
		const deferred = this.deferredQuota;
		this.options.actions.remove(this.options.recoveryActionId);
		this.options.actions.register({
			id: this.options.recoveryActionId,
			sessionId,
			owner: "provider-recovery",
			kind: "retry",
			state: "queued",
			...(deferred?.provider ? { provider: deferred.provider } : {}),
			...(deferred?.code ? { code: deferred.code } : {}),
			reason: `quota reset reached; deferred: ${reason}`,
		});
	}

	/**
	 * The number of the overload resumes that ran.
	 *
	 * The executor of the overload asks the runtime before it schedules
	 * another one: the limit of the executor and the count of the runtime
	 * are the same number.
	 */
	get overloadAttemptCount(): number {
		return this.overloadAttempts;
	}

	/**
	 * Start the cycle of a failure.
	 */
	private startRecovery(candidate: ProviderFailureCandidate): void {
		const { failure, failureKey, provider } = candidate;
		const sessionId = this.options.context().sessionId;
		// An empty weekly allowance is not a wait of the cycle: it lasts
		// days, and the human decides what happens. The check comes before
		// the ordinary reset, because the ordinary reset would schedule the
		// work to continue on its own.
		if (this.blockOnWeeklyExhaustion(candidate, sessionId)) return;
		// A real quota reset is a different wait from a transient retry.
		// It remains available even after the four short retries were used.
		if (this.scheduleQuotaReset(candidate, sessionId)) return;
		const outcome = this.options.controller.noteFailure(
			{
				failureKey,
				sessionId,
				provider,
				kind: failure.kind,
				...(failure.window ? { window: failure.window } : {}),
				...(failure.retryAfterMs !== undefined
					? { retryAfterAt: this.now() + failure.retryAfterMs }
					: {}),
			},
			this.options.resetEvidence?.(failure),
		);

		if (outcome.outcome === "scheduled") {
			this.log(
				`Provider recovery attempt ${outcome.attempt}/${this.maxAttempts} at ${new Date(outcome.dueAt).toISOString()} (bound=${outcome.boundBy})`,
			);
			this.scheduleAttempt(outcome.dueAt, outcome.attempt, candidate, sessionId);
			return;
		}

		if (outcome.outcome === "blocked") {
			this.log(
				`Provider recovery exhausted after ${outcome.attempt} attempts`,
			);
			this.registerBlocked(failure, outcome.attempt);
			return;
		}

		this.log(
			`Provider recovery unchanged (${outcome.outcome}), attempt ${outcome.attempt}`,
		);
	}

	/**
	 * Block the work because the weekly allowance of the provider is empty.
	 *
	 * The weekly window lasts days, so no attempt of the cycle reaches its
	 * end. The runtime therefore registers the blocked row and hands the
	 * evidence to the caller, which asks the user what happens. Nothing is
	 * scheduled: the work continues when the user says so, not before.
	 *
	 * The evidence decides, and the evidence has to be fresh. A row of the
	 * mirror that is hours old describes a week that may already have been
	 * paid for.
	 */
	private blockOnWeeklyExhaustion(
		candidate: ProviderFailureCandidate,
		sessionId: string,
	): boolean {
		const { failure, provider } = candidate;
		if (failure.kind !== "usage-exhausted" && failure.kind !== "rate-limit") {
			return false;
		}
		const exhaustion = this.options.weeklyExhaustionEvidence?.(
			failure,
			provider,
		);
		if (!exhaustion) return false;
		// The caller can authorize automatic reset waits. Use the combined
		// selector so another exhausted window with a later reset still wins.
		if (this.options.automaticWeeklyReset && this.scheduleQuotaReset(candidate, sessionId)) {
			this.cancelOverloadResume();
			return true;
		}
		// Every pending resume of the provider dies: a resume that runs
		// while the weekly allowance is empty continues work that the
		// account cannot pay for.
		this.cancelRecoveryAttempt();
		this.cancelOverloadResume();
		this.options.actions.remove(this.options.blockedActionId);
		this.options.actions.register({
			id: this.options.blockedActionId,
			sessionId,
			owner: "provider",
			kind: "retry",
			state: "blocked",
			provider,
			...(failure.code ? { code: failure.code } : {}),
			reason: "weekly quota exhausted; waiting for the user",
		});
		this.log(
			`Provider weekly quota exhausted (${provider}): the work waits for the user`,
		);
		this.options.onWeeklyExhaustion?.(exhaustion);
		return true;
	}

	/**
	 * Count down to the reset of an empty weekly allowance.
	 *
	 * The human asked for it: the harness waits for the reset of the week
	 * plus the buffer of the quota service, and continues then. This is the
	 * only way the work continues after a weekly exhaustion, and the
	 * silence of the human keeps the work paused.
	 */
	scheduleWeeklyReset(resetAt: number, provider?: string): boolean {
		const sessionId = this.options.context().sessionId;
		const now = this.now();
		if (!Number.isFinite(resetAt) || resetAt <= now) return false;
		const dueAt = resetAt + QUOTA_RESET_BUFFER_MS;
		this.cancelRecoveryAttempt();
		this.options.actions.remove(this.options.blockedActionId);
		this.options.actions.register({
			id: this.options.recoveryActionId,
			sessionId,
			owner: "provider-recovery",
			kind: "retry",
			state: "scheduled",
			dueAt,
			...(provider ? { provider } : {}),
			reason: "weekly quota exhausted; waiting for the reset + 10m",
		});
		this.log(
			`Provider weekly quota reset wait until ${new Date(dueAt).toISOString()}`,
		);
		const arm = () => {
			// Node timers longer than roughly 24 days otherwise fire
			// immediately.
			this.recoveryTimer = this.setTimer(async () => {
				if (this.now() < dueAt) {
					arm();
					return;
				}
				this.recoveryTimer = null;
				this.log(`Provider quota reset reached: ${new Date(dueAt).toISOString()}`);
				const decision = decideQuotaExpiry({
					scheduledSessionId: sessionId,
					current: this.options.context(),
				});
				if (decision.action === "cancel") {
					this.options.actions.remove(this.options.recoveryActionId);
					this.log(`Provider quota recovery cancelled: ${decision.reason}`);
					return;
				}
				if (decision.action === "defer") {
					this.deferQuotaRecovery({
						sessionId,
						...(provider ? { provider } : {}),
						dueAt,
						reason: decision.reason,
					});
					return;
				}
				this.options.actions.remove(this.options.recoveryActionId);
				if (provider) {
					this.options.controller.cancel({ sessionId, provider });
				}
				await this.dispatchQuotaRecovery({
					sessionId,
					...(provider ? { provider } : {}),
					dueAt,
				});
			}, Math.min(2_147_483_647, Math.max(0, dueAt - this.now())));
		};
		arm();
		return true;
	}

	/**
	 * Count down to the reset that a capture of the quota observed.
	 *
	 * The countdown is the countdown of the recovery: the same row of the
	 * pending actions, the same timer, the same dispatch. Only the evidence
	 * differs - it comes from a capture of the quota instead of from a
	 * failed request.
	 *
	 * The work waits for the reset of the empty allowance instead of
	 * spending the budget of the short retries on a provider whose account
	 * is blocked, and it does so without waiting for the next rejected
	 * request to prove what the capture already showed.
	 */
	scheduleQuotaResetFromCapture(provider: string): boolean {
		const normalized = normalizeProviderIdentity(provider);
		const pending = this.options.actions.get(this.options.recoveryActionId);
		const pendingProvider = pending?.provider;
		if (
			pendingProvider &&
			normalizeProviderIdentity(pendingProvider) !== normalized
		) {
			// The recovery of another provider owns the timer. Its countdown
			// must not be replaced by the countdown of this one.
			this.log(
				`Provider quota reset not scheduled: the recovery of ${pendingProvider} is pending`,
			);
			return false;
		}
		const evidence = this.options.captureResetEvidence?.(normalized);
		const now = this.now();
		if (!evidence || !this.validResetEvidence(evidence, normalized, now)) {
			return false;
		}
		const buffer = this.resetBufferMs();
		return this.armQuotaReset({
			provider: normalized,
			evidence,
			dueAt: evidence.resetAt + buffer,
			sessionId: this.options.context().sessionId,
			invalidate: { sessionId: this.options.context().sessionId, provider: normalized },
			reason: this.resetReason(evidence, buffer),
			recheck: () => this.scheduleQuotaResetFromCapture(normalized),
		});
	}

	/**
	 * The buffer between the reset and the probe that follows it.
	 */
	private resetBufferMs(): number {
		const configured = this.options.quotaResetBufferMs;
		return typeof configured === "number" && Number.isFinite(configured)
			? Math.max(0, configured)
			: QUOTA_RESET_BUFFER_MS;
	}

	/**
	 * Is the evidence of this provider, fresh, and ahead of the clock?
	 *
	 * The evidence carries its own identity and its own observation time,
	 * so a stale or foreign reset cannot become the deadline of a probe.
	 */
	private validResetEvidence(
		evidence: RecoveryResetEvidence,
		provider: string,
		now: number,
	): boolean {
		if (
			normalizeProviderIdentity(evidence.provider) !==
			normalizeProviderIdentity(provider)
		) {
			return false;
		}
		if (!Number.isFinite(evidence.resetAt) || evidence.resetAt <= now) return false;
		if (!Number.isFinite(evidence.observedAt) || evidence.observedAt > now) return false;
		return now - evidence.observedAt <= MAX_RESET_EVIDENCE_AGE_MS;
	}

	/**
	 * The text of the row of the countdown.
	 */
	private resetReason(evidence: RecoveryResetEvidence, buffer: number): string {
		return buffer === 0
			? `${evidence.window} quota exhausted; waiting for reset`
			: `${evidence.window} quota exhausted; waiting for reset + ${Math.round(buffer / 60_000)}m`;
	}

	/**
	 * Arm the countdown of a quota reset.
	 *
	 * There is one countdown: the row of the pending actions, the timer and
	 * the dispatch are the ones of the recovery, whether the evidence came
	 * from a failed request or from a capture of the quota.
	 *
	 * At the deadline the evidence is read again. A window that is still
	 * empty and that names a later reset waits for that later reset, and a
	 * window that is not empty any more leaves the work one bounded probe.
	 */
	private armQuotaReset(params: {
		provider: string;
		evidence: RecoveryResetEvidence;
		dueAt: number;
		sessionId: string;
		invalidate: { sessionId: string; provider?: string };
		code?: string;
		reason: string;
		recheck: () => boolean;
	}): boolean {
		const {
			provider,
			evidence,
			dueAt,
			sessionId,
			invalidate,
			code,
			reason,
			recheck,
		} = params;
		const existing = this.options.actions.get(this.options.recoveryActionId);
		if (this.recoveryTimer !== null && existing?.dueAt === dueAt && existing.provider === provider) return true;
		this.cancelRecoveryAttempt();
		this.cancelOverloadResume();
		this.options.controller.invalidatePending(invalidate);
		this.options.actions.remove(this.options.blockedActionId);
		this.options.actions.register({
			id: this.options.recoveryActionId,
			sessionId,
			owner: "provider-recovery",
			kind: "retry",
			state: "scheduled",
			dueAt,
			provider,
			...(code ? { code } : {}),
			reason,
		});
		this.log(`Provider quota reset wait until ${new Date(dueAt).toISOString()} (${evidence.window})`);
		const arm = () => {
			// Node timers longer than roughly 24 days otherwise fire immediately.
			this.recoveryTimer = this.setTimer(async () => {
				if (this.now() < dueAt) { arm(); return; }
				this.recoveryTimer = null;
				// The deadline is an event of the work: the log names it,
				// because a countdown that ends without a word leaves the user
				// with a pause they cannot explain.
				this.log(`Provider quota reset reached: ${new Date(dueAt).toISOString()}`);
				// The action of the pending actions stays until the decision is
				// made. A recovery that is decided against is removed, and a
				// recovery that waits keeps its row: the row is the only place
				// where the user can see that the work waits for the quota.
				const decision = decideQuotaExpiry({
					scheduledSessionId: sessionId,
					current: this.options.context(),
				});
				if (decision.action === "cancel") {
					this.options.actions.remove(this.options.recoveryActionId);
					this.log(`Provider quota recovery cancelled: ${decision.reason}`);
					return;
				}
				if (decision.action === "defer") {
					this.deferQuotaRecovery({
						sessionId,
						provider,
						...(code ? { code } : {}),
						dueAt,
						reason: decision.reason,
					});
					return;
				}
				// A newly observed exhausted window may have a later reset.
				if (recheck()) return;
				this.options.actions.remove(this.options.recoveryActionId);
				// The reset itself does not prove success. Give the request a
				// fresh bounded budget if it still fails after this one probe.
				this.options.controller.cancel({ sessionId, provider });
				await this.dispatchQuotaRecovery({
					sessionId,
					provider,
					...(code ? { code } : {}),
					dueAt,
				});
			}, Math.min(2_147_483_647, Math.max(0, dueAt - this.now())));
		};
		arm();
		this.options.onQuotaResetScheduled?.(evidence, dueAt);
		return true;
	}

	/**
	 * Count down to the reset that a failed request and a fresh capture
	 * identified together.
	 */
	private scheduleQuotaReset(candidate: ProviderFailureCandidate, sessionId: string): boolean {
		const { failure, provider } = candidate;
		if (failure.kind !== "usage-exhausted" && failure.kind !== "rate-limit") return false;
		const evidence = this.options.quotaResetEvidence?.(failure, provider);
		const now = this.now();
		if (!evidence || !this.validResetEvidence(evidence, provider, now)) return false;
		const buffer = this.resetBufferMs();
		const dueAt = Math.max(evidence.resetAt + buffer, now + (failure.retryAfterMs ?? 0));
		return this.armQuotaReset({
			provider,
			evidence,
			dueAt,
			sessionId,
			invalidate: { sessionId },
			...(failure.code ? { code: failure.code } : {}),
			reason: this.resetReason(evidence, buffer),
			recheck: () => this.scheduleQuotaReset(candidate, sessionId),
		});
	}

	/**
	 * The number of attempts the cycle allows.
	 */
	private get maxAttempts(): number {
		return this.options.maxAttempts;
	}

	/**
	 * Register the row of a blocked provider.
	 */
	private registerBlocked(failure: ProviderFailure, attempt: number): void {
		const action: PendingAction = {
			id: this.options.blockedActionId,
			sessionId: this.options.context().sessionId,
			owner: "provider",
			kind: "retry",
			state: "blocked",
			...(failure.provider ? { provider: failure.provider } : {}),
			...(failure.code ? { code: failure.code } : {}),
			reason: `recovery attempts exhausted (${attempt}/${this.maxAttempts})`,
		};
		this.options.actions.register(action);
	}

	/**
	 * Start the timer of an attempt of the cycle.
	 */
	private scheduleAttempt(
		dueAt: number,
		attempt: number,
		candidate: ProviderFailureCandidate,
		sessionId: string,
	): void {
		const { failure } = candidate;
		this.cancelRecoveryAttempt();
		this.options.actions.register({
			id: this.options.recoveryActionId,
			sessionId,
			owner: "provider-recovery",
			kind: "retry",
			state: "scheduled",
			dueAt,
			attempt,
			maxAttempts: this.maxAttempts,
			...(failure.provider ? { provider: failure.provider } : {}),
			...(failure.code ? { code: failure.code } : {}),
			reason: failure.reason,
		});
		const delayMs = Math.max(0, dueAt - this.now());
		this.recoveryTimer = this.setTimer(async () => {
			this.recoveryTimer = null;
			// The row leaves when the attempt runs: a countdown must not stay
			// at 00:00.
			this.options.actions.remove(this.options.recoveryActionId);
			if (!mayDispatchResume({ scheduledSessionId: sessionId, current: this.options.context() }).allowed) return;
			// Quota may have become exhausted while a short retry counted down.
			if (this.scheduleQuotaReset(candidate, sessionId)) return;
			await this.dispatchIfOwned(sessionId, "provider-recovery");
		}, delayMs);
	}

	/**
	 * Schedule the overload resume.
	 *
	 * The executor of the overload owns the timer and the budget, so
	 * every overload shares them: one countdown, one resume, and the same
	 * limit of attempts. A compaction that fails with the same overload is
	 * such an overload - it is a request of its own, and it fails with the
	 * same number - so it comes here too.
	 *
	 * The method returns whether a countdown was armed. A refusal - the
	 * budget is spent, or the user cancelled the delay - is not a silent
	 * one: the caller reports it.
	 */
	scheduleOverloadResume(): boolean {
		const limit = this.options.overloadMaxAttempts ?? 3;
		if (this.overloadAttempts >= limit) {
			this.log(
				`Provider overload resume not scheduled: ${this.overloadAttempts}/${limit} attempts used`,
			);
			return false;
		}
		this.cancelOverloadResume();
		this.overloadAttempts += 1;
		const delayMs = this.options.overloadDelayMs?.() ?? 60_000;
		const sessionId = this.options.context().sessionId;
		this.options.actions.register({
			id: this.options.overloadActionId,
			sessionId,
			owner: "provider-overload",
			kind: "retry",
			state: "scheduled",
			dueAt: this.now() + delayMs,
			attempt: this.overloadAttempts,
			reason: "the provider is overloaded",
		});
		this.overloadTimer = this.setTimer(async () => {
			this.overloadTimer = null;
			this.options.actions.remove(this.options.overloadActionId);
			await this.dispatchIfOwned(sessionId, "provider-overload");
		}, delayMs);
		return true;
	}

	/**
	 * Cancel the pending attempt of the cycle.
	 */
	private cancelRecoveryAttempt(): void {
		if (this.recoveryTimer !== null) {
			this.clearTimer(this.recoveryTimer);
			this.recoveryTimer = null;
		}
		this.options.actions.remove(this.options.recoveryActionId);
	}

	/**
	 * Cancel the pending overload resume.
	 */
	private cancelOverloadResume(): void {
		if (this.overloadTimer !== null) {
			this.clearTimer(this.overloadTimer);
			this.overloadTimer = null;
		}
		this.options.actions.remove(this.options.overloadActionId);
	}

	/**
	 * Dispatch a resume, but only while it still owns the session.
	 *
	 * The ownership is checked at the moment of the dispatch, not at the
	 * moment of the scheduling: the user may pause the work while the
	 * countdown runs.
	 *
	 * The method reports why a dispatch did not happen, so that a caller which
	 * can wait keeps the recovery instead of losing it.
	 */
	private async dispatchRecovery(
		sessionId: string,
		reason: string,
	): Promise<{ dispatched: boolean; reason: string }> {
		const decision = mayDispatchResume({
			scheduledSessionId: sessionId,
			current: this.options.context(),
		});
		if (decision.allowed === false) {
			this.log(`Resume skipped (${reason}): ${decision.reason}`);
			return { dispatched: false, reason: decision.reason };
		}
		let outcome: void | ProviderRecoveryDispatchResult;
		try {
			outcome = await this.options.dispatch(reason);
		} catch (error) {
			const detail = error instanceof Error ? error.message : String(error);
			this.log(`Resume failed (${reason}): ${detail}`);
			return { dispatched: false, reason: `the dispatch failed: ${detail}` };
		}
		if (outcome && typeof outcome === "object" && outcome.dispatched === false) {
			this.log(`Resume refused (${reason}): ${outcome.reason}`);
			return { dispatched: false, reason: outcome.reason };
		}
		return { dispatched: true, reason: "" };
	}

	/**
	 * Dispatch a resume of the cycle, and forget it when the session took it
	 * away in the meantime.
	 */
	private async dispatchIfOwned(sessionId: string, reason: string): Promise<void> {
		await this.dispatchRecovery(sessionId, reason);
	}
	/**
	 * Dispatch the recovery of a quota that reached its deadline.
	 *
	 * The dispatch is claimed: a recovery that was dispatched once is not
	 * dispatched again by a second timer event, a second capture or a
	 * second reconsideration. A dispatch that is refused keeps the recovery
	 * instead of losing it, and the row of the pending action stays visible
	 * while it waits.
	 */
	private async dispatchQuotaRecovery(params: {
		sessionId: string;
		provider?: string;
		code?: string;
		dueAt?: number;
	}): Promise<boolean> {
		const claim = this.quotaRecoveryClaim(params);
		if (this.quotaDispatchClaims.has(claim)) {
			// The recovery of this deadline ran already. A duplicate timer
			// event, a second capture or a second reconsideration must not
			// launch it a second time.
			this.log("Provider quota recovery already dispatched for this deadline");
			return false;
		}
		if (this.quotaDispatchInFlight) {
			// Another dispatch runs right now. The recovery waits instead of
			// racing it.
			this.deferQuotaRecovery({
				sessionId: params.sessionId,
				...(params.provider ? { provider: params.provider } : {}),
				...(params.code ? { code: params.code } : {}),
				...(params.dueAt !== undefined ? { dueAt: params.dueAt } : {}),
				reason: "another dispatch of the recovery runs right now",
			});
			return false;
		}
		this.quotaDispatchInFlight = true;
		try {
			const outcome = await this.dispatchRecovery(params.sessionId, "provider-recovery");
			if (!outcome.dispatched) {
				// The dispatch was refused: the recovery of the quota is still
				// owed, and it waits for the next chance.
				this.deferQuotaRecovery({
					sessionId: params.sessionId,
					...(params.provider ? { provider: params.provider } : {}),
					...(params.code ? { code: params.code } : {}),
					...(params.dueAt !== undefined ? { dueAt: params.dueAt } : {}),
					reason: outcome.reason,
				});
				return false;
			}
			this.rememberQuotaDispatch(claim);
			return true;
		} finally {
			this.quotaDispatchInFlight = false;
		}
	}
	/**
	 * The identity of a recovery of a quota.
	 *
	 * The identity names the session, the provider and the deadline. Two
	 * recoveries with the same identity are the same recovery.
	 */
	private quotaRecoveryClaim(params: {
		sessionId: string;
		provider?: string;
		dueAt?: number;
	}): string {
		return `${params.sessionId}|${params.provider ?? ""}|${params.dueAt ?? ""}`;
	}
	/**
	 * Remember that a recovery ran already.
	 *
	 * The claims are bounded: only the recent ones are kept, and a claim
	 * that fell out of the window does not block a new recovery.
	 */
	private rememberQuotaDispatch(claim: string): void {
		this.quotaDispatchClaims.add(claim);
		while (this.quotaDispatchClaims.size > MAX_QUOTA_DISPATCH_CLAIMS) {
			const oldest = this.quotaDispatchClaims.values().next();
			if (oldest.done) break;
			this.quotaDispatchClaims.delete(oldest.value);
		}
	}

	/**
	 * Write to the log of the runtime.
	 */
	private log(message: string): void {
		this.options.log?.(message);
	}
}
