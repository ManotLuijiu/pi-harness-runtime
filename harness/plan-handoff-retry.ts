/**
 * The identity of a handoff and what a retry does with it.
 *
 * The identity of an assignment names one work across the deployment: the
 * store of the retained handoffs and the mailboxes of the agents are two
 * places of one state. A publication that names an identity that is
 * already known is a retry of that assignment, and a retry is idempotent:
 *
 * - the exchange of the first publication travels with the retry, so the
 *   result of the work is read under the correlation of the first
 *   publication and never under a new one,
 * - the hold of the first publication travels with the retry: the human
 *   decided about the plan once, and only an explicit release clears that
 *   decision, whatever the environment of the retry says,
 * - the work is never forked: a retry that finds the work in the store of
 *   the retained handoffs moves it through the rebind, which writes one
 *   message into the mailbox of the recipient.
 *
 * The module holds no state of its own: the stores of the deployment come
 * from the caller, so a test drives the real stores of a temporary home.
 */

import {
	canonicalizePath,
	hashPlanPayload,
	type AgentRegistration,
	type Mailbox,
	type MailboxEntry,
	type MailboxState,
	type PendingHandoff,
	type PendingHandoffStore,
	type PlanHandoffAssignment,
	type PlanHandoffMessage,
} from "../packages/plan-handoff/dist/index.js";
import { rebindRetainedHandoffs } from "./plan-handoff-rebind.ts";
import {
	copiesOfIdentity,
	unreadableCopiesReason,
} from "./plan-handoff-copies.ts";
import { invalidateUnderGuard } from "./plan-handoff-invalidation.ts";

/**
 * The copy of an assignment that the deployment holds under an identity.
 */
export interface StoredHandoff {
	/** The place that holds the copy. */
	place:
		| "a mailbox of the deployment"
		| "the store of the retained handoffs";
	/** The assignment the copy names. */
	assignment: PlanHandoffAssignment;
	/** The correlation of the exchange the copy belongs to. */
	correlationId: string;
	/** The hold of the copy, when it carries one. */
	held: boolean | undefined;
	/** The state of the copy in its mailbox. */
	state?: MailboxState;
	/**
	 * Why the copy was cancelled.
	 *
	 * The cancellation of the user is final. The cancellation of a move is
	 * not a decision: the work waits in the store of the retained handoffs.
	 */
	cancelledBy?: "user" | "migration";
	/** The retained record, when the copy waits for a recipient. */
	handoff?: PendingHandoff;
	/** The message, when the copy is addressed in a mailbox. */
	message?: PlanHandoffMessage;
	/** The mailbox that holds the copy. */
	mailbox?: Mailbox;
}

/**
 * The options of a retry.
 */
export interface RetryOptions {
	/** The store of the retained handoffs. */
	retained: PendingHandoffStore;
	/** The live registrations of the instances. */
	registrations: AgentRegistration[];
	/** The mailbox of an instance. */
	mailbox: (agentId: string) => Mailbox;
	/** Every mailbox of the deployment. */
	mailboxes: readonly Mailbox[];
	/**
	 * Why the mailboxes of the deployment could not be enumerated.
	 *
	 * A deployment whose mailboxes cannot be listed is a deployment whose
	 * copies are unknown: the search cannot tell that a store holds no
	 * copy of an identity, so it never reads that as an absence.
	 */
	mailboxEnumerationError?: string;
	/** The clock. */
	now?: () => number;
}

/**
 * The result of the deployment-wide search for a copy of an assignment.
 *
 * A store that holds the identity of the work and cannot be decoded is
 * not a store that holds no copy of it: the delivery state of the work
 * is unknown, and a caller that reads it as an absence hands the work
 * over a second time, under a new correlation.
 */
export type StoredHandoffSearch =
	/** The deployment holds a copy of the assignment. */
	| { outcome: "found"; stored: StoredHandoff }
	/** The deployment holds no copy of the assignment. */
	| { outcome: "absent" }
	/** The state of a copy of the assignment is unknown. */
	| { outcome: "unknown"; reason: string };

/**
 * What a retry decided.
 */
