/**
 * The completion lifecycle of a handoff.
 *
 * A handoff is work that left one agent and waits for another. When the
 * work of the session is done, the session has to say so, so the sender
 * can read the result of its own exchange.
 *
 * The report comes from the task result and its required checks, never
 * from the harness:
 *
 * - the harness does not close a Todo and does not decide that the work
 *   is done: the agent owns the list and the state of its items,
 * - a report is written only from a Todo that carries the name of the
 *   handoff, so a report never belongs to another work,
 * - a list that could not be read is unknown: it never produces a report,
 * - a report is written once: a second observation of the same state
 *   writes nothing.
 *
 * The replies are durable: they live in the store of the replies, so the
 * next turn of Codex reads the result even when Codex exited in between.
 */

import {
	findTodoForHandoff,
	type HandoffTodoLike,
} from "./plan-handoff-todo-link.ts";
import type { HandoffReplyBoard } from "../packages/plan-handoff/dist/index.js";

/**
 * The event of a reply of the lifecycle.
 */
export type HandoffLifecycleEvent = "completed" | "blocked" | "question";

/**
 * A Todo of the session, with the state that the lifecycle reads.
 */
export interface HandoffLifecycleTodo extends HandoffTodoLike {
	/** The state of the item. */
	status?: string;
	/** The metadata of the item. */
	metadata?: Record<string, unknown> | null;
	/** The description of the item, which may hold the result. */
	description?: string;
}

/**
 * The options of the completion lifecycle.
 */
export interface HandoffLifecycleOptions {
	/** The identity of the handoff. */
	handoffId: string;
	/** The correlation id of the exchange. */
	correlationId: string;
	/** The Todo list of the session, or null when it could not be read. */
	todos: readonly HandoffLifecycleTodo[] | null | undefined;
	/** The checks that the work of the handoff required. */
	checks?: { passed: boolean; detail?: string };
	/** The artifact that the work produced, when it produced one. */
	artifact?: string;
	/** The question that waits for the owner, when one waits. */
	question?: string;
}

/**
 * What the lifecycle decided.
 */
export interface HandoffLifecycleResult {
	/** The event of the reply, when there is one. */
	event?: HandoffLifecycleEvent;
	/** The report of the reply. */
	detail?: string;
	/**
	 * The board of the reply.
	 *
	 * The board is what a session that starts again can read: the
	 * checkpoint of the work, the blocker that waits for a human, or the
	 * next action that answers the question of the owner. It holds only
	 * what the lifecycle verified, so a board never claims more than the
	 * evidence of the handoff.
	 */
	board?: HandoffReplyBoard;
	/** Why there is no reply, when there is none. */
	reason?: string;
}

/**
 * The metadata key of the result of the work of a Todo.
 *
 * The result of the work is what the agent records when it finishes: the
 * text of the outcome, and optionally the artifact that the work produced.
 */
export const TODO_RESULT_METADATA_KEY = "result";

/**
 * The metadata key of the artifact that the work produced.
 */
export const TODO_RESULT_ARTIFACT_METADATA_KEY = "resultArtifact";

/**
 * The metadata key of a question that waits for the owner.
 */
export const TODO_QUESTION_METADATA_KEY = "question";

/**
 * The result of a Todo, when the agent recorded one.
 */
export function resultOfTodo(
	todo: HandoffLifecycleTodo | undefined,
): string | undefined {
	const metadata = todo?.metadata;
	if (!metadata) return undefined;
	const value = metadata[TODO_RESULT_METADATA_KEY];
	if (typeof value === "string" && value.trim().length > 0) {
		return value.trim();
	}
	return undefined;
}

/**
 * The artifact that the work produced, when the agent recorded one.
 *
 * The artifact is a reference inside the workspace: it is a name, never a
 * path that leaves the workspace, and it is never a path at all.
 */
