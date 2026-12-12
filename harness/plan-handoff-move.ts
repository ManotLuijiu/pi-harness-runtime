/**
 * The move of a work that a crash interrupted.
 *
 * A rebind of a handoff claims the work before it invalidates the copy the
 * work moves from, and it publishes the new copy after that. The claim is
 * durable, so a process that exits between the claim and the invalidation
 * leaves a record that is claimed for the new recipient and a copy that
 * still waits in the mailbox of the old one.
 *
 * The restart finds that record: the reconciliation of the interrupted
 * claims resumes the publication. A resumption that only looks at the
 * mailbox of the destination publishes the work a second time, and the
 * deployment holds two copies of one work: one that nobody claimed and one
 * that a session may claim.
 *
 * The resumption therefore asks the same question that the normal path
 * asks before it moves a work - what do the copies of the deployment say -
 * and it invalidates the copy that the work moves from before it publishes
 * the new one:
 *
 * - a copy that cannot be read blocks the resumption: the state of the
 *   work is unknown, so nothing that is not proven is handed over,
 * - a copy that the user cancelled ends the work: the cancellation of the
 *   user is final,
 * - a copy that was delivered means that the work was accepted: it stays
 *   accepted and it is never handed over again,
 * - a copy that a session claimed owns the work: it waits for a
 *   reconciliation before it can be rerouted,
 * - a copy that waits for a session that runs owns the work: the work is
 *   addressed and a second copy would fork it,
 * - a copy that nobody claimed and whose owner runs no more is the copy
 *   the work moves from: it is invalidated, and the state of that copy is
 *   read once more right before the invalidation, so a cancellation or an
 *   acknowledgement that arrived while the move was interrupted is
 *   preserved.
 */

import type {
	AgentRegistration,
	InvalidationOutcome,
	Mailbox,
	MailboxEntry,
} from "../packages/plan-handoff/dist/index.js";
import {
	copiesOfIdentity,
	mismatchOfCopy,
	unreadableCopiesReason,
} from "./plan-handoff-copies.ts";

/**
 * The options of the preparation of an interrupted move.
 */
export interface InterruptedMoveOptions {
	/**
	 * Every mailbox of the deployment, including the mailboxes of the
	 * agents that run no more.
	 *
	 * The option is required: a resumption that cannot see the copies of
	 * the deployment cannot know whether it hands the work over a second
	 * time.
	 */
	mailboxes: readonly Mailbox[];
	/**
	 * Why the mailboxes of the deployment could not be enumerated.
	 */
	mailboxEnumerationError?: string;
	/** The live registrations of the instances. */
	registrations: readonly AgentRegistration[];
	/** The agent the claim of the work was made for. */
	destinationAgentId: string;
	/** The identity of the work that moves. */
	handoffId: string;
	/**
	 * The exchange of the work that moves.
	 *
	 * The exchange belongs to the work: a copy that carries another
	 * exchange is not a copy of this work, and its state says nothing
	 * about this work.
	 */
	correlationId: string;
}

/**
 * What the preparation of an interrupted move decided.
 */
export type InterruptedMove =
	/**
	 * The copies that the work moves from are invalidated: the work may be
	 * published into the mailbox of the destination.
	 */
	| { outcome: "moved" }
	/**
	 * The user cancelled the work: the cancellation is final and the work
	 * ends with it.
	 */
	| { outcome: "cancelled" }
	/**
	 * The work was delivered: it was accepted, and it stays accepted.
	 */
	| { outcome: "accepted" }
	/**
	 * The work is owned by another copy: it waits for a reconciliation
	 * before it can be rerouted.
	 */
	| { outcome: "owned" }
	/**
	 * The move cannot be decided: nothing that is not proven is handed
	 * over, and the reason says why.
	 */
	| { outcome: "waiting"; reason: string };

/**
 * Prepare the resumption of a publication that a crash interrupted.
 *
 * The preparation never throws: a move that cannot be decided waits, and
 * the reason says why.
 */
export function prepareInterruptedMove(
	options: InterruptedMoveOptions,
): InterruptedMove {
	const copies = copiesOfIdentity(
		{
			mailboxes: options.mailboxes,
			...(options.mailboxEnumerationError
				? { mailboxEnumerationError: options.mailboxEnumerationError }
				: {}),
		},
		options.handoffId,
	);
	if (copies.enumerationError) {
		return { outcome: "waiting", reason: copies.enumerationError };
	}
	if (copies.unreadable.length > 0) {
		return {
			outcome: "waiting",
			reason: unreadableCopiesReason(copies.unreadable),
		};
	}
	for (const copy of copies.readable) {
		if (copy.mailbox.agentId === options.destinationAgentId) continue;
		const decided = decidePredecessorCopy(copy.mailbox, copy.entry, options);
		if (decided) return decided;
	}
	return { outcome: "moved" };
}

/**
 * Decide what happens to the copy that the work moves from.
 *
 * The copy is the one of a recipient that runs no more and that nobody
 * claimed: the work moves from it. Every other copy owns the work, and the
 * resumption stops there.
 */
