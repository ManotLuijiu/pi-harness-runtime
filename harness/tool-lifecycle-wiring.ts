/**
 * The wiring of the observer of the tool lifecycle into the host.
 *
 * The host of the harness emits the events of a call: `tool_call` before
 * the call runs and `tool_execution_end` after it ended. The wiring pairs
 * those events with the observer of the lifecycle, so the report of a call
 * says what really happened to it.
 *
 * The wiring owns the seams that the host cannot decide:
 *
 * - The budget of a call is decided from the declared facts, and the
 *   wiring asks for it through a callback, so the decision stays in the
 *   module that owns the facts.
 * - The status of the call is a line of the footer, so it is bounded and
 *   it is cleared when the call ended without an overrun.
 * - The events and the notification of an overrun go to the local log and
 *   to the owner, never to a remote transport by accident.
 */

import {
	ToolLifecycleObserver,
	observableBudget,
	type ToolLifecycleRecord,
} from "./tool-lifecycle.ts";
import { oneLineError } from "./startup-report.ts";
import type { ToolBudget } from "./tool-budget.ts";

/**
 * The call that the host is about to run.
 */
export interface ToolCallLike {
	toolCallId?: string;
	toolName?: string;
	input?: unknown;
}

/**
 * The call that the host has finished.
 */
export interface ToolExecutionEndLike {
	toolCallId?: string;
	toolName?: string;
	result?: unknown;
	isError?: boolean;
	durationMs?: number;
}

/**
 * The part of the host that the wiring needs.
 */
export interface ToolLifecycleHost {
	on(
		event: "tool_call",
		handler: (event: ToolCallLike, ctx: unknown) => void | Promise<void>,
	): void;
	on(
		event: "tool_execution_end",
		handler: (event: ToolExecutionEndLike, ctx: unknown) => void,
	): void;
}

/**
 * The outcome of the budget of a call.
 */
export interface ToolBudgetApplicationResult {
	/** True when the host timeout of the call was written. */
	applied: boolean;
	/** The budget of the call, when there is one. */
	budget: ToolBudget | undefined;
	/** Why the budget is what it is. */
	reason: string;
}

/**
 * The seams of the wiring.
 */
export interface ToolLifecycleWiringOptions {
	/**
	 * The budget of a call.
	 *
	 * It decides the budget from the declared facts of the request, and it
	 * may write the timeout of the input of the call.
	 */
	applyBudget?: (
		toolName: string,
		input: unknown,
		ctx: unknown,
	) => Promise<ToolBudgetApplicationResult>;
	/** The status line of the call. */
	onStatus?: (line: string | undefined, ctx: unknown) => void;
	/** The local log of the harness. */
	log?: (message: string) => void;
	/** The notification of the owner about an overrun. */
	notify?: (record: ToolLifecycleRecord) => void;
	/** The wall clock of the observer. */
	now?: () => number;
	/**
	 * The grace between the deadline of a call and the report of a missing
	 * completion, in milliseconds.
	 */
	missingCompletionGraceMs?: number;
	/**
	 * The identifier of the session that the calls belong to.
	 *
	 * The identifier correlates the report with the session. The text of
	 * the command never enters the report.
	 */
	sessionId?: () => string;
}

/**
 * What the wiring returns to its caller.
 */
export interface ToolLifecycleWiring {
	/** The observer of the calls. */
	observer: ToolLifecycleObserver;
	/** The wiring stops the tick of the deadline. */
	stop: () => void;
}

/**
 * The status key of the harness.
 */
export const TOOL_BUDGET_STATUS_KEY = "harness-tool-budget";

/**
 * The row of the status line of the session.
 *
 * More than one call can be open at the same time, and one row describes
 * the session. A call that waits with a warning keeps the row, so the end
 * of another call must not hide it: the row is rendered from the warnings
 * of the calls that are open and from the terminal status that the
 * session retains. A state change reports its own record, because it is
 * the newest fact of the session.
 */
function renderStatusRow(
	observer: ToolLifecycleObserver,
	retained: ToolLifecycleRecord | undefined,
	preferred?: ToolLifecycleRecord,
): string | undefined {
	if (
		preferred &&
		(preferred.state === "deadline-passed" || preferred.state === "missing-completion")
	) {
		return observer.statusLine(preferred);
	}
	const warning = observer.activeWarnings()[0];
	if (warning) return observer.statusLine(warning);
	if (retained) return observer.statusLine(retained);
	return undefined;
}

