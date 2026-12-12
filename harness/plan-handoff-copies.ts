/**
 * The copies of a handoff that the deployment holds.
 *
 * One identity names one work across the whole deployment: the store of
 * the retained handoffs and the mailboxes of the agents are two places
 * of one state. The paths that can hand a work over share this check,
 * so the explicit retry of a publication and the automatic rebind of the
 * receiver ask the same question and get the same answer.
 *
 * A copy can wait in the mailbox of an agent that runs no more: the
 * deployment keeps that mailbox, so the check looks into it too.
 *
 * The module holds no state of its own: the mailboxes come from the
 * caller, so a test drives the real stores of a temporary home.
 */

import type {
	Mailbox,
	MailboxEntry,
	MailboxLookup,
} from "../packages/plan-handoff/dist/index.js";

/**
 * The identity of a work.
 *
 * One identity names one work across the whole deployment: the id names
 * the work and the correlation names its exchange.
 */
export interface CopyIdentity {
	/** The identity of the work. */
	id: string;
	/** The exchange of the work. */
	correlationId: string;
	/**
	 * The agent the copy has to be addressed to.
	 *
	 * The recipient of a copy is part of its identity: a copy that waits
	 * in the mailbox of an agent but is addressed to another one is not
	 * the copy of that mailbox, and its state says nothing about the work
	 * of the handoff. The check is optional, because a path that has no
	 * recorded agent does not know one.
	 */
	recipientAgentId?: string;
}

/**
 * Does the copy carry the identity of the work?
 *
 * A copy that carries another identity or another exchange is not a copy
 * of this work: the state of the delivery of that copy says nothing about
 * the state of this work, and the copy is never invalidated.
 *
 * Both paths that decide with the copies of the deployment use this rule,
 * so a deployment whose state is inconsistent is decided the same way
 * whether the work moves or whether a crash interrupted the move.
 */
export function mismatchOfCopy(
	entry: MailboxEntry,
	work: CopyIdentity,
): string | undefined {
	if (entry.message.id !== work.id) {
		return "the copy of the handoff carries another identity";
	}
	if (entry.message.correlationId !== work.correlationId) {
		return "the copy of the handoff carries another exchange";
	}
	if (
		work.recipientAgentId !== undefined &&
		entry.message.recipient?.agentId !== work.recipientAgentId
	) {
		return "the copy of the handoff is addressed to another agent";
	}
	return undefined;
}

/**
 * The options of a check of the copies.
 */
export interface DeploymentCopyOptions {
	/**
	 * Every mailbox of the deployment, including the mailboxes of the
	 * agents that run no more.
	 */
	mailboxes: readonly Mailbox[];
	/**
	 * Why the mailboxes of the deployment could not be enumerated.
	 *
	 * A deployment whose mailboxes cannot be listed is a deployment whose
	 * copies are unknown: the check cannot tell that a store holds no
	 * copy of an identity, so it never reads that as an absence.
	 */
	mailboxEnumerationError?: string;
}

/**
 * The copies of an identity that the deployment holds.
 */
export interface DeploymentCopies {
	/** The copies a mailbox holds and that can be read. */
	readable: { mailbox: Mailbox; entry: MailboxEntry }[];
	/** The mailboxes that hold the identity and cannot be read. */
	unreadable: { mailbox: Mailbox; reason: string }[];
	/** Why the mailboxes of the deployment could not be enumerated. */
	enumerationError?: string;
}

/**
 * The copies of an identity that the deployment holds.
 *
 * A copy that is there and cannot be decoded is not a copy that is gone:
 * the check reports it, so the caller never hands the work over a
 * second time over a state it does not know.
 */
export function copiesOfIdentity(
	options: DeploymentCopyOptions,
	handoffId: string,
): DeploymentCopies {
	const copies: DeploymentCopies = { readable: [], unreadable: [] };
	if (options.mailboxEnumerationError) {
		copies.enumerationError = options.mailboxEnumerationError;
		return copies;
	}
	for (const mailbox of options.mailboxes) {
		let found: MailboxLookup;
		try {
			found = mailbox.lookup(handoffId);
		} catch (error) {
			copies.unreadable.push({ mailbox, reason: messageOfError(error) });
			continue;
		}
		if (found.outcome === "unreadable") {
			copies.unreadable.push({ mailbox, reason: found.reason });
			continue;
		}
		if (found.outcome === "absent") continue;
		copies.readable.push({ mailbox, entry: found.entry });
	}
	return copies;
}

/**
 * Why the state of the copies of a work is unknown.
 *
 * The reason names the mailboxes that cannot be read, so the owner of the
 * flow knows which mailbox to repair.
 */
export function unreadableCopiesReason(
	unreadable: { mailbox: Mailbox; reason: string }[],
): string {
	return unreadable
		.map((entry) => {
			const name = entry.mailbox.agentId
				? `the mailbox of ${entry.mailbox.agentId}`
				: "a mailbox of the deployment";
			return `${name} holds the handoff and cannot be read: ${entry.reason}`;
		})
		.join("; ");
}

/**
 * The message of an error.
 */
function messageOfError(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