function decidePredecessorCopy(
	mailbox: Mailbox,
	entry: MailboxEntry,
	options: InterruptedMoveOptions,
): InterruptedMove | undefined {
	const where = mailbox.agentId
		? `the mailbox of ${mailbox.agentId}`
		: "a mailbox of the deployment";
	const mismatch = mismatchOfCopy(entry, {
		id: options.handoffId,
		correlationId: options.correlationId,
	});
	if (mismatch) {
		// The copy is not a copy of this work: its state says nothing
		// about this work, and the copy is never touched.
		return { outcome: "waiting", reason: `${mismatch} in ${where}` };
	}
	if (entry.state === "cancelled") {
		if (entry.cancelledBy === "migration") {
			// The tombstone of a move: the record owns the work, and the
			// tombstone is not a decision.
			return undefined;
		}
		// The user cancelled the work: the cancellation is final.
		return { outcome: "cancelled" };
	}
	if (entry.state === "refused") {
		return {
			outcome: "waiting",
			reason: `the artifact of the handoff was refused in ${where}`,
		};
	}
	if (entry.state === "delivered") {
		// The delivery was acknowledged: the work is accepted.
		return { outcome: "accepted" };
	}
	if (entry.state === "claimed") {
		// A session took the work: it waits for a reconciliation.
		return { outcome: "owned" };
	}
	if (runsSomewhere(mailbox.agentId, options.registrations)) {
		// The copy waits for a session that runs: the work is addressed, and
		// a second copy would fork it.
		return { outcome: "owned" };
	}
	return invalidatePredecessorCopy(mailbox, options, where);
}

/**
 * Invalidate the copy that the work moves from.
 *
 * The invalidation is a guarded transition: the mailbox reads the copy and
 * writes the tombstone of the move as one operation under the lock of the
 * mailbox, so a decision that arrives while the move was interrupted is
 * never overwritten. The outcome of the transition says what the copy
 * really is, and only a tombstone of this move lets the work move on.
 */
function invalidatePredecessorCopy(
	mailbox: Mailbox,
	options: InterruptedMoveOptions,
	where: string,
): InterruptedMove | undefined {
	let outcome: InvalidationOutcome;
	try {
		outcome = mailbox.invalidate(options.handoffId, {
			correlationId: options.correlationId,
		});
	} catch {
		return {
			outcome: "waiting",
			reason: `the copy of the handoff in ${where} could not be invalidated`,
		};
	}
	if (outcome.outcome === "unreadable") {
		return {
			outcome: "waiting",
			reason: `the copy of the handoff in ${where} cannot be decoded: ${outcome.reason}`,
		};
	}
	if (outcome.outcome === "absent") {
		// The copy is gone: there is nothing to invalidate, and the work
		// moves on.
		return undefined;
	}
	if (outcome.outcome === "invalidated") {
		// The copy is the tombstone of this move: the work moves on.
		return undefined;
	}
	// The transition kept the state the copy had: the decision that arrived
	// while the move was interrupted is preserved, and it decides.
	return decidePreservedCopy(outcome.entry, options, where);
}

/**
 * Decide what a copy that kept its state means for the work.
 *
 * The copy is not the tombstone of the move, so the work does not move on
 * here: the decision that arrived decides the work. The decision never
 * invalidates a copy: a copy that waits for a recipient is another work,
 * and its state says nothing about this work.
 */
function decidePreservedCopy(
	entry: MailboxEntry,
	options: InterruptedMoveOptions,
	where: string,
): InterruptedMove | undefined {
	const mismatch = mismatchOfCopy(entry, {
		id: options.handoffId,
		correlationId: options.correlationId,
	});
	if (mismatch) {
		// The copy is not a copy of this work: its state says nothing
		// about this work, and the copy is never touched.
		return { outcome: "waiting", reason: `${mismatch} in ${where}` };
	}
	if (entry.state === "cancelled") {
		if (entry.cancelledBy === "migration") {
			// The tombstone of a move: the record owns the work, and the
			// tombstone is not a decision. The work moves on.
			return undefined;
		}
		// The user cancelled the work: the cancellation is final.
		return { outcome: "cancelled" };
	}
	if (entry.state === "refused") {
		return {
			outcome: "waiting",
			reason: `the artifact of the handoff was refused in ${where}`,
		};
	}
	if (entry.state === "delivered") {
		// The delivery was acknowledged: the work is accepted.
		return { outcome: "accepted" };
	}
	if (entry.state === "claimed") {
		// A session took the work: it waits for a reconciliation.
		return { outcome: "owned" };
	}
	// The copy waits for a recipient and it is another work: it is never
	// invalidated, and the work waits.
	return {
		outcome: "waiting",
		reason: `the copy of the handoff in ${where} waits for another work`,
	};
}

/**
 * Does the agent that owns a mailbox run?
 *
 * The deployment names the owner of every mailbox it keeps, so a mailbox
 * without an owner is the mailbox of an agent that runs no more: its copy
 * is stranded and the work moves on.
 */
function runsSomewhere(
	agentId: string | undefined,
	registrations: readonly AgentRegistration[],
): boolean {
	if (!agentId) return false;
	return registrations.some((registration) => registration.agentId === agentId);
}
