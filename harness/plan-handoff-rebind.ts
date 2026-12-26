/**
 * The rebind of a retained handoff to a later instance.
 *
 * A handoff that was published while no Pi instance ran in its workspace
 * waits. When an instance registers in that workspace, the handoff is
 * claimed by that instance and published into its mailbox, so the work
 * reaches a session instead of waiting for a sender that never comes back.
 *
 * The rebind is explicit and bounded:
 *
 * - only a handoff whose canonical workspace matches the workspace of a
 *   live registration is rebound: a handoff never crosses into another
 *   project,
 * - the claim of the handoff names the instance that takes it, so the
 *   agent id of the recipient is never substituted silently,
 * - a handoff that several live instances match is not rebound: the
 *   routing asks the user instead of guessing,
 * - the handoff keeps its identity, its sender, its intent, its revision
 *   and its hold: a rebind delivers the same work, not another one.
 */

import {
	canonicalizePath,
	isMoveUnfinished,
	type AgentRegistration,
	type Mailbox,
	type MailboxEntry,
	type PendingHandoff,
	type PendingHandoffStore,
	type InvalidationOutcome,
} from "../packages/plan-handoff/dist/index.js";
import {
	messageOfClaimed,
	reconcileInterruptedClaims,
	type ClaimReconciliationResult,
} from "./plan-handoff-claims.ts";
import {
	copiesOfIdentity,
	mismatchOfCopy,
	unreadableCopiesReason,
	type CopyIdentity,
	type DeploymentCopies,
} from "./plan-handoff-copies.ts";
import {
	MIGRATION_CANCEL_REASON,
	resolveMigrations,
} from "./plan-handoff-migration.ts";

/**
 * What the rebind decided.
 */
export interface RebindResult {
	/** The handoffs that were published into a mailbox. */
	rebound: PendingHandoff[];
	/** The handoffs that waited, with the reason. */
	waiting: { handoff: PendingHandoff; reason: string }[];
	/**
	 * What the reconciliation of the interrupted claims decided.
	 *
	 * The reconciliation runs before the rebind, so a handoff that a
	 * round claimed and never published is delivered before the normal
	 * routing looks for work.
	 */
	reconciled: ClaimReconciliationResult;
}

/**
 * The options of a rebind.
 */
export interface RebindOptions {
	/** The store of the retained handoffs. */
	retained: PendingHandoffStore;
	/** The live registrations of the instances. */
	registrations: readonly AgentRegistration[];
	/** The mailbox of an instance. */
	mailbox: (agentId: string) => Mailbox;
	/**
	 * Every mailbox of the deployment, including the mailboxes of the
	 * agents that run no more.
	 *
	 * The rebind looks at the copies of a handoff before it claims it: a
	 * copy that is there and cannot be decoded is not a copy that is
	 * gone, so the work is never handed over a second time over a state
	 * that is unknown. The option is required, because a rebind that
	 * cannot see the copies of the deployment cannot know whether it
	 * hands the work over a second time.
	 */
	mailboxes: readonly Mailbox[];
	/**
	 * Why the mailboxes of the deployment could not be enumerated.
	 *
	 * A deployment whose mailboxes cannot be listed is a deployment whose
	 * copies are unknown, so the rebind hands nothing over.
	 */
	mailboxEnumerationError?: string;
	/** The workspace whose handoffs are rebound. */
	workspace: string;
	/** The clock. */
	now?: () => number;
}

/**
 * Rebind the handoffs of a workspace to the instance that runs there.
 *
 * The rebind never throws: a handoff that cannot be published waits, and
 * the reason says why.
 */
