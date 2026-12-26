/**
 * The reconciliation of the claims that a round interrupted.
 *
 * A retained handoff is claimed before it is published into the mailbox
 * of the instance that takes it: the claim is what keeps two instances
 * from taking the same work. The claim is durable, and the publication
 * that follows it is durable, but a process that exits between the two
 * leaves a record that is claimed and a mailbox that holds nothing.
 *
 * Such a record waits in the dark: the store hands out the records that
 * await a recipient, and a claimed record is none of them. The work is
 * neither in a mailbox nor in the queue of the work that waits, so the
 * handoff is stranded.
 *
 * The reconciliation reads the claim and looks at the mailbox the claim
 * names:
 *
 * - the mailbox holds the handoff: the publication happened, and the
 *   state of the mailbox is preserved,
 * - the mailbox definitively misses the handoff: the publication never
 *   happened, so it is resumed for the instance that is live now, or the
 *   claim is released when that instance is gone and the work waits for
 *   a recipient once more,
 * - the mailbox cannot be read: nothing is proven, so the claim stays
 *   and the work waits.
 *
 * The identity of the work, its exchange, its hold and its scope survive
 * the reconciliation: a resumed publication delivers the same handoff
 * under the same identity. A cancellation of the user is final and ends
 * the work with it.
 */

import {
	createPlanHandoffMessage,
	type AgentRegistration,
	type Mailbox,
	type MailboxEntry,
	type MailboxLookup,
	type PendingHandoff,
	type PendingHandoffStore,
	type PlanHandoffAction,
	type PlanHandoffMessage,
} from "../packages/plan-handoff/dist/index.js";
import {
	prepareInterruptedMove,
	type InterruptedMove,
} from "./plan-handoff-move.ts";

/**
 * The options of the reconciliation of the interrupted claims.
 */
export interface ClaimReconciliationOptions {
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
	 * A resumption that does not see the copies of the deployment cannot
	 * know whether it hands the work over a second time, so the option is
	 * required.
	 */
	mailboxes: readonly Mailbox[];
	/**
	 * Why the mailboxes of the deployment could not be enumerated.
	 *
	 * A deployment whose mailboxes cannot be listed is a deployment whose
	 * copies are unknown, so the resumption hands nothing over.
	 */
	mailboxEnumerationError?: string;
	/** The clock. */
	now?: () => number;
}

/**
 * What the reconciliation decided.
 */
export interface ClaimReconciliationResult {
	/** The records whose publication was already in the mailbox. */
	delivered: string[];
	/** The records whose publication was resumed. */
	resumed: string[];
	/** The records whose claim was released for a new routing. */
	released: string[];
	/** The records the user cancelled. */
	cancelled: string[];
	/**
	 * The records whose work another copy of the deployment owns.
	 *
	 * The claim of such a record is released: the work is addressed or it
	 * was accepted, and the normal routing decides with the same checks.
	 */
	owned: string[];
	/** The records that stay unresolved, with the reason. */
	unresolved: { id: string; reason: string }[];
}

/**
 * The destination of a claim.
 */
interface ClaimDestination {
	/** The agent the claim was made for. */
	agentId: string;
	/** The session the claim was made for. */
	sessionId: string;
	/** The generation of that session, when the claim names it. */
	generation?: number;
}

/**
 * Reconcile the claims that a round interrupted.
 *
 * The reconciliation never throws: a claim that cannot be resolved stays
 * unresolved, and the reason says why.
 */
export function reconcileInterruptedClaims(
	options: ClaimReconciliationOptions,
): ClaimReconciliationResult {
	const now = options.now ? options.now() : Date.now();
	const result: ClaimReconciliationResult = {
		delivered: [],
		resumed: [],
		released: [],
		cancelled: [],
		owned: [],
		unresolved: [],
	};
	for (const record of options.retained.list()) {
		if (record.state !== "claimed") continue;
		try {
			reconcileOneClaim(options, record, result, now);
		} catch (error) {
			// A claim that cannot be read stays unresolved: the work waits,
			// and nothing that is not proven is handed over.
			result.unresolved.push({
				id: record.id,
				reason: `the interrupted claim could not be reconciled: ${messageOfError(error)}`,
			});
		}
	}
	return result;
}

/**
 * Reconcile the claim of one record.
 */
