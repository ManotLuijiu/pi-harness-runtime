/**
 * The lifecycle of a tool call.
 *
 * The harness observes the calls of the agent and reports what really
 * happened to them. The report is the truth about the call, not about the
 * intention of the call:
 *
 * - A call that ends inside its budget completed.
 * - A call that the host killed at its timeout timed out. The host is the
 *   only one that can prove that: the harness reports the timeout of the
 *   host, never a kill that it did not perform.
 * - A call whose deadline passed while it still ran is an overrun. The
 *   host of Pi has no per-call cancellation, so the harness attempts the
 *   cancellation only when the host offers one, and it reports the
 *   limitation instead of claiming a termination.
 * - A call that failed failed.
 *
 * The observer keeps the facts of the budget of the call next to the facts
 * of its execution, so the report can name the elapsed time, the deadline,
 * the overrun, the last observed event and the outcome of the
 * cancellation. The status line is bounded: it is a line of a footer, not a
 * report of the work.
 *
 * The observer never closes a todo and never marks a validation as
 * completed. A validation that timed out stays pending in the ledger, and
 * the observer only says what it saw.
 */

import type { ToolBudget } from "./tool-budget.ts";

/**
 * The outcome of a call.
 */
export type ToolLifecycleOutcome =
	| "completed"
	| "timed-out"
	| "cancelled"
	| "failed"
	| "running";

/**
 * The state of a call, as far as the harness can prove it.
 *
 * The states separate four facts that the harness used to mix:
 *
 * - `running`: the call started and its deadline has not passed.
 * - `ended`: the call ended and the deadline says nothing about it.
 * - `deadline-passed`: the deadline passed while the call still ran. The
 *   host of Pi cannot cancel a single call, so the outcome of the command
 *   is unknown: the harness reports the overrun and never claims a kill.
 * - `timed-out`: the host reported the timeout of the call, so the
 *   termination is confirmed.
 * - `missing-completion`: the call produced no completion event at all, so
 *   the harness cannot even tell that the command ended.
 */
export type ToolLifecycleState =
	| "running"
	| "ended"
	| "deadline-passed"
	| "timed-out"
	| "missing-completion";

/**
 * What happened to the attempt to cancel a call.
 *
 * `not-supported` is the honest answer of the host of Pi 1.6.1: it can
 * abort the turn, but not one call of it.
 */
export type ToolCancelOutcome =
	| "accepted"
	| "not-supported"
	| "refused"
	| "not-attempted";

/**
 * A structured event of the lifecycle.
 *
 * The fields are plain numbers and short strings. The text of a command
 * and the output of a call never enter an event.
 */
export interface ToolLifecycleEvent {
	/** The name of the event, for example `harness.tool-budget.start`. */
	name: string;
	toolCallId: string;
	toolName: string;
	/** The wall-clock time of the event, in milliseconds. */
	atMs: number;
	fields: Record<string, string | number | boolean>;
}

/**
 * The record of one call.
 */
export interface ToolLifecycleRecord {
	toolCallId: string;
	toolName: string;
	/** The wall-clock time of the start of the call, in milliseconds. */
	startedAtMs: number;
	/** The wall-clock time of the deadline, when the call had one. */
	deadlineAtMs: number | undefined;
	/** The elapsed time of the call, in milliseconds. */
	elapsedMs: number;
	outcome: ToolLifecycleOutcome;
	/** The state of the call, as far as the harness can prove it. */
	state: ToolLifecycleState;
	/** True when the deadline passed while the call still ran. */
	overrun: boolean;
	/** The last event that was observed for the call. */
	lastEvent: string;
	/** What happened to the attempt to cancel the call. */
	cancelOutcome: ToolCancelOutcome;
	/** True when the owner was notified about the overrun. */
	notified: boolean;
	/** The bounded reason of a failure, without the output of the call. */
	error: string | undefined;
	/** The next step for the owner, when the state calls for one. */
	nextStep: string | undefined;
}

