/**
 * The lifecycle of one request of the human.
 *
 * A request is a unit of work: it has an identity (the generation of the
 * request scope), a state (what is still open) and an end. Every producer
 * of a continuation - the natural stop of the agent, the recovery of a
 * provider, the guard of a repeated output - asks this module what the
 * request looks like, so the producers cannot disagree with each other.
 *
 * The rules the module keeps:
 *
 * - The work of the request is read from the authoritative list of the
 *   todos of the request, not from the wording of the assistant. A list
 *   that cannot be read is unknown, and an unknown state is never a
 *   completion.
 * - A request that is done ends once. The end is a terminal transition:
 *   the continuations of that request are cancelled, and no producer can
 *   start a new one.
 * - A continuation is sent once for a state of the work. The same open work
 *   does not produce a second continuation, so a request cannot spin.
 * - A request of the human that replaces another one is a new request. The
 *   cleanup of the old one never touches the new one.
 */

import {
	buildReconciliationInstruction,
	eligibleReconciliationItems,
	reconcileTodos,
	RECONCILIATION_INSTRUCTION_MARKER,
	type ReconciliationReport,
	type ReconciliationValidation,
} from "../packages/jev-judge/dist/todo-reconciliation.js";
import {
	orderByPriority,
	todoPriority,
} from "../packages/jev-judge/dist/priority-scheduling.js";

/** The state of the work of the request. */
export type RequestWorkState = "unfinished" | "complete" | "unknown" | "pending";

/** The todo of the request, as the lifecycle sees it. */
export interface LifecycleTodo {
	id?: number | string;
	subject?: string;
	/** The description of the Todo: it carries the scope of the work. */
	description?: string;
	status?: string;
	metadata?: Record<string, unknown> | null;
	/** The items this todo waits for. */
	blockedBy?: readonly (number | string)[];
}

/** A snapshot of the work of the request. */
export interface RequestWorkSnapshot {
	/** Is the list of the todos readable at all? */
	available: boolean;
	/** The todos of the session (the whole list). */
	items: readonly LifecycleTodo[] | null;
	/**
	 * The todos that belong to the request that is running.
	 *
	 * Without it the whole list belongs to the request: the harness reads
	 * the list this way when it cannot tell the requests apart.
	 */
	ownItems?: readonly LifecycleTodo[] | null;
	/**
	 * Is a required validation still pending for this item?
	 *
	 * An item that is marked complete while its final tier has not passed
	 * is not done: the validation is work that remains.
	 */
	validationPending?: (item: LifecycleTodo) => boolean;
	/**
	 * Is the ledger of the validation readable?
	 *
	 * "unknown" is the honest answer when the ledger is absent or cannot
	 * be read: the ledger is the source of the truth about the final tier,
	 * and a state that cannot be read is never a completion.
	 */
	validationAvailability?: "available" | "unknown";
	/**
	 * The state of the validation of this item, as the ledger reports it.
	 *
	 * `undefined` means that the ledger does not know the item: the state
	 * of its validation is unknown, and an unknown state is never a passed
	 * validation.
	 */
	validationState?: (item: LifecycleTodo) => ReconciliationValidation | undefined;
	/**
	 * Is the review work of the request still to come?
	 *
	 * A request whose implementation todos are done but whose review has
	 * not been materialized yet is not done: the review is work that
	 * remains, and the harness owns it.
	 */
	reviewPending?: boolean;
	/**
	 * The issues of the backlog that the request authorizes.
	 *
	 * An authorized issue is work of the request: it belongs to its todos
	 * and it is continued there. An issue that nobody authorized is a
	 * candidate and never work.
	 */
	authorizedIssues?: readonly string[];
	/**
	 * The authorized issues that are still outstanding.
	 *
	 * The work was authorized, so it remains work until it is done: a
	 * request whose authorized issue is still open is not finished.
	 */
	authorizedOutstanding?: readonly string[];
	/**
	 * Is the state of the authorized issues readable?
	 *
	 * "unknown" is the honest answer when the backlog cannot be read: the
	 * authorized work is then unknown, and an unknown work is not a
	 * finished work.
	 */
	authorizedAvailability?: "available" | "unknown";
	/** Why the list is not readable. */
	reason?: string;
}