function reconcileOneClaim(
	options: ClaimReconciliationOptions,
	record: PendingHandoff,
	result: ClaimReconciliationResult,
	now: number,
): void {
	if (record.expiresAt <= now) {
		// The work expired: it is not handed over any more, and it is not
		// a claim that waits for a recipient.
		result.unresolved.push({
			id: record.id,
			reason: "the handoff expired before the interrupted claim was reconciled",
		});
		return;
	}
	const destination = destinationOf(record);
	if (!destination) {
		result.unresolved.push({
			id: record.id,
			reason: "the claim of the handoff names no destination",
		});
		return;
	}
	const mailbox = options.mailbox(destination.agentId);
	if (!mailbox.readable()) {
		// The mailbox cannot be read: a missing entry is not a proof that
		// the publication never happened.
		result.unresolved.push({
			id: record.id,
			reason: "the mailbox of the destination of the claim cannot be read",
		});
		return;
	}
	let found: MailboxLookup;
	try {
		found = mailbox.lookup(record.id);
	} catch {
		result.unresolved.push({
			id: record.id,
			reason: "the mailbox of the destination of the claim could not be read",
		});
		return;
	}
	if (found.outcome === "unreadable") {
		// The entry is there and cannot be decoded: the delivery state of
		// the work is unknown, and the work is never handed over over it.
		result.unresolved.push({
			id: record.id,
			reason: `the entry of the destination of the claim cannot be decoded: ${found.reason}`,
		});
		return;
	}
	if (found.outcome === "found") {
		reconcilePublishedClaim(options, record, found.entry, result);
		return;
	}
	// The mailbox definitively misses the handoff: the publication never
	// happened.
	if (record.held === true) {
		// The human holds this handoff: the claim is released and the work
		// waits for the human, and it is never published automatically.
		options.retained.releaseClaim(record.id);
		result.released.push(record.id);
		return;
	}
	const registration = options.registrations.find((candidate) =>
		matchesDestination(candidate, destination, record.workspace),
	);
	if (!registration) {
		// The instance the claim names runs no more, or it runs with
		// another session or another generation: the work waits for a
		// recipient once more, and the routing starts again with its
		// ambiguity checks.
		options.retained.releaseClaim(record.id);
		result.released.push(record.id);
		return;
	}
	// The copies of the deployment are checked before the publication is
	// resumed: a resumption that looks at the mailbox of the destination
	// alone hands the work over a second time, and the copy that the work
	// moves from is invalidated before the new copy is published.
	const move = prepareInterruptedMove({
		mailboxes: options.mailboxes,
		...(options.mailboxEnumerationError
			? { mailboxEnumerationError: options.mailboxEnumerationError }
			: {}),
		registrations: options.registrations,
		destinationAgentId: destination.agentId,
		handoffId: record.id,
		correlationId: record.correlationId,
	});
	if (move.outcome !== "moved") {
		settleInterruptedMove(options, record, move, result);
		return;
	}
	try {
		mailbox.publish(messageOfClaimed(record, registration, now));
	} catch {
		result.unresolved.push({
			id: record.id,
			reason: "the publication into the mailbox of the destination failed",
		});
		return;
	}
	result.resumed.push(record.id);
}

/**
 * Settle a claim whose interrupted move cannot be finished.
 *
 * The claim of a work that another copy owns is released, so the normal
 * routing decides with the same checks. The claim of a work whose state is
 * unknown stays, so the work waits for a round that knows more.
 */
function settleInterruptedMove(
	options: ClaimReconciliationOptions,
	record: PendingHandoff,
	move: InterruptedMove,
	result: ClaimReconciliationResult,
): void {
	if (move.outcome === "waiting") {
		// Nothing is proven, so nothing is handed over: the claim stays and
		// the work waits for a round that knows more.
		result.unresolved.push({ id: record.id, reason: move.reason });
		return;
	}
	if (move.outcome === "cancelled") {
		// The user cancelled the work while the move was interrupted: the
		// cancellation is final, and the work ends with it.
		options.retained.cancel(record.id);
		result.cancelled.push(record.id);
		return;
	}
	// Another copy of the deployment owns the work: it was accepted or it
	// is addressed. The claim is released, and the normal routing decides
	// with the same checks.
	options.retained.releaseClaim(record.id);
	result.owned.push(record.id);
}

/**
 * Reconcile a claim whose publication is in the mailbox.
 *
 * The state of the mailbox is the truth about the delivery: a handoff
 * that the recipient refused is not published again, and a handoff the
 * user cancelled is never handed over.
 */
function reconcilePublishedClaim(
	options: ClaimReconciliationOptions,
	record: PendingHandoff,
	entry: MailboxEntry,
	result: ClaimReconciliationResult,
): void {
	const mismatch = mismatchOfEntry(record, entry);
	if (mismatch) {
		// The copy in the mailbox is not the copy of this work: the claim
		// is not settled by a copy that belongs to another exchange or to
		// another destination.
		result.unresolved.push({ id: record.id, reason: mismatch });
		return;
	}
	if (entry.state === "cancelled") {
		if (entry.cancelledBy === "migration") {
			// The copy was invalidated by a move of the work: the record
			// owns the work, and the claim is released so that the work
			// can be routed again.
			options.retained.releaseClaim(record.id);
			result.released.push(record.id);
			return;
		}
		// The user cancelled the work: the cancellation is final, and the
		// record goes with it.
		options.retained.cancel(record.id);
		result.cancelled.push(record.id);
		return;
	}
	// The publication happened: the state of the mailbox is preserved, and
	// the claim stays as it is. The durable record of the move names the
	// destination and the last durable step of the move, so a report can
	// say where the work went. A write that fails does not undo the
	// publication: the copy in the mailbox of the destination is the
	// evidence of it.
	const destination = destinationOf(record);
	if (destination && record.move?.step !== "published") {
		try {
			options.retained.setMove(record.id, {
				source: { kind: "store" },
				destination: {
					kind: "mailbox",
					agentId: destination.agentId,
					messageId: record.id,
				},
				step: "published",
			});
		} catch {
			// The record keeps the claim, and the claim names the
			// destination: the work is not handed over a second time.
		}
	}
	result.delivered.push(record.id);
}

