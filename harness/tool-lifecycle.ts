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
} as const;

/**
 * The default interval of the deadline tick, in milliseconds.
 */
export const DEFAULT_TICK_MS = 1_000;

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
		const timedOut = looksLikeHostTimeout(call.result) || looksLikeHostTimeout(call.error);
		const pastDeadline =
			entry.deadlineAtMs !== undefined && endedAtMs > entry.deadlineAtMs;

		let outcome: ToolLifecycleOutcome;
		if (timedOut) outcome = "timed-out";
		else if (entry.cancelOutcome === "accepted") outcome = "cancelled";
		else if (call.isError === true) outcome = "failed";
		else outcome = "completed";

		const overrun = timedOut || pastDeadline || entry.overrun;
		const error = outcome === "failed" || timedOut ? this.boundedError(call) : undefined;
		const record = this.recordOf(entry, outcome, elapsedMs);
		record.overrun = overrun;
		record.error = error;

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
			if (entry.overrun) continue;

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
			records.push(record);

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
		return `${record.toolName || "tool"} ${elapsed}/${deadline}${overrun} last=${record.lastEvent} cancel=${record.cancelOutcome}`;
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
			overrun: entry.overrun,
			lastEvent: entry.lastEvent,
			cancelOutcome: entry.cancelOutcome,
			notified: entry.notified,
			error: undefined,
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
		this.options.onEvent?.({
			name,
			toolCallId: entry.toolCallId,
			toolName: entry.toolName,
			atMs: this.now(),
			fields,
		});
	}
}