/** What the lifecycle knows about the work of the request. */
export interface RequestWorkView {
	/** The state of the work. */
	work: RequestWorkState;
	/** The open todos of the request: the work that remains. */
	open: readonly LifecycleTodo[];
	/**
	 * The open todos that do not belong to the request.
	 *
	 * They are candidates, not work: the request does not wait for them and
	 * it does not execute them either.
	 */
	deferred: readonly LifecycleTodo[];
	/** Is the list readable? */
	available: boolean;
	/** Why the state is what it is. */
	reason: string;
	/**
	 * What every open item of the request needs.
	 *
	 * The reconciliation is what turns the count of the open items into
	 * the reason of the stop: an item that waits for the owner, an item
	 * whose work is authorized and an item whose evidence is missing need
	 * three different things.
	 */
	reconciliation?: ReconciliationReport<LifecycleTodo>;
}

/**
 * Is this todo open?
 *
 * A deleted todo is not open, and a completed one is not open. Every other
 * status is work that remains: the status of a todo that the provider does
 * not know (a blocked item, for example) is open, because an unknown status
 * is not a finished item.
 */
export function isOpenLifecycleTodo(todo: LifecycleTodo): boolean {
	const status = (todo.status ?? "").trim().toLowerCase();
	if (status === "deleted" || status === "completed" || status === "done") {
		return false;
	}
	return true;
}

/** The identity of an item, for the comparison of two lists. */
function itemKey(item: LifecycleTodo): string {
	if (item.id === undefined || item.id === null) {
		return `subject:${(item.subject ?? "").trim()}`;
	}
	return `id:${item.id}`;
}

/**
 * The state of the required validation of the request.
 *
 * - "none": nothing of the request waits for a validation,
 * - "pending": a required validation has not passed,
 * - "unknown": the ledger could not be read, and a state that cannot be
 *   read is never a completion.
 */
function validationStateOf(
	snapshot: RequestWorkSnapshot,
	own: readonly LifecycleTodo[],
): "none" | "pending" | "unknown" {
	if (snapshot.validationAvailability === "unknown") return "unknown";
	const reader = snapshot.validationPending;
	if (!reader) return "none";
	for (const item of own) {
		let pending = false;
		try {
			pending = Boolean(reader(item));
		} catch {
			// The ledger could not be read: the state of the validation is
			// unknown, and an unknown validation is not a passed validation.
			return "unknown";
		}
		if (pending) return "pending";
	}
	return "none";
}

/**
 * The work of the request that comes from the issues of the backlog.
 *
 * - "none": the request authorized nothing, or everything it authorized is
 *   done,
 * - "unfinished": an authorized issue is still open,
 * - "unknown": the backlog could not be read, so the authorized work is
 *   unknown and an unknown work is not a finished work.
 */
function authorizedWorkOf(
	snapshot: RequestWorkSnapshot,
): { action: "none" | "unfinished" | "unknown"; reason: string } {
	const authorized = snapshot.authorizedIssues ?? [];
	if (authorized.length === 0) return { action: "none", reason: "" };
	if (snapshot.authorizedAvailability === "unknown") {
		return {
			action: "unknown",
			reason: "the state of the authorized issues of the request could not be read",
		};
	}
	const outstanding = snapshot.authorizedOutstanding ?? [];
	if (outstanding.length === 0) {
		return { action: "none", reason: "" };
	}
	return {
		action: "unfinished",
		reason: `${outstanding.length} authorized issue(s) of the request are still open`,
	};
}

/**
 * The work of the request, from a snapshot of the list.
 *
 * The scope of the request delimits the work: a todo of an earlier request
 * is history, and its being open does not keep the request of the human
 * awake. It is reported as deferred, so the request can propose it, and
 * it is never executed as work of the request.
 */
