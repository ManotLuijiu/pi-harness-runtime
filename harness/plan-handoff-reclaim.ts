/**
 * The reclaim of the work of an agent that runs no more.
 *
 * A handoff that was published into the mailbox of an instance that
 * exited waits there forever: the receiver of the deployment reads the
 * mailbox of its own agent, and the agent that owns the copy runs no
 * more. The copy is not lost - the deployment keeps the mailbox of every
 * agent it ever knew - but nobody reads it, so the work of that copy
 * never reaches a session.
 *
 * The reclaim sweeps the mailboxes of the deployment and hands the work
 * of a departed agent back to the machinery that already knows how to
 * move it:
 *
 * - only a copy that waits for a recipient (a pending copy) is a
 *   candidate: a copy that was claimed or delivered belongs to the
 *   session that took it, a refusal and a cancellation of the user are
 *   decisions, and a tombstone of an earlier move belongs to the record
 *   that owns the work,
 * - only a copy whose owner runs no more is a candidate: a live owner
 *   delivers its own copy, and a second copy would fork the work,
 * - only a copy whose addressee runs no more is a candidate: an
 *   addressee that runs is the one the copy waits for,
 * - only a copy of the workspace of the caller is a candidate: the work
 *   never crosses into another project,
 * - the move itself is the durable move of the retry path: the record is
 *   written first, the copy is invalidated under the guard of the
 *   mailbox, and the record is handed to the rebind, which writes one
 *   message into the mailbox of the instance that runs in the workspace.
 *   The reclaim never writes a copy of its own and never edits a
 *   mailbox by hand.
 *
 * The sweep reads the state of the deployment and changes nothing else:
 * a deployment whose mailboxes cannot be enumerated is a deployment
 * whose copies are unknown, so the sweep hands nothing over.
 */

import {
	canonicalizePath,
	type AgentRegistration,
	type Mailbox,
	type PendingHandoffStore,
} from "../packages/plan-handoff/dist/index.js";
import { runsSomewhere } from "./plan-handoff-rebind.ts";
import {
	mailboxCopy,
	returnUndeliveredWork,
	workspaceOfMessage,
	type RetryOptions,
	type RetryOutcome,
} from "./plan-handoff-retry.ts";

/**
 * The options of a reclaim.
 */
export interface ReclaimOptions extends RetryOptions {
	/**
	 * The workspace of the caller.
	 *
	 * The sweep only takes the work of this workspace: a handoff never
	 * crosses into another project.
	 */
	workspace: string;
}

/**
 * What a reclaim decided.
 */
export interface ReclaimResult {
	/** The works that were handed over to an instance that runs. */
	reclaimed: {
		id: string;
		correlationId: string;
		recipient?: AgentRegistration;
	}[];
	/** The works that were moved and that wait for a recipient. */
	waiting: { id: string; correlationId: string; reason: string }[];
	/** The works that a decision of the user ended. */
	cancelled: { id: string; correlationId: string; reason: string }[];
}

/**
 * The work of an agent that runs no more.
 *
 * The sweep never throws: a copy that cannot be moved waits, and the
 * reason says why.
 */
export function reclaimOrphanedWork(options: ReclaimOptions): ReclaimResult {
	const reclaimed: ReclaimResult["reclaimed"] = [];
	const waiting: ReclaimResult["waiting"] = [];
	const cancelled: ReclaimResult["cancelled"] = [];
	if (options.mailboxEnumerationError) {
		// The mailboxes of the deployment cannot be listed: the copies of
		// the deployment are unknown, so the sweep hands nothing over.
		return { reclaimed, waiting, cancelled };
	}
	const root = canonicalizePath(options.workspace);
	for (const mailbox of options.mailboxes) {
		// The owner of the mailbox decides the eligibility of its copies:
		// an owner that runs delivers its own copy, and a second copy
		// would fork the work.
		if (mailbox.agentId && runsSomewhere(mailbox.agentId, options.registrations)) {
			continue;
		}
		for (const entry of mailbox.pending()) {
			const message = entry.message;
			if (!message) continue;
			const recipient = message.recipient?.agentId;
			if (!recipient) continue;
			// The addressee decides as well: a copy that waits for an
			// addressee that runs is the copy of that addressee.
			if (runsSomewhere(recipient, options.registrations)) continue;
			// The work of another project is never taken over here: the
			// workspace of a message is the workspace of its sender, and
			// that is the workspace the work is routed in.
			if (workspaceOfMessage(message) !== root) continue;
			const outcome = returnUndeliveredWork(
				options,
				mailboxCopy(entry, mailbox),
			);
			if (!outcome) continue;
			report(outcome, reclaimed, waiting, cancelled);
		}
	}
	return { reclaimed, waiting, cancelled };
}

/**
 * What the move of one copy decided.
 */
function report(
	outcome: RetryOutcome,
	reclaimed: ReclaimResult["reclaimed"],
	waiting: ReclaimResult["waiting"],
	cancelled: ReclaimResult["cancelled"],
): void {
	if (outcome.outcome === "addressed") {
		const entry: ReclaimResult["reclaimed"][number] = {
			id: outcome.handoffId,
			correlationId: outcome.correlationId,
		};
		if (outcome.recipient) entry.recipient = outcome.recipient;
		reclaimed.push(entry);
		return;
	}
	if (outcome.outcome === "cancelled") {
		cancelled.push({
			id: outcome.handoffId,
			correlationId: outcome.correlationId,
			reason: outcome.reason ?? "the handoff was cancelled",
		});
		return;
	}
	waiting.push({
		id: outcome.handoffId,
		correlationId: outcome.correlationId,
		reason: outcome.reason ?? "the handoff waits for a recipient",
	});
}