export interface RetryOutcome {
	/** What the retry decided. */
	outcome: "addressed" | "retained" | "cancelled";
	/** The identity of the assignment. */
	handoffId: string;
	/** The correlation of the exchange. */
	correlationId: string;
	/** The instance the plan is addressed to. */
	recipient?: AgentRegistration;
	/** The message, when the plan is addressed. */
	message?: PlanHandoffMessage;
	/** Why the retry decided that, in words. */
	reason: string;
}

/**
 * The assignment of a message.
 */
export function assignmentOfMessage(
	message: PlanHandoffMessage,
): PlanHandoffAssignment {
	const assignment: PlanHandoffAssignment = {
		hash: message.plan.hash,
		action: message.action,
	};
	if (message.plan.reference) assignment.reference = message.plan.reference;
	if (message.scope) assignment.scope = message.scope;
	return assignment;
}

/**
 * The assignment of a retained handoff.
 *
 * The hash of a record that was written without one is computed the way
 * the package computes it, so a retry of an older record is compared with
 * the same value and not with an absent one.
 */
export function assignmentOfHandoff(
	handoff: PendingHandoff,
): PlanHandoffAssignment {
	const assignment: PlanHandoffAssignment = { action: handoff.action };
	if (handoff.reference) assignment.reference = handoff.reference;
	if (handoff.hash) {
		assignment.hash = handoff.hash;
	} else if (handoff.payload !== undefined || handoff.reference) {
		const content =
			handoff.payload === undefined
				? (handoff.reference ?? "")
				: handoff.payload;
		assignment.hash = hashPlanPayload(content);
	}
	if (handoff.scope) assignment.scope = handoff.scope;
	return assignment;
}

/**
 * The copy of an assignment that the deployment holds under an identity.
 *
 * The mailboxes come first: the delivery state of a handoff is the truth
 * about it, and the record of the retained store stays behind a rebind
 * that claimed it. A cancelled entry is a final decision, so it is
 * returned only when the work is nowhere else.
 *
 * A copy that is there and cannot be decoded is not a copy that is gone:
 * the search stops and names the store whose state is unknown, so the
 * caller never hands the work over a second time.
 */
export function storedHandoff(
	options: RetryOptions,
	handoffId: string,
): StoredHandoffSearch {
	if (options.mailboxEnumerationError) {
		return {
			outcome: "unknown",
			reason: options.mailboxEnumerationError,
		};
	}
	const cancelled: StoredHandoff[] = [];
	// The copies of the whole deployment, including the mailboxes of the
	// agents that run no more: a copy can wait in a mailbox whose owner
	// is gone.
	const copies = copiesOfIdentity(options, handoffId);
	if (copies.enumerationError) {
		return {
			outcome: "unknown",
			reason: copies.enumerationError,
		};
	}
	// The mailboxes that cannot answer about this identity. The work is
	// not known there, so the search may not route it again.
	const unreadable = copies.unreadable;
	for (const candidate of copies.readable) {
		const entry = candidate.entry;
		const copy = mailboxCopy(entry, candidate.mailbox);
		if (entry.state === "cancelled") {
			cancelled.push(copy);
			continue;
		}
		return { outcome: "found", stored: copy };
	}
	const retained = options.retained.lookup(handoffId);
	if (retained.outcome === "unreadable") {
		return {
			outcome: "unknown",
			reason: `the store of the retained handoffs holds the handoff and cannot be read: ${retained.reason}`,
		};
	}
	if (retained.outcome === "found") {
		const record = retained.handoff;
		// A record that the work does not wait in is not free to be
		// dispatched: a claim parks the work and the reconciliation of the
		// claim resolves it, a hold keeps the work with the human and a
		// cancellation is final. The state that the record states is the
		// state of the work, so a copy of a mailbox that cannot be read
		// does not make it unknown.
		//
		// A record that waits for a recipient is free to be dispatched:
		// the rebind hands it to an instance that runs. A copy of a
		// mailbox that cannot be read may be the copy that was delivered
		// already, so the search stops there.
		if (unreadable.length > 0 && isFreeToDispatch(record)) {
			return {
				outcome: "unknown",
				reason: unreadableCopiesReason(unreadable),
			};
		}
		return {
			outcome: "found",
			stored: {
				place: "the store of the retained handoffs",
				assignment: assignmentOfHandoff(record),
				correlationId: record.correlationId,
				held: record.held,
				handoff: record,
			},
		};
	}
	// The store holds no record of the work. A cancellation of the user is
	// a decision about the work and it is final, so it is the state of the
	// work even when a mailbox cannot be read. The cancellation of a move
	// is not a decision: the work waits in the store of the retained
	// handoffs, and the store holds no record of it, so the state of the
	// work is unknown.
	const cancelledByUser = cancelled.find(
		(copy) => copy.cancelledBy === "user",
	);
	if (cancelledByUser && unreadable.length === 0) {
		return { outcome: "found", stored: cancelledByUser };
	}
	if (unreadable.length > 0) {
		return {
			outcome: "unknown",
			reason: unreadableCopiesReason(unreadable),
		};
	}
	if (cancelled.length > 0) return { outcome: "found", stored: cancelled[0] };
	return { outcome: "absent" };
}

