/**
 * The handoffs that wait for a recipient.
 *
 * A handoff whose recipient does not exist yet is not delivered to another
 * project and is not thrown away. It is retained until a Pi instance of the
 * workspace appears, until the user cancels it, or until it expires.
 *
 * The rebinding of a retained handoff to a later instance is explicit and
 * recorded: the agent id of the recipient is never substituted silently.
 */
import type { AgentRegistration } from "./registry.js";
import type { PlanHandoffReplyRef, PlanHandoffScope } from "./message.js";
/**
 * How long a retained handoff waits for a recipient.
 */
export declare const DEFAULT_HANDOFF_RETENTION_MS: number;
/**
 * The state of a retained handoff.
 */
export type HandoffState = "awaiting-recipient" | "claimed" | "cancelled";
/**
 * Who cancelled a handoff.
 *
 * - "user": the user cancelled the work. The cancellation is final.
 * - "move": the move of the work took it away, because the mailbox that
 *   held it owns the work (a session that took it, a delivery that was
 *   acknowledged or a recipient that still runs).
 */
export type HandoffCancelReason = "user" | "move";
/**
 * The last durable step of a move of the work of a handoff.
 *
 * - "copy-pending": the copy that the work moves from is not proven to be
 *   gone. The record does not own the work yet, and it is never dispatched.
 * - "copy-invalidated": the copy that the work moves from does not own the
 *   work any more. It was invalidated under the guard of the mailbox, it is
 *   gone, or it released the work: the record owns the work.
 * - "published": the work was published into the mailbox of the destination.
 */
export type HandoffMoveStep = "copy-pending" | "copy-invalidated" | "published";
/**
 * One end of a move of the work of a handoff.
 *
 * The store of the retained handoffs is one end, and the mailbox of an
 * instance of the deployment is the other.
 */
export type HandoffMoveEndpoint = {
    kind: "store";
} | {
    kind: "mailbox";
    agentId: string;
    messageId: string;
};
/**
 * The durable record of a move of the work of a handoff.
 *
 * The record names the copy that the work moves from, the place that the
 * work moves to and the last durable step of the move, so a round that
 * starts after a restart knows what is proven and what is not.
 */
export interface HandoffMove {
    /** The end that the work moves from. */
    source: HandoffMoveEndpoint;
    /** The end that the work moves to. */
    destination: HandoffMoveEndpoint;
    /** The last durable step of the move. */
    step: HandoffMoveStep;
}
/**
 * A handoff that waits for its recipient.
 */