export function rebindRetainedHandoffs(options: RebindOptions): RebindResult {
	const now = options.now ? options.now() : Date.now();
	const root = canonicalizePath(options.workspace);
	const rebound: PendingHandoff[] = [];
	const waiting: { handoff: PendingHandoff; reason: string }[] = [];

	// A move that a crash left unfinished is finished first. A record that
	// carries the marker of a move is never dispatched: the copy that waits
	// in a mailbox and the record are one work, and only one of them may
	// hand it over.
	//
	// A store that cannot be written leaves the move unfinished: the work
	// waits, and nothing that is not proven is handed over.
	try {
		resolveMigrations({
			retained: options.retained,
			registrations: options.registrations,
			mailbox: options.mailbox,
		});
	} catch {
		// The store of the retained handoffs cannot be written: the records
		// that carry the marker of a move keep it, and they wait below.
	}

	// A claim that a round interrupted is reconciled before the normal
	// routing looks for work: a record that was claimed and never
	// published would wait in the dark otherwise, because the store hands
	// out the records that await a recipient.
	let reconciled: ClaimReconciliationResult = {
		delivered: [],
		resumed: [],
		released: [],
		cancelled: [],
		owned: [],
		unresolved: [],
	};
	try {
		reconciled = reconcileInterruptedClaims({
			retained: options.retained,
			registrations: options.registrations,
			mailbox: options.mailbox,
			// The resumption of an interrupted publication checks the copies
			// of the whole deployment before it publishes: the same check
			// that the normal path of the rebind makes.
			mailboxes: options.mailboxes,
			mailboxEnumerationError: options.mailboxEnumerationError,
			now: options.now,
		});
	} catch {
		// The reconciliation failed: the claims wait for the next round,
		// and the rebind never throws.
	}

	const candidates = options.registrations.filter((registration) => {
		if (!registration.workspace) return false;
		return canonicalizePath(registration.workspace) === root;
	});

	for (const handoff of options.retained.awaiting(now)) {
		if (canonicalizePath(handoff.workspace) !== root) {
			// The handoff belongs to another project: it is never delivered
			// into this one.
			continue;
		}
		const outcome = rebindOneHandoff(handoff, options, candidates, now);
		if (outcome.rebound) rebound.push(outcome.rebound);
		else waiting.push({ handoff, reason: outcome.reason ?? "the handoff waits" });
	}

	return { rebound, waiting, reconciled };
}

/**
 * What the rebind decided about one handoff.
 */
interface RebindOutcome {
	/** The handoff that was handed over, when it was handed over. */
	rebound?: PendingHandoff;
	/** The reason the handoff waits, when it waits. */
	reason?: string;
}

/**
 * Why the rebind must not hand the work over.
 *
 * The state of the copy decides, not the liveness of its owner: an
 * agent that runs no more proves that the agent is gone, it does not
 * prove that the work was never started.
 *
 * - a state that cannot be determined blocks the rebind: a copy that is
 *   there and cannot be decoded is not a copy that is gone, so the work
 *   waits instead of being handed over over a state that is unknown,
 * - a copy that carries another identity or another exchange blocks the
 *   rebind: the state of that copy says nothing about this work, so the
 *   work waits instead of being moved over a state that is unknown,
 * - a copy that the user cancelled blocks the rebind: the cancellation
 *   is final,
 * - a copy that a move invalidated does not block the rebind: the
 *   tombstone of a move is not a decision, the record owns the work, and
 *   a valid move still finishes,
 * - a copy whose artifact was refused blocks the rebind: the refusal is
 *   a decision about the work,
 * - a delivered copy blocks the rebind: the delivery was acknowledged,
 *   so the work is accepted and stays accepted,
 * - a claimed copy blocks the rebind: the work was taken by a session,
 *   and it needs an acknowledgement or an explicit recovery before it
 *   can be rerouted,
 * - an unclaimed pending copy is the only copy that may move: the work
 *   was not started, so the move is safe. It moves when its owner runs
 *   no more, because a copy that a live session waits for is addressed
 *   and a second copy would fork the work.
 *
 * The evidence is never touched: the rebind only looks, so a copy that
 * cannot be read keeps its bytes for the owner of the flow to repair.
 */
function blockedByCopies(
	copies: DeploymentCopies,
	options: RebindOptions,
	work: CopyIdentity,
): string | undefined {
	if (copies.enumerationError) return copies.enumerationError;
	if (copies.unreadable.length > 0) {
		return unreadableCopiesReason(copies.unreadable);
	}
	for (const copy of copies.readable) {
		const entry = copy.entry;
		const where = copy.mailbox.agentId
			? `the mailbox of ${copy.mailbox.agentId}`
			: "a mailbox of the deployment";
		const mismatch = mismatchOfCopy(entry, work);
		if (mismatch) {
			// The copy is not a copy of this work: its state says nothing
			// about this work, so the work waits.
			return `${mismatch} in ${where}`;
		}
		if (entry.state === "cancelled") {
			if (entry.cancelledBy === "migration") {
				// The tombstone of a move: the record owns the work.
				continue;
			}
			return `the handoff was cancelled in ${where}`;
		}
		if (entry.state === "refused") {
			return `the artifact of the handoff was refused in ${where}`;
		}
		if (entry.state === "delivered") {
			// The delivery was acknowledged: the work is accepted, and an
			// accepted work is never handed over again.
			return `the handoff was delivered in ${where} and stays accepted`;
		}
		if (entry.state === "claimed") {
			// The work was taken by a session: it waits for a
			// reconciliation before it can be rerouted.
			return `the handoff was claimed in ${where} and waits for a reconciliation before it can be rerouted`;
		}
		if (runsSomewhere(copy.mailbox.agentId, options.registrations)) {
			return `the handoff is already addressed in ${where} (${entry.state})`;
		}
	}
	return undefined;
}