/**
 * Can the work of this record be dispatched again?
 *
 * A record that waits for a recipient is free to be dispatched: the
 * rebind hands it to an instance that runs. A record that is claimed is
 * parked, and the reconciliation of the claim resolves it against the
 * mailbox that the claim names. A record that the human holds stays with
 * the human, and a cancelled record is final.
 */
function isFreeToDispatch(record: PendingHandoff): boolean {
	return record.state === "awaiting-recipient" && record.held !== true;
}

/**
 * Reuse the copy of an assignment that the deployment already holds.
 *
 * The retry never writes a second work: it moves the work that is there
 * through the rebind, or it names the copy that is addressed.
 */
export function reuseStoredHandoff(
	options: RetryOptions,
	stored: StoredHandoff,
): RetryOutcome {
	if (stored.place === "the store of the retained handoffs") {
		return reuseRetainedHandoff(options, stored);
	}
	if (stored.state === "cancelled") {
		// The copy of the work is cancelled and no copy of it waits anywhere
		// else: the retry never hands a cancelled handoff over, and it never
		// reports it as addressed.
		return cancelledOutcome(stored);
	}
	return reuseAddressedHandoff(options, stored);
}

/**
 * The result of a retry that found a cancelled handoff.
 *
 * The cancellation of the user is a decision and it is final. The
 * cancellation of a move is not a decision: the work waits in the store of
 * the retained handoffs, and a copy that waits nowhere is not work that is
 * addressed.
 */
function cancelledOutcome(stored: StoredHandoff): RetryOutcome {
	const handoffId = stored.message?.id ?? stored.handoff?.id ?? "";
	return {
		outcome: "cancelled",
		handoffId,
		correlationId: stored.correlationId,
		reason:
			stored.cancelledBy === "migration"
				? "the copy of the handoff was invalidated by a move of the work and no copy of it waits for a recipient"
				: "the handoff was cancelled by the user and the cancellation is final",
	};
}

/**
 * The copy of a message in a mailbox.
 */
export function mailboxCopy(
	entry: MailboxEntry,
	mailbox: Mailbox,
): StoredHandoff {
	const copy: StoredHandoff = {
		place: "a mailbox of the deployment",
		assignment: assignmentOfMessage(entry.message),
		correlationId: entry.message.correlationId,
		held: entry.message.held,
		state: entry.state,
		message: entry.message,
		mailbox,
	};
	// The reason of the cancellation travels with the copy: the
	// cancellation of the user is final, the cancellation of a move is not.
	if (entry.cancelledBy) copy.cancelledBy = entry.cancelledBy;
	return copy;
}

/**
 * The work of a recipient that runs no more.
 *
 * A handoff that was never delivered to a recipient that runs no more
 * would wait in the mailbox of that recipient forever. The work goes back
 * into the store of the retained handoffs with its identity, its exchange
 * and its hold, so that the rebind hands it over to an instance that
 * runs. A work that was claimed or delivered stays where it is: the
 * session that took it holds the work.
 *
 * The move is exported so that the boundary of the invalidation can be
 * tested: the decision that arrives while the move runs must never be
 * overwritten by the move.
 */