/**
 * The seams of the observer.
 *
 * The clock and the timer are injected, so the tests never sleep and the
 * behaviour of a deadline is decided by the test instead of by the
 * machine.
 */
export interface ToolLifecycleOptions {
	/** The wall clock, in milliseconds. */
	now?: () => number;
	/** The sink of the structured events. */
	onEvent?: (event: ToolLifecycleEvent) => void;
	/** The sink of the notification of the owner. */
	notify?: (record: ToolLifecycleRecord) => void;
	/**
	 * The sink of the state changes of a call.
	 *
	 * The tick of the deadline produces a record when a call passes its
	 * deadline or when it reports no completion at all. The wiring of the
	 * host needs those records while the call is still open, because the
	 * status line of the session is otherwise only written when the host
	 * reports the end of the call - which is exactly the event that a call
	 * without a completion never sends.
	 */
	onState?: (record: ToolLifecycleRecord) => void;
	/**
	 * The cancellation of a call.
	 *
	 * It returns what the host did with the attempt. A host without a
	 * per-call cancellation returns `not-supported`.
	 */
	cancel?: (toolCallId: string) => ToolCancelOutcome;
	/** The timer of the deadline tick. */
	setTimeout?: (callback: () => void, delayMs: number) => unknown;
	/** The cancel of the timer of the deadline tick. */
	clearTimeout?: (handle: unknown) => void;
	/** The interval of the deadline tick, in milliseconds. */
	tickMs?: number;
	/**
	 * The grace after the deadline before a call without a completion
	 * event is reported as missing.
	 *
	 * The host of Pi kills a call at its timeout, so the completion event
	 * arrives right after the deadline. The grace is the room for that
	 * event; a call that is still open after it has no evidence at all.
	 */
	missingCompletionGraceMs?: number;
	/**
	 * The identifier of the session that the call belongs to.
	 *
	 * The identifier correlates the report with the session, and the text
	 * of the command never enters it.
	 */
	sessionId?: () => string;
	/** The number of calls that are observed at the same time. */
	maxOpenCalls?: number;
}

/**
 * The name of the events of the lifecycle.
 *
 * The names are not in the remote allowlist of the logging pipeline, so
 * the events stay on the machine until an explicit entry justifies the
 * shipping.
 */
export const TOOL_LIFECYCLE_EVENTS = {
	start: "harness.tool-budget.start",
	deadline: "harness.tool-budget.deadline",
	timeout: "harness.tool-budget.timeout",
	cancel: "harness.tool-budget.cancel",
	exit: "harness.tool-budget.exit",
	overrun: "harness.tool-budget.overrun",
	missing: "harness.tool-budget.missing-completion",
} as const;

/**
 * The default interval of the deadline tick, in milliseconds.
 */
export const DEFAULT_TICK_MS = 1_000;

/**
 * The default grace after the deadline before a call without a completion
 * event is reported as missing, in milliseconds.
 */
export const DEFAULT_MISSING_COMPLETION_GRACE_MS = 30_000;

/**
 * The default number of calls that are observed at the same time.
 */
export const DEFAULT_MAX_OPEN_CALLS = 64;

/**
 * The bound of the text that is read out of a result, in characters.
 */
const TEXT_BOUND = 2_000;

/**
 * The bound of the reason of a failure, in characters.
 */
const ERROR_BOUND = 200;

/**
 * The text of a result or of an error, bounded.
 */
function textOf(value: unknown): string {
	if (typeof value === "string") return value.slice(0, TEXT_BOUND);
	if (value === undefined || value === null) return "";
	if (typeof value !== "object") return String(value).slice(0, TEXT_BOUND);
	try {
		return JSON.stringify(value).slice(0, TEXT_BOUND);
	} catch {
		return "";
	}
}

