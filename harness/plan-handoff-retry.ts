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
	/** The clock. */
	now?: () => number;
}

/**
 * What a retry decided.
 */
export interface RetryOutcome {
	/** What the retry decided. */
	outcome: "addressed" | "retained";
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
 */
export function storedHandoff(
	options: RetryOptions,
	handoffId: string,
): StoredHandoff | undefined {
	const cancelled: StoredHandoff[] = [];
	for (const candidate of options.mailboxes) {
		const entry = candidate.read(handoffId);
		if (!entry) continue;
		const copy = mailboxCopy(entry, candidate);
		if (entry.state === "cancelled") {
			cancelled.push(copy);
			continue;
		}
		return copy;
	}
	const retained = options.retained.read(handoffId);
	if (retained) {
		return {
			place: "the store of the retained handoffs",
			assignment: assignmentOfHandoff(retained),
			correlationId: retained.correlationId,
			held: retained.held,
			handoff: retained,
		};
	}
	return cancelled[0];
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
	return reuseAddressedHandoff(options, stored);
}

/**
 * The copy of a message in a mailbox.
 */
function mailboxCopy(entry: MailboxEntry, mailbox: Mailbox): StoredHandoff {
	return {
		place: "a mailbox of the deployment",
		assignment: assignmentOfMessage(entry.message),
		correlationId: entry.message.correlationId,
		held: entry.message.held,
		state: entry.state,
		message: entry.message,
		mailbox,
	};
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
 */
function returnUndeliveredWork(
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
	// The entry is cancelled, so the work is not delivered twice, and the
	// record keeps the exchange, the hold and the scope of the work.
	mailbox.cancel(message.id);
	const now = options.now ? options.now() : Date.now();
	const record = options.retained.retainWithExpiry(
		recordOfMessage(message, now),
		now,
	);
	return reuseRetainedHandoff(options, {
		...stored,
		place: "the store of the retained handoffs",
		assignment: assignmentOfHandoff(record),
		correlationId: record.correlationId,
		held: record.held,
		handoff: record,
	});
}

/**
 * The record of a message that returns into the store of the retained
 * handoffs.
 */
function recordOfMessage(
	message: PlanHandoffMessage,
	now: number,
): Omit<PendingHandoff, "expiresAt"> {
	const workspace =
		message.sender.workspace ?? message.recipient.workspace ?? process.cwd();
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