export function readRequestWork(
	snapshot: RequestWorkSnapshot | null | undefined,
): RequestWorkView {
	if (!snapshot || snapshot.available === false || !snapshot.items) {
		return {
			work: "unknown",
			open: [],
			deferred: [],
			available: false,
			reason: snapshot?.reason ?? "the task list could not be read",
		};
	}
	const relevant = snapshot.items.filter(
		(item) => (item.status ?? "").trim().toLowerCase() !== "deleted",
	);
	const own = snapshot.ownItems ?? relevant;
	const ownKeys = new Set(own.map(itemKey));
	const open = relevant.filter(isOpenLifecycleTodo);
	const openOwn = open.filter((item) => ownKeys.has(itemKey(item)));
	const deferred = open.filter((item) => !ownKeys.has(itemKey(item)));
	// The reconciliation is what every open item of the request needs:
	// the count of the items does not say whether they wait for the owner
	// or for the work of the agent.
	const reconciliation = reconcileTodos(openOwn, {
		completedItems: own.filter((item) => !isOpenLifecycleTodo(item)),
		validationState: snapshot.validationState
			? (item) => snapshot.validationState?.(item)
			: undefined,
		validationAvailable: snapshot.validationAvailability !== "unknown",
	});

	if (openOwn.length > 0) {
		return {
			work: "unfinished",
			open: openOwn,
			deferred,
			available: true,
			reason: `${openOwn.length} todo(s) of the request are still open`,
			reconciliation,
		};
	}
	const authorized = authorizedWorkOf(snapshot);
	if (authorized.action === "unknown") {
		// The backlog could not be read: the authorized work of the request
		// is unknown, and an unknown work is not a finished work.
		return {
			work: "unknown",
			open: [],
			deferred,
			available: true,
			reason: authorized.reason,
		};
	}
	if (authorized.action === "unfinished") {
		return {
			work: "unfinished",
			open: [],
			deferred,
			available: true,
			reason: authorized.reason,
		};
	}
	const validation = validationStateOf(snapshot, own);
	if (validation === "pending") {
		return {
			work: "unfinished",
			open: [],
			deferred,
			available: true,
			reason: "a required validation of the request has not passed",
		};
	}
	if (validation === "unknown") {
		// The ledger of the validation could not be read. The request is
		// not complete: a validation that cannot be read has not passed.
		return {
			work: "unknown",
			open: [],
			deferred,
			available: true,
			reason: "the state of the required validation could not be read",
		};
	}
	if (snapshot.reviewPending === true) {
		// The implementation of the request is done, but the review work
		// is not materialized yet: the request waits for the harness, and
		// the agent is not sent a continuation it cannot act on.
		return {
			work: "pending",
			open: [],
			deferred,
			available: true,
			reason:
				"the review work of the request is still to come: the implementation todos are done",
		};
	}
	if (own.length === 0) {
		// There is no work of the request in the list. That is not a proof
		// that the request is finished: the work of a request may never have
		// been recorded.
		return {
			work: "unknown",
			open: [],
			deferred,
			available: true,
			reason: "the task list holds no todo of the request",
		};
	}
	return {
		work: "complete",
		open: [],
		deferred,
		available: true,
		reason: `every todo of the request is done (${own.length} item(s))`,
	};
}

/** What the lifecycle does when the agent stops. */
export type ContinuationAction = "continue" | "idle" | "unverified" | "wait";

/** The decision of the lifecycle. */
export interface ContinuationDecision {
	/** The action. */
	action: ContinuationAction;
	/** Why, in words. */
	reason: string;
	/** The instruction for the agent, when the action continues the work. */
	instruction?: string;
	/** The state of the work the decision was taken on. */
	work: RequestWorkState;
	/**
	 * The open items of the request: the candidates of the continuation.
	 *
	 * The candidates are the work the request may continue. The dispatch
	 * selects the eligible ones of them, so the continuation names an item
	 * that may run and not every pending item of the list.
	 */
	candidates?: readonly LifecycleTodo[];
	/**
	 * The item the decision selected, with its priority.
	 *
	 * The Priority habit names the work that comes next: the selected
	 * item and the priority that selected it, so the report of the request
	 * says which work runs and why that work runs first.
	 */
	selected?: {
		/** The identity of the item. */
		id?: number | string;
		/** The subject of the item. */
		subject?: string;
		/** The priority of the item: a lower number is a higher priority. */
		priority: number;
	};
}

/** The options of the decision. */
export interface ContinuationOptions {
	/**
	 * How many bounded recoveries the request already had.
	 *
	 * A state that cannot be read is recovered a bounded number of times:
	 * the harness does not declare a completion it cannot prove, and it
	 * does not spin either.
	 */
	recoveries?: number;
	/** How many bounded recoveries a request may have. */
	maxRecoveries?: number;
	/**
	 * The state of the items the agent was already told about.
	 *
	 * The reconciliation is a reminder: the agent is told once about a
	 * state of the list, and it is not told again while nothing changed.
	 * The fingerprint is the state: it ignores the wording of an item and
	 * it moves when the blocker, the dependency, the status, the result of
	 * the validation or the relevant metadata moved.
	 */
	reconciledFingerprint?: string;
}

/** The default number of bounded recoveries of a request. */
export const DEFAULT_MAX_RECOVERIES = 1;

/**
 * The default number of continuations for the same work.
 *
 * The bound is the visible reason of a stall: three continuations for a
 * work that does not move are enough to know that the continuation does
 * not help.
 */
export const DEFAULT_MAX_CONTINUATIONS = 3;

/**
 * How many times the progress of a request may restart the budget of the
 * continuations for the same work.
 *
 * The restart is bounded: a request that keeps changing files continues a
 * bounded number of times and then pauses with a visible reason. The bound
 * is generous, because a chunk that edits files is working and must not be
 * interrupted for it.
 */
export const DEFAULT_MAX_PROGRESS_RESTARTS = 10;

