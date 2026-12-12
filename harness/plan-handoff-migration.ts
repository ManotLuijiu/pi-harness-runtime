/**
 * The move of a handoff from a mailbox into the store of the retained
 * handoffs.
 *
 * The work of a recipient that runs no more would wait in the mailbox of
 * that recipient forever. The work moves into the store of the retained
 * handoffs, and the move is durable in two steps:
 *
 * - the record of the work is written first, and it carries a marker that
 *   names the copy that still waits in the mailbox,
 * - the copy in the mailbox is invalidated afterwards, and the marker is
 *   removed when the copy is gone.
 *
 * The order is the whole point of the repair. A write that fails leaves
 * the copy in the mailbox, so the work is never lost, and a crash in the
 * middle of the move leaves a record that carries the marker: a record
 * with the marker is never dispatched, so the old path and the new path
 * never hand the work over at the same time.
 *
 * A round that finds the marker finishes the move. Which path owns the
 * work is decided by the copy that is still there:
 *
 * - a copy that nobody claimed and whose recipient runs no more is
 *   invalidated with the reason of the move, and the record owns the
 *   work,
 * - a copy whose recipient runs, or that a session already claimed, owns
 *   the work: the record is cancelled, so it is never dispatched a second
 *   time,
 * - a copy that the user cancelled ends the work: the cancellation of the
 *   user is final, and the record is cancelled with it.
 */

import type {
	AgentRegistration,
	Mailbox,
	MailboxEntry,
	MailboxLookup,
	PendingHandoff,
	PendingHandoffStore,
} from "../packages/plan-handoff/dist/index.js";
import {
	isMoveUnfinished,
	moveOf,
} from "../packages/plan-handoff/dist/index.js";
import { invalidateUnderGuard } from "./plan-handoff-invalidation.ts";
import type {
	GuardedInvalidation,
	PreservedCopyState,
} from "./plan-handoff-invalidation.ts";
import { mismatchOfCopy } from "./plan-handoff-copies.ts";

/**
 * The options of the resolution of a move.
 */
export interface MigrationOptions {
	/** The store of the retained handoffs. */
	retained: PendingHandoffStore;
	/** The live registrations of the instances. */
	registrations: readonly AgentRegistration[];
	/** The mailbox of an instance. */
	mailbox: (agentId: string) => Mailbox;
}

/**
 * What the resolution decided about one move.
 */
export type MigrationState =
	/** The move is finished: the record may be dispatched. */
	| "finished"
	/** The mailbox owns the work: the record is never dispatched. */
	| "owned-by-the-mailbox"
	/** The user cancelled the work: the cancellation is final. */
	| "cancelled-by-the-user"
	/** The copies of the work disagree: the operator decides. */
	| "unresolved"
	/** The move could not be resolved yet. */
	| "unfinished";

/**
 * What the resolution decided about the moves of the deployment.
 */
export interface MigrationResult {
	/** The records whose move was finished. */
	finished: string[];
	/** The records whose work the mailbox already owns. */
	owned: string[];
	/** The records whose move is still unfinished. */
	unfinished: string[];
	/**
	 * The records whose copies disagree.
	 *
	 * A copy that belongs to another exchange says nothing about this
	 * work, and a copy that names no reason of its cancellation is not a
	 * proven tombstone of a move. Both records are preserved then, and
	 * the reason names the disagreement for the operator.
	 */
	unresolved: { id: string; reason: string }[];
}

/**
 * The reason of a cancellation that a move caused.
 *
 * The cancellation of the user is a decision and it is final. The
 * cancellation of a move is not a decision: the work waits in the store of
 * the retained handoffs, and the copy that was invalidated is only a copy
 * of it.
 */
export const MIGRATION_CANCEL_REASON = "migration" as const;

/**
 * Finish the moves that are not finished.
 *
 * The resolution is idempotent: a move that is already finished is not
 * touched, and a round that finds no marker changes nothing.
 */
export function resolveMigrations(
	options: MigrationOptions,
): MigrationResult {
	const finished: string[] = [];
	const owned: string[] = [];
	const unfinished: string[] = [];
	const unresolved: { id: string; reason: string }[] = [];
	for (const handoff of options.retained.list()) {
		if (!isMoveUnfinished(handoff)) continue;
		const state = resolveMigration(options, handoff);
		if (state === "finished") {
			finished.push(handoff.id);
		} else if (state === "unfinished") {
			unfinished.push(handoff.id);
		} else if (state === "unresolved") {
			unresolved.push({
				id: handoff.id,
				reason:
					options.retained.read(handoff.id)?.unresolved?.reason ??
					"the copies of the handoff disagree",
			});
		} else {
			owned.push(handoff.id);
		}
	}
	return { finished, owned, unfinished, unresolved };
}

/**
 * Finish the move of one record.
 *
 * The durable step of the move decides first. A step that is proven says
 * that the copy the work moved from does not own the work any more, so the
 * move is finished without reading the source mailbox: a mailbox that
 * cannot be read now does not hold the work back.
 */
