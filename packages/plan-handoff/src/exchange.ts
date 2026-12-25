/**
 * The state of an exchange, from its replies.
 *
 * The replies of an exchange live in one vocabulary, and the board of a
 * reply tells the two layers apart: a reply without a board is about the
 * delivery of the plan, a reply with a board is about the work that runs
 * after it.
 *
 * One rule reads them, and every reader of an exchange uses it, so the
 * status of a handoff, the gate of its intake, the result of the reverse
 * bridge and the result of the codex reader never tell two different
 * stories about the same exchange.
 *
 * The rule has two parts, because an exchange has two layers:
 *
 * - the meaning of the delivery is decided by the last reply without a
 *   board: the work was taken (accepted), it waits in this session
 *   (queued), it was refused (refused) or the handover failed (failed).
 *   A reply about the work never changes the meaning of the delivery.
 * - the state of the exchange is decided by the last reply of any kind:
 *   the end of the work wins over its beginning, so a plan that was
 *   handed over and blocked afterwards is blocked, and a plan that was
 *   blocked and handed over again is accepted.
 *
 * The blocker of an exchange is the detail of the reply that decided its
 * state, and it exists only when the state waits for someone. A blocker
 * always names the reason of the state the exchange is in now, never the
 * reason of a state that is over.
 */

import type { HandoffReply } from "./mailbox.js";

/**
 * The meaning of the delivery of a plan.
 *
 * Every acknowledgement of a delivery means exactly one thing: the work
 * was taken (accepted), the work waits in this session (queued), the work
 * was refused (refused) or the handover failed (failed). An exchange
 * without an acknowledgement is unknown: a delivery that has not been
 * reported has not been proved.
 */
export type HandoffDeliveryOutcome =
	| "accepted"
	| "queued"
	| "refused"
	| "failed"
	| "unknown";

/**
 * The state of an exchange, as the plan of the handoff names it.
 *
 * A question of the receiver is a review that waits for the owner, so it
 * is named needs_review.
 */
export type HandoffExchangeState =
	| "accepted"
	| "blocked"
	| "completed"
	| "needs_review"
	| "pending";

/**
 * The verdict of the replies of an exchange.
 */
export interface HandoffExchangeVerdict {
	/** The meaning of the delivery of the plan. */
	delivery: HandoffDeliveryOutcome;
	/** The state of the exchange. */
	state: HandoffExchangeState;
	/**
	 * The blocker a human can act on.
	 *
	 * It is the detail of the reply that decided the state, so it is
	 * absent when the exchange waits for nobody.
	 */
	blocker?: string;
}

/**
 * The meaning of the delivery of a plan, from one reply.
 *
 * The reply without a board is the one that carries the meaning: a reply
 * about the work that runs after the handover says nothing about the
 * delivery.
 */
function deliveryOf(event: HandoffReply["event"]): HandoffDeliveryOutcome {
	switch (event) {
		case "received":
		case "started":
		case "result":
		case "completed":
		case "question":
			return "accepted";
		case "queued":
			return "queued";
		case "blocked":
			return "refused";
		case "failed":
			return "failed";
		default:
			return "unknown";
	}
}

/**
 * The state of the exchange, from one reply.
 *
 * Every reply carries a state, so the last reply of the exchange decides
 * it. The state of a handover that failed is blocked: the plan was not
 * handed over, and the sender waits for a human.
 */
function stateOf(event: HandoffReply["event"]): HandoffExchangeState {
	switch (event) {
		case "completed":
			return "completed";
		case "blocked":
			return "blocked";
		case "question":
			return "needs_review";
		case "received":
		case "started":
		case "result":
			return "accepted";
		case "queued":
			return "pending";
		case "failed":
			return "blocked";
		default:
			return "pending";
	}
}

/**
 * Does the state of an exchange wait for someone?
 *
 * A state that waits for nobody carries no blocker: a plan that was taken
 * or a plan that is done has nothing for a human to do.
 */
function waitsForSomeone(state: HandoffExchangeState): boolean {
	return state === "blocked" || state === "needs_review" || state === "pending";
}

/**
 * The verdict of the replies of an exchange.
 *
 * The replies are read oldest first, so the last reply of a layer is the
 * latest one: a plan that waited and was taken afterwards means accepted,
 * and a plan that was blocked and handed over again means accepted as
 * well.
 *
 * A completion is terminal. The work of the exchange is done, so a reply
 * that arrives later - the acknowledgement of a delivery that the
 * receiver writes after the work was finished - does not move the
 * exchange out of the state it reached.
 */
export function exchangeVerdictOf(
	replies: readonly HandoffReply[],
): HandoffExchangeVerdict {
	let delivery: HandoffDeliveryOutcome = "unknown";
	let state: HandoffExchangeState = "pending";
	let deciding: HandoffReply | undefined;
	for (const reply of replies) {
		// A reply about the work never changes the meaning of the
		// delivery: only a reply without a board carries it.
		if (!reply.board) delivery = deliveryOf(reply.event);
		// The end of the work wins over its beginning, so every reply
		// moves the state of the exchange to the state it carries.
		// A completion is the end of the work: it is terminal, so a
		// late acknowledgement of the delivery does not reopen an
		// exchange that is already done.
		if (state !== "completed") state = stateOf(reply.event);
		deciding = reply;
	}
	const blocker =
		waitsForSomeone(state) && deciding ? reasonOf(deciding) : undefined;
	return { delivery, state, ...(blocker ? { blocker } : {}) };
}

/**
 * The reason a reply gives, in words.
 *
 * The detail of the reply is the reason it was written for. A reply
 * about the work also carries the reason on its board, so the reason of
 * a reply is never lost when the detail is empty.
 */
function reasonOf(reply: HandoffReply): string | undefined {
	const detail = reply.detail?.trim();
	if (detail) return detail;
	const board = reply.board;
	const named = board?.blocker?.trim() || board?.nextAction?.trim();
	return named || undefined;
}