/**
 * The separator between the open work and the progress of a request in the
 * key of a continuation.
 */
const PROGRESS_SEPARATOR = "#progress:";

/**
 * The instruction that continues the work of the request.
 *
 * It names the open work, so the agent continues the work of the request
 * instead of looking for other work.
 */
export function buildContinuationInstruction(
	view: RequestWorkView,
): string {
	const subjects = view.open
		.map((item) => (item.subject ?? "").trim())
		.filter((subject) => subject.length > 0);
	const lines = [
		"[harness:request-work] The request of the user is not finished.",
		"The task list of this request still holds open work:",
		...subjects.map((subject) => `- ${subject}`),
		"Continue with the next open item of this request.",
		"Do not start, resume or expand any other work, and do not look for other tasks.",
	];
	return lines.join("\n");
}

/**
 * The message that goes out when the request continues.
 *
 * The reconciliation instruction carries the state of the list: it names
 * every open item of the request with its classification, and it is not
 * replaced by a message about one item, because the state of the list is
 * the point of that message. Every other instruction names the eligible
 * item, so the agent is not handed the whole list of the request.
 */
export function continuationMessageFor(
	instruction: string,
	item?: LifecycleTodo | null,
): string {
	if (instruction.startsWith(RECONCILIATION_INSTRUCTION_MARKER)) {
		return instruction;
	}
	if (!item) return instruction;
	return buildContinuationInstruction({
		work: "unfinished",
		open: [item],
		deferred: [],
		available: true,
		reason: "",
	});
}

/**
 * The item the decision selected, with its priority.
 *
 * The Priority habit names the work that comes next: the selected item
 * and the priority that selected it, so the report of the request says
 * which work runs and why that work runs first. A list without a
 * candidate selects nothing.
 */
function selectedItem(candidates: readonly LifecycleTodo[]):
	| {
			id?: number | string;
			subject?: string;
			priority: number;
		}
	| undefined {
	const item = candidates[0];
	if (!item) return undefined;
	return {
		...(item.id === undefined ? {} : { id: item.id }),
		...(item.subject === undefined ? {} : { subject: item.subject }),
		priority: todoPriority(item),
	};
}

/**
 * The decision of the lifecycle, from the state of the work.
 *
 * - Work remains: the request continues, exactly once for that work.
 * - The work is done: the request ends, and the session stays idle.
 * - The state is unknown: the request is recovered a bounded number of
 *   times, and then the session waits for the human.
 */
export function decideContinuation(
	view: RequestWorkView,
	options: ContinuationOptions = {},
): ContinuationDecision {
	const maxRecoveries = options.maxRecoveries ?? DEFAULT_MAX_RECOVERIES;
	const recoveries = options.recoveries ?? 0;
	if (view.work === "unfinished") {
		const report = view.reconciliation;
		// The candidates are the todos themselves: the classified items
		// keep the todo they came from, so the continuation continues the
		// work of the item and not a copy of it.
		//
		// The Priority habit orders the candidates: the work that comes
		// first is the work with the highest priority, and the items that
		// are ready for closure follow the work that still has to be done.
		//
		// The eligible set is the one of the report: the same rule names
		// the work in both places, so the request continues exactly the
		// work that the report names. An item whose validation cannot be
		// read is eligible: the work continues, it only waits for its own
		// check.
		const eligible = report
			? eligibleReconciliationItems(report)
			: orderByPriority(view.open);
		if (report && eligible.length === 0) {
			// Every open item of the request waits for something outside
			// the agent: the request parks with the reason of the blocker
			// instead of waking the agent for work it cannot do.
			const leading = report.leading;
			return {
				action: "wait",
				reason: leading
					? `the open work of the request waits for something outside the agent: ${leading.reason}`
					: `the open work of the request waits for something outside the agent (${view.reason})`,
				work: view.work,
			};
		}
		const reconciliationFirst =
			report !== undefined &&
			report.ready.length > 0 &&
			report.fingerprint !== options.reconciledFingerprint;
		return {
			action: "continue",
			reason: view.reason,
			instruction: reconciliationFirst
				? buildReconciliationInstruction(report)
				: buildContinuationInstruction({
						...view,
						open: eligible,
					}),
			work: view.work,
			candidates: eligible,
			selected: selectedItem(eligible),
		};
	}
	if (view.work === "complete") {
		return {
			action: "idle",
			reason: view.reason,
			work: view.work,
		};
	}
	if (view.work === "pending") {
		// The work of the request is not done, but it is not the work of
		// the agent either: the harness owns the next step, so the request
		// waits instead of being continued.
		return {
			action: "wait",
			reason: view.reason,
			work: view.work,
		};
	}
	if (recoveries >= maxRecoveries) {
		return {
			action: "unverified",
			reason: `the state of the work is unknown (${view.reason}); the bounded recovery of the request is used up`,
			work: view.work,
		};
	}
	return {
		action: "continue",
		reason: `the state of the work is unknown (${view.reason}); the request is recovered once`,
		instruction: [
			"[harness:request-work] The state of the work of this request could not be read.",
			"Read the task list of this request (todo list) and continue the open work of this request.",
			"If the work of the request is done, say so and stop.",
			"Do not start, resume or expand any other work, and do not look for other tasks.",
		].join("\n"),
		work: view.work,
	};
}

