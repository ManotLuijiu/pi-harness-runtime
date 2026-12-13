/**
 * The table of the transitions of a mailbox.
 *
 * Every writer of the state of a message reaches this table, so the rules
 * live here once and a writer cannot forget one of them. The table is a
 * pure function: it names the state that follows, never writes anything.
 *
 * | state      | publish   | claim     | acknowledge | cancel    | refuse    | releaseHold | invalidate                     |
 * |------------|-----------|-----------|-------------|-----------|-----------|-------------|--------------------------------|
 * | pending    | pending   | claimed   | pending     | cancelled | refused   | pending     | cancelled                     |
 * | claimed    | claimed   | claimed   | delivered   | cancelled | refused   | claimed     | claimed                       |
 * | delivered  | delivered | delivered | delivered   | delivered | delivered | delivered   | delivered                     |
 * | refused    | pending   | refused   | refused     | cancelled | refused   | refused     | cancelled (only when allowed)  |
 * | cancelled  | cancelled | cancelled | cancelled   | cancelled | cancelled | cancelled   | cancelled                     |
 *
 * The rules that the table states:
 *
 * - A cancellation is final: no transition leaves the cancelled state, and
 *   the first reason of the cancellation is kept.
 * - A delivery is final: only the acknowledgement changes the delivered
 *   state, and the acknowledgement is idempotent. A refusal never
 *   overwrites a delivery.
 * - A claim is the only way into the claimed state, and the acknowledgement
 *   needs the matching claim: the acknowledgement of a message that nobody
 *   claimed does not describe a delivery that happened.
 * - A refusal waits for an explicit publication: the publication rearms the
 *   message, and every other transition keeps the refusal.
 * - The tombstone of a move takes a message that waits for a recipient. It
 *   takes a refusal only when the caller allows it (a move that takes the
 *   work back from a recipient that runs no more), and it never touches a
 *   message that a live owner holds.
 * - The hold of a message is not a state: it is cleared only by an explicit
 *   release, and the release never changes the state of the message.
 * - The prune is the one transition that does not change a state: it decides
 *   whether the entry of a message is settled and its file goes. A delivered
 *   message is settled, a cancellation that names the user is settled, and
 *   every other cancellation stays: the tombstone of a move is the proof
 *   that the copy was invalidated, and a cancellation that names no reason is
 *   the evidence that the operator has to see.
 */

/**
 * The state of a message in the mailbox.
 *
 * - "pending": the message is there and nobody claimed it.
 * - "claimed": the recipient claimed the message and works on it.
 * - "delivered": the recipient delivered the message to its model.
 * - "refused": the recipient refused the message, because its artifact
 *   was not the one that was published.
 * - "cancelled": the message was cancelled.
 *
 * The states are written on one line, so the declaration of the package
 * that the compiler writes carries no trailing whitespace.
 */
export type MailboxState =
	"pending" | "claimed" | "delivered" | "refused" | "cancelled";

/**
 * The transitions of the state of a message.
 */
export type MailboxTransition =
	| "publish"
	| "claim"
	| "acknowledge"
	| "cancel"
	| "refuse"
	| "releaseHold"
	| "invalidate"
	| "prune";

/**
 * The decision of the table.
 */
export type TransitionDecision =
	| {
			/**
			 * The message is not there.
			 */
			outcome: "absent";
			reason: string;
	  }
	| {
			/**
			 * The message is there but cannot be decoded: the state of the
			 * work is unknown, and it is never read as an absence.
			 */
			outcome: "unreadable";
			reason: string;
	  }
	| {
			/**
			 * The message keeps its state.
			 */
			outcome: "unchanged";
			reason: string;
	  }
	| {
			/**
			 * The message moves to the state that the table names.
			 */
			outcome: "changed";
			state: MailboxState;
			reason: string;
	  }
	| {
			/**
			 * The entry of the message is settled: the prune removes its
			 * file, and the state of the message does not change.
			 */
			outcome: "removed";
			reason: string;
	  };

/**
 * The input of the table.
 */