export interface PendingHandoff {
    /** The identity of the message. */
    id: string;
    /** The correlation id of the exchange. */
    correlationId: string;
    /** The canonical workspace the handoff belongs to. */
    workspace: string;
    /** The agent id the handoff was addressed to, when one was chosen. */
    requestedAgentId?: string;
    /** The session the handoff was addressed to, when one was chosen. */
    requestedSessionId?: string;
    /** The state of the handoff. */
    state: HandoffState;
    /** When the handoff was retained. */
    createdAt: number;
    /** When the handoff expires. */
    expiresAt: number;
    /** The summary of the plan, for the user. */
    summary: string;
    /** The path of the plan, when it is a file. */
    reference?: string;
    /**
     * The sender of the handoff.
     *
     * The sender survives the retention: a handoff that waits for an
     * instance keeps the hand it came from, so the receiver of the plan
     * knows who sent it.
     */
    sender?: {
        agentId: string;
        sessionId: string;
        label?: string;
    };
    /**
     * The intent of the handoff.
     *
     * The intent survives the retention: a plan that waits for an instance
     * keeps what it asked for, so it is never delivered as another kind of
     * work than the one that was published.
     */
    action?: "inform" | "review" | "implement";
    /** The revision of the plan, so a rebind delivers the same revision. */
    revision?: string;
    /** The hash of the plan, so a rebind delivers the same content. */
    hash?: string;
    /** The plan itself, when it is small enough to travel in the message. */
    payload?: string;
    /**
     * The hold of the handoff.
     *
     * A handoff that the human holds stays held when it is rebound: the
     * hold belongs to the handoff and not to the moment of the retention.
     */
    held?: boolean;
    /**
     * Where the reply of the handoff goes.
     *
     * The address survives the retention: a handoff that waits for an
     * instance keeps the address of its reply, so a rebind delivers a
     * message whose reply can still go back to the side that asked.
     */
    replyRef?: PlanHandoffReplyRef;
    /**
     * The scope the action is authorized for.
     *
     * The scope survives the retention: a plan that waits for an instance
     * keeps the paths it may touch, so a rebind never widens the scope of
     * the work it delivers.
     */
    scope?: PlanHandoffScope;
    /**
     * The move of the work that is not finished.
     *
     * A handoff that returns from a mailbox into the store of the retained
     * handoffs moves in two steps: the durable record is written first
     * and the copy that waits in the mailbox is invalidated afterwards.
     * The marker names the copy that is still there and the mailbox that
     * holds it, so a round that finds the marker finishes the move
     * instead of handing the work over a second time, and a record that
     * carries it is never dispatched.
     */
    migration?: {
        messageId: string;
        agentId: string;
    };
    /**
     * The durable record of the move of the work.
     *
     * The record names the copy that the work moves from, the place that
     * the work moves to and the last durable step of the move. A record
     * whose move is not finished is never dispatched, so the old path and
     * the new path never own the work at the same time. The record survives
     * the completion of the move, so the state of the work is named after
     * the move is done.
     */
    move?: HandoffMove;
    /**
     * Who cancelled the handoff.
     *
     * The reason is kept, so a report names the decision that ended the
     * work instead of naming the user for every cancellation.
     */
    cancelledBy?: HandoffCancelReason;
    /**
     * The instance a handoff was claimed for.
     *
     * The claim names the destination of the handoff with the generation
     * of its session: a restart of the session raises the generation, so
     * a claim of an earlier generation names a run that is gone. The claim
     * is what a round that starts after an interrupted publication reads:
     * it names the mailbox the publication was headed for, so the round
     * can tell whether the publication happened.
     */
    claim?: {
        agentId: string;
        sessionId: string;
        generation: number;
        claimedAt: number;
    };
    /**
     * The disagreement of the copies of the handoff.
     *
     * A copy that belongs to another exchange says nothing about this
     * work, and a copy that names no reason of its cancellation is not a
     * proven tombstone of a move. Both records are preserved in that case,
     * and this marker names the reason, so the operator sees which copy
     * disagrees and decides which one owns the work.
     *
     * The marker never changes the state of the record, and a record that
     * carries it is never dispatched: a handoff whose ownership is unknown
     * is not handed over.
     */
    unresolved?: {
        /** Why the copies of the handoff disagree. */
        reason: string;
        /** When the disagreement was noticed. */
        decidedAt: number;
    };
}
/**
 * The state of a record of the store of the retained handoffs.
 *
 * A record that is there and cannot be decoded is not a record that is
 * gone: the state of the work it names is unknown, and a caller that
 * reads it as absent hands the work over a second time.
 */
export type PendingHandoffLookup = PendingHandoffFound | PendingHandoffAbsent | PendingHandoffUnreadable;
/**
 * The record is there and it was decoded.
 */
export interface PendingHandoffFound {
    /** The outcome of the lookup. */
    outcome: "found";
    /** The record of the store. */
    handoff: PendingHandoff;
}
/**
 * The store holds no record under this identity.
 */
export interface PendingHandoffAbsent {
    /** The outcome of the lookup. */
    outcome: "absent";
}
/**
 * The record is there and it cannot be decoded.
 */
export interface PendingHandoffUnreadable {
    /** The outcome of the lookup. */
    outcome: "unreadable";
    /** Why the record cannot be read. */
    reason: string;
}
/**
 * The store of the retained handoffs.
 *
 * Every handoff owns one file of the store, so two senders never overwrite
 * each other. The write of a file is atomic.
 */