function resolveMigration(
	options: MigrationOptions,
	handoff: PendingHandoff,
): MigrationState {
	const move = moveOf(handoff);
	if (!move) return "unfinished";
	if (move.step !== "copy-pending") {
		options.retained.completeMove(handoff.id, move.step);
		return "finished";
	}
	const source = move.source;
	if (source.kind !== "mailbox") return "unfinished";
	let mailbox: Mailbox;
	let found: MailboxLookup;
	try {
		mailbox = options.mailbox(source.agentId);
		if (!mailbox.readable()) {
			// The mailbox cannot be read: a copy that is not found is not
			// a proof that the copy is gone, so the move waits.
			return "unfinished";
		}
		found = mailbox.lookup(source.messageId);
	} catch {
		// The mailbox cannot be read: the move waits, and nothing is
		// dispatched that is not proven.
		return "unfinished";
	}
	if (found.outcome !== "found") {
		if (found.outcome === "unreadable") {
			// The copy is there and cannot be decoded: the state of the
			// delivery is unknown, so the move waits and the evidence of
			// the prior delivery stays where it is.
			return "unfinished";
		}
		// The copy is gone: the record owns the work.
		options.retained.completeMove(handoff.id, "copy-invalidated");
		return "finished";
	}
	return resolveMigrationCopy(options, handoff, source, found.entry);
}

/**
 * Resolve the move of the copy that the mailbox holds.
 *
 * The state of the copy decides who owns the work: the user cancelled it,
 * the session that took it holds it, the recipient refused it, or the
 * recipient runs no more and the copy is invalidated.
 */
function resolveMigrationCopy(
	options: MigrationOptions,
	handoff: PendingHandoff,
	source: { messageId: string; agentId: string },
	copy: MailboxEntry,
): MigrationState {
	const disagreement = disagreementOfCopies(handoff, source, copy);
	if (disagreement) {
		// The copy and the record do not belong to the same exchange: the
		// state of the copy says nothing about this work, so both records
		// are preserved and the operator decides which copy owns the work.
		options.retained.markUnresolved(handoff.id, disagreement);
		return "unresolved";
	}
	// The copies agree: the record is not unresolved any more.
	options.retained.clearUnresolved(handoff.id);
	if (copy.state === "cancelled") {
		if (copy.cancelledBy === "user") {
			// The user cancelled the work: the cancellation is final, and the
			// record goes with it.
			options.retained.cancel(handoff.id);
			return "cancelled-by-the-user";
		}
		if (copy.cancelledBy === "migration") {
			// The copy is the explicit tombstone of a move: the record owns
			// the work.
			options.retained.completeMove(handoff.id, "copy-invalidated");
			return "finished";
		}
		// A cancellation that names no reason proves nothing: it is not
		// the decision of the user and not the tombstone of a move. Both
		// records are preserved, and the operator decides.
		options.retained.markUnresolved(
			handoff.id,
			"the cancellation of the copy names no reason",
		);
		return "unresolved";
	}
	if (copy.state === "claimed" || copy.state === "delivered") {
		// The session that took the work holds it: the record is never
		// dispatched a second time.
		options.retained.cancel(handoff.id, "move");
		return "owned-by-the-mailbox";
	}
	if (copy.state === "refused") {
		// A refusal is not a cancellation: the work waits for the decision
		// of the sender, and the record may be handed over again. The
		// refusal is not a decision of the user, so the move takes the work
		// back: the copy becomes the tombstone of the move. The durable
		// step is written only when that tombstone is proven, so the state
		// of the move never claims more than what happened.
		const guarded = invalidateCopyUnderGuard(options, handoff, source);
		return applyGuardedCopy(options, handoff, source, guarded);
	}
	if (recipientRuns(options.registrations, copy.message.recipient)) {
		// The recipient is there: the copy owns the work.
		options.retained.cancel(handoff.id, "move");
		return "owned-by-the-mailbox";
	}
	// The recipient runs no more: the copy is invalidated and the record
	// owns the work. The invalidation is a guarded transition: a decision
	// that arrived while the move was running is preserved, and only a
	// proven tombstone lets the record own the work.
	const guarded = invalidateCopyUnderGuard(options, handoff, source);
	return applyGuardedCopy(options, handoff, source, guarded);
}

/**
 * What the guarded invalidation of the copy means for the move.
 *
 * A copy that is gone or that became the tombstone of the move leaves the
 * work to the record. A copy that cannot be read holds the move back: the
 * state of the work is unknown. A copy that kept its state decides the
 * work, after its identity was verified.
 */