/**
 * Register the observer of the tool lifecycle on the host.
 *
 * The wiring registers itself before the host runs a call, so the budget
 * of the call is written before the call executes.
 */
export function registerToolLifecycle(
	host: ToolLifecycleHost,
	options: ToolLifecycleWiringOptions = {},
): ToolLifecycleWiring {
	// The context of a call, kept while the call is open.
	//
	// The status updater of the session needs the context of the host to
	// write its row, and a state change of a call arrives from the tick of
	// the deadline, where no host event carries a context. The context of
	// the call that began is the context of its session, so the row is
	// written with the identity of the call and of the session.
	const contexts = new Map<string, unknown>();
	// The terminal status that the session retains.
	//
	// A call that ended with a timeout keeps its line until a later call
	// ends without a warning: the owner has to see that the call died of
	// its deadline.
	let retained: ToolLifecycleRecord | undefined;
	const observer = new ToolLifecycleObserver({
		now: options.now,
		sessionId: options.sessionId,
		missingCompletionGraceMs: options.missingCompletionGraceMs,
		onEvent: (event) => {
			const fields = Object.entries(event.fields)
				.map(([key, value]) => `${key}=${String(value)}`)
				.join(" ");
			options.log?.(
				`${event.name} ${event.toolName} ${event.toolCallId} ${fields}`,
			);
		},
		notify: options.notify,
		onState: (record) => {
			// The state changed while the call is still open: the status
			// line has to say it now. A call without a completion event
			// never sends the end event, so a status line that is only
			// written there stays silent exactly when the owner needs it.
			const ctx = contexts.get(record.toolCallId);
			options.onStatus?.(renderStatusRow(observer, retained, record), ctx);
		},
	});

	// The handler waits for the budget of the call before it returns.
	//
	// The host runs the handlers of an event one after the other and waits
	// for each of them, so a handler that returns before its work is done
	// lets the next handler see a call that is not prepared yet. The budget
	// of a call is written into the input of the call, and a later handler
	// reads that input: a budget that arrives late is a budget that a later
	// handler has already decided about. The wait makes the order of the
	// handlers the order of the facts.
	host.on("tool_call", async (event, ctx) => {
		let budget: ToolBudget | undefined;
		const toolCallId = String(event.toolCallId ?? "");
		const toolName = String(event.toolName ?? "");
		contexts.set(toolCallId, ctx);
		if (options.applyBudget) {
			let application: ToolBudgetApplicationResult | undefined;
			try {
				application = await options.applyBudget(toolName, event.input, ctx);
			} catch (error) {
				// A budget that cannot be read is no budget: the call keeps
				// the timeout it carries, and the failure never stops the
				// call from running.
				options.log?.(
					`the budget of the call could not be read: ${oneLineError(error)}`,
				);
			}
			if (application?.applied) {
				options.log?.(
					`the call got the budget of the request: ${application.budget?.hostTimeoutSeconds}s (${application.budget?.source})`,
				);
			}
			budget = observableBudget(application?.budget);
		}
		observer.begin({
			toolCallId,
			toolName,
			budget,
		});
	});

	host.on("tool_execution_end", (event, ctx) => {
		const toolCallId = String(event.toolCallId ?? "");
		const record = observer.end({
			toolCallId,
			isError: event.isError === true,
			result: event.result,
			durationMs: event.durationMs,
		});
		contexts.delete(toolCallId);
		if (!record) return;
		if (record.outcome === "timed-out" || record.overrun) {
			// The call died of its deadline: the session keeps its line
			// until a later call ends without a warning.
			retained = record;
		} else {
			retained = undefined;
		}
		// The row is rendered from the truth of the observer, so the end of
		// this call cannot clear the warning of a call that still waits.
		options.onStatus?.(renderStatusRow(observer, retained), ctx);
	});

	observer.start();

	return {
		observer,
		stop: () => {
			observer.stop();
			// The session is over: the row of the status line does not
			// survive it, and the owner must not read a stale state of a
			// call that the session left open.
			const last = contexts.values().next();
			contexts.clear();
			retained = undefined;
			options.onStatus?.(undefined, last.done ? undefined : last.value);
		},
	};
}