/** The options of the controller of the lifecycle. */
export interface RequestLifecycleOptions {
	/** Reads the work of the request that is running. */
	readSnapshot: () => Promise<RequestWorkSnapshot | null | undefined>;
	/**
	 * Sends the continuation to the agent.
	 *
	 * The dispatch is the boundary of the request: it rechecks the
	 * terminal state and the generation of the request before it sends
	 * anything. A dispatch that reports a failure (false) means that the
	 * message did not reach the agent, and the work stays continuable.
	 */
	dispatch?: (
		instruction: string,
		decision: ContinuationDecision,
	) => Promise<void | boolean> | void | boolean;
	/**
	 * Cancels the continuations that the request owns.
	 *
	 * The harness owns its timers and its queued messages; the terminal
	 * transition gives them back.
	 */
	cancel?: (generation: number) => void;
	/** The number of the request that is running. */
	generation?: () => number;
	/**
	 * How many times the request may continue for the same work without
	 * progress.
	 */
	maxContinuations?: number;
	/**
	 * A token of the progress of the request.
	 *
	 * The work of a request is the list of its todos, but a chunk that
	 * edits files does not always change that list. The token is the
	 * bounded evidence of that progress: a change of the token means that
	 * the request moved, so the budget of the continuations starts again
	 * and the request is not labeled as one that did not progress.
	 */
	progress?: () => string;
	/**
	 * The reason of an observation that could not see the whole workspace.
	 *
	 * The harness observes the files of the workspace to know whether the
	 * request moves. An observation that could not read a part of the
	 * workspace is not a verified no-progress: the reason says that the
	 * observation was limited, so a pause names what was seen and what
	 * was not.
	 *
	 * The reason is empty when the workspace was observed completely.
	 */
	progressObservation?: () => string | undefined;
	/**
	 * Forgets the progress of the previous request.
	 *
	 * The evidence of the progress belongs to the request that collected
	 * it: the changes of the old request say nothing about the new one.
	 * The hook is called when a request of the human begins.
	 */
	resetProgress?: () => void;
	/**
	 * How many times the progress of the request may restart the budget of
	 * the continuations for the same work.
	 *
	 * The restart is bounded: a request that keeps changing files may not
	 * continue for ever.
	 */
	maxProgressRestarts?: number;
	/** How many bounded recoveries a request may have. */
	maxRecoveries?: number;
}

/** The state of one request. */
interface RequestLifecycleState {
	generation: number;
	terminal: boolean;
	terminalReason?: string;
	/**
	 * Is the request paused because it did not progress?
	 *
	 * A pause is not an end: the work of the request stays open, the
	 * authorized issues stay authorized and the countdowns of the request
	 * stay armed.
	 */
	stalled: boolean;
	/** Why the request is paused. */
	stalledReason?: string;
	recoveries: number;
	/** The work the request continued for. */
	continuedFor: string;
	/** The open work the request continued for. */
	continuedWork: string;
	/**
	 * How many times the progress of the request restarted the budget of
	 * the continuations for the same work.
	 */
	progressRestarts: number;
	/** How many times the request continued for the same work. */
	continuations: number;
	/** Is the continuation of the request still queued? */
	outstanding: boolean;
	/**
	 * The state of the items for which the reconciliation was sent.
	 *
	 * The reconciliation is sent once for a state of the items: the agent
	 * was already told, and it is not told again while nothing changed.
	 */
	reconciledFingerprint: string;
}

/**
 * The controller of the lifecycle of the requests.
 *
 * The controller is the single place that knows whether the request that
 * is running is finished. Every producer of a continuation asks it, so no
 * producer can start a turn for a request that is done.
 */
export class RequestLifecycleController {
	private readonly options: RequestLifecycleOptions;
	private state: RequestLifecycleState;

