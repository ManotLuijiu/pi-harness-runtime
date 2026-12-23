import type { TodoHistoryEntry, TodoItem, TodoContext, TodoProvider } from "./todo-provider.js";
import { createTodoProvider } from "./todo-provider.js";
import {
	buildReconciliationRequest,
	buildTodoReconciliationBlock,
	reconcileTodos,
	reconciliationCounts,
	reconciliationFingerprint,
	todoReconciliationItems,
	type ReconciliationCounts,
	type ReconciliationItem,
	type TodoReconciliationItem,
} from "./todo-reconciliation.js";
import {
	buildValidationSteerSuffix,
	formatDuration,
	parseValidationPlan,
	validationBudgetStatus,
	type ValidationBudgetStatus,
	type ValidationState,
} from "./validation-plan.js";
import type { ValidationLedger } from "./validation-ledger.js";
import { orderByPriority } from "./priority-scheduling.js";

/**
 * Simple debug logger that writes to file, not stdout
 */
const DEBUG_LOG_FILE = "/tmp/pi-harness-debug.log";

/**
 * Watchdog for a dispatch that never settles.
 *
 * A hanging dispatch (a dead transport, a promise that is never resolved) must
 * not block every later continuation: after this timeout the in-flight guard
 * is released so the next decision can try again.
 */
const INFLIGHT_TIMEOUT_MS = 60_000;
function debugLog(component: string, ...args: unknown[]): void {
	try {
		const timestamp = new Date().toISOString();
		const msg = `[${timestamp}] [${component}] ${args.map(a => String(a)).join(" ")}\n`;
		import("node:fs").then(({ appendFileSync }) => {
			appendFileSync(DEBUG_LOG_FILE, msg);
		}).catch(() => {});
	} catch {
		// Silently fail
	}
}

/**
 * Continuation configuration
 */
/**
 * When a guard release arrives while a dispatch is on the wire, the release is
 * dropped (it belongs to the turn that was already running). The guard then
 * stays armed until the safety-net timeout - which would stall the
 * auto-continue for minutes. It is released shortly after instead.
 */
const GUARD_RELEASE_AFTER_DROP_MS = 1000;

/**
 * The counter of the pauses of the process.
 *
 * The epoch of a pause is unique in the process: a pause of a new session
 * never carries the epoch of a pause of an old one, so a caller that
 * remembers an epoch can tell its own pause from every other one.
 */
let pauseEpochCounter = 0;

/**
 * The context of an advisory message.
 *
 * The fields are known: they name the reason of the advisory, the
 * generation of the request it belongs to and the source that produced
 * it.
 *
 * The source names the subsystem the observation comes from. It does not
 * change the guards: an advisory from the store and an advisory from the
 * exploration are both observations, and both of them wait for the same
 * safe boundary. The source only says which one it is, so the transport
 * can tell the traffic of one subsystem from the traffic of another.
 */
export interface AdvisoryMeta {
	/** The reason of the advisory, in the vocabulary of its source. */
	reason?: string;
	/** The generation of the request the advisory belongs to. */
	requestGeneration?: string;
	/**
	 * The subsystem the advisory comes from.
	 *
	 * The default is the exploration guard, because that is the source
	 * that existed before the field did.
	 */
	source?: string;
}

/**
 * The source of an advisory that comes from the exploration guard.
 */
export const ADVISORY_SOURCE_EXPLORATION_GUARD = "exploration-guard";

/**
 * The source of an advisory that comes from the bd handoff watcher.
 *
 * The name is the identity of the traffic: the transport gives it a
 * custom type of its own, so a handoff is never mistaken for an
 * exploration, and neither of them is mistaken for a request of the
 * human.
 */
export const ADVISORY_SOURCE_BD_HANDOFF = "bd-handoff";

/**
 * The source of an advisory that comes from the reconciliation checkpoint.
 *
 * The name is the identity of the traffic: the transport gives it a custom
 * type of its own, so a checkpoint is never mistaken for an exploration, a
 * handoff or a request of the human.
 */
export const ADVISORY_SOURCE_TODO_RECONCILIATION = "todo-reconciliation";

export interface ContinuationConfig {
	/** Dispatch function to send messages to the agent (required) */
	dispatch: (content: string) => Promise<void>;
	/**
	 * The dispatch of an advisory message.
	 *
	 * An advisory is not the continuation of a task: it is an observation
	 * that the caller wants the agent to see. It goes through the same
	 * guards as a continuation, so it never forces a turn.
	 *
	 * Without this hook the advisory uses the ordinary dispatch.
	 */
	advisoryDispatch?: (content: string, meta?: AdvisoryMeta) => Promise<void>;
	/** Minimum wait before Jev fallback (ms) */
	jevFallbackMinWaitMs?: number;
	/** Threshold for routine continuation */
	routineThreshold?: number;
	/** Max steer attempts per session */
	maxSteerAttempts?: number;
	/** Enable Jev for ambiguous cases */
	enableJev?: boolean;
	/** Injectable todo provider (defaults to the pi-backed provider) */
	todoProvider?: TodoProvider;
	/**
	 * How long a dispatched continuation may stay "queued" before the guard is
	 * released automatically. Guards are normally released when the agent turn
	 * settles; this is the safety net for a lost settle event.
	 */
	guardReleaseTimeoutMs?: number;
	/**
	 * How long the guard stays armed after a guard release was DROPPED
	 * (it arrived while a dispatch was on the wire). Without this the guard
	 * would stay armed for the full `guardReleaseTimeoutMs` safety net and
	 * the auto-continue would stall for minutes.
	 */
	guardReleaseAfterDropMs?: number;
	/**
	 * Max successful dispatches per session across all items.
	 *
	 * The per-item budget (`maxSteerAttempts`) is reset when the work item
	 * changes, so alternating between two items would never exhaust it. This
	 * session-wide cap bounds such a run.
	 */
	maxTotalSteerAttempts?: number;
	/**
	 * How long the circuit breaker stays open after repeated send failures.
	 *
	 * After the cooldown a single trial dispatch is allowed again.
	 */
	circuitBreakerCooldownMs?: number;
	/**
	 * How many consecutive send failures open the circuit breaker.
	 */
	maxConsecutiveFailures?: number;
	/**
	 * How long a dispatch may stay on the wire before the in-flight guard is
	 * force-released.
	 *
	 * A dispatch that never settles must not block every later continuation.
	 */
	inFlightTimeoutMs?: number;
	/**
	 * Ledger of validation runs.
	 *
	 * When a ledger is wired, the controller knows which tier already ran and
	 * whether the final tier is still pending, and it can pause an item whose
	 * declared time budget is spent.
	 */
	validationLedger?: ValidationLedger;
}

/**
 * What a dispatch wants to send.
 *
 * A dispatch may also abort: the message builder returns the reason and the
 * dispatch is dropped before anything is put on the wire.
 */
type DispatchPayload = { send: string } | { abort: string };

/**
 * The owner of a pause.
 *
 * One flag cannot carry the truth about a pause. A pause that the human set
 * is a decision of the human, and only an explicit resume of the human clears
 * it. A pause that waits for an answer is a wait, and the wait is over when
 * the answer arrives.
 *
 * The owner says which of the two a pause is, so a caller that wants to
 * continue the work can tell a real stop from a wait that is over.
 */
export type PauseOwner = "user" | "question" | "refusal";
/**
 * How strong an owner is.
 *
 * The order says which pause keeps the latch when another one arrives. A
 * stop of the human is the strongest: nothing internal replaces it. A
 * refusal is stronger than a wait for an answer: a refusal waits for a
 * human, so an answer must not release it.
 */
const PAUSE_OWNER_STRENGTH = {
	question: 1,
	refusal: 2,
	user: 3,
} satisfies Record<PauseOwner, number>;

/**
 * Continuation state
 */
export interface ContinuationState {
	sessionId: string;
	generation: number;
	todoRevision: number;
	currentItemId: number | null;
	nextItemId: number | null;
	lastMessageId: string | null;
	continuationQueued: boolean;
	userPaused: boolean;
	explicitPause: boolean;  // True when user explicitly paused
	/**
	 * The owner of the current explicit pause.
	 *
	 * `null` means that there is no explicit pause. The owner is what tells a
	 * stop of the human (`user`) apart from a wait for an answer (`question`),
	 * and a wait that is over must not keep the work frozen.
	 */
	pauseOwner: PauseOwner | null;
	/**
	 * The number of pauses of this request.
	 *
	 * The epoch says which pause is the current one. A pause that belongs
	 * to a refusal of the judge is not the pause the user set afterwards,
	 * and only the epoch tells the two apart.
	 */
	pauseEpoch: number;
	/**
	 * The epoch of the explicit pause.
	 *
	 * The explicit pause and the temporary pause are two pauses, and each
	 * of them has its own epoch: a temporary pause that came after an
	 * explicit one is the newer pause, and it is the one that is active.
	 */
	explicitPauseEpoch: number;
	/** The epoch of the temporary pause. */
	tempPauseEpoch: number;
	lastSteerMessage: string | null;
	steerAttemptsForCurrentItem: number;
	lastItemContinued: number | null;
	lastEvaluationResult: string | null;
}

/**
 * Outcome of a steer attempt
 */
export interface SteerResult {
	/** True when the continuation message was actually handed to the agent */
	dispatched: boolean;
	/** Why the dispatch was skipped (only set when dispatched is false) */
	reason?: string;
	/** Attempt counter for the item (successful dispatches only) */
	attempts: number;
	/** Number of dispatches that were blocked by a guard */
	blockedDispatches: number;
}