function applyGuardedCopy(
	options: MigrationOptions,
	handoff: PendingHandoff,
	source: { messageId: string; agentId: string },
	guarded: GuardedInvalidation,
): MigrationState {
	if (guarded.outcome === "unreadable") {
		// The mailbox cannot be read or written: the move waits.
		return "unfinished";
	}
	if (
		guarded.outcome === "absent" ||
		guarded.outcome === "invalidated"
	) {
		// The copy is the tombstone of the move, or it is gone: the record
		// owns the work.
		options.retained.completeMove(handoff.id, "copy-invalidated");
		return "finished";
	}
	// The transition kept the state the copy had: the decision that
	// arrived while the move was running decides the work, and the copy is
	// never invalidated here.
	return decidePreservedCopy(options, handoff, source, guarded);
}

/**
 * Why the copy of the work and the record of the work disagree.
 *
 * A copy that carries another identity or another exchange is not a copy
 * of this work: its state says nothing about this work, and the state of
 * this work is never decided from it. The move names the copy that the
 * work moves from, so a move that names another copy disagrees as well.
 */
function disagreementOfCopies(
	handoff: PendingHandoff,
	source: { messageId: string; agentId: string },
	copy: MailboxEntry,
): string | undefined {
	const mismatch = mismatchOfCopy(copy, {
		id: handoff.id,
		correlationId: handoff.correlationId,
		recipientAgentId: source.agentId,
	});
	if (mismatch) return mismatch;
	if (source.messageId !== handoff.id) {
		return "the move of the work names another copy";
	}
	return undefined;
}

/**
 * Decide what a copy that kept its state means for the move.
 *
 * The guarded transition preserves every copy that is not the expected
 * one: a copy of another exchange, a copy that is addressed to another
 * agent than the mailbox that holds it, and a decision that arrived while
 * the move was running. The identity of the preserved copy is verified
 * with the same predicate that the initial read uses, so a copy that does
 * not belong to this work never decides it: both records are preserved
 * and the operator decides.
 */
function decidePreservedCopy(
	options: MigrationOptions,
	handoff: PendingHandoff,
	source: { messageId: string; agentId: string },
	guarded: Extract<GuardedInvalidation, { outcome: "preserved" }>,
): MigrationState {
	const disagreement = disagreementOfCopies(handoff, source, guarded.entry);
	if (disagreement) {
		options.retained.markUnresolved(handoff.id, disagreement);
		return "unresolved";
	}
	return decidePreservedMigration(options, handoff, guarded.state);
}

/**
 * Invalidate the copy that a move moves from, under the guard of its
 * mailbox.
 *
 * The mailbox of the source is built here, so a mailbox that cannot be
 * built is a mailbox that cannot be read: the move waits instead of
 * failing the round. The refusal of the recipient is not a decision of
 * the user, so the move takes the work back and the copy becomes the
 * tombstone of the move.
 *
 * The guard expects the exchange of the record and not the exchange of the
 * copy: a copy that belongs to another exchange is never invalidated, and
 * the compare-and-set of the mailbox is a real one.
 */
function invalidateCopyUnderGuard(
	options: MigrationOptions,
	handoff: PendingHandoff,
	source: { messageId: string; agentId: string },
): GuardedInvalidation {
	let mailbox: Mailbox;
	try {
		mailbox = options.mailbox(source.agentId);
	} catch {
		return { outcome: "unreadable" };
	}
	return invalidateUnderGuard(mailbox, source.messageId, {
		correlationId: handoff.correlationId,
		allowRefused: true,
		recipientAgentId: source.agentId,
	});
}

/**
 * Decide what a copy that kept its state means for the move.
 *
 * The copy is not the tombstone of the move, so the record does not own
 * the work here: the decision that arrived decides the work. The decision
 * never invalidates a copy.
 */
function decidePreservedMigration(
	options: MigrationOptions,
	handoff: PendingHandoff,
	state: PreservedCopyState,
): MigrationState {
	switch (state) {
		case "cancelled-by-the-user":
			// The user cancelled the work: the cancellation is final, and
			// the record goes with it.
			options.retained.cancel(handoff.id);
			return "cancelled-by-the-user";
		case "already-moved":
			// The copy was invalidated by the move: the record owns the
			// work.
			options.retained.completeMove(handoff.id, "copy-invalidated");
			return "finished";
		case "claimed":
		case "delivered":
			// The session that took the work holds it: the record is never
			// dispatched a second time.
			options.retained.cancel(handoff.id, "move");
			return "owned-by-the-mailbox";
		case "refused":
			// A refusal is not a cancellation: the work waits for the
			// decision of the sender, and the record may be handed over
			// again. The refusal stands, so the copy was not the tombstone
			// of the move and the record does not own the work.
			return "unfinished";
		default:
			// The copy says nothing about this work: the move waits, and
			// nothing that is not proven is handed over.
			return "unfinished";
	}
}

/**
 * Does the recipient of a copy run?
 *
 * The identity of the instance is the agent id and the session, the same
 * pair the retry of a handoff uses.
 */
function recipientRuns(
	registrations: readonly AgentRegistration[],
	recipient: { agentId: string; sessionId: string },
): boolean {
	return registrations.some(
		(registration) =>
			registration.agentId === recipient.agentId &&
			registration.sessionId === recipient.sessionId,
	);
}