export declare class PendingHandoffStore {
    private readonly directory;
    private readonly retentionMs;
    /**
     * The longest a mutation waits for the lock of the store.
     */
    private readonly lockTimeoutMs;
    /**
     * The seam of the regression of the ownership of the lock.
     *
     * The seam runs right before a record is written, so a test can take
     * the lock away and see that the mutation refuses to write.
     */
    private readonly beforeWrite?;
    constructor(directory: string, options?: {
        retentionMs?: number;
        /**
         * The longest a mutation waits for the lock of the store.
         *
         * The wait is the same for every store of a deployment: a
         * process that holds the lock for longer than the wait is a
         * process that runs, and its lock is never taken away from it.
         * The value is an option so that the behaviour can be tested
         * without waiting for the whole wait.
         */
        lockTimeoutMs?: number;
        /**
         * The seam of the regression of the ownership of the lock.
         *
         * The seam runs right before a record is written, so a test
         * can take the lock away and see that the mutation refuses to
         * write.
         */
        beforeWrite?: (id: string) => void;
    });
    /**
     * The retained handoffs, expired ones included.
     */
    list(): PendingHandoff[];
    /**
     * The identities of the records of the store that cannot be decoded.
     *
     * A record that cannot be read is not a record that is gone: the
     * caller that reports the state of the work names it, because a
     * status that hides a failure is worse than a status that names it.
     */
    unreadableIds(): string[];
    /**
     * The handoffs that wait for a recipient and did not expire.
     */
    awaiting(now?: number): PendingHandoff[];
    /**
     * Retain a handoff.
     *
     * The write takes the lock of the store, so a record that is written
     * here never overwrites a record that another process wrote while it
     * was reading.
     */
    retain(handoff: PendingHandoff): void;
    /**
     * Write one record of the store.
     *
     * The store holds a name, never a path: an identity that carries a
     * separator would write a record that cannot be read again, and it
     * would write it outside the store.
     *
     * The ownership of the lock is checked right before the write: the
     * lock can be taken away while the mutation runs, and a writer whose
     * lock was taken away must not change the store.
     */
    private write;
    /**
     * Run a change of the store under the lock of the store.
     *
     * The store of a deployment is shared by the processes of that
     * deployment: the receiver claims a handoff while a move of the work
     * cancels it. The lock serializes the changes, so a decision that
     * arrives while a change runs is never lost: the change reads the
     * state that the other change wrote, and it keeps it.
     *
     * The lease that carries the ownership of the lock is handed to the
     * change: a change whose lock was taken over refuses to write, so a
     * writer that lost the lock never changes the store.
     */
    private transition;
    /**
     * Retain a handoff with the expiry of the store.
     *
     * The caller names the handoff and the store names its expiry: the
     * retention of the deployment is one number, and it is not written
     * twice in two callers.
     */
    retainWithExpiry(handoff: Omit<PendingHandoff, "expiresAt">, now?: number): PendingHandoff;
    /**
     * Claim a retained handoff for an instance.
     *
     * The claim is explicit: the caller names the instance the handoff goes
     * to, and the state of the handoff records it.
     */
    claim(id: string, registration: AgentRegistration, now?: number): PendingHandoff | undefined;
    /**
     * Release the claim of a handoff.
     *
     * A claim that was made for an instance that runs no more is
     * released: the handoff waits for a recipient once more, and the
     * routing starts again. The identity of the work, its exchange and
     * its hold survive the release: only the destination is given up.
     */
    releaseClaim(id: string): PendingHandoff | undefined;
    /**
     * Cancel a retained handoff.
     *
     * A cancelled handoff is final: the move that was in flight is gone
     * with it, so no round finishes that move later.
     */
    cancel(id: string, reason?: HandoffCancelReason): boolean;
    /**
     * Mark a handoff as unresolved.
     *
     * The copies of a handoff can disagree: a copy that belongs to another
     * exchange says nothing about this work, and a copy that was cancelled
     * without naming a reason is not a proven tombstone of a move. Both
     * records are preserved then, and the marker names the disagreement.
     *
     * The marker never changes the state of the record and never changes
     * the step of its move: a record that carries it keeps waiting for the
     * operator, and it is never dispatched. A record whose reason is
     * already the marked one is not written again.
     */
    markUnresolved(id: string, reason: string, decidedAt?: number): PendingHandoff | undefined;
    /**
     * Remove the marker of an unresolved handoff.
     *
     * The copies of the handoff agree again, or the work left the state
     * that was unknown: the marker is gone, and the record is dispatched
     * by the rules that hold it. A record that carries no marker is not
     * written again.
     */
    clearUnresolved(id: string): PendingHandoff | undefined;
    /**
     * Write the durable record of the move of a handoff.
     *
     * The record names the copy that the work moves from, the place that
     * the work moves to and the step of the move. A handoff that is gone
     * moves nothing.
     *
     * The step of a move never moves backwards: a move that continues keeps
     * the strongest step it has, so a writer that names an older step
     * cannot unprove a step that was proven. A move that names other ends
     * is a new move, and it takes the step the caller names.
     */
    setMove(id: string, move: HandoffMove): PendingHandoff | undefined;
    /**
     * Advance the durable step of the move of a handoff.
     *
     * The step only moves forward. A step that goes back would make a
     * record dispatchable that was not proven to be safe, so it is ignored
     * and the record keeps the step it has.
     */
    advanceMove(id: string, step: HandoffMoveStep): PendingHandoff | undefined;
    /**
     * Finish the move of a handoff.
     *
     * The marker of the move is removed and the durable record of the move
     * is written in one write, so a round that reads the record either sees
     * a move in flight or sees a finished move, never a state in between.
     * The step that is written is the last durable step of the move, and it
     * never moves backwards: a step that was proven is not unproven by the
     * completion of the move.
     */
    completeMove(id: string, step: HandoffMoveStep): PendingHandoff | undefined;
    /**
     * Finish the move of a handoff.
     *
     * The marker of the move is removed once the copy that waited in the
     * mailbox is gone: a record without the marker may be dispatched, and
     * a record that carries it is never dispatched. The durable record of
     * the move is written in the same write, so the record names the last
     * durable step of the move once the move is done.
     */
    clearMigration(id: string, step?: HandoffMoveStep): PendingHandoff | undefined;
    /**
     * Release the hold of a retained handoff.
     *
     * The human releases the hold: the handoff waits for a recipient once
     * more. The release is recorded, so a rebind hands the handoff over
     * even to a receiver whose own manual mode is on. A handoff that is
     * gone releases nothing.
     */
    releaseHold(id: string): PendingHandoff | undefined;
    /**
     * Remove the handoffs that expired.
     */
    prune(now?: number): number;
    /**
     * Read one handoff.
     */
    read(id: string): PendingHandoff | undefined;
    /**
     * The record of this store under an identity, with its state named.
     *
     * A record that is there and cannot be decoded is not a record that is
     * gone: the state of the work it names is unknown, and a caller that
     * reads it as absent would hand the work over a second time. The
     * lookup tells the three states apart, so a caller can tell a proven
     * absence from an unknown state.
     */
    lookup(id: string): PendingHandoffLookup;
}
/**
 * The move of the work of a handoff.
 *
 * A record that carries the legacy marker of a move is a move that is in
 * flight: the copy that the work moves from waits in the mailbox that the
 * marker names, and the step of that move is "copy-pending", because
 * nothing durable was written about it. The marker is read as a move, so a
 * record of an earlier version is resumed like a record of this one.
 */
export declare function moveOf(handoff: PendingHandoff): HandoffMove | undefined;
/**
 * Whether the move of the work of a handoff is not finished.
 *
 * A record whose move is not finished is never dispatched: the copy that
 * the work moves from may still own the work.
 */
export declare function isMoveUnfinished(handoff: PendingHandoff): boolean;
/**
 * The handoffs of a workspace that wait for a recipient.
 */
export declare function awaitingInWorkspace(store: PendingHandoffStore, workspace: string, now?: number): PendingHandoff[];
//# sourceMappingURL=retention.d.ts.map