/**
 * Result of a guarded dispatch.
 *
 * `blocked` distinguishes the two reasons a dispatch does not happen:
 * a guard skipped it (session busy, paused, duplicate, item completed) or
 * the send itself failed. A blocked dispatch is counted separately and never
 * consumes the attempt budget.
 */
export interface GuardedDispatchResult {
	/** True when the continuation message was actually handed to the agent */
	dispatched: boolean;
	/** Why the dispatch did not happen (only set when dispatched is false) */
	reason?: string;
	/** True when a guard skipped the dispatch, false when the send itself failed */
	blocked: boolean;
}

/**
 * Continuation result
 */
export interface ContinuationResult {
	action: "continue" | "stop" | "blocked" | "ask";
	nextItemId?: number;
	question?: string;
	reason?: string;
	/** Budget status of the item the decision was about. */
	budget?: ValidationBudgetStatus;
}

/**
 * Todo-Driven Continuation Controller
 *
 * Evaluates todo state on agent_settled and determines next action.
 */
/**
 * The result of the reconciliation checkpoint.
 *
 * An unknown list is reported as unknown: it is never an empty list, and
 * it is never a reason to close anything.
 */
export interface ReconciliationCheckpointResult {
	/** The checkpoint was delivered to the agent. */
	dispatched: boolean;
	/** Why the checkpoint was not delivered. */
	reason?: string;
	/** The list could not be read: its state is unknown. */
	unknown?: boolean;
	/** The counts of the open work, when the list could be read. */
	counts?: ReconciliationCounts;
	/** The open work, when the list could be read. */
	open?: ReconciliationItem[];
}

/**
 * The state of the reconciliation of a request.
 *
 * A list that could not be read is UNKNOWN: the provider answers with an
 * empty list when it fails, and an unknown list is never an empty one.
 */
export type ReconciliationState =
	| { state: "unknown"; reason: string }
	| { state: "empty" }
	| {
			state: "ready";
			open: ReconciliationItem[];
			counts: ReconciliationCounts;
			fingerprint: string;
			message: string;
	  };

/**
 * The message of the reconciliation checkpoint, with its counts.
 *
 * The boundary of the host delivers the message itself: it appends the
 * message to the session and runs one more request, so the agent sees the
 * checkpoint as the input of that request.
 */
export interface ReconciliationCheckpointDraft {
	/** The message the agent has to act on. */
	message: string;
	/** The counts of the open work. */
	counts: ReconciliationCounts;
	/** The fingerprint of the open work and its evidence. */
	fingerprint: string;
}

export class TodoContinuationController {
	private ctx: TodoContext;
	private config: Required<ContinuationConfig>;
	private todoProvider: TodoProvider;

	/**
	 * How long a dispatched continuation may stay queued before the guard is
	 * released automatically (safety net for a lost agent_settled event).
	 */
	private guardReleaseTimeoutMs: number;
	/** Delay before the guard is released after a dropped mid-dispatch release */
	private guardReleaseAfterDropMs: number;

	private state: ContinuationState = {
		sessionId: "",
		generation: 0,
		todoRevision: 0,
		currentItemId: null,
		nextItemId: null,
		lastMessageId: null,
		continuationQueued: false,
		userPaused: false,
		explicitPause: false,
		pauseOwner: null,
		pauseEpoch: 0,
		explicitPauseEpoch: 0,
		tempPauseEpoch: 0,
		lastSteerMessage: null,
		steerAttemptsForCurrentItem: 0,
		lastItemContinued: null,
		lastEvaluationResult: null,
	};

	/**
	 * A fresh epoch for a pause.
	 *
	 * The counter belongs to the process, not to a controller: an epoch of
	 * one session must never be the epoch of another one, or a pause of
	 * the new session would look like the pause of an old refusal.
	 */
	private _nextPauseEpoch(): number {
		pauseEpochCounter += 1;
		return pauseEpochCounter;
	}

	private _inFlightSeq: number | null = null;  // Sequence number of the active dispatch (null = idle)
	private _dispatchSeq = 0;  // Monotonic counter for every dispatch attempt
	private _guardTimer: ReturnType<typeof setTimeout> | null = null;
	private _blockedDispatches = 0;  // Dispatches skipped by a guard (do NOT consume the attempt budget)
	private _pendingGuardRelease: string | null = null;  // Guard release requested while a dispatch was in flight
	private _cancelRequested = false;  // clearQueue()/pause() called while a dispatch was in flight
	private _lastDroppedGuardRelease: string | null = null;  // Reason of the last dropped mid-dispatch release
	private _stalledItemId: number | null = null;  // Item of a dispatch that was force-released by the watchdog
	private _consecutiveFailures = 0;  // Failed sends in a row (circuit breaker)
	private _maxConsecutiveFailures = 3;  // Failed sends tolerated before the breaker opens
	private _lastFailureAt = 0;  // Timestamp of the last failed send (circuit breaker cooldown)
	private _circuitBreakerCooldownMs = 5 * 60 * 1000;  // How long the breaker stays open
	private _inFlightTimeoutMs = INFLIGHT_TIMEOUT_MS;  // Watchdog for a hanging dispatch
	private _attemptsByItem = new Map<number, number>();  // Successful dispatches per item
	private _itemStartedAt = new Map<number, number>();  // First continuation of an item (elapsed-time budget)
	private _totalAttempts = 0;  // Successful dispatches in this session (runaway guard)
	private _maxTotalSteerAttempts = 9;  // Session-wide cap on successful dispatches
	private _disposed = false;  // Set on shutdown: no dispatch and no timer may act anymore
	private _validationLedger?: ValidationLedger;  // Optional ledger of validation runs
	/** The session and generation the reconciliation block was last sent for */
	private _reconciliationSentFor: string | null = null;
	/**
	 * The session and generation the agent was told about the list.
	 *
	 * The harness owns the reminder of a request: when it told the agent
	 * about the state of the list, the legacy block of this controller
	 * stands down for that generation, so the agent is not told twice
	 * about the same state.
	 */
	private _reconciliationToldFor: string | null = null;
	/** True when a reconciliation was requested for the current generation */
	private _reconciliationRequested = false;
	/**
	 * The fingerprint of the open work the agent was asked to reconcile.
	 *
	 * The checkpoint asks again when the work or its evidence moved, and
	 * it does not ask again for the very same state: a repeated request is
	 * a request nobody reads.
	 */
	private _reconciliationFingerprint: string | null = null;

	/** True while a dispatch is on the wire */
	private get inFlight(): boolean {
		return this._inFlightSeq !== null;
	}

	constructor(ctx: TodoContext, config?: ContinuationConfig) {
		this.ctx = ctx;
		this.todoProvider = config?.todoProvider ?? createTodoProvider(ctx);
		this.guardReleaseTimeoutMs = config?.guardReleaseTimeoutMs ?? 5 * 60 * 1000;
		this.guardReleaseAfterDropMs = config?.guardReleaseAfterDropMs ?? GUARD_RELEASE_AFTER_DROP_MS;
		this._circuitBreakerCooldownMs = config?.circuitBreakerCooldownMs ?? 5 * 60 * 1000;
		this._maxConsecutiveFailures = config?.maxConsecutiveFailures ?? 3;
		this._inFlightTimeoutMs = config?.inFlightTimeoutMs ?? INFLIGHT_TIMEOUT_MS;
		this._validationLedger = config?.validationLedger;
		this.config = {
			jevFallbackMinWaitMs: 5 * 60 * 1000, // 5 minutes
			routineThreshold: 0.7,
			maxSteerAttempts: 3,
			enableJev: true,
			...config,
		} as Required<ContinuationConfig>;
		this._maxTotalSteerAttempts =
			config?.maxTotalSteerAttempts ?? this.config.maxSteerAttempts * 3;
	}

	/**
	 * Successful dispatches recorded for an item.
	 *
	 * The budget is per item: switching to a different item starts a fresh
	 * budget for that item, but the session-wide cap (`maxTotalSteerAttempts`)
	 * still bounds an alternating run.
	 */
	private attemptsFor(itemId: number): number {
		return this._attemptsByItem.get(itemId) ?? 0;
	}

	/**
	 * Elapsed work time on an item, measured from the first continuation.
	 *
	 * `undefined` means the item was never continued, so no elapsed time can
	 * be reported yet.
	 */
	private elapsedForItem(itemId: number): number | undefined {
		const startedAt = this._itemStartedAt.get(itemId);
		if (startedAt === undefined) return undefined;
		return Date.now() - startedAt;
	}

	/**
	 * Remember when work on an item started (first continuation only).
	 */
	private markItemStarted(itemId: number): void {
		if (!this._itemStartedAt.has(itemId)) this._itemStartedAt.set(itemId, Date.now());
	}

	/**
	 * The validation state of an item, read from the ledger.
	 *
	 * `undefined` when no ledger is wired: the caller then falls back to the
	 * declared plan alone.
	 */
	private validationStateFor(item: TodoItem | undefined): ValidationState | undefined {
		if (!item || !this._validationLedger) return undefined;
		return this._validationLedger.stateFor(item);
	}

	/**
	 * The key of the current request: the session and the generation.
	 *
	 * A new request (a new generation) asks for the reconciliation again.
	 */
	private reconciliationKey(): string {
		return `${this.state.sessionId}#${this.state.generation}`;
	}