/**
 * Does the copy in the mailbox belong to the work of the record?
 *
 * A copy that carries another identity, another exchange or another
 * destination is not the copy of this work. The claim of such a copy is
 * not settled: the state of the delivery is unknown, and the work waits
 * instead of being handed over a second time.
 */
function mismatchOfEntry(
	record: PendingHandoff,
	entry: MailboxEntry,
): string | undefined {
	const message = entry.message;
	if (message.id !== record.id) {
		return "the copy in the mailbox carries another identity";
	}
	if (message.correlationId !== record.correlationId) {
		return "the copy in the mailbox carries another exchange";
	}
	const destination = destinationOf(record);
	if (!destination) return undefined;
	const recipient = message.recipient;
	if (recipient.agentId !== destination.agentId) {
		return "the copy in the mailbox was published for another agent";
	}
	if (
		destination.sessionId &&
		recipient.sessionId !== destination.sessionId
	) {
		return "the copy in the mailbox was published for another session";
	}
	if (
		destination.generation !== undefined &&
		recipient.generation !== destination.generation
	) {
		return "the copy in the mailbox was published for another generation";
	}
	return undefined;
}

/**
 * Does a registration carry the destination of a claim?
 *
 * The claim names the instance it was made for: the agent, the session
 * and the generation of that session. A registration that carries another
 * session or another generation is another instance, so the work of the
 * claim goes through the normal routing instead of being published to
 * that instance directly.
 *
 * A claim of an earlier version names no generation: the generation is
 * then not compared, because the record does not carry one.
 */
function matchesDestination(
	registration: AgentRegistration,
	destination: ClaimDestination,
	workspace: string,
): boolean {
	if (registration.agentId !== destination.agentId) return false;
	if (registration.sessionId !== destination.sessionId) return false;
	if (
		destination.generation !== undefined &&
		registration.generation !== destination.generation
	) {
		return false;
	}
	return registration.workspace === workspace;
}

/**
 * The message of an error.
 */
function messageOfError(error: unknown): string {
	if (error instanceof Error) return error.message;
	return String(error);
}

/**
 * The destination a claim names.
 *
 * A claim of an earlier version names the agent and the session of the
 * destination in the requested fields of the record: the destination is
 * read from there when the claim itself does not name it.
 */
function destinationOf(record: PendingHandoff): ClaimDestination | undefined {
	const claim = record.claim;
	if (claim) {
		return {
			agentId: claim.agentId,
			sessionId: claim.sessionId,
			generation: claim.generation,
		};
	}
	if (record.requestedAgentId) {
		return {
			agentId: record.requestedAgentId,
			sessionId: record.requestedSessionId ?? "",
		};
	}
	return undefined;
}

/**
 * The message of a claimed handoff.
 *
 * The identity of the work, its exchange, its scope and its hold travel
 * with the message: a rebind and a reconciliation never widen the scope
 * of the work and never hand over a plan that the human holds.
 */
export function messageOfClaimed(
	claimed: PendingHandoff,
	registration: AgentRegistration,
	now: number,
): PlanHandoffMessage {
	return createPlanHandoffMessage({
		id: claimed.id,
		correlationId: claimed.correlationId,
		sender: {
			agentId: claimed.sender?.agentId ?? "codex",
			sessionId: claimed.sender?.sessionId ?? "unknown",
			workspace: claimed.workspace,
			...(claimed.sender?.label ? { label: claimed.sender.label } : {}),
		},
		recipient: {
			agentId: registration.agentId,
			sessionId: registration.sessionId,
			generation: registration.generation,
			workspace: registration.workspace,
		},
		plan: {
			revision: claimed.revision ?? "rebound-1",
			hash: claimed.hash ?? "",
			summary: claimed.summary,
			...(claimed.reference ? { reference: claimed.reference } : {}),
			...(claimed.payload ? { payload: claimed.payload } : {}),
		},
		action: (claimed.action ?? "inform") as PlanHandoffAction,
		...(claimed.scope ? { scope: claimed.scope } : {}),
		...(claimed.held !== undefined ? { held: claimed.held } : {}),
		...(claimed.replyRef ? { replyRef: { ...claimed.replyRef } } : {}),
		now: () => now,
	});
}
