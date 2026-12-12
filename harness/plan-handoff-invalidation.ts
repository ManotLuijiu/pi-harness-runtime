/**
 * The guarded invalidation of a copy of a work.
 *
 * The mailbox owns the compare-and-set: it invalidates a copy only when
 * the copy still is the expected one (a pending copy of the same
 * exchange). A decision that arrives while the move is running - the
 * cancellation of the user, a claim, an acknowledgement, a refusal or a
 * changed identity - is preserved, and the outcome tells the caller what
 * the copy really is.
 *
 * The callers of this module map the outcome to their own result, and
 * none of them invalidates a copy that kept its state: the decision that
 * arrived decides the work.
 */

import type {
	InvalidationOutcome,
	Mailbox,
	MailboxEntry,
} from "../packages/plan-handoff/dist/index.js";

/**
 * What a copy that kept its state means for the work.
 */
export type PreservedCopyState =
	/** The user cancelled the work: the cancellation is final. */
	| "cancelled-by-the-user"
	/** The copy is the tombstone of a move: the work moved on. */
	| "already-moved"
	/** A session took the work: it waits for a reconciliation. */
	| "claimed"
	/** The delivery was acknowledged: the work is accepted. */
	| "delivered"
	/** The artifact of the work was refused: the sender decides. */
	| "refused"
	/** The copy says nothing about this work: the work waits. */
	| "waiting";

/**
 * What the guarded transition decided.
 */
export type GuardedInvalidation =
	/** The copy is the tombstone of the move: the work moved on. */
	| { outcome: "invalidated" }
	/** The copy is gone: there is nothing to invalidate. */
	| { outcome: "absent" }
	/** The copy cannot be read or the mailbox cannot be written. */
	| { outcome: "unreadable" }
	/** The copy kept the state it had: the decision decides the work. */
	| {
			outcome: "preserved";
			state: PreservedCopyState;
			entry: MailboxEntry;
	  };

/**
 * Invalidate a copy of a work under the guard of the mailbox.
 *
 * The transition never throws: a mailbox that cannot be written is
 * reported as unreadable, and the caller waits.
 */
export function invalidateUnderGuard(
	mailbox: Mailbox,
	messageId: string,
	expected: {
		correlationId: string;
		allowRefused?: boolean;
		recipientAgentId?: string;
	},
): GuardedInvalidation {
	let outcome: InvalidationOutcome;
	try {
		outcome = mailbox.invalidate(messageId, expected);
	} catch {
		return { outcome: "unreadable" };
	}
	if (outcome.outcome === "invalidated") return { outcome: "invalidated" };
	if (outcome.outcome === "absent") return { outcome: "absent" };
	if (outcome.outcome === "unreadable") return { outcome: "unreadable" };
	return {
		outcome: "preserved",
		state: stateOfPreservedCopy(outcome.entry),
		entry: outcome.entry,
	};
}

/**
 * What the state of a copy that kept its state means for the work.
 *
 * A copy that waits for a recipient is another work: its state says
 * nothing about this work, and it is never invalidated.
 */
export function stateOfPreservedCopy(entry: MailboxEntry): PreservedCopyState {
	if (entry.state === "cancelled") {
		return entry.cancelledBy === "user"
			? "cancelled-by-the-user"
			: "already-moved";
	}
	if (entry.state === "claimed") return "claimed";
	if (entry.state === "delivered") return "delivered";
	if (entry.state === "refused") return "refused";
	return "waiting";
}