	/**
	 * The reconciliation block for the open items of the list.
	 *
	 * The block is empty when nothing is open, and it is not repeated for the
	 * same generation: a reminder that is repeated on every continuation is a
	 * reminder nobody reads. A requested reconciliation (an item that was
	 * reported complete while it is still open) asks again.
	 */
	private reconciliationBlockFor(items: TodoItem[]): string {
		const open = this.reconciliationStateFor(items);
		if (open.length === 0) return "";
		// The agent was already told about the list of this request: the
		// block would be a second reminder for the same state.
		if (this._reconciliationToldFor === this.reconciliationKey()) {
			return "";
		}
		if (!this._reconciliationRequested && this._reconciliationSentFor === this.reconciliationKey()) {
			return "";
		}
		return buildTodoReconciliationBlock(open);
	}

	/**
	 * The budget status of an item.
	 *
	 * Only a declared `budgetMinutes` arms a budget - the harness never
	 * invents one, because an invented budget could pause legitimate work.
	 */
	private budgetStatusFor(item: TodoItem | undefined): ValidationBudgetStatus {
		const plan = parseValidationPlan(item);
		return validationBudgetStatus(plan, item ? this.elapsedForItem(item.id) : undefined);
	}

	/**
	 * The reason reported when an item ran out of its declared time budget.
	 */
	private budgetAbortReason(item: TodoItem, budget: ValidationBudgetStatus): string {
		const spent = formatDuration(budget.elapsedMs ?? 0);
		const total = formatDuration(budget.budgetMs ?? 0);
		return `budget exhausted for task ${item.id} (${spent} of ${total}) - pausing at a safe boundary`;
	}

	/**
	 * The gate that holds an item back, when one of the gates of the item
	 * is closed.
	 *
	 * The steer attempts of the item and the declared budget of the item
	 * are the gates of the item: an item that spent them may not continue.
	 * The gates run before the priority, so the work of the other items
	 * still moves while this one waits at its safe boundary.
	 */
	private gateOfItem(item: TodoItem): "attempts" | "budget" | undefined {
		if (this.attemptsFor(item.id) >= this.config.maxSteerAttempts) {
			return "attempts";
		}
		if (this.budgetStatusFor(item).exhausted) {
			return "budget";
		}
		return undefined;
	}

	/**
	 * True while the circuit breaker forbids a send.
	 *
	 * After the cooldown a single trial dispatch is allowed again, so a
	 * transient transport outage does not stop auto-continue forever.
	 */
	private breakerOpen(): boolean {
		if (this._consecutiveFailures < this._maxConsecutiveFailures) return false;
		return Date.now() - this._lastFailureAt < this._circuitBreakerCooldownMs;
	}

	/**
	 * Check if continuation is allowed (not paused, session idle)
	 */
	private canContinue(): boolean {
		// Only an explicit pause blocks the continuation. A temporary pause
		// (user input) is honoured as well - it is cleared by the next
		// decision that is not racing with a running dispatch.
		if (this.state.explicitPause) {
			debugLog("TodoContinuation", "Explicitly paused, not continuing");
			return false;
		}
		if (this.state.userPaused) {
			// NOTE: the temporary pause is auto-cleared by the next decision
			// (see decide()), so this branch only triggers while a dispatch is
			// in flight and the pause was raised after that decision.
			debugLog("TodoContinuation", "User input pending, not continuing");
			return false;
		}
		if (this.ctx.isIdle?.() === false) {
			debugLog("TodoContinuation", "Session not idle, not continuing");
			return false;
		}
		if (this.ctx.hasPendingMessages?.()) {
			debugLog("TodoContinuation", "Pending messages, not continuing");
			return false;
		}
		return true;
	}

	/**
	 * The work is paused until it is resumed explicitly.
	 *
	 * The owner says who asked for the pause. The default is the human: a
	 * pause that nobody classified belongs to the human, and a pause of the
	 * human is never released by anything but an explicit resume.
	 *
	 * A pause that is already there is not downgraded by a later one. A
	 * stop of the human stays a stop of the human, and a refusal of the
	 * judge stays a refusal of the judge: an internal wait that comes
	 * later may not turn either of them into something that an answer
	 * releases. The stronger owner keeps the latch and keeps its epoch.
	 *
	 * The method returns the epoch of the pause that is in effect after the
	 * call. A caller that owns the pause remembers that epoch and uses it
	 * to release exactly that pause later.
	 */
	explicitPause(owner: PauseOwner = "user"): number {
		debugLog("TodoContinuation", `Explicit pause requested (${owner})`);
		// The human is the strongest owner: a pause of the human is never
		// replaced by an internal pause. A refusal is stronger than a
		// question: a refusal waits for a human, and an answer of a
		// question must not release it.
		const stronger =
			this.state.explicitPause &&
			this.state.pauseOwner !== null &&
			(PAUSE_OWNER_STRENGTH[this.state.pauseOwner] > PAUSE_OWNER_STRENGTH[owner]);
		if (!stronger) {
			this.state.pauseOwner = owner;
			// Every pause has its own epoch: the owner of the current pause
			// has to be able to tell it apart from the pause that was there
			// before it.
			this.state.explicitPauseEpoch = this._nextPauseEpoch();
			this.state.pauseEpoch = this.state.explicitPauseEpoch;
		}
		this.state.explicitPause = true;
		this.state.userPaused = true;
		// Disarm the guard completely: keeping continuationQueued set while the
		// release timer is cancelled would block every later dispatch forever.
		this.state.continuationQueued = false;
		this._pendingGuardRelease = null;
		if (this.inFlight) this._cancelRequested = true;
		this.cancelGuardTimer();
		return this.state.explicitPauseEpoch;
	}
	/**
	 * Release a pause of a refusal that the human approved.
	 *
	 * The approval of the human releases the action the judge refused. It
	 * releases that one pause and nothing else: a pause of the human is
	 * never released here, and a pause that came after the refusal stays.
	 *
	 * The epoch scopes the release. A refusal that the caller does not own
	 * cannot be released by it, and a pause that came later has another
	 * epoch.
	 */
	releaseApprovedPause(epoch?: number): boolean {
		if (!this.state.explicitPause) return false;
		if (this.state.pauseOwner !== "refusal") return false;
		if (epoch !== undefined && this.state.explicitPauseEpoch !== epoch) {
			return false;
		}
		debugLog("TodoContinuation", "Released the refusal pause after the approval");
		this.state.explicitPause = false;
		this.state.pauseOwner = null;
		// A temporary pause of the user is newer than the pause that is
		// released: the message of the user still waits for its own answer.
		const tempIsNewer = this.state.tempPauseEpoch > this.state.explicitPauseEpoch;
		if (!tempIsNewer) this.state.userPaused = false;
		this.state.pauseEpoch = this.state.userPaused ? this.state.tempPauseEpoch : 0;
		this.clearQueue();
		// A released pause gives the transport a fresh budget: the failures
		// that happened while the work was paused say nothing about the
		// transport now.
		this._consecutiveFailures = 0;
		this._lastFailureAt = 0;
		return true;
	}

	/**
	 * Whether the user paused the work explicitly.
	 *
	 * Only an explicit resume clears the pause. The harness reads the state
	 * before it injects a resume: the injected message is a resume, and a
	 * resume that ignores a pause overrides the decision of the user.
	 */
	isExplicitlyPaused(): boolean {
		return this.state.explicitPause;
	}

	/**
	 * The owner of the current pause.
	 *
	 * `null` means that no explicit pause is active. The owner is read by the
	 * recovery of a provider: a pause of the human cancels that recovery, a
	 * wait for an answer only defers it, and a refusal of the judge blocks
	 * it until the human approves.
	 */
	pauseOwner(): PauseOwner | null {
		return this.state.explicitPause ? this.state.pauseOwner : null;
	}

	/**
	 * Release a pause that belongs to the named owner.
	 *
	 * The release is scoped twice over: the owner has to match, and the epoch
	 * has to match when the caller knows it. A pause that came after the one
	 * the caller saw is a different pause, and it stays.
	 *
	 * A pause of the human is never released here. Only an explicit resume of
	 * the human clears that one.
	 */
	releaseOwnedPause(owner: PauseOwner, epoch?: number): boolean {
		// Only a wait for an answer is released here. A pause of the human
		// is cleared by an explicit resume of the human, and a refusal waits
		// for the approval of the human: neither of them is released by an
		// answer.
		if (owner !== "question") return false;
		if (!this.state.explicitPause) return false;
		if (this.state.pauseOwner !== owner) return false;
		if (epoch !== undefined && this.state.explicitPauseEpoch !== epoch) {
			return false;
		}
		debugLog("TodoContinuation", `Released the ${owner} pause`);
		this.state.explicitPause = false;
		this.state.pauseOwner = null;
		// A temporary pause of the user is newer than the pause that is
		// released: the message of the user still waits for its own answer.
		const tempIsNewer = this.state.tempPauseEpoch > this.state.explicitPauseEpoch;
		if (!tempIsNewer) this.state.userPaused = false;
		this.state.pauseEpoch = this.state.userPaused ? this.state.tempPauseEpoch : 0;
		this.clearQueue();
		// A released pause gives the transport a fresh budget: the failures
		// that happened while the work was paused say nothing about the
		// transport now.
		this._consecutiveFailures = 0;
		this._lastFailureAt = 0;
		return true;
	}

