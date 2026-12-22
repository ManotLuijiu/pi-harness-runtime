/**
 * The durable mailbox of the plan handoff.
 *
 * The mailbox is the recoverable source of the delivery state. Every message
 * owns one file, so two senders never overwrite each other, and the write of
 * a file is atomic: a reader never sees half a message.
 *
 * The delivery is at-least-once and the handling is idempotent by the
 * message id: a message that is published twice is one message, and a
 * message that is claimed after a crash is claimed again by the recipient
 * that finds it pending.
 *
 * The mailbox holds nothing but the plan. It never holds cookies, keys or
 * conversation transcripts.
 */
import type { PlanHandoffMessage } from "./message.js";
import type { MailboxState } from "./transitions.js";
import type { HandoffReplyBoard } from "./blackboard.js";
/**
 * Is the value a name that may name a file or a folder of a store?
 *
 * A name is never a path. A separator, a null byte and the two names of
 * a folder of the parent would let a caller of the store reach outside
 * of it, so an identity that is not a name is refused before it is used.
 */
export declare function isStoreName(value: unknown): value is string;
/**
 * The path of a name inside a store, when the name stays inside it.
 *
 * The name is checked twice: once as a name, and once as a path that
 * resolves under the root of the store. The second check holds even when
 * the root of the store is a link.
 */
export declare function storePath(root: string, name: string): string | null;
/**
 * The state of a message in the mailbox.
 *
 * - "pending": the message is there and nobody claimed it.
 * - "claimed": the recipient claimed the message and works on it.
 * - "delivered": the recipient delivered the message to its model.
 * - "refused": the recipient refused the message, because its artifact
 *   was not the one that was published.
 * - "cancelled": the message was cancelled.
 *
 * The states are written on one line, so the declaration of the package
 * that the compiler writes carries no trailing whitespace.
 */
export type { MailboxState };
/**
 * One message in the mailbox.
 */
export interface MailboxEntry {
    /** The state of the message. */
    state: MailboxState;
    /** When the message was published. */
    publishedAt: number;
    /** When the message was claimed. */
    claimedAt?: number;
    /** When the message was delivered. */
    deliveredAt?: number;
    /**
     * Why the message was cancelled.
     *
     * A cancellation by the user is a decision and it is final. A
     * cancellation that a move of the work caused is not a decision: the
     * work waits in the store of the retained handoffs, and the copy that
     * was invalidated is only a copy of it.
     */
    cancelledBy?: "user" | "migration";
    /** The message itself. */
    message: PlanHandoffMessage;
}
/**
 * The outcome of the lookup of one message.
 *
 * A mailbox that holds a message whose file cannot be decoded is not an
 * empty mailbox: the file is the evidence of a prior delivery or of a
 * cancellation, and a recovery that reads it as a missing message
 * requeues work whose delivery state is unknown.
 */
export type MailboxLookup = MailboxFound | MailboxAbsent | MailboxUnreadable;
/**
 * The message is there and it was decoded.
 */
export interface MailboxFound {
    /** The outcome of the lookup. */
    outcome: "found";
    /** The entry of the mailbox. */
    entry: MailboxEntry;
}
/**
 * The message is not there.
 */
export interface MailboxAbsent {
    /** The outcome of the lookup. */
    outcome: "absent";
}
/**
 * The message is there, but it cannot be read or decoded.
 */
export interface MailboxUnreadable {
    /** The outcome of the lookup. */
    outcome: "unreadable";
    /** Why the message cannot be read. */
    reason: string;
}
/**
 * The reply of a recipient.
 */
