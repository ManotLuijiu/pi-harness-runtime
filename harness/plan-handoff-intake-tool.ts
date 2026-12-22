/**
 * The tool that records a delivered plan in the task list of the session.
 *
 * The list of the session is the list of the steps of the request. A plan
 * that was handed to the session is work, so the work is recorded as one
 * item of that list.
 *
 * The write goes through the todo tool of the session, not through a text
 * that the agent writes by hand: the item carries the name of the handoff
 * in its metadata, so the work stays linked to the assignment after a
 * restart of the session and a retry of the delivery does not start the
 * work a second time.
 *
 * The tool is narrow:
 *
 * - It only records a plan that this session received. A plan of another
 *   session is not the work of this session.
 * - It records one item per call. The content of the item is computed from
 *   the plan, so the same plan always yields the same item.
 * - It records evidence and it starts nothing. The item is not an approval
 *   of the work and it does not run it.
 */

import { Type } from "typebox";
import {
	defineTool,
	type ExtensionAPI,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {
	PLAN_HANDOFF_INTAKE_TOOL,
	PLAN_HANDOFF_TODO_KIND_KEY,
	planIntakeGateMetadata,
	planIntakeReleaseMetadata,
	planIntakeTarget,
	planIntakeTodoRequest,
	type PlanIntakeGate,
	type PlanIntakeRegistry,
	type PlanIntakeTodoRequest,
} from "./plan-handoff-intake.ts";
import { HANDOFF_TODO_METADATA_KEY } from "./plan-handoff-todo-link.ts";
import type { PlanIntakeReceiptStore } from "./plan-handoff-receipt.ts";

export { PLAN_HANDOFF_INTAKE_TOOL };

/**
 * The todo of the list that carries a handoff.
 *
 * The list is the truth about the work: a todo that carries the name of
 * the handoff is the work of that handoff, whatever call wrote it.
 */
export function todoOfHandoff(
	details: unknown,
	handoffId: string,
): { id: number; subject: string; metadata: Record<string, unknown> } | null {
	if (!details || typeof details !== "object") return null;
	const tasks = (details as { tasks?: unknown }).tasks;
	if (!Array.isArray(tasks)) return null;
	for (const task of tasks) {
		if (!task || typeof task !== "object") continue;
		const id = (task as { id?: unknown }).id;
		if (typeof id !== "number" || id < 1) continue;
		const metadata = (task as { metadata?: unknown }).metadata;
		if (!metadata || typeof metadata !== "object") continue;
		const value = (metadata as Record<string, unknown>)[
			HANDOFF_TODO_METADATA_KEY
		];
		if (value !== handoffId) continue;
		const subject = (task as { subject?: unknown }).subject;
		return {
			id,
			subject: typeof subject === "string" ? subject : "",
			metadata: metadata as Record<string, unknown>,
		};
	}
	return null;
}

/**
 * Does the item of the list carry a blocker?
 *
 * The blocker is the metadata `blockedReason`, the same key that the
 * reconciliation of the session reads.
 */
export function todoIsBlocked(
	todo: { metadata?: Record<string, unknown> } | null | undefined,
): boolean {
	const value = todo?.metadata?.blockedReason;
	if (typeof value === "string") return value.trim().length > 0;
	if (value && typeof value === "object") {
		const reason = (value as { reason?: unknown }).reason;
		return typeof reason === "string" && reason.trim().length > 0;
	}
	return false;
}

/**
 * The result of a nested call of another tool.
 */
interface NestedToolOutcome {
	/** Did the call fail? */
	isError: boolean;
	/** The result of the call. */
	result?: { details?: unknown };
}

/**
 * The part of the context that can call another tool.
 *
 * Pi runs one tool from inside another tool since 1.4. The versions of Pi
 * that this repository was written against do not know that call, so it is
 * read from the context when the tool runs: a Pi that cannot do it says
 * so, instead of failing in a way nobody understands.
 */
interface NestedToolCaller {
	executeTool?: (
		name: string,
		args: unknown,
		options?: { signal?: AbortSignal },
	) => Promise<NestedToolOutcome>;
}

/**
 * The options of the tool.
 */
export interface PlanHandoffIntakeToolOptions {
	/**
	 * The plans that were delivered to this session.
	 *
	 * There is no context when no plan was delivered: the tool then says
	 * that it has nothing to record, instead of recording a plan that this
	 * session never received.
	 */
	context: () => PlanIntakeRegistry | null;
	/**
	 * The durable receipts of the intake.
	 *
	 * The receipt is what a crash between the write and the acknowledgement
	 * leaves behind: the next attempt reads it and does not write the work
	 * a second time. There is no store when the harness has no state
	 * directory: the tool then relies on the list of the session alone.
	 */
	receipts?: PlanIntakeReceiptStore | null;
	/**
	 * The clock, for the time of a receipt.
	 */
	now?: () => number;
	/**
	 * The gate of an assignment.
	 *
	 * The gate says why the work of a plan waits: a plan whose handover is
	 * not settled yet is work that may not start. There is no gate when the
	 * session has no reader for the state of the handoff: the work of a
	 * plan that was handed over is then runnable, exactly as it was before.
	 */
	gate?: (handoffId: string) => PlanIntakeGate | null;
}

/**
 * The parameters of the tool.
 */
const parameters = Type.Object({
	handoffId: Type.Optional(
		Type.String({
			description:
				"The id of the handoff that is recorded. It is optional when this session received one plan: the plan of the delivery is the plan of the session.",
		}),
	),
});

/**
 * The answer of the tool of the intake.
 *
 * An answer either records the work of an assignment or names the reason
 * why it was not recorded.
 */
export type PlanIntakeAnswer =
	| {
			content: { type: "text"; text: string }[];
			details: { recorded: false; reason: string };
	  }
	| {
			content: { type: "text"; text: string }[];
			details: {
				recorded: true;
				todoIds: number[];
				handoffId: string;
				metadata: Record<string, unknown>;
				reused?: boolean;
				recovered?: boolean;
				released?: boolean;
				gated?: boolean;
			};
	  };

/**
 * The answer of a call that recorded nothing.
 */
function failure(text: string): PlanIntakeAnswer {
	return {
		content: [{ type: "text", text }],
		details: { recorded: false, reason: text },
	};
}

/**
 * The id of the todo that the call wrote.
 *
 * A create gives the new todo the id that the list hands out next, so the
 * todo that was written is the one before the next id of the list. The
 * subject and the name of the handoff prove that the item at that id is
 * the item of this call and not an item of an earlier call.
 */
export function writtenTodoId(
	details: unknown,
	subject: string,
	handoffId: string,
): number | null {
	if (!details || typeof details !== "object") return null;
	const tasks = (details as { tasks?: unknown }).tasks;
	if (!Array.isArray(tasks)) return null;
	const nextId = (details as { nextId?: unknown }).nextId;
	if (typeof nextId !== "number") return null;
	const wanted = nextId - 1;
	if (wanted < 1) return null;
	for (const task of tasks) {
		if (!task || typeof task !== "object") continue;
		if ((task as { id?: unknown }).id !== wanted) continue;
		const named = task as {
			subject?: unknown;
			metadata?: unknown;
		};
		if (typeof named.subject !== "string") continue;
		if (named.subject.trim() !== subject.trim()) continue;
		const metadata = named.metadata;
		if (!metadata || typeof metadata !== "object") continue;
		const value = (metadata as Record<string, unknown>)[
			HANDOFF_TODO_METADATA_KEY
		];
		if (value !== handoffId) continue;
		return wanted;
	}
	return null;
}

/**
 * The answer of a call that found the work already recorded.
 *
 * The todo is the work of the assignment, so a call that finds it does not
 * write it again: the answer names the todo that carries the work and says
 * how it was found.
 */
function recorded(
	todoId: number,
	handoffId: string,
	metadata: Record<string, unknown>,
	how: "reused" | "recovered",
	gate?: PlanIntakeGate | null,
	released?: boolean,
): PlanIntakeAnswer {
	const state = gate
		? ` It waits for the handover: ${gate.reason}.`
		: released
			? " Its gate cleared, so it is ready to run."
			: " It is ready to run.";
	return {
		content: [
			{
				type: "text",
				text: `The work of the plan is already recorded as todo #${todoId}. It was not written again.${state}`,
			},
		],
		details: {
			recorded: true,
			todoIds: [todoId],
			handoffId,
			metadata,
			...(how === "reused" ? { reused: true } : { recovered: true }),
			...(released ? { released: true } : {}),
			...(gate ? { gated: true } : {}),
		},
	};
}

/**
 * The list of the session, as the todo extension reports it.
 *
 * The read that could not be answered is told apart from a list that is
 * empty: an empty list is an answer, a list that could not be read is not.
 */
async function listTodos(caller: NestedToolCaller): Promise<{
	read: boolean;
	details?: unknown;
}> {
	const call = caller.executeTool;
	if (typeof call !== "function") return { read: false };
	try {
		const outcome = await call.call(caller, "todo", { action: "list" });
		if (outcome.isError) return { read: false };
		return { read: true, details: outcome.result?.details };
	} catch {
		return { read: false };
	}
}

/**
 * The gate of an assignment, as the session sees it.
 *
 * A gate that cannot be read holds the work back: the state of a handover
 * that is unknown is not a handover that happened.
 */
function readGate(
	options: PlanHandoffIntakeToolOptions,
	handoffId: string,
): PlanIntakeGate | null {
	const read = options.gate;
	if (typeof read !== "function") return null;
	try {
		return read(handoffId) ?? null;
	} catch {
		return {
			reason: "the state of the handover could not be read",
			whoCanClear: "the session that holds the handover",
			nextAction: "read the state of the handover again",
		};
	}
}

/**
 * Release the gate of a recorded assignment.
 *
 * The blocker is deleted on the same item: an assignment whose gate
 * cleared does not become a second item of the list.
 */
async function releaseGate(
	caller: NestedToolCaller,
	todo: { id: number; metadata?: Record<string, unknown> },
	gate: PlanIntakeGate | null,
): Promise<boolean> {
	if (gate) return false;
	if (!todoIsBlocked(todo)) return false;
	const call = caller.executeTool;
	if (typeof call !== "function") return false;
	try {
		const outcome = await call.call(caller, "todo", {
			action: "update",
			id: todo.id,
			metadata: planIntakeReleaseMetadata(),
		});
		return outcome?.isError !== true;
	} catch {
		return false;
	}
}

/**
 * Write the work of an assignment into the list of the session.
 *
 * The write is proved by the list itself: the item that was written is
 * read back from the answer of the list, and a write that cannot be
 * proved is not a write that happened.
 */
async function writeAssignment(
	caller: NestedToolCaller,
	options: PlanHandoffIntakeToolOptions,
	request: PlanIntakeTodoRequest,
	metadata: Record<string, unknown>,
	gate: PlanIntakeGate | null,
	handoffId: string,
): Promise<PlanIntakeAnswer> {
	// The write path refuses an informational plan even when it is
	// reached in another way: a plan that is only for information never
	// becomes an item of the task list and never leaves a receipt.
	if (metadata[PLAN_HANDOFF_TODO_KIND_KEY] === "inform") {
		return failure(
			`The plan ${handoffId} was handed over for information, so it is not work of this session: no item of the task list was written for it.`,
		);
	}
	const call = caller.executeTool;
	if (typeof call !== "function") {
		return failure(
			"This version of Pi cannot call the todo tool from inside a tool, so the work of the plan was not recorded.",
		);
	}
	let outcome: NestedToolOutcome;
	try {
		outcome = await call.call(caller, "todo", {
			action: "create",
			subject: request.subject,
			description: request.description,
			metadata,
		});
	} catch (error) {
		return failure(
			`The todo tool could not be called: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	if (outcome.isError) {
		return failure(
			"The todo tool refused the call, so the work of the plan was not recorded.",
		);
	}
	const details = outcome.result?.details;
	const error = (details as { error?: unknown } | undefined)?.error;
	if (typeof error === "string" && error.trim().length > 0) {
		return failure(`The todo tool refused the call: ${error.trim()}`);
	}
	const id = writtenTodoId(details, request.subject, handoffId);
	if (id === null) {
		// The list did not report the item that was written. The tool
		// does not know that the item is there, so it does not claim
		// that it is: a report that cannot be proved is not a report
		// of a success.
		return failure(
			"The todo tool did not report the item that was written, so the work of the plan could not be proved.",
		);
	}
	// The receipt is written after the list proved the write, so a
	// receipt always stands for a todo that exists. A receipt that
	// cannot be written is not a failure of the write: the todo is
	// in the list, and the list is the truth.
	options.receipts?.write({
		handoffId,
		todoId: id,
		subject: request.subject,
		writtenAt: new Date(options.now?.() ?? Date.now()).toISOString(),
	});
	return {
		content: [
			{
				type: "text",
				text: gate
					? `The work of the plan was recorded as todo #${id}. It carries the handoff ${handoffId}, so a retry of the delivery does not start it again. It waits for the handover: ${gate.reason}.`
					: `The work of the plan was recorded as todo #${id}. It carries the handoff ${handoffId}, so a retry of the delivery does not start it again.`,
			},
		],
		details: {
			recorded: true,
			todoIds: [id],
			handoffId,
			metadata,
			...(gate ? { gated: true } : {}),
		},
	};
}