/**
 * Whether a result or an error is the timeout of the host.
 *
 * The host of Pi reports the timeout of the bash tool as
 * `timeout:<seconds>` and the model sees `Command timed out after N
 * seconds`. Both are the proof that the host ended the call.
 */
export function looksLikeHostTimeout(value: unknown): boolean {
	const text = textOf(value);
	if (!text) return false;
	return /timed out after \d+\s*seconds?/i.test(text) || /timeout:\d+/i.test(text);
}

/**
 * Whether a result carries the documented message of a timeout of the host.
 *
 * The bash tool of Pi turns the timeout of the shell backend into the
 * message "Command timed out after N seconds" before the result exists
 * (the form `timeout:<seconds>` is the internal message of the backend,
 * and the tool converts it). The documented message is therefore the only
 * text of a result that proves a timeout of the host.
 *
 * The loose form is deliberately not matched here: the output of a
 * command belongs to the command, and a command that fails while its
 * output mentions `timeout:5` did not time out.
 */
function looksLikeDocumentedHostTimeout(value: unknown): boolean {
	const text = textOf(value);
	if (!text) return false;
	return /timed out after \d+\s*seconds?/i.test(text);
}

/**
 * Whether a result carries the structured fact of a timeout of the host.
 *
 * The host reports a timeout of the bash tool as an error result whose
 * message is "Command timed out after N seconds", and a tool that reports
 * a timeout in a machine readable way carries a flag. The structured flag
 * is authoritative where it exists, because it cannot be confused with
 * ordinary output.
 */
function isStructuredHostTimeout(value: unknown): boolean {
	if (!value || typeof value !== "object") return false;
	const record = value as Record<string, unknown>;
	if (record.timedOut === true || record.isTimeout === true) return true;
	const error = record.error;
	if (error && typeof error === "object") {
		const failure = error as Record<string, unknown>;
		if (failure.type === "timeout" || failure.name === "TimeoutError") return true;
		if (failure.timedOut === true || failure.isTimeout === true) return true;
	}
	return false;
}

/**
 * The budget that gives a call a deadline that the harness can report.
 *
 * Only a declared budget carries one: the timeout of the call, the plan of
 * the request or the tier of the request. The default budget of the module
 * is the budget of an operation that the harness manages itself, and the
 * harness does not impose it on the host, so it is not a deadline of the
 * call that the observer may report.
 */
export function declaredBudget(budget: ToolBudget | undefined): ToolBudget | undefined {
	if (!budget) return undefined;
	return budget.source.startsWith("declared") ? budget : undefined;
}

/**
 * The budget that gives a call a deadline that the observer can watch.
 *
 * A declared budget carries one: the timeout of the call, the plan of the
 * request or the tier of the request. The fallback deadline carries one
 * too: it is the finite deadline of a call that declares nothing, and a
 * call that is watched is never a call that hangs unnoticed.
 *
 * The default budget of the module is the budget of an operation that the
 * harness manages itself, such as a probe with its own deadline, so it is
 * not a deadline of the call that the observer may report.
 */
export function observableBudget(budget: ToolBudget | undefined): ToolBudget | undefined {
	if (!budget) return undefined;
	if (budget.source.startsWith("declared")) return budget;
	return budget.source === "fallback" ? budget : undefined;
}

/**
 * The state of a call that ended.
 *
 * The host confirmed the termination (timed-out), the deadline passed
 * while the call ran (deadline-passed), or the call ended inside its
 * deadline (ended).
 */
function stateOfCall(
	timedOut: boolean,
	pastDeadline: boolean,
	overrun: boolean,
): ToolLifecycleState {
	if (timedOut) return "timed-out";
	if (pastDeadline || overrun) return "deadline-passed";
	return "ended";
}

/**
 * The next step for the owner, given the state of a call.
 *
 * The sentence is short and it names what the owner can do. The text of
 * the command never enters it.
 */