export function artifactOfTodo(
	todo: HandoffLifecycleTodo | undefined,
): string | undefined {
	const metadata = todo?.metadata;
	if (!metadata) return undefined;
	const value = metadata[TODO_RESULT_ARTIFACT_METADATA_KEY];
	if (typeof value !== "string" || value.trim().length === 0) return undefined;
	const artifact = value.trim();
	// An artifact that names a place outside the workspace never travels
	// into a reply: the reply is read by another agent.
	if (artifact.startsWith("/")) return undefined;
	if (artifact.includes("..")) return undefined;
	return artifact;
}

/**
 * The question of a Todo, when the agent recorded one.
 */
export function questionOfTodo(
	todo: HandoffLifecycleTodo | undefined,
): string | undefined {
	const metadata = todo?.metadata;
	if (!metadata) return undefined;
	const value = metadata[TODO_QUESTION_METADATA_KEY];
	if (typeof value !== "string" || value.trim().length === 0) return undefined;
	return value.trim();
}

/**
 * The blocker of a Todo, when the agent recorded one.
 *
 * The blocker of the local list is the metadata `blockedReason`, the same
 * key that the reconciliation of the session uses, with the same plain
 * and structured forms.
 */
export function blockerOfTodo(
	todo: HandoffLifecycleTodo | undefined,
): string | undefined {
	const metadata = todo?.metadata;
	if (!metadata) return undefined;
	const value = metadata.blockedReason;
	if (typeof value === "string" && value.trim().length > 0) {
		return value.trim();
	}
	if (value && typeof value === "object") {
		const reason = (value as { reason?: unknown }).reason;
		if (typeof reason === "string" && reason.trim().length > 0) {
			return reason.trim();
		}
	}
	return undefined;
}

/**
 * Decide the reply of the lifecycle of a handoff.
 *
 * The order matters: a question waits for the owner before the work is
 * done, and a blocker explains why the work stopped. The report of a
 * finished work is the result of the Todo and the checks that the work
 * required.
 */
export function handoffLifecycleReply(
	options: HandoffLifecycleOptions,
): HandoffLifecycleResult {
	if (options.todos === null || options.todos === undefined) {
		// The list could not be read: the state of the work is unknown, so
		// no report is written. An unknown list never looks like a
		// finished work.
		return { reason: "the list of the session could not be read" };
	}
	const todo = findTodoForHandoff(options.todos, options.handoffId);
	if (!todo) {
		// The work of this handoff is not recorded in the list of the
		// session: there is nothing to report.
		return { reason: "the work of the handoff is not recorded" };
	}

	const question = questionOfTodo(todo) ?? options.question;
	if (question) {
		return {
			event: "question",
			detail: question,
			board: { nextAction: question },
		};
	}

	const blocker = blockerOfTodo(todo);
	if (blocker) {
		return {
			event: "blocked",
			detail: blocker,
			board: { blocker },
		};
	}

	if (todo.status !== "completed") {
		return { reason: "the work of the handoff is not finished yet" };
	}

	if (options.checks && options.checks.passed !== true) {
		// The work is finished, but a check it required did not pass: the
		// report says so instead of claiming a completion.
		const failed =
			options.checks.detail?.trim()
				? options.checks.detail.trim()
				: "a check that the work required did not pass";
		return {
			event: "blocked",
			detail: failed,
			board: { blocker: failed },
		};
	}

	const result = resultOfTodo(todo);
	const artifact = artifactOfTodo(todo) ?? options.artifact;
	const parts: string[] = [];
	if (result) parts.push(result);
	if (artifact) parts.push(`Artifact: ${artifact}`);
	if (parts.length === 0) {
		parts.push(
			todo.subject?.trim()
				? todo.subject.trim()
				: "the work of the handoff is finished",
		);
	}
	if (options.checks?.passed === true) {
		parts.push("the required checks passed");
	}
	return {
		event: "completed",
		detail: parts.join(" | "),
		board: {
			checkpoint: parts.join(" | "),
			...(artifact ? { evidence: [artifact] } : {}),
		},
	};
}

/**
 * The identity of the reply of a lifecycle event.
 *
 * The identity names the handoff and the event, so the same observation
 * twice writes the same reply and the store keeps one of them.
 */
export function lifecycleReplyId(
	handoffId: string,
	event: HandoffLifecycleEvent,
): string {
	return `${handoffId}-${event}`;
}
