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
import type { PlanHandoffScope } from "./message.js";
/**
 * How long a retained handoff waits for a recipient.
 */
export declare const DEFAULT_HANDOFF_RETENTION_MS: number;
/**
 * The state of a retained handoff.
 */
export type HandoffState = "awaiting-recipient" | "claimed" | "cancelled";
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
    constructor(directory: string, options?: {
        retentionMs?: number;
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
     */
    retain(handoff: PendingHandoff): void;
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
    cancel(id: string): boolean;
    /**
     * Finish the move of a handoff.
     *
     * The marker of the move is removed once the copy that waited in the
     * mailbox is gone: a record without the marker may be dispatched, and
     * a record that carries it is never dispatched.
     */
    clearMigration(id: string): PendingHandoff | undefined;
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
 * The handoffs of a workspace that wait for a recipient.
 */
export declare function awaitingInWorkspace(store: PendingHandoffStore, workspace: string, now?: number): PendingHandoff[];
//# sourceMappingURL=retention.d.ts.map