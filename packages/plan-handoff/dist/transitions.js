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
 */
/**
 * The decision of the table for a transition.
 *
 * The table is the only place where the rules of the states live.
 */
export function decideTransition(input) {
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
                    reason: "the message was never claimed: there is no delivery to acknowledge",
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
//# sourceMappingURL=transitions.js.map