export function returnUndeliveredWork(
	options: RetryOptions,
	stored: StoredHandoff,
): RetryOutcome | undefined {
	if (stored.state !== "pending") return undefined;
	const message = stored.message;
	const mailbox = stored.mailbox;
	if (!message || !mailbox) return undefined;
	const runs = options.registrations.some(
		(registration) =>
			registration.agentId === message.recipient.agentId &&
			registration.sessionId === message.recipient.sessionId,
	);
	if (runs) return undefined;
	const now = options.now ? options.now() : Date.now();
	// The durable record is written first. A write that fails leaves the
	// copy in the mailbox, so the work is never lost and a later round can
	// move it again. The record names the copy that the work moves from,
	// the place it moves to and the last durable step of the move, so a
	// round that finds it finishes the move instead of handing the work
	// over a second time.
	const record = options.retained.retainWithExpiry(
		{
			...recordOfMessage(message, now),
			move: {
				source: {
					kind: "mailbox",
					agentId: message.recipient.agentId,
					messageId: message.id,
				},
				destination: { kind: "store" },
				step: "copy-pending",
			},
		},
		now,
	);
	// The copy that waits in the mailbox is invalidated afterwards. The
	// invalidation is a guarded transition: a decision that arrived while
	// the move was running is preserved, and only a proven tombstone lets
	// the record own the work.
	const guarded = invalidateUnderGuard(mailbox, message.id, {
		correlationId: message.correlationId,
		// A refusal is not a decision of the user: the move takes the work
		// back, and the copy becomes the tombstone of the move.
		allowRefused: true,
	});
	if (guarded.outcome === "preserved") {
		if (guarded.state === "cancelled-by-the-user") {
			// The user cancelled the work while the move ran: the
			// cancellation is final, and the record goes with it.
			options.retained.cancel(record.id);
			return {
				outcome: "cancelled",
				handoffId: record.id,
				correlationId: record.correlationId,
				reason: "the handoff was cancelled by the user and the cancellation is final",
			};
		}
		if (guarded.state === "claimed" || guarded.state === "delivered") {
			// The session that took the work holds it: the record is never
			// dispatched a second time.
			options.retained.cancel(record.id, "move");
			return {
				outcome: "addressed",
				handoffId: record.id,
				correlationId: record.correlationId,
				message,
				reason:
					"the handoff was already taken by the recipient of the first publication",
			};
		}
		if (guarded.state === "waiting") {
			// The copy says nothing about this work: the move waits, and
			// the record keeps the step of a move that is not finished, so
			// the work is never handed over twice.
			return {
				outcome: "retained",
				handoffId: record.id,
				correlationId: record.correlationId,
				reason: "the copy of the handoff is another work, so the move waits",
			};
		}
		// The copy is the tombstone of a move or it refused the artifact:
		// the work moves back into the store.
	}
	if (guarded.outcome === "unreadable") {
		// The mailbox cannot be read or written: the work waits, and the
		// record keeps the step of a move that is not finished, so the work
		// is never lost.
		return {
			outcome: "retained",
			handoffId: record.id,
			correlationId: record.correlationId,
			reason: "the copy of the handoff could not be invalidated",
		};
	}
	// The move is finished: the record owns the work. The step of the move
	// is written now, after the invalidation proved the tombstone, so a
	// round that starts after a restart knows that the copy does not own
	// the work any more and does not have to read the source mailbox.
	const cleared = options.retained.clearMigration(record.id) ?? record;
	return reuseRetainedHandoff(options, {
		...stored,
		place: "the store of the retained handoffs",
		assignment: assignmentOfHandoff(cleared),
		correlationId: cleared.correlationId,
		held: cleared.held,
		handoff: cleared,
	});
}

/**
 * The workspace a message belongs to.
 *
 * The workspace of a message is the workspace of the sender: the work it
 * carries belongs to the project it was sent from, so the routing of the
 * work and the check of the boundary of a project use the same rule.
 */
export function workspaceOfMessage(message: PlanHandoffMessage): string {
	const workspace =
		message.sender.workspace ?? message.recipient.workspace ?? process.cwd();
	return canonicalizePath(workspace);
}

/**
 * The record of a message that returns into the store of the retained
 * handoffs.
 */