/**
 * The tool that records a delivered plan in the list of the session.
 *
 * The tool never throws: a call that cannot be recorded is reported as a
 * failure of the record, and the agent continues.
 */
export function planHandoffIntakeTool(
	options: PlanHandoffIntakeToolOptions,
): ToolDefinition<typeof parameters> {
	return defineTool({
		name: PLAN_HANDOFF_INTAKE_TOOL,
		label: "Plan handoff intake",
		description:
			"Record a plan that was handed to this session as one item of the task list (todo). " +
			"The item is written through the todo tool of the session and carries the id of the handoff in its metadata, " +
			"so a retry of the delivery does not start the work again. " +
			"It records evidence and it starts nothing: the item is not an approval of the work.",
		parameters,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const registry = options.context();
			if (!registry) {
				return failure(
					"No plan was handed to this session, so there is nothing to record.",
				);
			}
			const handoffId =
				typeof params.handoffId === "string" && params.handoffId.trim()
					? params.handoffId.trim()
					: undefined;
			// The plan of the call: the named handoff, or the last delivery.
			// A plan that was handed over for information is not work of
			// this session, so it is never recorded as work.
			const target = planIntakeTarget(registry, handoffId);
			if (!("plan" in target)) {
				return failure(target.reason);
			}
			const message = target.plan;
			// SAFETY: the context of a tool call carries `executeTool` when
			// the running Pi knows that call. The types of this repository
			// are older than that Pi, so the call is read from the context
			// instead of from a type that does not exist yet. The check
			// below confirmed that the function is really there.
			const caller = ctx as unknown as NestedToolCaller;
			if (typeof caller.executeTool !== "function") {
				return failure(
					"This version of Pi cannot call the todo tool from inside a tool, so the work of the plan was not recorded.",
				);
			}
			const request = planIntakeTodoRequest(message);
			// The gate of the assignment: a plan whose handover is not
			// settled yet is work that may not start, so the item of the
			// list carries the blocker of the gate.
			const gate = readGate(options, message.id);
			const metadata = {
				...request.metadata,
				...planIntakeGateMetadata(gate),
			};
			// The write is idempotent by the handoff id. The list of the
			// session is read first: a todo that already carries the name
			// of the handoff is the work of this assignment, so the work
			// is not written a second time.
			const listed = await listTodos(caller);
			if (listed.read === false) {
				// The list could not be read: that is not an answer, and a
				// write on an unknown list may duplicate the work.
				return failure(
					"The task list of this session could not be read, so the work of the plan was not written again.",
				);
			}
			const existing = todoOfHandoff(listed.details, message.id);
			if (existing) {
				// The item of the list is the work of this assignment. A
				// gate that cleared is released on that same item: the
				// assignment does not become a second item.
				const released = await releaseGate(caller, existing, gate);
				return recorded(
					existing.id,
					message.id,
					metadata,
					"reused",
					gate,
					released,
				);
			}
			// The receipt of a write that happened before a crash. The list
			// does not hold the todo any more (the session that wrote it
			// died), but the receipt proves that the work was written, so
			// the work is not written a second time.
			const receipt = options.receipts?.read(message.id);
			if (receipt) {
				return recorded(
					receipt.todoId,
					message.id,
					metadata,
					"recovered",
					gate,
					false,
				);
			}
			return writeAssignment(
				caller,
				options,
				request,
				metadata,
				gate,
				message.id,
			);		},
	});
}

/**
 * Register the tool of the intake of a plan.
 */
export function registerPlanHandoffIntakeTool(
	pi: ExtensionAPI,
	options: PlanHandoffIntakeToolOptions,
): void {
	pi.registerTool(planHandoffIntakeTool(options));
}
