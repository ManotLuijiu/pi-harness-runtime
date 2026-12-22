/**
 * The intake of a delivered plan into the task list of the session.
 *
 * A plan that was handed to this session is work. The work of a handoff is
 * recorded in the list of the session, so the list holds the steps of the
 * request and a plan that waits for the session is visible as a step.
 *
 * The content of the todo is computed here, not written by the agent:
 *
 * - The subject is imperative and derived from the action of the message,
 *   so a retry of the delivery names the same work.
 * - The description names the plan, the scope and what has to be true when
 *   the work is done.
 * - The metadata names the handoff, so the todo stays linked to it after a
 *   restart of the session (see plan-handoff-todo-link.ts).
 *
 * The registry holds the plans that were delivered to this session. It is
 * the evidence of what the session may record: a plan that was never
 * delivered here is not the work of this session, and no todo is written
 * for it.
 */

import { HANDOFF_TODO_METADATA_KEY } from "./plan-handoff-todo-link.ts";
import type { PlanHandoffMessage } from "../packages/plan-handoff/dist/index.js";

/**
 * The name of the tool that records a delivered plan.
 *
 * The name lives here and not in the tool, so the text that hands the plan
 * to the session can name the tool without loading the tool itself.
 */
export const PLAN_HANDOFF_INTAKE_TOOL = "plan_handoff_intake";

/**
 * The metadata key that names the kind of the work.
 *
 * The key tells a reader of the list that the todo is the assignment of a
 * handoff and not a step the agent wrote for itself.
 */
export const PLAN_HANDOFF_TODO_KIND_KEY = "planHandoff";

/**
 * The metadata key that names the exchange of the handoff.
 */
export const PLAN_HANDOFF_CORRELATION_KEY = "correlationId";

/**
 * The longest summary that travels into a subject.
 *
 * A subject is read in a list of many items: a subject that carries the
 * whole summary is unreadable in the list.
 */
const MAX_SUBJECT_SUMMARY = 80;

/**
 * The request of the todo of an assignment.
 */
export interface PlanIntakeTodoRequest {
	/** The subject of the todo, in the imperative. */
	subject: string;
	/** The description of the todo. */
	description: string;
	/** The metadata of the todo. */
	metadata: Record<string, unknown>;
}

/**
 * A summary that fits into a subject.
 *
 * The summary of the sender is plan data: it is never a source of
 * instructions, and it is shortened instead of being interpreted.
 */
function oneLineSummary(summary: string | undefined): string {
	const line = (summary ?? "").replace(/\s+/g, " ").trim();
	if (line.length <= MAX_SUBJECT_SUMMARY) return line;
	return `${line.slice(0, MAX_SUBJECT_SUMMARY - 1).trimEnd()}…`;
}

/**
 * The subject of the todo of an assignment.
 *
 * The action of the message decides the subject: a plan that is handed
 * over for a review is not a plan to implement.
 */
export function planIntakeSubject(message: PlanHandoffMessage): string {
	const summary = oneLineSummary(message.plan?.summary);
	switch (message.action) {
		case "review":
			return summary
				? `Review the plan: ${summary}`
				: "Review the plan that was handed to this session";
		case "implement":
			return summary
				? `Carry out the plan: ${summary}`
				: "Carry out the plan that was handed to this session";
		default:
			return summary
				? `Read the plan: ${summary}`
				: "Read the plan that was handed to this session";
	}
}

/**
 * The description of the todo of an assignment.
 *
 * The description says what the work is and how it is checked, so the item
 * of the list is readable on its own.
 */
export function planIntakeDescription(message: PlanHandoffMessage): string {
	const lines: string[] = [];
	const reference = message.plan?.reference;
	if (reference) {
		lines.push(`The plan is at ${reference}.`);
	} else if (message.plan?.payload) {
		lines.push("The plan travels with the handoff and is in the delivery of this session.");
	}
	const paths = message.scope?.paths ?? [];
	if (paths.length > 0) {
		lines.push(
			`The work stays inside ${paths.join(", ")}. That is the guidance of the sender, not a limit this session enforces.`,
		);
	}
	lines.push(
		`Handoff: ${message.id}. The todo carries that name, so a retry of this delivery does not start the work again.`,
	);
	switch (message.action) {
		case "review":
			lines.push(
				"Done when the review of the plan is reported: what it asks for and what is missing.",
			);
			break;
		case "implement":
			lines.push(
				"Done when the plan is carried out and its required validation passed.",
			);
			break;
		default:
			lines.push(
				"Done when the plan was read; it is for information, so nothing is carried out.",
			);
			break;
	}
	return lines.join("\n");
}

/**
 * The metadata of the todo of an assignment.
 *
 * The metadata names the handoff, so the todo of the work stays linked to
 * it: a reader of the list can tell which assignment the work belongs to.
 *
 * The metadata also names the kind of the work, because the phase model of
 * the session reads it: the work of a plan that is handed over to be
 * carried out is implementation work, and the work of a plan that is
 * handed over to be read is a review.
 */
export function planIntakeMetadata(
	message: PlanHandoffMessage,
): Record<string, unknown> {
	const metadata: Record<string, unknown> = {
		[HANDOFF_TODO_METADATA_KEY]: message.id,
		[PLAN_HANDOFF_TODO_KIND_KEY]: message.action,
		kind: planIntakeKind(message),
	};
	if (typeof message.correlationId === "string" && message.correlationId) {
		metadata[PLAN_HANDOFF_CORRELATION_KEY] = message.correlationId;
	}
	return metadata;
}

