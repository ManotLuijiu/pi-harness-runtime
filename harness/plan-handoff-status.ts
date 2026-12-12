/**
 * The compact status of the handoffs.
 *
 * A handoff is a piece of work that left one agent and waits for another.
 * The status says, for every handoff that the caller can see: the
 * identity of the handoff, the state of the exchange and the blocker that
 * a human can act on.
 *
 * The status is compact on purpose: a row names one handoff, its state
 * and, when the work waits for a human, the reason. The full detail lives
 * in the logs and in the notification, so the row stays readable.
 *
 * The sources are the durable ones: the mailboxes of the instances, the
 * store of the replies and the store of the retained handoffs. A source
 * that cannot be read is unknown, never empty: a status that hides a
 * failure is worse than a status that names it.
 */

import { isMessageHeld } from "./plan-handoff-bridge.ts";
import {
	canonicalizePath,
	type HandoffReply,
	type Mailbox,
	type MailboxEntry,
	type PendingHandoff,
	type PendingHandoffStore,
	type ReplyStore,
} from "../packages/plan-handoff/dist/index.js";

/**
 * The state of a handoff, as the plan of the handoff names it.
 */
export type HandoffStatusState =
	| "accepted"
	| "blocked"
	| "completed"
	| "needs_review"
	| "pending"
	| "held"
	| "cancelled"
	| "unknown";

/**
 * One row of the compact status.
 */
export interface HandoffStatusRow {
	/** The identity of the handoff. */
	id: string;
	/**
	 * The correlation id of the exchange.
	 *
	 * A handoff whose entry cannot be read has no exchange that can be
	 * named: the row says so by leaving the correlation id out, instead
	 * of inventing one.
	 */
	correlationId?: string;
	/** The state of the exchange. */
	state: HandoffStatusState;
	/** The blocker a human can act on, when the work waits for one. */
	blocker?: string;
	/** The summary of the plan, when there is one. */
	summary?: string;
	/** The instance the handoff waits for, when it waits for one. */
	waitingFor?: string;
}

/**
 * The options of the compact status.
 */
export interface HandoffStatusOptions {
	/** The mailbox of every instance that can be seen. */
	mailboxes: readonly Mailbox[];
	/** The store of the replies. */
	replies: ReplyStore;
	/** The store of the retained handoffs. */
	retained?: PendingHandoffStore;
	/** The workspace whose handoffs are reported. */
	workspace?: string;
	/**
	 * Whether a message waits for the human.
	 *
	 * The hold is a decision of the receiver, not a state of the mailbox:
	 * a held plan stays pending and is never claimed. The caller passes
	 * the same predicate the receiver uses, so the status names the hold
	 * instead of reporting it as ordinary pending work.
	 */
	held?: (message: { id: string; sender: { agentId: string } }) => boolean;
}

/**
 * The state of an exchange, from its replies.
 *
 * The order matters: the end of the work wins over its beginning, so an
 * exchange that was received and then blocked is blocked, and an exchange
 * that was blocked and then completed is completed.
 */
export function stateOfReplies(
	replies: readonly HandoffReply[],
): HandoffStatusState {
	if (replies.length === 0) return "pending";
	const events = new Set(replies.map((reply) => reply.event));
	if (events.has("completed")) return "completed";
	if (events.has("blocked")) return "blocked";
	if (events.has("question")) return "needs_review";
	if (events.has("received") || events.has("started") || events.has("result")) {
		return "accepted";
	}
	return "pending";
}

/**
 * The blocker of an exchange, from its replies.
 *
 * The blocker is the detail of the last reply that blocked the work. A
 * question is a blocker too: the work waits for the owner, and the owner
 * is the one who can clear it.
 */
export function blockerOfReplies(
	replies: readonly HandoffReply[],
): string | undefined {
	const blocking = replies.filter(
		(reply) => reply.event === "blocked" || reply.event === "question",
	);
	const last = blocking[blocking.length - 1];
	if (!last) return undefined;
	return last.detail?.trim() ? last.detail.trim() : undefined;
}

/**
 * The state of a message in a mailbox.
 *
 * A message that nobody claimed is pending. A message that was claimed
 * but not delivered is accepted: the receiver took the work. A cancelled
 * message is cancelled: the work is gone, and the row says so instead of
 * hiding it as a state that cannot be read.
 */
export function stateOfEntry(entry: MailboxEntry): HandoffStatusState {
	if (entry.state === "delivered") return "accepted";
	if (entry.state === "claimed") return "accepted";
	// A refused plan is blocked: the recipient will not hand it over, and
	// the sender decides what happens next.
	if (entry.state === "refused") return "blocked";
	if (entry.state === "cancelled") return "cancelled";
	return "pending";
}

/**
 * Compute the compact status of the handoffs.
 *
 * The rows are the handoffs of the mailboxes and of the retained store.
 * A handoff that appears in both is reported once: the mailbox row wins,
 * because it is the state of the work itself. A copy that a move of the
 * work invalidated is the exception: it is only a copy, and the row of
 * the retained store is the truth about the work that waits there.
 */