	/**
	 * The epoch of the current pause.
	 *
	 * The epoch counts the pauses of the request. A caller that paused the
	 * work itself remembers the epoch it got, and it compares it later: a
	 * pause that came after is not the pause it set, and the approval of
	 * the human must not clear it.
	 *
	 * The current pause is the newest pause that is still active. A
	 * temporary pause is cleared by the next decision, and the explicit
	 * pause of a refusal is then the current one again.
	 */
	pauseEpoch(): number {
		if (this.state.userPaused) {
			// The temporary pause is the newer one while it is active.
			return this.state.tempPauseEpoch > this.state.explicitPauseEpoch
				? this.state.tempPauseEpoch
				: this.state.explicitPauseEpoch;
		}
		return this.state.explicitPause ? this.state.explicitPauseEpoch : 0;
	}

	/**
	 * The pause of the work and the epoch of that pause.
	 *
	 * The two flags are one pause for the caller: a temporary pause of the
	 * user is a pause too, and an approval of the human must not clear it.
	 */
	pauseState(): { paused: boolean; pauseEpoch: number; owner: PauseOwner | null } {
		return {
			paused: this.state.explicitPause || this.state.userPaused,
			pauseEpoch: this.pauseEpoch(),
			owner: this.pauseOwner(),
		};
	}

	/**
	 * Resume from explicit pause
	 */
	resume(): void {
		if (this.state.explicitPause) {
			debugLog("TodoContinuation", "Resuming from explicit pause");
			this.state.explicitPause = false;
			this.state.userPaused = false;
			this.state.pauseOwner = null;
			this.clearQueue();
		}
		// A resumed session gets a fresh transport budget: an open circuit
		// breaker must not stay open forever.
		this._consecutiveFailures = 0;
		this._lastFailureAt = 0;
	}

	/**
	 * Get current todo snapshot (exposed for task intake)
	 */
	async getSnapshot() {
		return this.todoProvider.getSnapshot();
	}

	/**
	 * The budget of the work of an item, when the item declares one.
	 *
	 * Only a declared `budgetMinutes` arms a budget - the harness never
	 * invents one, because an invented budget could pause legitimate work.
	 * The accessor is narrow on purpose: the recovery of a repeated output
	 * has to know that the budget of the work is spent, and nothing else.
	 *
	 * An item that is not in the list has no budget: the work of an item
	 * that the harness cannot see is not a work it may stop.
	 */
	async budgetStatusOfItem(
		itemId: number,
	): Promise<ValidationBudgetStatus | undefined> {
		const snapshot = await this.todoProvider.getSnapshot();
		const item = snapshot.items.find((candidate) => candidate.id === itemId);
		if (!item) return undefined;
		return this.budgetStatusFor(item);
	}

	/**
	 * The error of the last read of the list, when the read failed.
	 *
	 * A read that failed answers with an empty list, so the error is the
	 * only evidence that the list is unknown rather than empty.
	 */
	get lastError(): string | null {
		return this.todoProvider.lastError ?? null;
	}

	/**
	 * The history of the todo list: the state after every change.
	 *
	 * The list says what the work is now. The history says what a request
	 * touched, also when the item is back in the state it had before: a
	 * todo that was reopened and finished again is work of the request
	 * that did it.
	 */
	async getHistory(): Promise<TodoHistoryEntry[]> {
		return this.todoProvider.getHistory();
	}

	/**
	 * Temporary pause for user input processing
	 * Does not require explicit resume
	 */
	tempPause(): void {
		debugLog("TodoContinuation", "Temporary pause for user input");
		this.state.userPaused = true;
		// The temporary pause is a pause of its own: the user said
		// something, so the work waits for that message. An approval of an
		// action must not undo it.
		this.state.tempPauseEpoch = this._nextPauseEpoch();
		this.state.pauseEpoch = this.state.tempPauseEpoch;
		// Same as explicitPause(): the guard must be fully disarmed, otherwise
		// the cancelled release timer leaves the queue flag stuck at true.
		this.state.continuationQueued = false;
		this._pendingGuardRelease = null;
		if (this.inFlight) this._cancelRequested = true;
		this.cancelGuardTimer();
	}

	/**
	 * Clear continuation queue (called when work completes or starts)
	 */
	clearQueue(): void {
		this.state.continuationQueued = false;
		// NOTE: _inFlight is NOT cleared here. It belongs to the dispatch
		// lifecycle and is released in the dispatch's finally block. Clearing it
		// here would re-open the concurrent-dispatch window while a dispatch
		// send is still on the wire.
		// A dispatch that is still on the wire must not re-arm the guard when
		// it completes. The cancel intent is only meaningful for a dispatch
		// that is actually running - otherwise it would disarm the guard of a
		// LATER dispatch.
		if (this.inFlight) this._cancelRequested = true;
		this.cancelGuardTimer();
		debugLog("TodoContinuation", "Continuation queue cleared");
	}

	/**
	 * Release the dispatch guard after a verified lifecycle transition.
	 *
	 * The guard is set when a continuation is handed to the agent and must be
	 * released once that turn has settled - otherwise every later dispatch is
	 * blocked while the attempt budget keeps being consumed.
	 */
	releaseContinuationGuard(reason = "agent settled"): void {
		if (this.inFlight) {
			// A dispatch is still on the wire. Releasing the guard now would
			// disarm the queue flag the dispatch just set and allow a duplicate
			// continuation. Defer the release until the dispatch settles.
			this._pendingGuardRelease = reason;
			debugLog("TodoContinuation", "Continuation guard release deferred:", reason);
			return;
		}
		const wasQueued = this.state.continuationQueued;
		this.state.continuationQueued = false;
		this.cancelGuardTimer();
		// NOTE: the in-flight flag belongs to the dispatch lifecycle. Clearing
		// it here would allow a duplicate continuation while a dispatch is
		// still on the wire.
		if (wasQueued) {
			debugLog("TodoContinuation", "Continuation guard released:", reason);
		}
	}

	/** Cancel the automatic guard-release timer */
	private cancelGuardTimer(): void {
		if (this._guardTimer) {
			clearTimeout(this._guardTimer);
			this._guardTimer = null;
		}
	}

	/** Schedule an automatic guard release (safety net for a lost settle event) */
	private scheduleGuardRelease(delayMs: number = this.guardReleaseTimeoutMs): void {
		this.cancelGuardTimer();
		this._guardTimer = setTimeout(() => {
			this._guardTimer = null;
			debugLog("TodoContinuation", "Guard auto-released after timeout");
			this.state.continuationQueued = false;
		}, delayMs);
		// Do not keep the process alive just for the guard timer
		this._guardTimer.unref?.();
	}

	/**
	 * Public method to evaluate and execute continuation
	 * Called by external handlers (e.g., agent_settled)
	 * Checks blockers and pause BEFORE selecting a task
	 */
	/**
	 * The items that may be continued.
	 *
	 * An item whose blocker is not finished is not eligible, and an item
	 * that is not a candidate is not the work of the request that asks.
	 */
	private eligibleItems(
		items: TodoItem[],
		allItems: TodoItem[],
		candidates: Set<number> | null,
	): TodoItem[] {
		return items.filter((item) => {
			if (candidates && !candidates.has(item.id)) return false;
			if (!item.blockedBy?.length) return true;
			const blockerIds = new Set(item.blockedBy);
			return !allItems.some(
				(i) => blockerIds.has(i.id) && i.status !== "completed" && i.id !== item.id,
			);
		});
	}