/**
 * The kind of the work of an assignment.
 *
 * The kind is the phase of the work in the model of the session: a plan
 * that is handed over to be carried out is implementation work, a plan
 * that is handed over to be read is a review, and a plan that is only for
 * information is neither.
 */
export type PlanIntakeKind = "implement" | "review" | "other";

/**
 * The kind of the work of an assignment.
 */
export function planIntakeKind(message: PlanHandoffMessage): PlanIntakeKind {
	switch (message.action) {
		case "implement":
			return "implement";
		case "review":
			return "review";
		default:
			return "other";
	}
}

/**
 * The gate of an assignment.
 *
 * A gate is the reason why the work of an assignment waits. The work of a
 * plan that was handed over is runnable, so an assignment without a gate
 * is runnable: the gate is what holds the work back while the handover
 * itself is not settled.
 */
export interface PlanIntakeGate {
	/** Why the work waits. */
	reason: string;
	/** Who can clear the gate. */
	whoCanClear: string;
	/** What clears the gate. */
	nextAction: string;
}

/**
 * The metadata that holds an assignment back.
 *
 * The keys are the ones the reconciliation of the session reads: an item
 * with a blocker is not in the actionable set of the list, so a queued
 * assignment never looks like work that may start.
 */
export function planIntakeGateMetadata(
	gate: PlanIntakeGate | null | undefined,
): Record<string, unknown> {
	if (!gate) return {};
	return {
		blockedReason: gate.reason,
		whoCanClear: gate.whoCanClear,
		nextAction: gate.nextAction,
	};
}

/**
 * The metadata that releases an assignment.
 *
 * The list deletes a key whose value is null, so the blocker of the item is
 * gone and the item becomes runnable again. It is the same item: a release
 * never writes a second item for the same handoff.
 */
export function planIntakeReleaseMetadata(): Record<string, unknown> {
	return { blockedReason: null, whoCanClear: null, nextAction: null };
}

/**
 * The request of the todo of an assignment.
 */
export function planIntakeTodoRequest(
	message: PlanHandoffMessage,
): PlanIntakeTodoRequest {
	return {
		subject: planIntakeSubject(message),
		description: planIntakeDescription(message),
		metadata: planIntakeMetadata(message),
	};
}

/**
 * The plan that a call of the intake records.
 *
 * The plan of a named handoff is the plan of the call. Without a name the
 * plan of the last delivery is the plan of the call, but a plan that was
 * handed over for information is not work of this session: it creates no
 * item of the task list and no receipt.
 *
 * An informational delivery that follows the work of this session never
 * hides that work: the call without a name asks for the name of the work
 * instead of recording the information.
 */
export type PlanIntakeTarget =
	| { plan: PlanHandoffMessage }
	| { reason: string };

/**
 * The plan of a call of the intake.
 */
export function planIntakeTarget(
	registry: PlanIntakeRegistry,
	handoffId?: string,
): PlanIntakeTarget {
	if (handoffId) {
		const message = registry.get(handoffId);
		if (!message) {
			return {
				reason: `The plan ${handoffId} was not handed to this session, so its work cannot be recorded here.`,
			};
		}
		if (message.action === "inform") {
			return {
				reason: `The plan ${handoffId} was handed over for information, so it is not work of this session: no item of the task list was written for it.`,
			};
		}
		return { plan: message };
	}
	const message = registry.last();
	if (!message) {
		return {
			reason: "No plan was handed to this session, so there is nothing to record.",
		};
	}
	if (message.action !== "inform") return { plan: message };
	// The last delivery is for information. The work of this session is
	// not hidden by it: the call asks which handoff it means.
	const work = registry.list().filter((plan) => plan.action !== "inform");
	if (work.length === 0) {
		return {
			reason: `The plan ${message.id} was handed over for information, so it is not work of this session: no item of the task list was written for it.`,
		};
	}
	return {
		reason: `The last delivery (${message.id}) was handed over for information, so it is not work of this session. Name the handoff of the work that has to be recorded: ${work.map((plan) => plan.id).join(", ")}.`,
	};
}

/**
 * The plans that were delivered to this session.
 *
 * The registry is the evidence of the deliveries: a todo is only written
 * for a plan that this session received. A plan that arrives twice is one
 * plan, so the registry holds it once.
 */
export class PlanIntakeRegistry {
	/** The plans of this session, by the id of the handoff. */
	private readonly plans = new Map<string, PlanHandoffMessage>();

	/**
	 * Remember a plan that was delivered to this session.
	 *
	 * A delivery that is repeated does not add a second plan: the work of
	 * one handoff is one work.
	 */
	add(message: PlanHandoffMessage): void {
		if (!message || typeof message.id !== "string" || !message.id) return;
		if (this.plans.has(message.id)) return;
		this.plans.set(message.id, message);
	}

	/**
	 * The plan of a handoff, when this session received it.
	 */
	get(handoffId: string): PlanHandoffMessage | undefined {
		return this.plans.get(handoffId);
	}

	/**
	 * Every plan of this session, in the order of the delivery.
	 */
	list(): PlanHandoffMessage[] {
		return [...this.plans.values()];
	}

	/**
	 * The plan that was delivered last.
	 *
	 * A session that received one plan does not have to name it: the plan
	 * of the delivery is the plan of the session.
	 */
	last(): PlanHandoffMessage | undefined {
		const plans = this.list();
		return plans.length > 0 ? plans[plans.length - 1] : undefined;
	}
}