export function handoffStatus(
	options: HandoffStatusOptions,
): HandoffStatusRow[] {
	const rows = new Map<string, HandoffStatusRow>();
	const moved = new Set<string>();
	const root = options.workspace
		? canonicalizePath(options.workspace)
		: undefined;

	for (const mailbox of options.mailboxes) {
		for (const entry of mailbox.entries()) {
			const row = mailboxRow(entry, options);
			rows.set(row.id, row);
			// The copy of a work that was moved into the retained store is
			// not the work any more: the row of the store tells where the
			// work waits.
			if (entry.state === "cancelled" && entry.cancelledBy === "migration") {
				moved.add(row.id);
			}
		}
		// An entry that cannot be decoded is not an entry that is gone:
		// the row names the handoff as unknown, because a status that
		// hides a failure is worse than a status that names it.
		addUnreadableRows(
			rows,
			mailbox.unreadableIds(),
			mailbox.agentId
				? `the entry of the mailbox of ${mailbox.agentId} cannot be read`
				: "the entry of the mailbox cannot be read",
		);
	}

	if (options.retained) {
		for (const handoff of options.retained.list()) {
			if (root && canonicalizePath(handoff.workspace) !== root) continue;
			if (rows.has(handoff.id) && !moved.has(handoff.id)) continue;
			rows.set(handoff.id, retainedRow(handoff));
		}
		// A record of the retained store that cannot be read is not a
		// record that is gone: the row names it as unknown too.
		addUnreadableRows(
			rows,
			options.retained.unreadableIds(),
			"the record of the retained store cannot be read",
		);
	}

	return [...rows.values()].sort((left, right) =>
		left.id.localeCompare(right.id),
	);
}

/**
 * Add the rows of the entries that cannot be read.
 *
 * A handoff whose entry cannot be decoded is still a handoff that the
 * operator has to see: the row names it as unknown, with the blocker
 * that names the source that could not be read. A handoff that is
 * already in the report keeps its row, because a readable row says more
 * than an unknown one.
 */
function addUnreadableRows(
	rows: Map<string, HandoffStatusRow>,
	ids: readonly string[],
	blocker: string,
): void {
	for (const id of ids) {
		if (rows.has(id)) continue;
		rows.set(id, { id, state: "unknown", blocker });
	}
}

/**
 * The row of a message of a mailbox.
 */
function mailboxRow(
	entry: MailboxEntry,
	options: HandoffStatusOptions,
): HandoffStatusRow {
	const message = entry.message;
	const replies = options.replies.read(message.correlationId);
	const replyState = stateOfReplies(replies);
	const entryState = stateOfEntry(entry);
	// The reply is the truth about the work: the state of the mailbox
	// alone does not say whether the work went on.
	const state = replyState === "pending" ? entryState : replyState;
	// The hold of the message wins over the environment of the reader:
	// the row of the session and the receiver never disagree about a
	// handoff that waits for the human.
	const held = isMessageHeld(message, options.held);
	const blocker = blockerOfReplies(replies);
	return {
		id: message.id,
		correlationId: message.correlationId,
		// A held plan waits for the human: it is never dispatched
		// automatically, so it is named apart from the work that waits for
		// an instance.
		state: held && state === "pending" ? "held" : state,
		...(message.plan.summary ? { summary: message.plan.summary } : {}),
		...(blocker ? { blocker } : {}),
		...(held && !blocker
			? { blocker: "the plan waits for the human" }
			: {}),
	};
}

/**
 * The row of a handoff that waits for an instance.
 */
function retainedRow(handoff: PendingHandoff): HandoffStatusRow {
	return {
		id: handoff.id,
		correlationId: handoff.correlationId,
		// A held handoff waits for the human: it is never dispatched
		// automatically, so it is named apart from the work that waits for
		// an instance. A cancelled handoff is not work any more: it is
		// named as the cancellation it is.
		state:
			handoff.state === "cancelled" ? "cancelled" : handoff.held ? "held" : "pending",
		...(handoff.summary ? { summary: handoff.summary } : {}),
		...(handoff.requestedAgentId
			? { waitingFor: handoff.requestedAgentId }
			: {}),
	};
}

/**
 * The compact status of the handoffs, on one line.
 *
 * The row of the session is one line: it names the number of the handoffs
 * that wait and the state they wait in. The detail of every handoff stays
 * in the command that prints the status.
 */
export function handoffStatusLine(
	rows: readonly HandoffStatusRow[],
): string | undefined {
	if (rows.length === 0) return undefined;
	const waiting = rows.filter(
		(row) => row.state === "pending" || row.state === "held",
	).length;
	const blocked = rows.filter((row) => row.state === "blocked").length;
	const review = rows.filter((row) => row.state === "needs_review").length;
	const parts: string[] = [`${rows.length} handoff(s)`];
	if (waiting > 0) parts.push(`${waiting} waiting`);
	if (blocked > 0) parts.push(`${blocked} blocked`);
	if (review > 0) parts.push(`${review} needs review`);
	const leading = rows.find((row) => row.blocker);
	if (leading?.blocker) parts.push(leading.blocker);
	return `[HANDOFF] ${parts.join(" | ")}`;
}

/**
 * The text of the compact status.
 *
 * The text is one line per handoff: the identity, the state and the
 * blocker. A status without a handoff says so, instead of printing an
 * empty row.
 */
export function handoffStatusText(rows: readonly HandoffStatusRow[]): string {
	if (rows.length === 0) return "No handoff is waiting.";
	return rows
		.map((row) => {
			const parts = [`[HANDOFF] ${row.id}`, row.state];
			if (row.blocker) parts.push(`blocked: ${row.blocker}`);
			if (row.waitingFor) parts.push(`waits for ${row.waitingFor}`);
			return parts.join(" | ");
		})
		.join("\n");
}