	constructor(options: RequestLifecycleOptions) {
		this.options = options;
		this.state = {
			generation: options.generation?.() ?? 0,
			terminal: false,
			stalled: false,
			recoveries: 0,
			continuedFor: "",
			continuedWork: "",
			progressRestarts: 0,
			continuations: 0,
			outstanding: false,
			reconciledFingerprint: "",
		};
	}

	/** The number of the request that is running. */
	get generation(): number {
		return this.options.generation?.() ?? this.state.generation;
	}

	/**
	 * How many times the request may continue for the same work.
	 */
	private get maxContinuations(): number {
		return this.options.maxContinuations ?? DEFAULT_MAX_CONTINUATIONS;
	}

	/** Is the request that is running finished? */
	get terminal(): boolean {
		return this.state.terminal;
	}

	/** Why the request ended, when it ended. */
	get terminalReason(): string | undefined {
		return this.state.terminalReason;
	}

	/**
	 * Is the request paused because it did not progress?
	 *
	 * The pause keeps the work of the request open: it is not a
	 * completion and it does not forget what the request authorized.
	 */
	get stalled(): boolean {
		return this.state.stalled;
	}

	/** Why the request is paused. */
	get stalledReason(): string | undefined {
		return this.state.stalledReason;
	}

	/**
	 * A request of the human begins.
	 *
	 * The state of the previous request is not carried over: it was the
	 * state of another request.
	 */
	beginRequest(generation?: number): void {
		// The progress of the previous request says nothing about the new
		// one, so the evidence is forgotten with it.
		this.options.resetProgress?.();
		this.state = {
			generation: generation ?? this.generation,
			terminal: false,
			stalled: false,
			recoveries: 0,
			continuedFor: "",
			continuedWork: "",
			progressRestarts: 0,
			continuations: 0,
			outstanding: false,
			reconciledFingerprint: "",
		};
	}

	/**
	 * The request is paused because it did not progress.
	 *
	 * A pause is not an end. The work of the request stays open, the
	 * issues it authorized stay authorized and the countdowns it armed stay
	 * armed: only a real completion gives them back. The pause is visible
	 * and it can be lifted deliberately.
	 */
	markStalled(reason: string): boolean {
		if (this.state.terminal || this.state.stalled) return false;
		this.state.stalled = true;
		this.state.stalledReason = reason;
		return true;
	}

	/**
	 * The pause of the request is lifted deliberately.
	 *
	 * The scope of the request stays: the work that is open and the issues
	 * that were authorized are the work of this request, and a recovery
	 * does not need a new request of the human that would lose them.
	 */
	resumeStalled(): boolean {
		if (!this.state.stalled) return false;
		this.state.stalled = false;
		this.state.stalledReason = undefined;
		this.state.continuations = 0;
		return true;
	}

	/**
	 * The request ends.
	 *
	 * The end is a transition, not a flag: it happens once per request, it
	 * gives the continuations of the request back, and it stops the
	 * producers that would start a new one.
	 */
	markTerminal(reason: string): boolean {
		if (this.state.terminal) return false;
		this.state.terminal = true;
		this.state.terminalReason = reason;
		try {
			this.options.cancel?.(this.state.generation);
		} catch {
			// The cleanup is a convenience: a failure of it must not keep
			// the request open, and it must not throw into the run.
		}
		return true;
	}

	/**
	 * Read the work of the request, without deciding anything.
	 *
	 * The guard of a late continuation needs the state of the work, not a
	 * continuation of its own.
	 */
	async readView(): Promise<RequestWorkView> {
		const state = this.state;
		let snapshot: RequestWorkSnapshot | null | undefined = null;
		try {
			snapshot = await this.options.readSnapshot();
		} catch {
			snapshot = null;
		}
		if (this.isStale(state)) {
			// The read belongs to a request that is not the one that is
			// running: its state is not the state of this request, and an
			// unknown state is never a completion.
			return {
				work: "unknown",
				open: [],
				deferred: [],
				available: false,
				reason: "the request was replaced while its state was read",
			};
		}
		return readRequestWork(snapshot);
	}

	/**
	 * Is a read of the work stale?
	 *
	 * The read of the work is asynchronous: the request of the human can
	 * replace the running one while the read is running. The result of
	 * such a read belongs to the request it was taken for, and it is never
	 * applied to the request that is running now.
	 */
	private isStale(state: RequestLifecycleState): boolean {
		return this.state !== state || this.generation !== state.generation;
	}

