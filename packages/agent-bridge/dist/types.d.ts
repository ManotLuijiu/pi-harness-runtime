/**
 * The shapes of the reverse bridge.
 *
 * The bridge lets a worker of another vendor address a live Pi session.
 * Every message of the bridge names the instance it is for: the agent id,
 * the session id, the generation and the workspace. A message that names
 * an instance that is not live any more is refused: a session that ended
 * does not receive the message of its successor.
 */
import type { HandoffBoard } from "../../plan-handoff/dist/index.js";
/**
 * The action a message asks for.
 *
 * The actions are the ones of the plan handoff: a message informs, asks
 * for a review or asks for an implementation. A message never approves
 * anything and never runs a command of the session.
 */
export type BridgeAction = "inform" | "review" | "implement";
/**
 * The identity of one instance of the bridge.
 */
export interface BridgeIdentity {
    /** The runtime-generated identity of the instance. */
    agentId: string;
    /** The session of the instance. */
    sessionId: string;
    /** The generation of the instance. A restart raises it. */
    generation?: number;
    /** The canonical workspace of the instance. */
    workspace?: string;
    /** The host the instance runs on. */
    host?: string;
}
/**
 * One live instance of the bridge.
 */
export interface BridgeAgent {
    agentId: string;
    sessionId: string;
    generation: number;
    workspace: string;
    host: string;
    /** True while the instance works on something. */
    busy: boolean;
    /** True while the user paused the instance. */
    paused: boolean;
    /** The model of the instance. Descriptive, never an identity. */
    modelLabel?: string;
    /** When the instance started. */
    startedAt: number;
}
/**
 * The input of a message.
 */
export interface BridgeSendInput {
    /**
     * The instance the message is for.
     *
     * The caller names the instance when it knows it. Without a name the
     * routing decides, and it decides only when exactly one instance of
     * the workspace is live: the globally newest session never decides.
     */
    agentId?: string;
    /** The session of the instance, when the caller knows it. */
    sessionId?: string;
    /** The generation of the instance, when the caller knows it. */
    generation?: number;
    /** The action the message asks for. */
    action: BridgeAction;
    /** The summary of the message, for a human and for a notification. */
    summary: string;
    /** The body of the message. */
    payload?: string;
    /** A reference to a file of the workspace, when the message names one. */
    reference?: string;
    /** The paths inside the workspace the action may touch. */
    paths?: string[];
    /** The id of the exchange, when the caller wants to follow it. */
    correlationId?: string;
}
/**
 * The result of a message.
 */
export interface BridgeSendResult {
    /**
     * What the bridge decided.
     *
     * - `accepted`: the message is in the mailbox of the instance,
     * - `deferred`: the message is in the mailbox and the instance is busy;
     *   it is delivered when the instance is free,
     * - `refused`: the message was not sent, and the reason says why.
     */
    status: "accepted" | "deferred" | "refused";
    /** The id of the exchange. */
    correlationId: string;
    /** The id of the message, when it was sent. */
    messageId?: string;
    /** The instance the message was sent to. */
    recipient?: BridgeIdentity;
    /** Why the bridge decided that, in words. */
    reason: string;
}
/**
 * The state of an exchange.
 */
export type BridgeResultStatus = 
/** Nobody answered yet. */
"pending"
/** The instance took the message. */
 | "accepted"
/** The instance worked on it and finished. */
 | "completed"
/** The instance is blocked and needs a human. */
 | "blocked"
/** The instance asked a question. */
 | "question"
/** The exchange is unknown to the bridge. */
 | "unknown";
/**
 * One reply of an exchange.
 */
export interface BridgeReply {
    /** The event of the reply. */
    event: string;
    /** When the reply was written. */
    createdAt: number;
    /** The payload of the reply. */
    detail?: string;
}
/**
 * The receiver of a message, as the durable artifacts prove it.
 *
 * The receiver is not a guess: the identity comes from the durable
 * mailbox entry the message was published into, and the live gate comes
 * from the durable reply that the receiver wrote about that exact
 * message. A receiver that cannot be proved is not reported at all.
 */
export interface BridgeReceiver {
    /** The agent the message was addressed to. */
    agentId: string;
    /** The session the message was addressed to. */
    sessionId: string;
    /** The generation the message was addressed to. */
    generation: number;
    /** The workspace the message was addressed to. */
    workspace: string;
    /**
     * True when that exact session and generation is live right now.
     *
     * A registration of another session or another generation is not the
     * receiver of the message: the message waits for the one it names.
     */
    live: boolean;
    /**
     * True when the receiver polled the message.
     *
     * The proof is the durable reply of the receiver about that exact
     * message: the receiver writes it in the round that polled, so a
     * reply bound to the message id proves that this receiver, and not
     * another one, took the message out of the mailbox.
     */
    polled: boolean;
    /**
     * The live gate that holds the message, when the receiver holds it.
     *
     * The gate is the reason the receiver gave while it waited: the
     * session is paused, the session is busy, or the session has messages
     * that wait. It is absent when the receiver does not hold the
     * message.
     */
    gate?: string;
}
/**
 * The result of an exchange.
 */
export interface BridgeResult {
    /** The id of the exchange. */
    correlationId: string;
    /** The state of the exchange. */
    status: BridgeResultStatus;
    /** The replies of the exchange, oldest first. */
    replies: BridgeReply[];
    /** Why the bridge decided that, in words. */
    reason: string;
    /**
     * The receiver of the message, when the durable artifacts prove one.
     *
     * The field is absent when the receiver cannot be proved: a message
     * whose mailbox is absent or unreadable is not a message without a
     * receiver, it is a message whose receiver is unknown.
     */
    receiver?: BridgeReceiver;
}
/**
 * The result of a cancel.
 */
export interface BridgeCancelResult {
    status: "cancelled" | "refused" | "unknown";
    reason: string;
}
/**
 * The result of a read of the blackboard of a handoff.
 *
 * The board is the versioned projection of the blackboard: the checkpoint
 * of the work, what happens next, the blocker, the facts, the open work
 * items and the context that the source handoffs contributed.
 */
export interface BridgeBoardResult {
    /** The handoff the board belongs to. */
    handoffId: string;
    /** The board of the handoff. */
    board: HandoffBoard;
    /** Why the board is empty, when it is. */
    reason?: string;
    /**
     * The read was refused.
     *
     * A refused read is a failure of the caller: the id of the handoff is
     * not a name. A board that is empty is not a failure: the handoff has
     * no report yet.
     */
    refused?: boolean;
}
//# sourceMappingURL=types.d.ts.map