export interface TransitionInput {
	/** The transition that the writer wants to make. */
	transition: MailboxTransition;
	/**
	 * The state of the message, or null when the message is not there.
	 */
	state: MailboxState | null;
	/**
	 * The reason of the cancellation.
	 */
	cancelledBy?: "user" | "migration";
	/**
	 * The caller allows the move to take a refused message.
	 */
	allowRefused?: boolean;
}

/**
 * The decision of the table for a transition.
 *
 * The table is the only place where the rules of the states live.
 */
export function decideTransition(
	input: TransitionInput,
): TransitionDecision {
	const { transition, state } = input;
	if (state === null) {
		if (transition === "publish") {
			return {
				outcome: "changed",
				state: "pending",
				reason: "the message is published and waits for a recipient",
			};
		}
		return {
			outcome: "absent",
			reason: "the message is not in the mailbox",
		};
	}
	switch (transition) {
		case "publish":
			if (state === "refused") {
				return {
					outcome: "changed",
					state: "pending",
					reason: "the message is handed over again after a refusal",
				};
			}
			return {
				outcome: "unchanged",
				reason: `the message is already ${state}`,
			};
		case "claim":
			if (state === "pending") {
				return {
					outcome: "changed",
					state: "claimed",
					reason: "the recipient claims the message",
				};
			}
			return {
				outcome: "unchanged",
				reason: `the message is ${state} and is not claimed`,
			};
		case "acknowledge":
			if (state === "claimed") {
				return {
					outcome: "changed",
					state: "delivered",
					reason: "the recipient acknowledges the delivery of the message",
				};
			}
			if (state === "pending") {
				return {
					outcome: "unchanged",
					reason:
						"the message was never claimed: there is no delivery to acknowledge",
				};
			}
			return {
				outcome: "unchanged",
				reason: `the message is ${state} and its delivery is not acknowledged`,
			};
		case "cancel":
			if (state === "cancelled") {
				return {
					outcome: "unchanged",
					reason: "the message is cancelled: the first reason is kept",
				};
			}
			if (state === "delivered") {
				return {
					outcome: "unchanged",
					reason: "the message is delivered: the delivery is final",
				};
			}
			return {
				outcome: "changed",
				state: "cancelled",
				reason: `the message is cancelled by the ${input.cancelledBy ?? "user"}`,
			};
		case "refuse":
			if (state === "pending" || state === "claimed") {
				return {
					outcome: "changed",
					state: "refused",
					reason: "the recipient refuses the message",
				};
			}
			return {
				outcome: "unchanged",
				reason: `the message is ${state}: the refusal is not written over it`,
			};
		case "releaseHold":
			return {
				outcome: "unchanged",
				reason: "the hold of the message is released explicitly",
			};
		case "prune":
			if (state === "delivered") {
				return {
					outcome: "removed",
					reason: "the delivery is finished: the entry is settled",
				};
			}
			if (state === "cancelled") {
				if (input.cancelledBy === "user") {
					return {
						outcome: "removed",
						reason: "the user cancelled the work: the entry is settled",
					};
				}
				if (input.cancelledBy === "migration") {
					return {
						outcome: "unchanged",
						reason:
							"the tombstone of a move is the proof that the copy was invalidated: it stays",
					};
				}
				return {
					outcome: "unchanged",
					reason:
						"the cancellation names no reason: the evidence of the operator stays",
				};
			}
			return {
				outcome: "unchanged",
				reason: `the message is ${state} and is not settled`,
			};
		case "invalidate":
			if (state === "pending") {
				return {
					outcome: "changed",
					state: "cancelled",
					reason: "the move takes the message: it becomes the tombstone of the move",
				};
			}
			if (state === "refused" && input.allowRefused === true) {
				return {
					outcome: "changed",
					state: "cancelled",
					reason: "the move takes the message back from a recipient that runs no more",
				};
			}
			return {
				outcome: "unchanged",
				reason: `the message is ${state}: the decision that arrived is preserved`,
			};
	}
}