	/**
	 * Read the work of the request and decide what happens next.
	 *
	 * The decision is taken on the state of the work, never on the wording
	 * of the assistant.
	 */
	async settle(): Promise<ContinuationDecision> {
		// The state is captured before the read: the read is asynchronous
		// and the request of the human may replace the running one while
		// it runs. Every mutation below belongs to the captured state, and
		// a read of another request is rejected before it can mutate
		// anything.
		const state = this.state;
		if (state.terminal) {
			return {
				action: "idle",
				reason: state.terminalReason ?? "the request is finished",
				work: "complete",
			};
		}
		const snapshot = await this.readWork();
		if (this.isStale(state)) {
			return {
				action: "idle",
				reason: "the request was replaced while its state was read",
				work: "unknown",
			};
		}
		return this.decide(state, snapshot);
	}

	/**
	 * The read of the work, without a decision.
	 *
	 * A read that fails is an unknown state, never a completion.
	 */
	private async readWork(): Promise<RequestWorkSnapshot | null> {
		try {
			return (await this.options.readSnapshot()) ?? null;
		} catch {
			return null;
		}
	}

	/**
	 * The decision of the request, on a read that belongs to it.
	 *
	 * The state that is passed in is the state of the request the read was
	 * taken for: the counters and the deduplication of the continuation
	 * belong to it and not to a request that replaced it in the meantime.
	 */
	private async decide(
		state: RequestLifecycleState,
		snapshot: RequestWorkSnapshot | null,
	): Promise<ContinuationDecision> {
		const view = readRequestWork(snapshot);
		const decision = decideContinuation(view, {
			recoveries: state.recoveries,
			maxRecoveries: this.options.maxRecoveries,
			// The agent was already told about this state of the list: the
			// reminder is not repeated while nothing changed.
			reconciledFingerprint: state.reconciledFingerprint,
		});
		if (decision.action === "idle") {
			this.markTerminal(decision.reason);
			return decision;
		}
		if (decision.action === "unverified") {
			return decision;
		}
		if (decision.action === "wait") {
			// The request waits for the harness: it is not finished, and
			// the agent is not sent a continuation.
			return decision;
		}
		if (view.work === "unknown") {
			state.recoveries += 1;
		}
		// The same work is continued once while its queue entry is
		// outstanding. A queue entry that was consumed may be continued
		// again, but a work that does not progress is not continued for
		// ever: the request pauses with a visible reason.
		const key = this.workKey(view);
		const blocked = this.continuationGuard(state, key, decision);
		if (blocked) return blocked;
		if (key) {
			state.continuedFor = key;
			state.outstanding = true;
		}
		const sent = await this.send(decision);
		if (sent === "sent") {
			// The state of the items is recorded only when the reminder
			// really reached the agent: a message that was not sent was
			// never seen, and the state stays unknown to the agent.
			const fingerprint = view.reconciliation?.fingerprint ?? "";
			if (
				fingerprint &&
				decision.instruction?.startsWith(RECONCILIATION_INSTRUCTION_MARKER)
			) {
				state.reconciledFingerprint = fingerprint;
			}
		}
		if (sent !== "sent") {
			// The message did not reach the agent: there is no queue entry,
			// and the work stays continuable.
			if (key) {
				state.continuedFor = "";
				state.outstanding = false;
			}
			return {
				action: "idle",
				reason:
					sent === "stale"
						? "the request ended while its state was read"
						: `the continuation was not sent (${decision.reason})`,
				work: decision.work,
			};
		}
		return decision;
	}

	/**
	 * The guard of the repetitions of the continuation.
	 *
	 * The guard answers one question: may the continuation of this work go
	 * out now? A decision is returned when it may not, and nothing is
	 * returned when it may.
	 *
	 * - A queue entry that is still outstanding holds the continuation:
	 *   the agent has not seen it yet.
	 * - A paused request stays paused while its work did not change.
	 * - The budget of the continuations of the same work pauses the
	 *   request when it is spent. The work is unfinished, so the request
	 *   does not end: the scope of the request, the issues it authorized
	 *   and the countdowns it armed stay.
	 *
	 * The progress of the request is part of the key: a chunk that edits
	 * files without changing the todo list is progress, and the budget of
	 * the retries starts again. The restart is bounded, so the request may
	 * not continue for ever.
	 */
	private continuationGuard(
		state: RequestLifecycleState,
		key: string,
		decision: ContinuationDecision,
	): ContinuationDecision | null {
		const work = this.workOf(key);
		if (!work || work !== state.continuedWork) {
			// The work changed: the request made progress, so the pause is
			// lifted and the counter of the continuations starts again.
			state.continuations = 0;
			state.progressRestarts = 0;
			state.stalled = false;
			state.stalledReason = undefined;
			state.continuedWork = work;
			return null;
		}
		if (key !== state.continuedFor) {
			// The work is the same but the request moved: a chunk that edits
			// files without changing the todo list is progress, so the
			// budget of the retries starts again - as long as the bounded
			// number of the restarts is not spent.
			state.progressRestarts += 1;
			if (state.progressRestarts > this.maxProgressRestarts) {
				const reason = `the request continued for the same open work ${state.continuations} times; the files changed but the budget of the retries is spent`;
				this.markStalled(reason);
				return {
					action: "idle",
					reason: `${reason}; the request is paused and its work stays open (${decision.reason})`,
					work: decision.work,
				};
			}
			state.continuations = 0;
			return null;
		}
		if (state.outstanding) {
			return {
				action: "idle",
				reason: `the continuation for this work is still queued (${decision.reason})`,
				work: decision.work,
			};
		}
		if (state.stalled) {
			// The request is paused and the work did not change: it stays
			// paused, the work stays open and nothing is forgotten as
			// finished.
			return {
				action: "idle",
				reason: `the request is paused (${state.stalledReason ?? "it did not progress"}); its work is still open (${decision.reason})`,
				work: decision.work,
			};
		}
		state.continuations += 1;
		if (state.continuations < this.maxContinuations) return null;
		const reason = this.budgetReason(state.continuations);
		this.markStalled(reason);
		return {
			action: "idle",
			reason: `${reason}; the request is paused and its work stays open (${decision.reason})`,
			work: decision.work,
		};
	}