	/**
	 * Decide what happens next.
	 *
	 * The decision names the eligible item of the work: the options narrow
	 * the candidates to the work of one request.
	 */
	async decide(options?: { candidateIds?: readonly number[] }): Promise<ContinuationResult> {
		// A temporary pause (user input) is auto-cleared by the next decision:
		// the decision itself is the "next decision" the comment refers to.
		// A decision that runs WHILE a dispatch is in flight must not clear
		// the pause: the pending dispatch would then send a message the user
		// asked to hold back.
		if (!this.inFlight) {
			this.state.userPaused = false;
			// The temporary pause is over: the explicit pause, when there is
			// one, is the current pause again.
			this.state.pauseEpoch = this.state.explicitPause
				? this.state.explicitPauseEpoch
				: 0;
		}

		// The ids describe the CURRENT decision: they are set on the continue
		// paths and cleared here so a stop/blocked decision does not keep
		// reporting the last continued item.
		this.state.currentItemId = null;
		this.state.nextItemId = null;

		// 1. Check if continuation is allowed
		if (!this.canContinue()) {
			return { action: "stop", reason: "paused or session not idle" };
		}

		// 2. Check provider availability
		const availability = await this.todoProvider.availability();
		if (!availability.available) {
			debugLog("TodoContinuation", "Provider unavailable:", availability.error);
			return { action: "stop", reason: availability.error ?? "provider unavailable" };
		}

		// 3. Get todo state (throws on branch read failure)
		let inProgress: TodoItem[];
		let ready: TodoItem[];
		let blocked: TodoItem[];
		let allItems: TodoItem[];
		try {
			inProgress = await this.todoProvider.getInProgress();
			ready = await this.todoProvider.getReady();
			blocked = await this.todoProvider.getBlocked();
			const snapshot = await this.todoProvider.getSnapshot();
			allItems = snapshot.items;
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			debugLog("TodoContinuation", "Failed to read todos:", msg);
			return { action: "stop", reason: `todo read failed: ${msg}` };
		}

		// 4. Filter the items that may be continued
		//
		// The candidates narrow the decision to the work of one request: a
		// request-scoped continuation asks for an eligible item of its own
		// request, and the items of the other requests are not its work.
		const candidates = options?.candidateIds
			? new Set(options.candidateIds)
			: null;
		const unblockedInProgress = this.eligibleItems(
			inProgress,
			allItems,
			candidates,
		);
		const eligibleReady = this.eligibleItems(ready, allItems, candidates);

		// 5. Continue the eligible work that comes first
		//
		// The Priority habit orders the eligible set: the highest priority
		// wins, and at equal priority the work that is in progress
		// continues first. The gates ran before this point, so an item that
		// waits for an owner answer is not in the eligible set at all.
		//
		// The gates of the item run before the priority too: an item whose
		// steer attempts are spent, or whose declared budget is spent, may
		// not continue. Such an item is skipped, so the work of the other
		// items of the request still moves.
		const ordered = orderByPriority([
			...unblockedInProgress,
			...eligibleReady,
		]);
		const eligible = ordered.filter((item) => !this.gateOfItem(item));
		if (eligible.length > 0) {
			const item = eligible[0];

			// The attempt budget is per item; switching items does not reset it
			this.state.lastItemContinued = item.id;
			this.state.steerAttemptsForCurrentItem = this.attemptsFor(item.id);

			// Session-wide cap: alternating between two items would never
			// exhaust the per-item budget.
			if (this._totalAttempts >= this._maxTotalSteerAttempts) {
				return { action: "stop", reason: `max total attempts (${this._maxTotalSteerAttempts}) reached` };
			}

			this.state.currentItemId = item.id;
			this.state.nextItemId = item.id;
			return { action: "continue", nextItemId: item.id };
		}

		// Every candidate is held by a gate of its own: the reason of the
		// first one is reported and the work stays open.
		const held = ordered[0];
		if (held) {
			// The attempt budget is per item; switching items does not reset it
			this.state.lastItemContinued = held.id;
			this.state.steerAttemptsForCurrentItem = this.attemptsFor(held.id);

			// Check per-task attempt limit
			if (this.state.steerAttemptsForCurrentItem >= this.config.maxSteerAttempts) {
				return { action: "stop", reason: `max attempts (${this.config.maxSteerAttempts}) reached for task ${held.id}` };
			}
			// Session-wide cap: alternating between two items would never
			// exhaust the per-item budget.
			if (this._totalAttempts >= this._maxTotalSteerAttempts) {
				return { action: "stop", reason: `max total attempts (${this._maxTotalSteerAttempts}) reached` };
			}

			// A declared time budget that is spent pauses the item at a safe
			// boundary: the work stays open, the report says what is pending.
			const budget = this.budgetStatusFor(held);
			if (budget.exhausted) {
				return {
					action: "stop",
					reason: this.budgetAbortReason(held, budget),
					budget,
				};
			}
		}

		// 6. Only report blocked when nothing can proceed
		if (blocked.length > 0) {
			debugLog("TodoContinuation", "Tasks blocked:", blocked.length);
			return { action: "blocked", question: `${blocked.length} task(s) blocked` };
		}

		// 7. No work remaining
		return { action: "stop", reason: "No pending tasks" };
	}

	/**
	 * Continue a specific todo item
	 *
	 * Routed through the guarded dispatch so the in-flight guard, the
	 * duplicate-queue guard and the guard-release timer behave exactly like
	 * they do for an automatic continuation. A blocked or failed dispatch
	 * never consumes the attempt budget.
	 */
	async continueItem(item: TodoItem): Promise<void> {
		// The attempt budget is per item; switching items does not reset it
		this.state.lastItemContinued = item.id;
		this.state.steerAttemptsForCurrentItem = this.attemptsFor(item.id);

		if (this.state.steerAttemptsForCurrentItem >= this.config.maxSteerAttempts) {
			debugLog("TodoContinuation", "Max steer attempts reached for item", item.id);
			return;
		}
		if (this._totalAttempts >= this._maxTotalSteerAttempts) {
			debugLog("TodoContinuation", "Max total steer attempts reached");
			return;
		}

		// The message is built when the dispatch is about to be sent: the
		// validation context must reflect the state at that moment.
		this.markItemStarted(item.id);

		debugLog("TodoContinuation", "Sending continuation:", item.subject);

		// The reconciliation block rides along with the message: it is the
		// checkpoint before a continuation. It is built at the moment the
		// dispatch goes out, so the open items are the ones of that moment.
		let reconciliationSent = false;
		const result = await this.guardedDispatch(item.id, (dispatched, items) => {
			const target = dispatched ?? item;
			const baseMessage = target.description
				? `Continue task: ${target.subject}\n\n${target.description}`
				: `Continue task: ${target.subject}`;
			// A retry after a stalled dispatch gets the same duplicate warning
			// as the automatic continuation path.
			const retryNote =
				this._stalledItemId === item.id
					? " (retry after a stalled dispatch - a duplicate continuation for this item may still arrive)"
					: "";
			// A spent time budget pauses the item: nothing goes on the wire.
			const budget = this.budgetStatusFor(target);
			if (budget.exhausted) {
				return { abort: this.budgetAbortReason(target, budget) };
			}
			// The reconciliation checkpoint: the reminder and the open items of
			// this request, so the agent can close the finished ones itself.
			const reconciliation = this.reconciliationBlockFor(items);
			reconciliationSent = reconciliation !== "";
			// A declared staged-validation plan rides along with the
			// continuation: the agent must know which tier is cheap before it
			// picks a command.
			const validation = buildValidationSteerSuffix(target, {
				elapsedMs: this.elapsedForItem(target.id),
				state: this.validationStateFor(target),
			});
			const parts = [`${baseMessage}${retryNote}`];
			if (reconciliation) parts.push(reconciliation);
			if (validation) parts.push(validation);
			return { send: parts.join("\n\n") };
		});
		if (result.dispatched) {
			// Only a dispatch that actually reached the agent consumes an attempt
			this.recordAttempt(item.id);
			if (reconciliationSent) {
				// The reminder was sent: it is not repeated for this generation.
				this._reconciliationSentFor = this.reconciliationKey();
				this._reconciliationRequested = false;
			}
			if (this._stalledItemId === item.id) this._stalledItemId = null;
		} else {
			debugLog("TodoContinuation", "Continuation not dispatched:", result.reason);
		}
	}

	/**
	 * Record a successful dispatch against the per-item and session budgets.
	 */
	private recordAttempt(itemId: number): void {
		const attempts = this.attemptsFor(itemId) + 1;
		this._attemptsByItem.set(itemId, attempts);
		this._totalAttempts++;
		this.state.steerAttemptsForCurrentItem = attempts;
	}