export function nextStepFor(state: ToolLifecycleState): string | undefined {
	switch (state) {
		case "timed-out":
			return "the host ended the call at its timeout, so the command was killed from outside: a child of it may still run";
		case "deadline-passed":
			return "the host of Pi cannot cancel a single call, so the command may still run: check the process before it is started again";
		case "missing-completion":
			return "the call never reported a completion, so the interface still waits: interrupt the turn to recover";
		default:
			return undefined;
	}
}

/**
 * The short next step of a state, for the status line.
 *
 * The status line is a bounded row of the footer, so it carries a short
 * phrase and not the whole sentence of the owner. The sentence stays in
 * the record and in the notification, where there is room for it.
 */
function shortNextStepFor(state: ToolLifecycleState): string | undefined {
	switch (state) {
		case "timed-out":
		case "deadline-passed":
			return "check the process";
		case "missing-completion":
			return "interrupt the turn";
		default:
			return undefined;
	}
}

/**
 * A call that the observer watches.
 */
interface OpenCall {
	toolCallId: string;
	toolName: string;
	startedAtMs: number;
	deadlineAtMs: number | undefined;
	budget: ToolBudget | undefined;
	lastEvent: string;
	cancelOutcome: ToolCancelOutcome;
	overrun: boolean;
	notified: boolean;
	state: ToolLifecycleState;
	notifiedMissing: boolean;
}

/**
 * The observer of the calls of the agent.
 */
export class ToolLifecycleObserver {
	private readonly options: ToolLifecycleOptions;
	private readonly now: () => number;
	private readonly open = new Map<string, OpenCall>();
	private readonly records: ToolLifecycleRecord[] = [];
	private timer: unknown;
	private stopped = false;

	constructor(options: ToolLifecycleOptions = {}) {
		this.options = options;
		this.now = options.now ?? (() => Date.now());
	}

	/**
	 * The calls that are open right now.
	 */
	openCalls(): number {
		return this.open.size;
	}

	/**
	 * The records of the calls that ended, bounded to the last ones.
	 */
	history(limit = 20): ToolLifecycleRecord[] {
		return this.records.slice(-limit);
	}

	/**
	 * The records of the calls that are open and carry a warning.
	 *
	 * A call that reached its deadline and did not finish keeps a warning
	 * while it waits: the owner has to see it, and the end of another call
	 * must not hide it. The row of the status of the session is rendered
	 * from these records, so the truth of the states stays in the observer
	 * and the wiring does not have to know them.
	 */
	activeWarnings(): ToolLifecycleRecord[] {
		const now = this.now();
		const records: ToolLifecycleRecord[] = [];
		for (const entry of this.open.values()) {
			if (entry.state !== "deadline-passed" && entry.state !== "missing-completion") {
				continue;
			}
			const record = this.recordOf(entry, "running", Math.max(0, now - entry.startedAtMs));
			record.overrun = entry.overrun;
			record.state = entry.state;
			record.nextStep = nextStepFor(entry.state);
			records.push(record);
		}
		return records;
	}

	/**
	 * A call begins.
	 *
	 * The budget of the call is the fact that the deadline comes from. A
	 * call without a budget has no deadline, and the observer says so
	 * instead of inventing one.
	 */
	begin(call: {
		toolCallId: string;
		toolName: string;
		budget?: ToolBudget;
	}): ToolLifecycleRecord | undefined {
		const toolCallId = String(call.toolCallId ?? "");
		if (!toolCallId) return undefined;
		const startedAtMs = this.now();
		const entry: OpenCall = {
			toolCallId,
			toolName: String(call.toolName ?? ""),
			startedAtMs,
			deadlineAtMs: call.budget ? startedAtMs + call.budget.deadlineMs : undefined,
			budget: call.budget,
			lastEvent: "call",
			cancelOutcome: "not-attempted",
			overrun: false,
			notified: false,
			state: "running",
			notifiedMissing: false,
		};
		// The observation is bounded: a burst of calls does not grow the
		// observer without a limit.
		if (this.open.size >= this.maxOpenCalls()) {
			const oldest = this.open.keys().next();
			if (!oldest.done) this.open.delete(oldest.value);
		}
		this.open.set(toolCallId, entry);
		this.emit(TOOL_LIFECYCLE_EVENTS.start, entry, {
			deadline_ms: entry.deadlineAtMs ?? 0,
			has_deadline: entry.deadlineAtMs !== undefined,
			budget_source: entry.budget?.source ?? "none",
			host_timeout_s: entry.budget?.hostTimeoutSeconds ?? 0,
		});
		return this.recordOf(entry, "running", 0);
	}

