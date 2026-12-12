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
	for (const handoff of options.retained.list()) {
		if (!handoff.migration) continue;
		const state = resolveMigration(options, handoff);
		if (state === "finished") {
			finished.push(handoff.id);
		} else if (state === "unfinished") {
			unfinished.push(handoff.id);
		} else {
			owned.push(handoff.id);
		}
	}
	return { finished, owned, unfinished };
}

/**
 * Finish the move of one record.
 */
function resolveMigration(
	options: MigrationOptions,
	handoff: PendingHandoff,
): MigrationState {
	const marker = handoff.migration;
	if (!marker) return "finished";
	let mailbox: Mailbox;
	let found: MailboxLookup;
	try {
		mailbox = options.mailbox(marker.agentId);
		if (!mailbox.readable()) {
			// The mailbox cannot be read: a copy that is not found is not
			// a proof that the copy is gone, so the move waits.
			return "unfinished";
		}
		found = mailbox.lookup(marker.messageId);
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
		options.retained.clearMigration(handoff.id);
		return "finished";
	}
	return resolveMigrationCopy(options, handoff, marker, found.entry);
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
	marker: { messageId: string; agentId: string },
	copy: MailboxEntry,
): MigrationState {
	if (copy.state === "cancelled") {
		if (copy.cancelledBy === "user") {
			// The user cancelled the work: the cancellation is final, and the
			// record goes with it.
			options.retained.cancel(handoff.id);
			return "cancelled-by-the-user";
		}
		// The copy was invalidated by the move: the record owns the work.
		options.retained.clearMigration(handoff.id);
		return "finished";
	}
	if (copy.state === "claimed" || copy.state === "delivered") {
		// The session that took the work holds it: the record is never
		// dispatched a second time.
		options.retained.cancel(handoff.id);
		return "owned-by-the-mailbox";
	}
	if (copy.state === "refused") {
		// A refusal is not a cancellation: the work waits for the decision
		// of the sender, and the record may be handed over again.
		options.retained.clearMigration(handoff.id);
		return "finished";
	}
	if (recipientRuns(options.registrations, copy.message.recipient)) {
		// The recipient is there: the copy owns the work.
		options.retained.cancel(handoff.id);
		return "owned-by-the-mailbox";
	}
	// The recipient runs no more: the copy is invalidated and the record
	// owns the work.
	try {
		options.mailbox(marker.agentId).cancel(marker.messageId, MIGRATION_CANCEL_REASON);
	} catch {
		return "unfinished";
	}
	options.retained.clearMigration(handoff.id);
	return "finished";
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