function recordOfMessage(
	message: PlanHandoffMessage,
	now: number,
): Omit<PendingHandoff, "expiresAt"> {
	const workspace = workspaceOfMessage(message);
	const sender: NonNullable<PendingHandoff["sender"]> = {
		agentId: message.sender.agentId,
		sessionId: message.sender.sessionId,
	};
	if (message.sender.label) sender.label = message.sender.label;
	const record: Omit<PendingHandoff, "expiresAt"> = {
		id: message.id,
		correlationId: message.correlationId,
		workspace: canonicalizePath(workspace),
		state: "awaiting-recipient",
		createdAt: now,
		summary: message.plan.summary,
		sender,
	};
	if (message.plan.reference) record.reference = message.plan.reference;
	if (message.action) record.action = message.action;
	if (message.plan.revision) record.revision = message.plan.revision;
	if (message.plan.hash) record.hash = message.plan.hash;
	if (message.plan.payload) record.payload = message.plan.payload;
	if (message.held !== undefined) record.held = message.held;
	if (message.replyRef) record.replyRef = { ...message.replyRef };
	if (message.scope) record.scope = message.scope;
	return record;
}

/**
 * The copy of an assignment that waits in the store of the retained
 * handoffs.
 */
function reuseRetainedHandoff(
	options: RetryOptions,
	stored: StoredHandoff,
): RetryOutcome {
	const record = stored.handoff as PendingHandoff;
	if (record.state === "cancelled") {
		// The work of the handoff is cancelled: it is never handed over, and
		// it is never reported as addressed.
		return {
			outcome: "cancelled",
			handoffId: record.id,
			correlationId: record.correlationId,
			reason: "the handoff was cancelled and it will never be handed over",
		};
	}
	// The hold belongs to the handoff: only the explicit release clears
	// it, so a retry never hands over a plan that the human holds.
	if (record.held === true) {
		return {
			outcome: "retained",
			handoffId: record.id,
			correlationId: record.correlationId,
			reason: "the handoff is held by the human",
		};
	}
	// The work moves through the rebind: the same exchange and the same
	// hold, and one message in the mailbox of the recipient.
	const rebound = rebindRetainedHandoffs({
		retained: options.retained,
		registrations: options.registrations,
		mailbox: options.mailbox,
		// The rebind checks the copies of the whole deployment before it
		// claims the work: the same check that the search above made.
		mailboxes: options.mailboxes,
		mailboxEnumerationError: options.mailboxEnumerationError,
		workspace: record.workspace,
		now: options.now,
	});
	const published = rebound.rebound.find(
		(handoff) => handoff.id === record.id,
	);
	if (published) {
		const registration = options.registrations.find(
			(candidate) => candidate.agentId === published.requestedAgentId,
		);
		const outcome: RetryOutcome = {
			outcome: "addressed",
			handoffId: published.id,
			correlationId: published.correlationId,
			reason:
				"the handoff was handed over to the instance that runs in the workspace",
		};
		if (registration) outcome.recipient = registration;
		return outcome;
	}
	const waiting = rebound.waiting.find(
		(entry) => entry.handoff.id === record.id,
	);
	return {
		outcome: "retained",
		handoffId: record.id,
		correlationId: record.correlationId,
		reason:
			waiting?.reason ??
			(record.state === "awaiting-recipient"
				? "the handoff is already retained and waits for a recipient"
				: `the handoff is already retained and its state is ${record.state}`),
	};
}

/**
 * The copy of an assignment that is addressed in a mailbox.
 */
function reuseAddressedHandoff(
	options: RetryOptions,
	stored: StoredHandoff,
): RetryOutcome {
	const message = stored.message as PlanHandoffMessage;
	const returned = returnUndeliveredWork(options, stored);
	if (returned) return returned;
	// The copy of the first publication is the work: the retry never
	// writes a second one.
	const recipient = options.registrations.find(
		(registration) =>
			registration.agentId === message.recipient.agentId &&
			registration.sessionId === message.recipient.sessionId,
	);
	const outcome: RetryOutcome = {
		outcome: "addressed",
		handoffId: message.id,
		correlationId: message.correlationId,
		message,
		reason: recipient
			? "the handoff is already addressed to the recipient of the first publication"
			: "the handoff is already addressed, and its recipient runs no more",
	};
	if (recipient) outcome.recipient = recipient;
	return outcome;
}