	/**
	 * An event of the host was observed for a call.
	 */
	note(toolCallId: string, event: string): void {
		const entry = this.open.get(String(toolCallId ?? ""));
		if (!entry) return;
		entry.lastEvent = String(event ?? "event");
	}

	/**
	 * A call ended.
	 *
	 * The result of the host decides the outcome: a call that the host
	 * killed at its timeout timed out, a call that failed failed, and a
	 * call that the harness cancelled was cancelled.
	 */
	end(call: {
		toolCallId: string;
		isError?: boolean;
		result?: unknown;
		error?: unknown;
		durationMs?: number;
	}): ToolLifecycleRecord | undefined {
		const toolCallId = String(call.toolCallId ?? "");
		const entry = this.open.get(toolCallId);
		if (!entry) return undefined;
		this.open.delete(toolCallId);

		const endedAtMs = this.now();
		const elapsedMs =
			typeof call.durationMs === "number" && Number.isFinite(call.durationMs)
				? call.durationMs
				: Math.max(0, endedAtMs - entry.startedAtMs);
		const timedOut = this.isTimedOut(entry, call);
		const pastDeadline =
			entry.deadlineAtMs !== undefined && endedAtMs > entry.deadlineAtMs;

		let outcome: ToolLifecycleOutcome;
		if (timedOut) outcome = "timed-out";
		else if (entry.cancelOutcome === "accepted") outcome = "cancelled";
		else if (call.isError === true) outcome = "failed";
		else outcome = "completed";

		const overrun = timedOut || pastDeadline || entry.overrun;
		const error = outcome === "failed" || timedOut ? this.boundedError(call) : undefined;
		// The state names what the harness can prove: the host confirmed
		// the termination (timed-out), the deadline passed while the call
		// ran (deadline-passed), or the call ended inside its deadline.
		entry.state = stateOfCall(timedOut, pastDeadline, entry.overrun);
		const record = this.recordOf(entry, outcome, elapsedMs);
		record.overrun = overrun;
		record.error = error;
		record.state = entry.state;
		record.nextStep = nextStepFor(entry.state);

		if (timedOut) {
			this.emit(TOOL_LIFECYCLE_EVENTS.timeout, entry, {
				elapsed_ms: elapsedMs,
				deadline_ms: entry.deadlineAtMs ?? 0,
				overrun,
			});
		}
		this.emit(TOOL_LIFECYCLE_EVENTS.exit, entry, {
			outcome,
			elapsed_ms: elapsedMs,
			deadline_ms: entry.deadlineAtMs ?? 0,
			overrun,
			cancel: entry.cancelOutcome,
		});
		this.remember(record);
		return record;
	}