export interface HandoffReply {
    /** The identity of the reply. */
    id: string;
    /** The correlation id of the exchange. */
    correlationId: string;
    /**
     * The event of the reply.
     *
     * The events of a delivery and the events of the work that runs after
     * it live in one vocabulary, and the board of the reply tells them
     * apart: a reply without a board is about the delivery, a reply with
     * a board is about the work.
     *
     * - received, started, result and completed: the work was taken.
     * - queued: the plan waits in this session.
     * - blocked: the work was refused, or it waits for its owner.
     * - question: the work waits for an answer.
     * - failed: the handover failed.
     */
    event: "received" | "started" | "result" | "question" | "blocked" | "completed" | "queued" | "failed";
    /** When the reply was written. */
    createdAt: number;
    /** The payload of the reply. */
    detail?: string;
    /**
     * The board of the reply.
     *
     * The board is optional: an old reply stays readable, and a reply
     * without a board says nothing about the state of the work. The type
     * of the board lives in the blackboard module, so the reply store
     * stays free of the rules of the board.
     */
    board?: HandoffReplyBoard;
}
/**
 * The store of the replies.
 *
 * The replies of an exchange live under its correlation id, so two
 * concurrent exchanges never read the results of each other.
 */
export declare class ReplyStore {
    private readonly directory;
    constructor(directory: string);
    /**
     * Write a reply.
     *
     * A reply that carries an identity that is not a name is refused: the
     * store holds a name, never a path.
     */
    write(reply: HandoffReply): void;
    /**
     * The replies of an exchange, oldest first.
     *
     * An exchange that is not named by a name has no replies: the store
     * is never read outside of itself. A reply that belongs to another
     * exchange is not the answer of this one, and it is not read.
     */
    read(correlationId: string): HandoffReply[];
}
/**
 * What a guarded invalidation did.
 */
export type InvalidationOutcome = {
    /**
     * The copy was invalidated by this transition: it is the tombstone
     * of the move, and it proves that the work moved from it.
     */
    outcome: "invalidated";
    entry: MailboxEntry;
} | {
    /**
     * The copy keeps the state it has: a decision that arrived while
     * the move was running is preserved, and the entry is that state.
     */
    outcome: "preserved";
    entry: MailboxEntry;
} | {
    /**
     * The copy is gone: there is nothing to invalidate.
     */
    outcome: "absent";
} | {
    /**
     * The copy cannot be read: the state of the work is unknown.
     */
    outcome: "unreadable";
    reason: string;
};
/**
 * The mailbox of the messages of one recipient.
 *
 * The mailbox of an agent is a directory of its own: the recipient reads
 * only its own messages, and another instance of the same workspace never
 * reads them.
 */