	/**
	 * Guarded dispatch - checks all conditions before sending
	 * Uses in-flight guard to prevent race conditions
	 *
	 * The message is built by `buildMessage` at the moment the dispatch is
	 * about to send, so the payload always reflects the state at that moment
	 * (and the item comes from the snapshot read this dispatch already does).
	 */
	private async guardedDispatch(
		itemId: number | undefined,
		buildMessage: (item: TodoItem | undefined, items: TodoItem[]) => DispatchPayload,
		send?: (message: string, meta?: AdvisoryMeta) => Promise<void>,
		meta?: AdvisoryMeta,
	): Promise<GuardedDispatchResult> {
		// 0. A disposed controller never dispatches.
		if (this._disposed) {
			debugLog("TodoContinuation", "Guarded dispatch: controller disposed, skipping");
			this._blockedDispatches++;
			return { dispatched: false, reason: "controller disposed", blocked: true };
		}

		// 1. Acquire in-flight guard to prevent concurrent dispatches
		if (this.inFlight) {
			debugLog("TodoContinuation", "Guarded dispatch: already in-flight, skipping");
			this._blockedDispatches++;
			return { dispatched: false, reason: "dispatch already in flight", blocked: true };
		}

		// 2. Check if paused by explicit user pause
		if (this.state.explicitPause) {
			debugLog("TodoContinuation", "Guarded dispatch: explicitly paused, skipping");
			this._blockedDispatches++;
			return { dispatched: false, reason: "explicitly paused", blocked: true };
		}

		// 3. A user message that is still being processed pauses the
		//    continuation. tempPause() is auto-cleared on the next decision.
		if (this.state.userPaused) {
			debugLog("TodoContinuation", "Guarded dispatch: user input pending, skipping");
			this._blockedDispatches++;
			return { dispatched: false, reason: "user input pending", blocked: true };
		}

		// 4. The circuit breaker: a permanently broken transport must not be
		//    retried on every settle. After the cooldown a trial is allowed.
		if (this.breakerOpen()) {
			debugLog("TodoContinuation", "Guarded dispatch: circuit breaker open, skipping");
			this._blockedDispatches++;
			return {
				dispatched: false,
				reason: `circuit breaker open after ${this._consecutiveFailures} consecutive failures`,
				blocked: true,
			};
		}

		// 5. Check if session is still idle
		if (this.ctx.isIdle?.() === false) {
			debugLog("TodoContinuation", "Guarded dispatch: session not idle, skipping");
			this._blockedDispatches++;
			return { dispatched: false, reason: "session not idle", blocked: true };
		}

		// 6. Check if continuation already queued (prevent duplicates)
		if (this.state.continuationQueued) {
			debugLog("TodoContinuation", "Guarded dispatch: already queued, skipping");
			this._blockedDispatches++;
			return { dispatched: false, reason: "continuation already queued", blocked: true };
		}

		// The in-flight guard is held for the WHOLE dispatch (including the
		// send): it must only be released once the dispatch has settled.
		// The sequence number identifies THIS dispatch: a stale dispatch (one
		// whose watchdog already fired) must never clear the flag of a newer
		// dispatch and must never send after it was superseded.
		const seq = ++this._dispatchSeq;
		this._inFlightSeq = seq;
		let watchdog: ReturnType<typeof setTimeout> | null = null;

		// The watchdog is armed IMMEDIATELY: a hanging todo read must not keep
		// the guard forever. The timer belongs to THIS dispatch only.
		watchdog = setTimeout(() => {
			if (this._inFlightSeq !== seq) return;  // A newer dispatch owns the guard
			debugLog(
				"TodoContinuation",
				`In-flight dispatch still pending after ${this._inFlightTimeoutMs}ms - forcing release`,
			);
			this._inFlightSeq = null;
			// A hung dispatch is treated like a failed one: the guard is
			// released so the next decision can try again.
			// NOTE: the flag is read BEFORE it is cleared: it tells us whether
			// the send had already started (a message may still land).
			const hadStartedSending = this.state.continuationQueued;
			this.state.continuationQueued = false;
			this.cancelGuardTimer();
			// A cancel intent that was raised while this dispatch hung belongs to
			// THIS dispatch. It must not survive: otherwise it would cancel the
			// next legitimate dispatch and silently lose a continuation cycle.
			this._cancelRequested = false;
			// Remember the item: a later dispatch for the same item is a RETRY
			// of a message that may still land. The message says so.
			// Only when the send had already started - a hang in the todo read
			// never put a message on the wire, so there is no duplicate to warn
			// about.
			if (hadStartedSending && itemId !== undefined) this._stalledItemId = itemId;
		}, this._inFlightTimeoutMs);
		if (typeof watchdog.unref === "function") watchdog.unref();
		try {
			// 7. Verify item still needs work (not completed)
			let item: TodoItem | undefined;
			let items: TodoItem[] = [];
			try {
				const snapshot = await this.todoProvider.getSnapshot();
				items = snapshot.items;
				item = itemId === undefined ? undefined : items.find((i) => i.id === itemId);
			} catch {
				// If we can't read todos, skip dispatch
				debugLog("TodoContinuation", "Guarded dispatch: failed to read todos, skipping");
				this._blockedDispatches++;
				return { dispatched: false, reason: "todo read failed", blocked: true };
			}
			// The task-completion safeguard: a task that is done is not
			// continued. An advisory without a task of its own is not
			// covered by this check.
			if (itemId !== undefined && item?.status === "completed") {
				debugLog("TodoContinuation", "Guarded dispatch: item completed, skipping");
				this._blockedDispatches++;
				return { dispatched: false, reason: "item already completed", blocked: true };
			}

			// 8. The snapshot read above is asynchronous: the queue may have
			//    been cleared, a pause requested or the dispatch superseded in
			//    the meantime. In that case the message must NOT be sent.
			//
			//    The superseded check comes FIRST: a stale dispatch must not
			//    consume the cancel intent of the dispatch that replaced it.
			if (this._inFlightSeq !== seq) {
				// The watchdog already released this dispatch and a newer one
				// took over. Sending now would put two messages on the wire.
				debugLog("TodoContinuation", "Guarded dispatch: superseded, skipping");
				this._blockedDispatches++;
				return { dispatched: false, reason: "dispatch superseded", blocked: true };
			}
			if (this.state.explicitPause || this.state.userPaused) {
				// The pause is more specific than the generic cancel flag: a
				// pause that arrived during the snapshot read is reported as a
				// pause. The cancel intent is consumed here as well so a later
				// dispatch is not cancelled by a stale flag.
				this._cancelRequested = false;
				debugLog("TodoContinuation", "Guarded dispatch: paused before send, skipping");
				this._blockedDispatches++;
				return { dispatched: false, reason: "paused before send", blocked: true };
			}
			if (this._cancelRequested) {
				this._cancelRequested = false;
				debugLog("TodoContinuation", "Guarded dispatch: cancelled before send, skipping");
				this._blockedDispatches++;
				return { dispatched: false, reason: "cancelled before send", blocked: true };
			}

			// All checks passed - dispatch
			this.state.continuationQueued = true;

			// Arm the guard-release timer BEFORE the send: a dispatch that hangs
			// must not leave the guard armed forever.
			this.scheduleGuardRelease();

			try {
				const payload = buildMessage(item, items);
				if ("abort" in payload) {
					// The message builder refused the dispatch (e.g. the item
					// ran out of its declared time budget). Nothing goes on the
					// wire, and the guard is released again.
					debugLog("TodoContinuation", "Guarded dispatch: aborted before send:", payload.abort);
					this.state.continuationQueued = false;
					this.cancelGuardTimer();
					this._blockedDispatches++;
					return { dispatched: false, reason: payload.abort, blocked: true };
				}
				const message = payload.send;
				// The metadata of the message travels with it. A transport
				// that has to tell one source of traffic from another can
				// only do that when the source arrives with the message.
				if (send) {
					await send(message, meta);
				} else {
					await this.config.dispatch(message);
				}
				this.state.lastSteerMessage = message;
				// Only the dispatch that owns the guard may reset the
				// breaker: a stale success must not close a breaker that is
				// legitimately open for the current dispatch.
				if (this._inFlightSeq === seq) this._consecutiveFailures = 0;
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				debugLog("TodoContinuation", "Guarded dispatch failed:", msg);
				// Only the dispatch that still owns the guard may disarm it: a
				// stale failure must not clear the guard of a newer dispatch.
				if (this._inFlightSeq === seq) {
					this.state.continuationQueued = false;
					this.cancelGuardTimer();
					// The breaker counters belong to the dispatch that owns the
					// guard: a stale failure must not trip the breaker for the
					// current dispatch.
					this._consecutiveFailures++;
					this._lastFailureAt = Date.now();
				}
				// A failed send is NOT a guard block: report the real reason so
				// the caller can see what actually went wrong.
				const reason = `dispatch failed: ${msg}`;
				if (this._consecutiveFailures >= this._maxConsecutiveFailures) {
					// Circuit breaker: a permanently broken transport must not be
					// retried on every settle with no budget at all.
					return {
						dispatched: false,
						reason: `${reason} (circuit breaker open after ${this._consecutiveFailures} consecutive failures)`,
						blocked: false,
					};
				}
				return { dispatched: false, reason, blocked: false };
			}

			// Queue stays set while the agent processes the continuation.
			// It is released by releaseContinuationGuard() when the turn settles.
			// (The release timer was already armed before the send.)
			return { dispatched: true, blocked: false };
		} finally {
			// Is this dispatch still the one that owns the guard?
			const isCurrent = this._inFlightSeq === seq;
			if (watchdog) {
				clearTimeout(watchdog);
				watchdog = null;
			}
			// Only THIS dispatch may release the in-flight guard.
			if (isCurrent) {
				this._inFlightSeq = null;
				// A clearQueue() during the dispatch cancels it: the guard must not
				// be re-armed for a continuation nobody is waiting for.
				if (this._cancelRequested) {
					this._cancelRequested = false;
					this.state.continuationQueued = false;
					this.cancelGuardTimer();
				}
				// A guard release that arrived while the dispatch was on the wire is
				// DROPPED: such a release belongs to the turn that was already
				// running, not to the dispatch that is settling now. Applying it
				// would disarm the guard of the dispatch that just completed.
				// The next settle releases the guard instead.
				if (this._pendingGuardRelease !== null) {
					debugLog(
						"TodoContinuation",
						"Continuation guard release dropped (arrived mid-dispatch):",
						this._pendingGuardRelease,
					);
					this._lastDroppedGuardRelease = this._pendingGuardRelease;
					this._pendingGuardRelease = null;
					// The guard stays armed (the dispatch DID send), so it must not
					// block the next continuation until the full safety-net
					// timeout. Release it shortly after the dispatch settled.
					this.scheduleGuardRelease(this.guardReleaseAfterDropMs);
				}
			}
		}
	}