	/**
	 * The tick of the deadline.
	 *
	 * A call whose deadline passed while it still runs is an overrun. The
	 * harness attempts the cancellation only when the host offers one, and
	 * it reports the limitation instead of claiming a termination. The
	 * owner is notified once per overrun.
	 */
	tick(): ToolLifecycleRecord[] {
		const now = this.now();
		const records: ToolLifecycleRecord[] = [];
		for (const entry of this.open.values()) {
			if (entry.deadlineAtMs === undefined) continue;
			if (now < entry.deadlineAtMs) continue;

			if (entry.state === "running") {
				// The deadline passed while the call still runs. The harness
				// attempts the cancellation only when the host offers one,
				// and it reports the limitation instead of claiming a
				// termination. The owner is notified once per overrun.
				entry.state = "deadline-passed";
				entry.overrun = true;
				const cancelOutcome = this.attemptCancel(entry);
				this.emit(TOOL_LIFECYCLE_EVENTS.deadline, entry, {
					deadline_ms: entry.deadlineAtMs,
					elapsed_ms: Math.max(0, now - entry.startedAtMs),
				});
				this.emit(TOOL_LIFECYCLE_EVENTS.cancel, entry, {
					cancel: cancelOutcome,
				});

				const record = this.recordOf(entry, "running", Math.max(0, now - entry.startedAtMs));
				record.overrun = true;
				record.state = entry.state;
				record.nextStep = nextStepFor(entry.state);
				records.push(record);
				this.options.onState?.(record);

				if (!entry.notified) {
					entry.notified = true;
					record.notified = true;
					this.emit(TOOL_LIFECYCLE_EVENTS.overrun, entry, {
						elapsed_ms: Math.max(0, now - entry.startedAtMs),
						deadline_ms: entry.deadlineAtMs,
						cancel: cancelOutcome,
					});
					this.options.notify?.(record);
				}
				continue;
			}

			// The deadline passed and the call is still open. The host kills
			// a call at its timeout, so the completion event arrives right
			// after the deadline; when the grace is over and no completion
			// arrived, the harness has no evidence that the call ended.
			if (
				entry.state === "deadline-passed" &&
				now >= entry.deadlineAtMs + this.missingCompletionGraceMs()
			) {
				entry.state = "missing-completion";
				const record = this.recordOf(entry, "running", Math.max(0, now - entry.startedAtMs));
				record.overrun = true;
				record.state = entry.state;
				record.nextStep = nextStepFor(entry.state);
				records.push(record);
				this.options.onState?.(record);

				if (!entry.notifiedMissing) {
					entry.notifiedMissing = true;
					this.emit(TOOL_LIFECYCLE_EVENTS.missing, entry, {
						elapsed_ms: Math.max(0, now - entry.startedAtMs),
						deadline_ms: entry.deadlineAtMs,
						grace_ms: this.missingCompletionGraceMs(),
					});
					this.options.notify?.(record);
				}
			}
		}
		return records;
	}

	/**
	 * The bounded line of the status of a call.
	 */
	statusLine(record: ToolLifecycleRecord): string {
		const deadline =
			record.deadlineAtMs === undefined
				? "no-deadline"
				: `${Math.max(0, record.deadlineAtMs - record.startedAtMs) / 1000}s`;
		const elapsed = `${(record.elapsedMs / 1000).toFixed(1)}s`;
		const overrun = record.overrun ? " overrun" : "";
		// The next step belongs to the line: the owner reads the footer
		// while the interface still waits, and the line has to say what
		// the harness can prove and what the owner can do. The phrase is
		// short, because the line of the footer is bounded.
		const nextStep = shortNextStepFor(record.state);
		return `${record.toolName || "tool"} ${elapsed}/${deadline}${overrun} state=${record.state} last=${record.lastEvent} cancel=${record.cancelOutcome}${nextStep ? ` next=${nextStep}` : ""}`;
	}

	/**
	 * The tick of the deadline runs on its own.
	 */
	start(): void {
		if (this.timer !== undefined) return;
		this.stopped = false;
		this.schedule();
	}

	/**
	 * The tick of the deadline stops.
	 */
	stop(): void {
		this.stopped = true;
		if (this.timer !== undefined) {
			this.options.clearTimeout?.(this.timer);
			this.timer = undefined;
		}
	}

	/**
	 * The maximum number of calls that are observed at the same time.
	 */
	private maxOpenCalls(): number {
		return this.options.maxOpenCalls ?? DEFAULT_MAX_OPEN_CALLS;
	}