export declare class Mailbox {
    private readonly directory;
    private readonly now;
    /**
     * The agent whose mailbox this is, when the caller named it.
     *
     * The name tells the owner which mailbox cannot be read, so a blocker
     * that names the mailbox can be acted on.
     */
    readonly agentId?: string;
    /**
     * The seam of the regression of the invalidation.
     *
     * The seam runs right before a copy is invalidated, so a test can
     * write the decision that arrives while the move is running. The
     * decision is written before the lock of the transition is taken, so
     * the boundary of the invalidation is deterministic.
     */
    private readonly beforeInvalidate?;
    /**
     * The seam of the regression of the ownership of the lock.
     *
     * The seam runs right before a message is written, so a test can take
     * the lock away and see that the transition refuses to write.
     */
    private readonly beforeWrite?;
    /**
     * The seam of the regression of the takeover of a stale lock.
     *
     * The seam runs right before a stale lock is taken over, so a test can
     * install the lock of an owner that runs and see that the takeover
     * does not take it.
     */
    private readonly beforeTakeover?;
    /**
     * The longest a transition waits for the lock of the mailbox.
     */
    private readonly lockTimeoutMs;
    constructor(directory: string, options?: {
        now?: () => number;
        agentId?: string;
        beforeInvalidate?: (id: string) => void;
        /**
         * The seam of the regression of the ownership of the lock.
         *
         * The seam runs right before a message is written, so a test
         * can take the lock away and see that the transition refuses
         * to write.
         */
        beforeWrite?: (id: string) => void;
        /**
         * The seam of the regression of the takeover of a stale lock.
         *
         * The seam runs right before a stale lock is taken over, so a
         * test can install the lock of an owner that runs and see that
         * the takeover does not take it.
         */
        beforeTakeover?: (lock: string) => void;
        /**
         * The longest a transition waits for the lock of the mailbox.
         *
         * The wait is the same for every mailbox of a deployment: a
         * process that holds the lock for longer than the wait is a
         * process that runs, and its lock is never taken away from
         * it. The value is an option so that the behaviour can be
         * tested without waiting for the whole wait.
         */
        lockTimeoutMs?: number;
    });
    /**
     * Publish a message.
     *
     * The handling is idempotent by the message id: publishing the same
     * message again keeps the state it already has.
     *
     * A refused message is the one exception: the refusal was a decision
     * about the artifact of the plan, and a publication of the same message
     * is an explicit instruction to hand it over again. A cancelled message
     * keeps its state, because a cancellation is final.
     */
    publish(message: PlanHandoffMessage): MailboxEntry;
    /**
     * Whether the mailbox can be read.
     *
     * A mailbox that cannot be read is not an empty mailbox: a caller
     * that reconciles a delivery has to tell the two apart, so a mailbox
     * that cannot be read never becomes a proof that a message is
     * missing. A mailbox that does not exist yet is readable: it holds
     * nothing yet.
     */
    readable(): boolean;
    /**
     * The identities of the entries of the mailbox that cannot be decoded.
     *
     * An entry that cannot be read is not an entry that is gone: the
     * caller that reports the state of the work names it, because a
     * status that hides a failure is worse than a status that names it.
     */
    unreadableIds(): string[];
    /**
     * The messages that nobody claimed, oldest first.
     */
    pending(): MailboxEntry[];
    /**
     * The messages that still have to be delivered, oldest first.
     *
     * A message that was claimed but not acknowledged stays here: a crash
     * between the claim and the acknowledgement must not lose the plan.
     *
     * A refused message does not stay here: the recipient refused it, and
     * the plan waits for an explicit decision of the sender instead of
     * being handed over again in every round.
     */
    claimable(): MailboxEntry[];
    /**
     * The message that is already claimed or delivered.
     *
     * A message that is not named by a name is not read: the mailbox is
     * never read outside of itself.
     */
    read(id: string): MailboxEntry | undefined;
    /**
     * Look one message up.
     *
     * The lookup tells three facts apart: the message is there, the
     * message is not there, and the message is there but cannot be
     * decoded. The third fact is not an absence: a file that cannot be
     * read or parsed is the evidence of a prior delivery or of a
     * cancellation, so a caller that reconciles a delivery stops there
     * instead of handing the work over a second time.
     */
    lookup(id: string): MailboxLookup;
    /**
     * Claim a message for the recipient.
     *
     * The claim is idempotent: a message that is already claimed by this
     * recipient is returned as it is, so a crash between the claim and the
     * acknowledgement does not lose the message.
     *
     * A refused message is not claimed: the refusal waits for an explicit
     * publication of the message, and a claim is a delivery attempt.
     *
     * A cancelled message is not claimed either. The cancellation of the
     * user and the tombstone of a move are final decisions: a receiver
     * that listed the message before the cancellation and claims it
     * afterwards must not deliver a work that nobody wants any more. The
     * entry is returned as it is, so the caller reads the decision instead
     * of a claim.
     */
    claim(id: string): MailboxEntry | undefined;
    /**
     * Acknowledge the delivery of a message.
     *
     * The acknowledgement is idempotent: a message that is already
     * delivered is delivered as it is.
     *
     * The acknowledgement needs the matching claim: the delivery is what
     * the recipient did with the message that it claimed, so the
     * acknowledgement of a message that nobody claimed does not describe a
     * delivery that happened. The message keeps its state.
     *
     * A cancelled or refused message keeps its decision: the delivery that
     * lost the race against the cancellation of the user (or against the
     * tombstone of a move) never overwrites it.
     */
    acknowledge(id: string): MailboxEntry | undefined;
    /**
     * Cancel a message.
     *
     * The reason of the cancellation is recorded: a cancellation by the
     * user is final, and a cancellation that a move of the work caused
     * tells a later round that the work waits elsewhere.
     *
     * The first reason is the one that counts: a message that is
     * cancelled already keeps its reason, so the decision of the user is
     * never turned into the intermediate state of a move.
     */
    cancel(id: string, reason?: "user" | "migration"): MailboxEntry | undefined;
    /**
     * Invalidate a copy of a work with a guarded transition.
     *
     * The transition invalidates the entry only when it still is the
     * expected one: a pending copy of the same exchange. A cancellation of
     * the user, a claim, an acknowledgement, a refusal or a changed
     * identity that arrived while the move was running is preserved, and
     * the outcome tells the caller what the copy really is.
     *
     * A move that takes the work back from a recipient that runs no more
     * may invalidate a refused copy as well: a refusal is not a decision
     * of the user, it says that the artifact was not the one that was
     * published, and the move replaces the copy with the tombstone of the
     * move. The caller says so with `allowRefused`.
     *
     * The caller reads the outcome: only the tombstone of the move proves
     * that this transition invalidated the copy, and only a tombstone lets
     * the caller publish the work somewhere else.
     *
     * The expected copy carries the agent it has to be addressed to. A
     * copy that waits in the mailbox of an agent but is addressed to
     * another one is not the copy of that mailbox: its state says nothing
     * about this work, and it is never invalidated.
     */
    invalidate(id: string, expected: {
        correlationId: string;
        allowRefused?: boolean;
        recipientAgentId?: string;
    }): InvalidationOutcome;
    /**
     * Refuse a message.
     *
     * The refusal says that the recipient will not hand the plan over: the
     * artifact of the plan was not the one that was published. The message
     * leaves the claimable set, so the round does not refuse it again and
     * again, and an explicit publication of the same message hands it over
     * once more.
     */
    refuse(id: string): MailboxEntry | undefined;
    /**
     * Release the hold of a message.
     *
     * The human releases the hold: the message waits for a recipient once
     * more. The release marks the message as released, so a receiver whose
     * own manual mode is on hands it over as well. The release never
     * claims the message: the receiver claims it when it hands it over.
     */
    releaseHold(id: string): MailboxEntry | undefined;
    /**
     * Every message of the mailbox.
     */
    entries(): MailboxEntry[];
    /**
     * Remove the messages that were delivered or cancelled.
     */
    prune(): number;
    /**
     * Remove the messages that were delivered or cancelled.
     *
     * The removal takes the lock of the transitions: a prune that runs
     * while a move invalidates a copy must not remove the tombstone of the
     * move, or the copy of the work waits for a recipient again.
     */
    private removeSettled;
    /**
     * The names of the files of the mailbox.
     *
     * The prune removes the file that it read, so it needs the name of the
     * file and not the identity that the entry carries: a file that holds
     * another message is never removed under the name of that message.
     */
    private entryNames;
    /**
     * The entry that a writer changes.
     *
     * The three facts of the lookup are told apart: a message that is not
     * there is an absence, a message that cannot be decoded is an unknown
     * state that is never read as an absence, and a file that holds another
     * message is never changed. A writer therefore never mistakes a corrupt
     * entry for a message that nobody published.
     */
    private entryFor;
    /**
     * Run a change of an entry under the lock of the mailbox.
     *
     * The transitions of a deployment share the entries of a mailbox: the
     * receiver claims and acknowledges a message while a move of the work
     * invalidates the copy that the receiver waits for. The lock
     * serializes them, so a decision that arrives while a transition runs
     * is never lost: the transition reads the state that the other
     * transition wrote, and it keeps it.
     */
    private transition;
    /**
     * Take the lock of the mailbox.
     *
     * The lock is a file of the mailbox, so the processes of a deployment
     * share it: the receiver claims and acknowledges a message while a move of
     * the work invalidates the copy that the receiver waits for.
     *
     * The lock carries the identity of its owner. A contender waits for the
     * lock and never takes it away from a process that runs: the takeover
     * happens only when the owner is proven to be gone. A lock of a process
     * that ended is therefore taken over at once, and a mailbox of a
     * deployment that crashed does not stay closed for good.
     */ /**
    * Write one message.
    *
    * A message that carries an identity that is not a name is refused:
    * the mailbox holds a name, never a path.
    */
    private write;
}
//# sourceMappingURL=mailbox.d.ts.map