/**
 * What the invalidation of the copies that the work moves from decided.
 */
type MovedCopies =
	/**
	 * Every copy that the work moves from is the tombstone of the move: the
	 * work may be published into the mailbox of the recipient.
	 */
	| { moved: true }
	/**
	 * A copy of the work is not the tombstone of the move: a decision that
	 * arrived while the move was running is preserved, and the work is not
	 * published. The reason says what the copy really is, and whether the
	 * cancellation of the user ended the work.
	 */
	| { moved: false; reason: string; cancelled: boolean };

/**
 * Invalidate the copy that the work moves from.
 *
 * Only an unclaimed copy moves, and the move invalidates it through the
 * migration path: the copy of the owner that runs no more is a tombstone
 * then, so that owner never delivers a work that moved elsewhere.
 *
 * The invalidation happens before the publication of the new copy: a
 * crash between the two leaves the work in the record that claimed it,
 * and the reconciliation of the claim resumes it. The other order would
 * leave two copies of the work alive.
 *
 * The invalidation is a guarded transition: the mailbox reads the copy and
 * writes the tombstone of the move as one operation under the lock of the
 * mailbox, so a decision that arrives while the move runs is never
 * overwritten. Only a copy that is proven to be the tombstone of the move
 * lets the work be published.
 *
 * The copy in the mailbox of the recipient itself is not invalidated: the
 * publication of the same handoff refreshes that entry, and a cancelled
 * entry would keep its state and hide the work.
 */
function invalidateMovedCopies(
	copies: DeploymentCopies,
	registration: AgentRegistration,
	work: CopyIdentity,
): MovedCopies {
	for (const copy of copies.readable) {
		const entry = copy.entry;
		if (entry.state !== "pending") continue;
		if (copy.mailbox.agentId === registration.agentId) continue;
		if (mismatchOfCopy(entry, work)) {
			// The copy is not a copy of this work: it is never touched.
			continue;
		}
		const moved = invalidateCopy(copy, work);
		if (moved.moved) continue;
		return moved;
	}
	return { moved: true };
}

/**
 * Invalidate one copy of the work with the guarded transition of the
 * mailbox.
 *
 * The copy is invalidated only when it still is the expected one: a
 * pending copy of the same exchange. A decision that arrived while the
 * move was running is preserved, and it decides what happens to the work.
 */
function invalidateCopy(
	copy: { mailbox: Mailbox; entry: MailboxEntry },
	work: CopyIdentity,
): MovedCopies {
	const where = copy.mailbox.agentId
		? `the mailbox of ${copy.mailbox.agentId}`
		: "a mailbox of the deployment";
	let outcome: InvalidationOutcome;
	try {
		outcome = copy.mailbox.invalidate(copy.entry.message.id, {
			correlationId: work.correlationId,
		});
	} catch {
		return {
			moved: false,
			cancelled: false,
			reason: `the copy of the handoff in ${where} could not be invalidated`,
		};
	}
	if (outcome.outcome === "unreadable") {
		return {
			moved: false,
			cancelled: false,
			reason: `the copy of the handoff in ${where} cannot be decoded: ${outcome.reason}`,
		};
	}
	if (outcome.outcome === "absent") {
		// The copy is gone: there is nothing to invalidate.
		return { moved: true };
	}
	if (outcome.outcome === "invalidated") {
		// The copy is the tombstone of this move.
		return { moved: true };
	}
	return preservedCopy(outcome.entry, work, where);
}

/**
 * What a copy that kept its state means for the work that moves.
 *
 * The copy is not the tombstone of the move, so the work is not published.
 * A cancellation of the user ends the work, and every other state waits.
 */