	/**
	 * The grace after the deadline before a call without a completion
	 * event is reported as missing.
	 */
	private missingCompletionGraceMs(): number {
		return (
			this.options.missingCompletionGraceMs ?? DEFAULT_MISSING_COMPLETION_GRACE_MS
		);
	}

	/**
	 * The next tick of the deadline.
	 */
	private schedule(): void {
		if (this.stopped) return;
		const setTimer =
			this.options.setTimeout ??
			((callback: () => void, delayMs: number) => setTimeout(callback, delayMs) as unknown);
		this.timer = setTimer(() => {
			this.timer = undefined;
			if (this.stopped) return;
			try {
				this.tick();
			} finally {
				this.schedule();
			}
		}, this.options.tickMs ?? DEFAULT_TICK_MS);
	}

	/**
	 * Whether the host ended the call at its timeout.
	 *
	 * The host is the only one that can prove that. The structured fact of
	 * the host comes first: a result that carries the flag of a timeout.
	 * The text fallback is scoped: it applies to the bash tool and to an
	 * error result, because ordinary successful output that mentions a
	 * timeout is output and not a termination.
	 */
	private isTimedOut(
		entry: OpenCall,
		call: { isError?: boolean; result?: unknown; error?: unknown },
	): boolean {
		if (isStructuredHostTimeout(call.result)) return true;
		if (isStructuredHostTimeout(call.error)) return true;
		if (call.isError !== true) return false;
		if (entry.toolName !== "bash") return false;
		return (
			looksLikeDocumentedHostTimeout(call.result) ||
			looksLikeDocumentedHostTimeout(call.error)
		);
	}

	/**
	 * The attempt to cancel a call.
	 */
	private attemptCancel(entry: OpenCall): ToolCancelOutcome {
		if (!this.options.cancel) {
			entry.cancelOutcome = "not-supported";
			return entry.cancelOutcome;
		}
		let outcome: ToolCancelOutcome;
		try {
			outcome = this.options.cancel(entry.toolCallId);
		} catch {
			outcome = "refused";
		}
		entry.cancelOutcome = outcome;
		return outcome;
	}

	/**
	 * The reason of a failure, bounded and without the output.
	 */
	private boundedError(call: { result?: unknown; error?: unknown }): string | undefined {
		const text = textOf(call.error) || textOf(call.result);
		if (!text) return undefined;
		return text.slice(0, ERROR_BOUND);
	}

	/**
	 * The record of a call.
	 */
	private recordOf(
		entry: OpenCall,
		outcome: ToolLifecycleOutcome,
		elapsedMs: number,
	): ToolLifecycleRecord {
		return {
			toolCallId: entry.toolCallId,
			toolName: entry.toolName,
			startedAtMs: entry.startedAtMs,
			deadlineAtMs: entry.deadlineAtMs,
			elapsedMs,
			outcome,
			state: entry.state,
			overrun: entry.overrun,
			lastEvent: entry.lastEvent,
			cancelOutcome: entry.cancelOutcome,
			notified: entry.notified,
			error: undefined,
			nextStep: nextStepFor(entry.state),
		};
	}

	/**
	 * A record is kept, bounded.
	 */
	private remember(record: ToolLifecycleRecord): void {
		this.records.push(record);
		const bound = this.maxOpenCalls();
		while (this.records.length > bound) this.records.shift();
	}

	/**
	 * A structured event is emitted.
	 */
	private emit(
		name: string,
		entry: OpenCall,
		fields: Record<string, string | number | boolean>,
	): void {
		const sessionId = this.options.sessionId?.();
		this.options.onEvent?.({
			name,
			toolCallId: entry.toolCallId,
			toolName: entry.toolName,
			atMs: this.now(),
			fields: sessionId ? { ...fields, session_id: sessionId } : fields,
		});
	}
}