	/**
	 * Steer to continue a todo item
	 *
	 * The attempt budget is only consumed by dispatches that actually reached
	 * the agent. Dispatches blocked by a guard are counted separately so a
	 * blocked attempt can never exhaust the retry budget.
	 */
	async steerToContinue(itemId: number): Promise<SteerResult> {
		// The attempt budget is per item; switching items does not reset it
		this.state.lastItemContinued = itemId;
		this.state.steerAttemptsForCurrentItem = this.attemptsFor(itemId);

		if (this.state.steerAttemptsForCurrentItem >= this.config.maxSteerAttempts) {
			debugLog("TodoContinuation", "Max steer attempts reached for item", itemId);
			return {
				dispatched: false,
				reason: `max attempts (${this.config.maxSteerAttempts}) reached for task ${itemId}`,
				attempts: this.state.steerAttemptsForCurrentItem,
				blockedDispatches: this._blockedDispatches,
			};
		}
		if (this._totalAttempts >= this._maxTotalSteerAttempts) {
			return {
				dispatched: false,
				reason: `max total attempts (${this._maxTotalSteerAttempts}) reached`,
				attempts: this.state.steerAttemptsForCurrentItem,
				blockedDispatches: this._blockedDispatches,
			};
		}

		this.markItemStarted(itemId);
		debugLog("TodoContinuation", "Attempting steer to continue item", itemId);

		// The message is built when the dispatch is about to be sent, from the
		// item the dispatch itself read: one snapshot read, no extra latency,
		// and the validation context is always current.
		//
		// The reconciliation block rides along with the message: it is the
		// checkpoint before a continuation, and it is built at the moment the
		// dispatch goes out, so the open items are the ones of that moment.
		let reconciliationSent = false;
		const result = await this.guardedDispatch(itemId, (item, items) => {
			const baseMessage =
				this._stalledItemId === itemId
					? `Continue todo item ID ${itemId}. (retry after a stalled dispatch - a duplicate continuation for this item may still arrive)`
					: `Continue todo item ID ${itemId}.`;
			// A spent time budget pauses the item: nothing goes on the wire.
			const budget = this.budgetStatusFor(item);
			if (budget.exhausted && item) {
				return { abort: this.budgetAbortReason(item, budget) };
			}
			// The reconciliation checkpoint rides along with the message in
			// every continuation path: the reminder and the open items of
			// this request, so the agent can close the finished ones itself.
			const reconciliation = this.reconciliationBlockFor(items);
			reconciliationSent = reconciliation !== "";
			// A declared staged-validation plan rides along with the
			// continuation: the agent must know which tier is cheap before it
			// picks a command.
			const validation = buildValidationSteerSuffix(item, {
				elapsedMs: this.elapsedForItem(itemId),
				state: this.validationStateFor(item),
			});
			const parts = [baseMessage];
			if (reconciliation) parts.push(reconciliation);
			if (validation) parts.push(validation);
			return { send: parts.join("\n\n") };
		});
		if (result.dispatched) {
			// Only a dispatch that actually reached the agent consumes an attempt
			this.recordAttempt(itemId);
			if (reconciliationSent) {
				// The reminder was sent: it is not repeated for this generation.
				this._reconciliationSentFor = this.reconciliationKey();
				this._reconciliationRequested = false;
			}
			if (this._stalledItemId === itemId) this._stalledItemId = null;
			return {
				dispatched: true,
				attempts: this.state.steerAttemptsForCurrentItem,
				blockedDispatches: this._blockedDispatches,
			};
		}

		debugLog("TodoContinuation", "Steer not dispatched:", result.reason);
		return {
			dispatched: false,
			reason: result.reason,
			attempts: this.state.steerAttemptsForCurrentItem,
			blockedDispatches: this._blockedDispatches,
		};
	}

	/**
	 * Dispatch an advisory message through the guarded path.
	 *
	 * An advisory is an observation, not the continuation of a task. It goes
	 * through the same guards as a continuation: a pause, a pending user
	 * message, a busy session, a queued dispatch, a cancelled dispatch and
	 * an open circuit breaker all stop it. The advisory therefore never
	 * forces a turn.
	 *
	 * The task-completion safeguard holds as well: when the task of the
	 * request is completed, the advisory is not delivered.
	 *
	 * An advisory does not consume the attempt budget of a task: it is not
	 * a continuation of one.
	 */
	async dispatchAdvisory(
		message: string,
		options: {
			/** The task of the request. The advisory is not delivered when it is done. */
			itemId?: number;
			/** The context of the advisory. It reaches the dispatch, never the state. */
			meta?: AdvisoryMeta;
		} = {},
	): Promise<GuardedDispatchResult> {
		const result = await this.guardedDispatch(
			options.itemId,
			() => ({ send: message }),
			this.config.advisoryDispatch
				? (content, meta) => this.config.advisoryDispatch!(content, meta ?? options.meta)
				: undefined,
			options.meta,
		);
		if (!result.dispatched) {
			debugLog("TodoContinuation", "Advisory not dispatched:", result.reason);
		}
		return result;
	}

	/**
	 * The reconciliation checkpoint of the request.
	 *
	 * The agent closes its own todos with the real todo tool, so the
	 * harness never closes one. The checkpoint asks the agent to compare
	 * the open items with the work and the validation that already
	 * happened, and to close the verified ones itself.
	 *
	 * The checkpoint is bookkeeping and nothing else:
	 *
	 *   - it never closes a todo,
	 *   - it never dispatches the work of a blocked item,
	 *   - it never consumes the attempt budget of a task,
	 *   - it never clears a question or a wait timer.
	 *
	 * The list is read FRESH, and a list that could not be read is
	 * UNKNOWN: the provider answers with an empty list when it fails, and
	 * an unknown list must never be reported as an empty one.
	 *
	 * The checkpoint asks again when the open work or its evidence moved.
	 * The fingerprint is the bound: a rewritten subject is not a new state,
	 * and a repeated request is a request nobody reads.
	 *
	 * The identity of the request is captured before the read and checked
	 * again after it: the read is async, and a question that was answered
	 * or a request that was replaced in the meantime must not be answered
	 * by a checkpoint of the old state.
	 */
	/**
	 * The fresh state of the reconciliation of this request.
	 *
	 * The list is read every time: the work of the agent moved while the
	 * request ran, and a stale list would ask about work that is already
	 * done.
	 *
	 * A list that could not be read is UNKNOWN: the provider answers with
	 * an empty list when it fails, and an unknown list is never an empty
	 * one.
	 */
	private async readReconciliation(): Promise<ReconciliationState> {
		let items: TodoItem[];
		try {
			const snapshot = await this.todoProvider.getSnapshot();
			// The provider answers with an empty list when it could not
			// read the list. The error is the only evidence that the state
			// is unknown rather than empty.
			if (this.todoProvider.lastError) {
				return { state: "unknown", reason: "the todo list could not be read" };
			}
			items = snapshot.items;
		} catch (error) {
			debugLog("TodoContinuation", "The todo list could not be read:", String(error));
			return { state: "unknown", reason: "the todo list could not be read" };
		}
		const legacy = this.reconciliationStateFor(items);
		if (legacy.length === 0) return { state: "empty" };
		// The classifier is the single authority: the counts, the
		// fingerprint and the message are read from the classified items,
		// so every surface of the harness sees the same state.
		const open = reconcileTodos(legacy, {
			validationAvailable: this._validationLedger !== undefined,
		}).items;
		const counts = reconciliationCounts(open);
		const fingerprint = reconciliationFingerprint(open);
		const message = buildReconciliationRequest(open, counts);
		if (!message) return { state: "empty" };
		return { state: "ready", open, counts, fingerprint, message };
	}

	/**
	 * The message of the reconciliation checkpoint, when the work moved.
	 *
	 * The boundary of the host needs the message itself: it appends the
	 * message to the session and runs one more request, so the agent sees
	 * the checkpoint as the input of that request and updates its own todos
	 * with the real tool.
	 *
	 * The message is built from a FRESH snapshot, and a list that could
	 * not be read never produces a message: an unknown list is not an
	 * empty one.
	 *
	 * The identity of the request is captured before the read and checked
	 * again after it: the read is async, and a question that was answered
	 * or a request that was replaced in the meantime must not be answered
	 * by a checkpoint of the old state.
	 */
	async buildReconciliationCheckpoint(): Promise<ReconciliationCheckpointDraft | null> {
		if (this._disposed) return null;
		const sessionId = this.state.sessionId;
		const generation = this.state.generation;
		const state = await this.readReconciliation();
		if (state.state !== "ready") return null;
		// The state the agent was asked about already: a repeated request
		// is a repeated completion message that nobody reads.
		if (state.fingerprint === this._reconciliationFingerprint) return null;
		if (this.state.sessionId !== sessionId || this.state.generation !== generation) {
			return null;
		}
		return { message: state.message, counts: state.counts, fingerprint: state.fingerprint };
	}

	/**
	 * Record that the agent was asked about this state of the work.
	 *
	 * The same state is never asked twice. The fingerprint covers the open
	 * items and their evidence, and it does not cover the wording of an
	 * item: a rewritten sentence is not a new state.
	 */
	markReconciliationAsked(fingerprint: string): void {
		this._reconciliationFingerprint = fingerprint;
	}

	/**
	 * The agent was told about the list of this request.
	 *
	 * The harness owns the reminder of a request and sends it with the
	 * reconciliation instruction of the unified classifier. The legacy
	 * block of this controller then stands down for the generation: one
	 * reminder system tells the agent once about one state.
	 *
	 * The request that waits for its owner keeps the block: the harness
	 * sends nothing there, and the block is the only advisory.
	 */
	noteReconciliationTold(): void {
		this._reconciliationToldFor = this.reconciliationKey();
	}

