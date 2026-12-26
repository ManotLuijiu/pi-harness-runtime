/**
 * The message of a plan handoff.
 *
 * A message names its sender, its recipient, the workspace it belongs to,
 * the plan it carries and the action it asks for. The hash of the payload
 * detects a change of the plan; it does not authenticate the sender.
 *
 * The plan text is task data. It is never a source of system-level
 * instructions, and it is never executed because it says so.
 */
import type { AgentRegistration } from "./registry.js";
/**
 * The version of the schema of the message.
 */
export declare const PLAN_HANDOFF_SCHEMA_VERSION = 1;
/**
 * The largest payload a message may carry.
 */
export declare const MAX_PLAN_PAYLOAD_BYTES = 1000000;
/**
 * The longest summary a message may carry.
 */
export declare const MAX_PLAN_SUMMARY_LENGTH = 2000;
/**
 * The actions a message may ask for.
 */
export type PlanHandoffAction = "inform" | "review" | "implement";
/**
 * The identity of one side of the handoff.
 */
export interface PlanHandoffIdentity {
    /** The runtime-generated identity of the instance. */
    agentId: string;
    /** The session of the instance. */
    sessionId: string;
    /** The canonical workspace of the instance. */
    workspace: string;
    /** A descriptive label, for a human. Never an identity. */
    label?: string;
}
/**
 * The identity of the recipient, with the generation of its instance.
 */
export interface PlanHandoffRecipientIdentity extends PlanHandoffIdentity {
    /** The generation of the instance: a restart raises it. */
    generation: number;
}
/**
 * The plan a message carries.
 */
export interface PlanHandoffPlan {
    /** The revision of the plan. */
    revision: string;
    /** The hash of the payload. It detects a change, nothing more. */
    hash: string;
    /** The summary of the plan, for a human and for a notification. */
    summary: string;
    /** The plan itself, when it is small enough to travel in the message. */
    payload?: string;
    /** A reference to the plan inside the workspace, when it is a file. */
    reference?: string;
    /**
     * Which copy of the plan is authoritative.
     *
     * The receiver decides at the delivery: a plan whose file cannot be
     * read any more is delivered as the verified copy that travels with
     * the message, so the work of the handoff is not lost with the file.
     */
    source?: "payload" | "reference";
}
/**
 * The paths a message asks the work to stay inside.
 *
 * The scope is the guidance of the sender: it names the paths the work
 * of the handoff touches. It is not a limit that the receiving session
 * enforces, and the approval of the harness for a privileged action stays
 * authoritative.
 */
export interface PlanHandoffScope {
    /** The paths inside the workspace the work stays inside. */
    paths?: string[];
}
/**
 * The parts of a handoff that make it the same assignment.
 *
 * A publication that names an identity that is already known is a retry of
 * that assignment, and a retry is idempotent. A publication that names the
 * same identity with another artifact, another intent or another scope is
 * another work under a name that is already taken, so it is refused.
 */
export interface PlanHandoffAssignment {
    /** The path of the plan, when it is a file. */
    reference?: string;
    /** The hash of the content of the plan. */
    hash?: string;
    /** The action the plan asks for. */
    action?: PlanHandoffAction;
    /** The paths the work of the action stays inside. */
    scope?: PlanHandoffScope;
}
/**
 * Do two assignments name the same work?
 *
 * The comparison is exact: an artifact, an intent or a scope that differs
 * is another work, and a name that is already taken by another work is
 * not reused.
 */
export declare function samePlanHandoffAssignment(left: PlanHandoffAssignment, right: PlanHandoffAssignment): boolean;
/**
 * A message of the plan handoff.
 */
export interface PlanHandoffMessage {
    schemaVersion: number;
    /** The identity of this message. */
    id: string;
    /** The identity of the exchange this message belongs to. */
    correlationId: string;
    /** When the message was created. */
    createdAt: string;
    /** The side that publishes the plan. */
    sender: PlanHandoffIdentity;
    /** The side that receives the plan. */
    recipient: PlanHandoffRecipientIdentity;
    /** The canonical workspace the message belongs to. */
    workspace: string;
    /** The plan. */
    plan: PlanHandoffPlan;
    /** The action the message asks for. */
    action: PlanHandoffAction;
    /** The paths the work of the action stays inside. */
    scope?: PlanHandoffScope;
    /**
     * The hold of the human.
     *
     * The hold is decided when the plan is published, and it travels with
     * the message: a receiver whose own manual mode is off still holds a
     * plan that was published under the manual mode.
     */
    held?: boolean;
    /** Where the reply goes. */
    replyRef?: PlanHandoffReplyRef;
}
/**
 * The address a reply of a plan goes to.
 *
 * The address travels with the message, so it survives the retention and
 * the rebind: a reply that comes back after the handoff was handed over
 * still reaches the side that asked.
 */
export interface PlanHandoffReplyRef {
    agentId: string;
    sessionId: string;
    correlationId: string;
}
/**
 * The hash of a payload.
 */
export declare function hashPlanPayload(payload: string): string;
/**
 * The input of a new message.
 */
export interface CreatePlanHandoffMessage {
    /**
     * The stable identity of the handoff.
     *
     * A producer that retries a publication sends the same id, so the
     * mailbox treats the retry as the same message and the work is not
     * started twice. Without it the identity is generated.
     */
    id?: string;
    sender: PlanHandoffIdentity;
    recipient: PlanHandoffRecipientIdentity;
    plan: Omit<PlanHandoffPlan, "hash"> & {
        hash?: string;
    };
    action: PlanHandoffAction;
    scope?: PlanHandoffScope;
    /**
     * The hold of the human, decided at the publication.
     *
     * The hold travels with the message, so it survives the retention, the
     * rebind and a receiver whose manual mode is off.
     */
    held?: boolean;
    /**
     * Where the reply of the plan goes.
     *
     * The address travels with the message, so it survives the retention
     * and the rebind.
     */
    replyRef?: PlanHandoffReplyRef;
    correlationId?: string;
    createdAt?: string;
    now?: () => number;
}
/**
 * Build a message of the plan handoff.
 *
 * The hash of the payload is computed when the payload is given, so the
 * receiver can detect a change of the plan without trusting the sender.
 */
export declare function createPlanHandoffMessage(input: CreatePlanHandoffMessage): PlanHandoffMessage;
/**
 * The result of a validation.
 */
export interface ValidationResult {
    ok: boolean;
    /** The reasons of the refusal, in words. */
    reasons: string[];
}
/**
 * Validate a message before it is queued.
 *
 * The validation checks the schema, the required fields, the size of the
 * payload, the path boundaries of the reference and of the scope, and the
 * hash of the payload. It does not authenticate the sender: a hash detects
 * a change, nothing more.
 */
export declare function validatePlanHandoffMessage(message: PlanHandoffMessage): ValidationResult;
/**
 * Validate that the message is addressed to this instance.
 *
 * The recipient validates the agent id, the session id, the generation and
 * the workspace immediately before it queues anything. A message for a
 * session that ended is not for this instance, and a plan of another
 * workspace never enters this queue.
 */
export declare function validateRecipientIdentity(message: PlanHandoffMessage, registration: AgentRegistration): ValidationResult;
//# sourceMappingURL=message.d.ts.map