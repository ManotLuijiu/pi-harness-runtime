/**
 * The watcher that reports the result of a handoff back to its sender.
 *
 * The watcher runs once per round of the receiver. It reads the mailbox of
 * this instance, finds the handoffs whose work is recorded in the local
 * Todo list, and writes the durable reply of the lifecycle: the work is
 * finished, it is blocked, or it waits for a question.
 *
 * The watcher never decides that the work is done:
 *
 * - the agent owns the list of the session, and the watcher only reads it,
 * - a list that could not be read is unknown and never produces a report,
 * - a reply is written once: the store keeps one reply per handoff and
 *   event, so a second round writes nothing.
 */

import {
	handoffLifecycleReply,
	lifecycleReplyId,
	type HandoffLifecycleEvent,
	type HandoffLifecycleTodo,
} from "./plan-handoff-completion.ts";
import type { HandoffAnswer } from "./plan-handoff-answer.ts";
import type {
	BlackboardStore,
	HandoffReply,
	Mailbox,
	MailboxEntry,
	PlanHandoffMessage,
	ReplyStore,
} from "../packages/plan-handoff/dist/index.js";
import { boardEntriesFromReply } from "../packages/plan-handoff/dist/index.js";

/**
 * The options of the watcher.
 */
export interface HandoffLifecycleWatcherOptions {
	/** The mailbox of this instance. */
	mailbox: Mailbox;
	/** The store of the replies. */
	replies: ReplyStore;
	/**
	 * The blackboard of the handoffs.
	 *
	 * The board is optional: a watcher without a board reports the
	 * lifecycle exactly as before, and a board that cannot be written
	 * never stops the report of the lifecycle.
	 */
	blackboard?: BlackboardStore;
	/**
	 * The Todo list of the session.
	 *
	 * The list is null when it could not be read: an unreadable list never
	 * produces a report.
	 */
	readTodos: () =>
		| Promise<readonly HandoffLifecycleTodo[] | null>
		| readonly HandoffLifecycleTodo[]
		| null;
	/**
	 * The checks that the work of a handoff required.
	 *
	 * The watcher reports a completion only when the checks passed. The
	 * checks are read from the ledger of the validation, which is the only
	 * source of the fact that a tier passed.
	 */
	checksOf?: (
		handoffId: string,
	) =>
		| { passed: boolean; detail?: string }
		| undefined
		| Promise<{ passed: boolean; detail?: string } | undefined>;
	/**
	 * What the session said about a handoff.
	 *
	 * The sender reads these words in the reply. A completion waits until
	 * the run settled, because the session ticks its item off before it
	 * writes its answer. A handoff that is unknown here is reported without
	 * an answer.
	 */
	answerOf?: (handoffId: string) => HandoffAnswer | undefined;
	/** The log of the watcher. */
	log?: (message: string) => void;
}

/**
 * The result of a round of the watcher.
 */
export interface HandoffLifecycleWatcherResult {
	/** The replies that were written in this round. */
	written: { handoffId: string; event: HandoffLifecycleEvent }[];
}

/**
 * Watch the handoffs of this instance and report their result.
 *
 * The round never throws: a watcher that fails writes nothing, and the
 * next round tries again.
 */
export async function watchHandoffLifecycles(
	options: HandoffLifecycleWatcherOptions,
): Promise<HandoffLifecycleWatcherResult> {
	const written: { handoffId: string; event: HandoffLifecycleEvent }[] = [];
	let todos: readonly HandoffLifecycleTodo[] | null;
	try {
		todos = await options.readTodos();
	} catch {
		// The list could not be read: the result of the work is unknown,
		// so nothing is reported.
		return { written };
	}
	if (todos === null || todos === undefined) {
		return { written };
	}

	let entries: MailboxEntry[];
	try {
		entries = options.mailbox.entries();
	} catch {
		return { written };
	}

	for (const entry of entries) {
		const message = entry.message;
		if (written.some((row) => row.handoffId === message.id)) continue;
		const checks = await options.checksOf?.(message.id);
		const answer = options.answerOf?.(message.id);
		const decision = handoffLifecycleReply({
			handoffId: message.id,
			correlationId: message.correlationId,
			todos,
			...(checks ? { checks } : {}),
		});
		if (message.action === "inform" && answer?.settled && answer.text) {
			// A message for information is no work of the list. The words
			// of the session are the whole answer to it.
			decision.event ??= "completed";
			decision.detail ??= "the message was read";
		}
		if (!decision.event || !decision.detail) continue;
		if (decision.event === "completed" && answer) {
			if (!answer.settled) continue;
			if (answer.text && !decision.detail.includes(answer.text)) {
				// The answer is what the session said, so it stays out of
				// the board: the board holds verified facts only.
				decision.detail = `${decision.detail}\n\nAnswer:\n${answer.text}`;
			}
		}
		const replyId = lifecycleReplyId(message.id, decision.event);
		// The reply of the lifecycle is written once: the store keeps one
		// reply per handoff and event.
		if (hasReply(options.replies, message.correlationId, replyId)) continue;
		try {
			const reply = {
				id: replyId,
				correlationId: message.correlationId,
				event: decision.event,
				createdAt: Date.now(),
				detail: decision.detail,
				...(decision.board ? { board: decision.board } : {}),
			};
			options.replies.write(reply);
			recordBoard(options.blackboard, message, reply);
			written.push({ handoffId: message.id, event: decision.event });
			options.log?.(
				`the result of the handoff ${message.id} was reported: ${decision.event}`,
			);
		} catch {
			// The reply could not be written: the next round tries again.
		}
	}

	return { written };
}

/**
 * Does the exchange already carry this reply?
 *
 * The reply of the lifecycle has the identity of the handoff and the
 * event, so the same observation twice writes one reply.
 */
function hasReply(
	replies: ReplyStore,
	correlationId: string,
	replyId: string,
): boolean {
	try {
		return replies
			.read(correlationId)
			.some((reply) => reply.id === replyId);
	} catch {
		// The store could not be read: the reply is written, and the store
		// keeps one of the two.
		return false;
	}
}

/**
 * Record the board of a reply of the lifecycle.
 *
 * The board holds what the lifecycle verified, attributed to the agent
 * that received the handoff. A board that cannot be written is not a
 * failure of the round: the reply is already written and is the proof of
 * the work, so the next round tries the board again.
 */
function recordBoard(
	blackboard: BlackboardStore | undefined,
	message: PlanHandoffMessage,
	reply: HandoffReply,
): void {
	if (!blackboard) return;
	try {
		const { entries, sources } = boardEntriesFromReply(reply, {
			handoffId: message.id,
			workspace: message.workspace,
			actor: message.recipient.agentId,
		});
		for (const entry of entries) blackboard.write(entry);
		for (const source of sources) blackboard.link(message.id, source);
	} catch {
		// The board could not be written: the reply stays the proof of the
		// work.
	}
}