	/**
	 * The reconciliation checkpoint of the request.
	 *
	 * The agent closes its own todos with the real todo tool, so the
	 * harness never closes one. The checkpoint asks the agent to compare
	 * the open items with the work and the validation that already
	 * happened, and to close the verified ones itself.
	 *
	 * The checkpoint is bookkeeping and nothing else:
	 *
	 *   - it never closes a todo,
	 *   - it never dispatches the work of a blocked item,
	 *   - it never consumes the attempt budget of a task,
	 *   - it never clears a question or a wait timer.
	 *
	 * The list is read FRESH, and a list that could not be read is
	 * UNKNOWN: the provider answers with an empty list when it fails, and
	 * an unknown list must never be reported as an empty one.
	 *
	 * The checkpoint asks again when the open work or its evidence moved.
	 * The fingerprint is the bound: a rewritten subject is not a new state,
	 * and a repeated request is a request nobody reads.
	 */
	async requestReconciliation(): Promise<ReconciliationCheckpointResult> {
		if (this._disposed) {
			return { dispatched: false, reason: "controller disposed" };
		}
		// The identity of the request is captured BEFORE the read.
		const sessionId = this.state.sessionId;
		const generation = this.state.generation;

		const state = await this.readReconciliation();
		if (state.state === "unknown") {
			return { dispatched: false, unknown: true, reason: state.reason };
		}
		if (state.state === "empty") {
			return { dispatched: false, reason: "no open item" };
		}
		if (state.fingerprint === this._reconciliationFingerprint) {
			// The work and its evidence did not move: the agent was asked
			// already, and asking again would be noise.
			return {
				dispatched: false,
				reason: "the open work did not move",
				counts: state.counts,
				open: state.open,
			};
		}

		// The identity is checked immediately before the application: the
		// request that owns this work must still be the current one.
		if (this.state.sessionId !== sessionId || this.state.generation !== generation) {
			return { dispatched: false, reason: "the request moved before the checkpoint" };
		}

		const result = await this.dispatchAdvisory(state.message, {
			itemId: this.state.currentItemId ?? undefined,
			meta: {
				source: ADVISORY_SOURCE_TODO_RECONCILIATION,
				reason: "the reconciliation checkpoint",
			},
		});
		if (!result.dispatched) {
			return { dispatched: false, reason: result.reason, counts: state.counts, open: state.open };
		}
		// The checkpoint was delivered: the same state is not asked again,
		// and the generation is marked as reconciled, so the continuation
		// does not repeat the reminder for the same work.
		this.markReconciliationAsked(state.fingerprint);
		this._reconciliationSentFor = this.reconciliationKey();
		this._reconciliationRequested = false;
		return { dispatched: true, counts: state.counts, open: state.open };
	}

	/**
	 * The open items of a list, with their validation state.
	 *
	 * The validation comes from the ledger of the runs, so the agent sees
	 * which tier already ran and which one is still pending.
	 */
	private reconciliationStateFor(items: TodoItem[]): TodoReconciliationItem[] {
		// The lookup is keyed: the identity of an item is its number when
		// it has one, and a comparison of numbers alone would miss an item
		// whose identity the list spells differently.
		const byKey = new Map(items.map((item) => [`id:${item.id}`, item]));
		return todoReconciliationItems(items).map((entry) => {
			const task = byKey.get(`id:${entry.id}`);
			const validation = this.validationStateFor(task);
			return validation ? { ...entry, validation } : entry;
		});
	}

	/**
	 * Mark a todo item as complete.
	 *
	 * The controller never closes a todo by itself: the read confirms that the
	 * agent closed the item with the real todo tool. An item that is still
	 * open means the work is not finished: the internal state stays, the
	 * reconciliation is requested and the normal continuation continues the
	 * item.
	 */
	async markComplete(itemId: number): Promise<void> {
		debugLog("TodoContinuation", "Marking item complete", itemId);
		let closed = false;
		try {
			const snapshot = await this.todoProvider.getSnapshot();
			const item = snapshot.items.find((i) => i.id === itemId);
			closed = item?.status === "completed";
		} catch (err) {
			// A read that fails cannot confirm the close: the item stays open.
			debugLog("TodoContinuation", "Failed to read todos in markComplete:", String(err));
			closed = false;
		}
		if (!closed) {
			// The work is not finished. The state stays as it is, and the
			// agent is asked to reconcile the list again.
			this._reconciliationRequested = true;
			debugLog("TodoContinuation", "Item still open, reconciliation requested:", itemId);
			return;
		}
		this.state.currentItemId = null;
		this.state.generation++;
	}

	/**
	 * User paused
	 */
	pause(): void {
		debugLog("TodoContinuation", "User paused");
		this.state.userPaused = true;
		// A user pause stops automatic continuations until resume() is called.
		this.state.explicitPause = true;
		// The pause of the public API belongs to the human.
		this.state.pauseOwner = "user";
		// The epoch says that the pause of the user is a pause of its own.
		this.state.explicitPauseEpoch = this._nextPauseEpoch();
		this.state.pauseEpoch = this.state.explicitPauseEpoch;
		this.state.continuationQueued = false;
		this._pendingGuardRelease = null;
		if (this.inFlight) this._cancelRequested = true;
		this.cancelGuardTimer();
	}

	/**
	 * Reset state for new session
	 */
	_reset(): void {
		this.cancelGuardTimer();
		this._blockedDispatches = 0;
		this._consecutiveFailures = 0;
		this._lastFailureAt = 0;
		this._pendingGuardRelease = null;
		this._lastDroppedGuardRelease = null;
		this._stalledItemId = null;
		this._cancelRequested = false;
		this._attemptsByItem.clear();
		this._totalAttempts = 0;
		this._reconciliationSentFor = null;
		this._reconciliationRequested = false;
		this._reconciliationToldFor = null;
		this.state = {
			sessionId: `session-${Date.now()}`,
			generation: 0,
			todoRevision: 0,
			currentItemId: null,
			nextItemId: null,
			lastMessageId: null,
			continuationQueued: false,
			userPaused: false,
			explicitPause: false,
			pauseOwner: null,
			// The epochs of the session are not reset to zero: an epoch is
			// unique in the process, and a caller that remembers one has to
			// keep it apart from every pause of the new session.
			pauseEpoch: this.state.pauseEpoch,
			explicitPauseEpoch: this.state.explicitPauseEpoch,
			tempPauseEpoch: this.state.tempPauseEpoch,
			lastSteerMessage: null,
			steerAttemptsForCurrentItem: 0,
			lastItemContinued: null,
			lastEvaluationResult: null,
		};
		// A fresh session starts with a clean in-flight guard. A dispatch that
		// hung in the previous session is released by its own watchdog, and
		// that watchdog can no longer touch the new session's guard because
		// the sequence numbers differ.
		this._inFlightSeq = null;
	}

	/**
	 * Cleanup on shutdown
	 */
	_cleanup(): void {
		debugLog("TodoContinuation", "Cleaning up");
		this.cancelGuardTimer();
		this.state.continuationQueued = false;
		this._pendingGuardRelease = null;
		this.state.generation++;
	}

	/**
	 * Public shutdown hook (used by the host on session shutdown).
	 *
	 * Releases the guard timer and the queue so a stopped session never keeps
	 * a timer alive or blocks a later continuation.
	 */
	dispose(): void {
		this._disposed = true;
		this._cleanup();
		// The in-flight guard is released as well: a dispatch that is still on
		// the wire must not keep the session's guard busy. The sequence check
		// in the dispatch's finally block keeps it from clearing the flag of a
		// later dispatch.
		this._inFlightSeq = null;
		// A cancel intent that is left over from a cancelled dispatch must not
		// disarm the guard of a later one.
		this._cancelRequested = false;
		this._stalledItemId = null;
	}

	/**
	 * Get current state summary
	 *
	 * The item ids are reported as ids - the full TodoItem is only available
	 * from the (asynchronous) provider snapshot, so no partial object is
	 * presented as a TodoItem.
	 */
	getState(): { current: { id: number } | null; next: { id: number } | null } {
		return {
			current: this.state.currentItemId != null ? { id: this.state.currentItemId } : null,
			next: this.state.nextItemId != null ? { id: this.state.nextItemId } : null,
		};
	}

	/**
	 * Full controller state (for diagnostics and tests)
	 */
	getDiagnostics(): {
		continuationQueued: boolean;
		inFlight: boolean;
		steerAttemptsForCurrentItem: number;
		blockedDispatches: number;
		consecutiveFailures: number;
		circuitBreakerOpen: boolean;
		totalAttempts: number;
		lastItemContinued: number | null;
		lastSteerMessage: string | null;
		explicitPause: boolean;
		userPaused: boolean;
		pauseOwner: PauseOwner | null;
		pauseEpoch: number;
		pendingGuardRelease: string | null;
		lastDroppedGuardRelease: string | null;
		cancelRequested: boolean;
		disposed: boolean;
	} {
		return {
			continuationQueued: this.state.continuationQueued,
			inFlight: this.inFlight,
			steerAttemptsForCurrentItem: this.state.steerAttemptsForCurrentItem,
			blockedDispatches: this._blockedDispatches,
			consecutiveFailures: this._consecutiveFailures,
			circuitBreakerOpen: this.breakerOpen(),
			totalAttempts: this._totalAttempts,
			lastItemContinued: this.state.lastItemContinued,
			lastSteerMessage: this.state.lastSteerMessage,
			explicitPause: this.state.explicitPause,
			userPaused: this.state.userPaused,
			pauseOwner: this.state.pauseOwner,
			pauseEpoch: this.state.pauseEpoch,
			pendingGuardRelease: this._pendingGuardRelease,
			lastDroppedGuardRelease: this._lastDroppedGuardRelease,
			cancelRequested: this._cancelRequested,
			disposed: this._disposed,
		};
	}
}

/**
 * Create a todo continuation controller
 * Note: Caller is responsible for registering event handlers with the proper context
 */
export function createTodoContinuation(
	ctx: TodoContext,
	config?: ContinuationConfig
): TodoContinuationController {
	return new TodoContinuationController(ctx, config);
}