function preservedCopy(
	entry: MailboxEntry,
	work: CopyIdentity,
	where: string,
): MovedCopies {
	if (entry.state === "cancelled") {
		if (entry.cancelledBy === MIGRATION_CANCEL_REASON) {
			// The tombstone of an earlier move: the work moves on.
			return { moved: true };
		}
		// The user cancelled the work: the cancellation is final, and the
		// work ends with it.
		return {
			moved: false,
			cancelled: true,
			reason: `the handoff was cancelled in ${where} and it is never handed over`,
		};
	}
	if (entry.state === "delivered") {
		// The delivery was acknowledged: the work is accepted, and an
		// accepted work is never handed over again.
		return {
			moved: false,
			cancelled: false,
			reason: `the handoff was delivered in ${where} and stays accepted`,
		};
	}
	if (entry.state === "claimed") {
		// The work was taken by a session: it waits for a reconciliation
		// before it can be rerouted.
		return {
			moved: false,
			cancelled: false,
			reason: `the handoff was claimed in ${where} and waits for a reconciliation before it can be rerouted`,
		};
	}
	if (entry.state === "refused") {
		return {
			moved: false,
			cancelled: false,
			reason: `the artifact of the handoff was refused in ${where}`,
		};
	}
	// The copy waits for a recipient and it is another work: its state
	// says nothing about this work.
	const mismatch = mismatchOfCopy(entry, work);
	return {
		moved: false,
		cancelled: false,
		reason: `${mismatch ?? "the copy of the handoff changed"} in ${where}`,
	};
}

/**
 * Does the agent that owns a mailbox run?
 *
 * The deployment names the owner of every mailbox it keeps, so a mailbox
 * without an owner is the mailbox of an agent that runs no more: its copy
 * is stranded and the work waits for a recipient once more.
 */
export function runsSomewhere(
	agentId: string | undefined,
	registrations: readonly AgentRegistration[],
): boolean {
	if (!agentId) return false;
	return registrations.some(
		(registration) => registration.agentId === agentId,
	);
}

/**
 * Hand one handoff over to the instance that runs in its workspace.
 *
 * A handoff that cannot be handed over waits, and the reason says why: the
 * rebind never guesses and never hands the same work over twice.
 */
function rebindOneHandoff(
	handoff: PendingHandoff,
	options: RebindOptions,
	candidates: readonly AgentRegistration[],
	now: number,
): RebindOutcome {
	if (isMoveUnfinished(handoff)) {
		// The move of the work is not finished: the work is not handed
		// over a second time.
		return {
			reason:
				"the move of the handoff into the store of the retained handoffs is not finished",
		};
	}
	if (candidates.length === 0) {
		return { reason: "no instance runs in the workspace of the handoff" };
	}
	if (candidates.length > 1) {
		// Several instances match: the routing asks the user, and the
		// rebind never guesses which one takes the work.
		return {
			reason: `${candidates.length} instances run in the workspace of the handoff, so the user chooses`,
		};
	}
	const registration = candidates[0] as AgentRegistration;
	if (handoff.held) {
		// The human holds this handoff: the hold survives the rebind.
		return { reason: "the handoff is held by the human" };
	}
	// The copies of the deployment are checked before the claim: the work
	// is never handed over a second time over a state that is unknown.
	const copies = copiesOfIdentity(options, handoff.id);
	const work: CopyIdentity = {
		id: handoff.id,
		correlationId: handoff.correlationId,
	};
	const blocked = blockedByCopies(copies, options, work);
	if (blocked) return { reason: blocked };
	const claimed = options.retained.claim(handoff.id, registration, now);
	if (!claimed) {
		return {
			reason: "the handoff was claimed by somebody else or it expired",
		};
	}
	try {
		// The copy that the work moves from is invalidated before the new
		// copy is published: the old owner never delivers a work that
		// moved elsewhere, and a crash between the two leaves the work in
		// the record that claimed it.
		const moved = invalidateMovedCopies(copies, registration, work);
		if (moved.moved === false) {
			// A copy of the work is not the tombstone of the move: a
			// decision that arrived while the move ran is preserved, and
			// the work is not published.
			if (moved.cancelled) {
				// The user cancelled the work: the cancellation is final,
				// and the record ends with it.
				options.retained.cancel(handoff.id);
			} else {
				// The claim of the record is given up, so a later round
				// decides the work again. The release is guarded: a
				// cancellation of the user that arrived while the move ran
				// is preserved, and so is a step of the move that another
				// process wrote in the meantime.
				options.retained.releaseClaim(handoff.id);
			}
			return { reason: moved.reason };
		}
		options.mailbox(registration.agentId).publish(
			messageOfClaimed(claimed, registration, now),
		);
		return { rebound: claimed };
	} catch {
		// The publication failed: the handoff goes back into the state
		// it was in, so a later round hands it over again. A failure of
		// one round does not lose the work. The release is guarded: a
		// cancellation of the user that arrived while the move ran is
		// preserved.
		options.retained.releaseClaim(handoff.id);
		return { reason: "the handoff could not be published into the mailbox" };
	}
}