	/**
	 * The reason of the pause of a request whose budget is spent.
	 *
	 * The reason names what was observed: the work did not change, and the
	 * files did not change either when the harness could see them. It also
	 * names the budget, because the budget is what the human has to lift.
	 *
	 * When the harness could not see the whole workspace, the reason names
	 * that limit instead of claiming a verified no-change: the files may
	 * have changed without the harness being able to see it.
	 */
	private budgetReason(continuations: number): string {
		const limit = this.options.progressObservation?.();
		if (limit) {
			return `the request continued for the same open work ${continuations} times; ${limit}; the budget of the retries is spent`;
		}
		const files = this.options.progress
			? " without a change of the work and without a change of the files"
			: " without progress";
		return `the request continued for the same open work ${continuations} times${files}; the budget of the retries is spent`;
	}

	/**
	 * The number of times the progress of the request may restart the
	 * budget of the continuations.
	 */
	private get maxProgressRestarts(): number {
		return this.options.maxProgressRestarts ?? DEFAULT_MAX_PROGRESS_RESTARTS;
	}

	/** The open work of a continuation key. */
	private workOf(key: string): string {
		const at = key.indexOf(PROGRESS_SEPARATOR);
		return at === -1 ? key : key.slice(0, at);
	}

	/**
	 * The dispatch of the continuation.
	 *
	 * The dispatch rechecks the terminal state and the generation: the
	 * request may have ended while the state was read.
	 */
	private async send(decision: ContinuationDecision): Promise<"sent" | "refused" | "stale"> {
		if (!decision.instruction || !this.options.dispatch) return "sent";
		const state = this.state;
		if (state.terminal || this.generation !== state.generation) return "stale";
		const result = await this.options.dispatch(decision.instruction, decision);
		return result === false ? "refused" : "sent";
	}

	/**
	 * The continuation of the request was consumed.
	 *
	 * The queue entry of the continuation is gone: the run that carried it
	 * happened. The work of the request may be continued again, and the
	 * counter of the continuations without progress keeps its count.
	 */
	acknowledgeDelivery(generation?: number): void {
		const state = this.state;
		if (generation !== undefined && generation !== state.generation) return;
		state.outstanding = false;
	}

	/**
	 * The state of the items the agent was already told about.
	 *
	 * The empty string means that the agent was not told about the list
	 * yet. The harness reads it to keep one reminder system: the
	 * checkpoint of the package stands down while the request already
	 * reconciled its own items, and the agent is not told twice about the
	 * same state.
	 */
	reconciledFingerprint(): string {
		return this.state.reconciledFingerprint;
	}

	/** The key of the open work, for the deduplication of the continuation. */
	private workKey(view: RequestWorkView): string {
		if (view.work !== "unfinished") return "";
		const work = view.open
			.map((item) => `${itemKey(item)}:${(item.status ?? "").trim()}`)
			.sort()
			.join("|");
		// The state of the reconciliation is part of the work: a blocker
		// that changed, a dependency that was resolved or a validation that
		// ran is a different state of the work, and the budget of the
		// continuations starts again for it.
		const state = view.reconciliation?.fingerprint ?? "";
		const withState = state ? `${work}|${state}` : work;
		const progress = this.options.progress?.() ?? "";
		return progress
			? `${withState}${PROGRESS_SEPARATOR}${progress}`
			: withState;
	}
}
