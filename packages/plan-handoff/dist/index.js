/**
 * The handoff of a plan from one agent to another.
 *
 * The package holds the two halves of the routing:
 *
 * - the registration of the live Pi instances and the canonical workspace
 *   they run in (`registry.ts`, `workspace.ts`),
 * - the rules that select the recipient of a plan and the message that
 *   carries it (`routing.ts`, `message.ts`).
 *
 * The rules never decide by a model label and never by the globally newest
 * session. They decide by the canonical workspace of the sender and by the
 * unique identity of the instance.
 */
export { canonicalizePath, detectWorkspace, expandHome, isInsideWorkspace, sameWorkspace, } from "./workspace.js";
export { DEFAULT_HEARTBEAT_TTL_MS, RegistrationStore } from "./registry.js";
export { matchingRegistrations, resolveRecipient } from "./routing.js";
export { awaitingInWorkspace, DEFAULT_HANDOFF_RETENTION_MS, isMoveUnfinished, moveOf, PendingHandoffStore, } from "./retention.js";
export { describeCandidates, publishPlan, recipientIdentity } from "./publish.js";
export { exchangeVerdictOf } from "./exchange.js";
export { Mailbox, ReplyStore, isStoreName } from "./mailbox.js";
export { BLACKBOARD_MAX_ENTRIES, BLACKBOARD_MAX_SOURCES, BLACKBOARD_MAX_TEXT, BLACKBOARD_SCHEMA_VERSION, BlackboardStore, boardEntriesFromReply, handoffBoard, isBlackboardEntry, isTerminalWorkState, HANDOFF_BOARD_VERSION, } from "./blackboard.js";
export { PairingStore } from "./pairing.js";
export { decideTransition } from "./transitions.js";
export { createPlanHandoffMessage, hashPlanPayload, MAX_PLAN_PAYLOAD_BYTES, MAX_PLAN_SUMMARY_LENGTH, PLAN_HANDOFF_SCHEMA_VERSION, samePlanHandoffAssignment, validatePlanHandoffMessage, validateRecipientIdentity, } from "./message.js";
//# sourceMappingURL=index.js.map