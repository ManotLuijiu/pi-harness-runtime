/**
 * The bridge between the sender and the recipient of a plan.
 *
 * The sender publishes a plan into the mailbox of the instance it selected.
 * The recipient reads its own mailbox and delivers the plans that are
 * addressed to it.
 *
 * The bridge never delivers a plan to an instance of another workspace: the
 * mailbox of an agent belongs to that agent, and the routing decided the
 * recipient before the message was written.
 */

import { randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import {
	Mailbox,
	PairingStore,
	PendingHandoffStore,
	RegistrationStore,
	ReplyStore,
	hashPlanPayload,
	isStoreName,
	publishPlan,
	samePlanHandoffAssignment,
	type AgentRegistration,
	type PendingHandoff,
	type PlanHandoffAssignment,
	type PlanHandoffMessage,
	type PublicationResult,
	type PublishPlanContent,
	type RecipientPairing,
} from "../packages/plan-handoff/dist/index.js";

/**
 * The directory of the handoff state of the user.
 */
export const PLAN_HANDOFF_HOME = join(
	homedir(),
	".pi-harness-runtime",
	"plan-handoff",
);

/**
 * The directory of the registrations.
 */
export const PLAN_HANDOFF_REGISTRY_DIR = join(PLAN_HANDOFF_HOME, "agents");

/**
 * The directory of the retained handoffs.
 */
export const PLAN_HANDOFF_RETAINED_DIR = join(PLAN_HANDOFF_HOME, "retained");

/**
 * The directory of the mailboxes.
 */
export const PLAN_HANDOFF_MAILBOX_DIR = join(PLAN_HANDOFF_HOME, "mailboxes");

/**
 * The directory of the replies.
 */
export const PLAN_HANDOFF_REPLY_DIR = join(PLAN_HANDOFF_HOME, "replies");

/**
 * The file that remembers the pairing of a workspace.
 */
export const PLAN_HANDOFF_PAIRING_FILE = join(
	PLAN_HANDOFF_HOME,
	"pairings.json",
);

/**
 * The store of the registrations of the user.
 */
export function planHandoffRegistry(): RegistrationStore {
	return new RegistrationStore(PLAN_HANDOFF_REGISTRY_DIR);
}

/**
 * The store of the pairings of the user.
 */
export function planHandoffPairings(): PairingStore {
	return new PairingStore(PLAN_HANDOFF_PAIRING_FILE);
}

/**
 * The store of the retained handoffs of the user.
 */
export function planHandoffRetained(): PendingHandoffStore {
	return new PendingHandoffStore(PLAN_HANDOFF_RETAINED_DIR);
}

/**
 * The store of the replies of the user.
 */
export function planHandoffReplies(): ReplyStore {
	return new ReplyStore(PLAN_HANDOFF_REPLY_DIR);
}

/**
 * The mailbox of one agent.
 */
export function planHandoffMailbox(agentId: string): Mailbox {
	return new Mailbox(join(PLAN_HANDOFF_MAILBOX_DIR, agentId));
}

/**
 * The options of a publication through the bridge.
 */
export interface BridgePublishOptions {
	/** The plan and the action it asks for. */
	plan: PublishPlanContent;
	/** The identity of the sender. */
	sender: {
		agentId: string;
		sessionId: string;
		workspace?: string;
		label?: string;
	};
	/** The working directory of the sender. */
	cwd?: string;
	/** The host of the sender. */
	host?: string;
	/** The pairing that was selected before. */
	pairing?: RecipientPairing;
	/** The clock of the publication. */
	now?: () => number;
	/**
	 * The mailboxes of the deployment.
	 *
	 * The identity of an assignment is refused when another store of the
	 * deployment holds it under another assignment, so the check has to
	 * look at every mailbox and not only at the mailbox of the recipient.
	 * The default is the mailboxes of the user.
	 */
	mailboxes?: readonly Mailbox[];
}

/**
 * The result of a publication through the bridge.
 */
export interface BridgePublishResult {
	/** What the publication decided. */
	outcome: "addressed" | "needs-recipient" | "retained" | "refused";
	/**
	 * The identity of the assignment.
	 *
	 * The identity is allocated once, before the route is chosen, and it
	 * is stored: the caller names the exact assignment it published, so a
	 * retry of the same publication names the same work.
	 */
	handoffId: string;
	/** The correlation of the exchange. */
	correlationId: string;
	/** The instance the plan was addressed to. */
	recipient?: AgentRegistration;
	/** The instances that matched, for a selection by the user. */
	candidates: AgentRegistration[];
	/** Why the publication decided that, in words. */
	reason: string;
	/** The message, when the plan could be addressed. */
	message?: PlanHandoffMessage;
}

/**
 * Does the human hold the handoff of this sender?
 *
 * The manual mode holds the handoffs of Codex: the plan waits instead of
 * being handed over. The hold is decided when the plan is published, so
 * it travels with the plan and a receiver whose own manual mode is off
 * still holds a plan that was published under the manual mode.
 *
 * The rule is the rule of the receiver (`index.ts`), and the wiring test
 * binds the two to the same variable and the same sender.
 */
export function isHeldByTheHuman(message: {
	sender: { agentId: string };
}): boolean {
	return (
		process.env.CODEX_MANUAL_MODE === "true" &&
		message.sender.agentId === "codex"
	);
}

/**
 * Does the message wait for the human?
 *
 * The hold of the message wins over the environment of the receiver: a
 * plan that was published under the manual mode is held even by a
 * receiver whose manual mode is off, and a plan whose hold was released
 * is handed over even by a receiver whose manual mode is on.
 *
 * A predicate that cannot answer holds the plan: a plan that is delivered
 * on a broken predicate reaches a session that cannot receive it.
 */
export function isMessageHeld<
	T extends { held?: boolean; id: string; sender: { agentId: string } },
>(
	message: T,
	hold?: (message: T) => boolean,
): boolean {
	if (message.held === true) return true;
	if (message.held === false) return false;
	if (!hold) return false;
	try {
		return hold(message) === true;
	} catch {
		return true;
	}
}

/**
 * The hash of the plan of a publication.
 *
 * The hash is the one the package computes, so a comparison of two
 * assignments never compares a computed hash with an absent one.
 */
function hashOfPlan(plan: PublishPlanContent["plan"]): string {
	if (plan.hash) return plan.hash;
	return hashPlanPayload(
		plan.payload === undefined ? (plan.reference ?? "") : plan.payload,
	);
}

/**
 * The assignment of a message.
 */
function assignmentOfMessage(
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
function assignmentOfHandoff(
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
 * The assignment of a publication.
 */
function assignmentOfPublication(
	options: BridgePublishOptions,
): PlanHandoffAssignment {
	const assignment: PlanHandoffAssignment = {
		hash: hashOfPlan(options.plan.plan),
		action: options.plan.action,
	};
	if (options.plan.plan.reference) {
		assignment.reference = options.plan.plan.reference;
	}
	if (options.plan.scope) assignment.scope = options.plan.scope;
	return assignment;
}

/**
 * The identity of an assignment.
 */
interface AssignmentIdentity {
	/** The identity of the handoff. */
	handoffId: string;
	/** The correlation of the exchange. */
	correlationId: string;
}

/**
 * The allocation of the identity of an assignment.
 */
type IdentityAllocation =
	| { ok: true; identity: AssignmentIdentity }
	| { ok: false; refusal: BridgePublishResult };

/**
 * Allocate the identity of the assignment once.
 *
 * The identity is allocated before the route is chosen, so a publication
 * that is retried names the same assignment. An identity that a store of
 * the handoff cannot hold is refused: a name that is not a name would
 * write a record that cannot be read again.
 */
function allocateIdentity(
	options: BridgePublishOptions,
): IdentityAllocation {
	const handoffId = options.plan.id ?? randomUUID();
	const correlationId = options.plan.correlationId ?? randomUUID();
	if (!isStoreName(handoffId) || !isStoreName(correlationId)) {
		return {
			ok: false,
			refusal: {
				outcome: "refused",
				handoffId,
				correlationId,
				candidates: [],
				reason:
					"the identity of the handoff is not a name that a store of the handoff may hold",
			},
		};
	}
	return { ok: true, identity: { handoffId, correlationId } };
}

/**
 * The mailboxes of the deployment.
 *
 * Every agent of the user has a mailbox, and the directory of the
 * mailboxes names them. The set of the mailboxes is therefore known
 * without a second index, so a conflict of an identity is found in every
 * store of the deployment and not only in the store that is written.
 */
function mailboxesOfDeployment(): Mailbox[] {
	let agents: string[];
	try {
		agents = readdirSync(PLAN_HANDOFF_MAILBOX_DIR);
	} catch {
		return [];
	}
	return agents
		.filter((agent) => isStoreName(agent))
		.map((agent) => planHandoffMailbox(agent));
}

/**
 * The assignment that a store of the deployment holds under an identity.
 *
 * The identity of an assignment names one work across the whole
 * deployment: the store of the retained handoffs and the mailboxes of the
 * agents are two places of one state. A check that looks at one place
 * only lets the same name carry two assignments.
 */
function assignmentHeldElsewhere(
	options: BridgePublishOptions,
	handoffId: string,
	mailbox?: Mailbox,
): { assignment: PlanHandoffAssignment; place: string } | undefined {
	const mailboxes = options.mailboxes ?? mailboxesOfDeployment();
	for (const candidate of mailboxes) {
		const entry = candidate.read(handoffId);
		if (entry) {
			return {
				assignment: assignmentOfMessage(entry.message),
				place: "a mailbox of the deployment",
			};
		}
	}
	if (mailbox) {
		const entry = mailbox.read(handoffId);
		if (entry) {
			return {
				assignment: assignmentOfMessage(entry.message),
				place: "a mailbox of the deployment",
			};
		}
	}
	const retained = planHandoffRetained().read(handoffId);
	if (retained) {
		return {
			assignment: assignmentOfHandoff(retained),
			place: "the store of the retained handoffs",
		};
	}
	return undefined;
}

/**
 * The refusal of a publication whose identity names another assignment.
 *
 * The identity of an assignment names one work across the deployment: a
 * name that is taken under another artifact, another intent or another
 * scope is refused, so the same identity never carries two works.
 */
function conflictRefusal(
	taken: { assignment: PlanHandoffAssignment; place: string } | undefined,
	assignment: PlanHandoffAssignment,
	handoffId: string,
	correlationId: string,
): BridgePublishResult | undefined {
	if (!taken) return undefined;
	if (samePlanHandoffAssignment(taken.assignment, assignment)) return undefined;
	return refusalFor(
		handoffId,
		correlationId,
		`the identity of the handoff names another assignment in ${taken.place}`,
	);
}

/**
 * The refusal of a publication.
 */
function refusalFor(
	handoffId: string,
	correlationId: string,
	reason: string,
): BridgePublishResult {
	return {
		outcome: "refused",
		handoffId,
		correlationId,
		candidates: [],
		reason,
	};
}

/**
 * Retain a handoff that waits for a recipient.
 *
 * The retained handoff keeps the identity of the assignment, so a retry
 * of the same publication names the same record. A retry that carries
 * another artifact, another intent or another scope is another work under
 * a name that is taken, so it is refused.
 */
function retainHandoff(
	options: BridgePublishOptions,
	handoffId: string,
	correlationId: string,
	held: boolean,
	assignment: PlanHandoffAssignment,
): BridgePublishResult {
	const now = options.now ? options.now() : Date.now();
	const retained = planHandoffRetained();
	const existing = retained.read(handoffId);
	// The identity names one work across the deployment: a name that is
	// taken in another store under another assignment is refused, so the
	// same identity never carries two works.
	const taken = assignmentHeldElsewhere(options, handoffId);
	const conflict = conflictRefusal(
		taken,
		assignment,
		handoffId,
		correlationId,
	);
	if (conflict) return conflict;
	if (existing) {
		if (
			!samePlanHandoffAssignment(
				assignmentOfHandoff(existing),
				assignment,
			)
		) {
			return refusalFor(
				handoffId,
				correlationId,
				"the identity of the handoff names another assignment",
			);
		}
		return {
			outcome: "retained",
			handoffId: existing.id,
			correlationId: existing.correlationId,
			candidates: [],
			// The report names the state that was found: a handoff that
			// waits for a recipient waits, and a handoff that was claimed
			// or cancelled says so.
			reason:
				existing.state === "awaiting-recipient"
					? "the handoff is already retained and waits for a recipient"
					: `the handoff is already retained and its state is ${existing.state}`,
		};
	}

	const sender: PendingHandoff["sender"] = {
		agentId: options.sender.agentId,
		sessionId: options.sender.sessionId,
	};
	if (options.sender.label) sender.label = options.sender.label;

	const record: Omit<PendingHandoff, "expiresAt"> = {
		id: handoffId,
		correlationId,
		workspace:
			options.sender.workspace ?? options.cwd ?? process.cwd(),
		state: "awaiting-recipient",
		createdAt: now,
		sender,
		action: options.plan.action,
		hash: hashOfPlan(options.plan.plan),
		summary: options.plan.plan.summary ?? "",
	};
	if (options.plan.plan.reference) {
		record.reference = options.plan.plan.reference;
	}
	if (options.plan.plan.revision) record.revision = options.plan.plan.revision;
	if (options.plan.plan.payload) record.payload = options.plan.plan.payload;
	// The scope and the hold survive the retention: a plan that waits for
	// an instance keeps the paths it may touch and the hold of the human.
	// The hold travels as it was decided, so a released hold stays
	// released when the plan is handed over later.
	if (options.plan.scope) record.scope = options.plan.scope;
	record.held = held;

	retained.retainWithExpiry(record, now);

	return {
		outcome: "retained",
		handoffId,
		correlationId,
		candidates: [],
		reason: "the handoff waits for a recipient of the workspace",
	};
}

/**
 * The publication that was addressed to an instance.
 */
interface AddressedPublication {
	/** The message of the handoff. */
	message: PlanHandoffMessage;
	/** The instance the plan was addressed to. */
	recipient: AgentRegistration;
	/** The instances that matched. */
	candidates: AgentRegistration[];
	/** Why the publication decided that, in words. */
	reason: string;
}

/**
 * Write an addressed handoff into the mailbox of its recipient.
 *
 * The mailbox is idempotent by the identity of the message, but a name
 * that is already taken by another work is refused: the second work would
 * never run.
 */
function addressHandoff(
	options: BridgePublishOptions,
	publication: AddressedPublication,
	handoffId: string,
	correlationId: string,
	assignment: PlanHandoffAssignment,
): BridgePublishResult {
	const mailbox = planHandoffMailbox(publication.recipient.agentId);
	// The identity names one work across the deployment: a name that is
	// taken in another store under another assignment is refused.
	const taken = assignmentHeldElsewhere(options, handoffId, mailbox);
	const conflict = conflictRefusal(
		taken,
		assignment,
		handoffId,
		correlationId,
	);
	if (conflict) return conflict;

	// The mailbox keeps the message it already holds under this identity:
	// a retry names the exchange of the first publication, so the caller
	// and the receiver talk about the same correlation.
	const entry = mailbox.publish(publication.message);

	return {
		outcome: "addressed",
		handoffId: entry.message.id,
		correlationId: entry.message.correlationId,
		recipient: publication.recipient,
		candidates: publication.candidates,
		reason: publication.reason,
		message: entry.message,
	};
}

/**
 * Publish a plan into the mailbox of the selected instance.
 *
 * A plan without a recipient is retained: it waits for an instance of the
 * workspace, and it is never delivered to an instance of another project.
 *
 * The identity of the assignment is allocated once, before the route is
 * chosen, and it is stored: a publication that is retried names the same
 * assignment, so a retry never creates a second one.
 */
export function publishPlanThroughBridge(
	options: BridgePublishOptions,
): BridgePublishResult {
	const allocation = allocateIdentity(options);
	if (allocation.ok === false) return allocation.refusal;
	const { handoffId, correlationId } = allocation.identity;

	// The hold is decided when the plan is published, so it travels with
	// the plan and survives the retention and the rebind.
	const held = isHeldByTheHuman({ sender: options.sender });
	const assignment = assignmentOfPublication(options);

	const result: PublicationResult = publishPlan({
		plan: { ...options.plan, id: handoffId, correlationId, held },
		sender: options.sender,
		registrations: planHandoffRegistry().live(),
		host: options.host ?? hostname(),
		pairing: options.pairing,
		cwd: options.cwd,
		now: options.now,
	});

	if (result.outcome === "retained") {
		return retainHandoff(
			options,
			handoffId,
			correlationId,
			held,
			assignment,
		);
	}

	if (result.outcome === "addressed" && result.message && result.recipient) {
		return addressHandoff(
			options,
			{
				message: result.message,
				recipient: result.recipient,
				candidates: result.candidates,
				reason: result.reason,
			},
			handoffId,
			correlationId,
			assignment,
		);
	}

	return {
		outcome: result.outcome,
		handoffId,
		correlationId,
		candidates: result.candidates,
		reason: result.reason,
	};
}

/**
 * The options of the release of a hold.
 */
export interface BridgeReleaseHoldOptions {
	/** The identity of the handoff. */
	handoffId: string;
	/** The mailboxes that may hold the handoff. */
	mailboxes?: readonly Mailbox[];
}

/**
 * Release the hold of a handoff.
 *
 * The human releases the hold: the plan waits for a recipient once more.
 * The release touches the retained handoff and every mailbox that holds
 * it, so a plan that waits in the mailbox and a plan that waits for an
 * instance are both released.
 */
export function releasePlanHold(
	options: BridgeReleaseHoldOptions,
): { released: boolean; reason: string } {
	const retained = planHandoffRetained();
	// The report names what was found: a handoff that was held is
	// released, a handoff that was not held is not released, and a
	// handoff that no store knows is not known at all.
	const before = retained.read(options.handoffId);
	let known = before !== undefined;
	let wasHeld = before?.held === true;
	retained.releaseHold(options.handoffId);
	for (const mailbox of options.mailboxes ?? []) {
		const entry = mailbox.read(options.handoffId);
		if (!entry) continue;
		known = true;
		if (entry.message.held === true) wasHeld = true;
		mailbox.releaseHold(options.handoffId);
	}
	let reason = "the handoff is not known";
	if (wasHeld) {
		reason = "the hold of the handoff is released";
	} else if (known) {
		reason = "the handoff is not held";
	}
	return {
		released: wasHeld,
		reason,
	};
}

/**
 * The options of a receipt.
 */
export interface BridgeReceiveOptions {
	/** The registration of this instance. */
	registration: AgentRegistration;
	/** The clock of the receipt. */
	now?: () => number;
	/**
	 * The mailbox to read.
	 *
	 * The mailbox of the agent by default. A test passes its own mailbox
	 * and still exercises the real bridge.
	 */
	mailbox?: Mailbox;
}

/**
 * The plans that are addressed to this instance and were not delivered yet.
 *
 * The recipient validates the message against its own registration before
 * it queues anything: a plan of a session that ended, of another generation
 * or of another workspace never enters the queue.
 *
 * A plan that was claimed but not acknowledged is here again: a crash
 * between the claim and the acknowledgement must not lose the plan.
 */
export function receivePlans(
	options: BridgeReceiveOptions,
): PlanHandoffMessage[] {
	const mailbox =
		options.mailbox ?? planHandoffMailbox(options.registration.agentId);
	const received: PlanHandoffMessage[] = [];
	for (const entry of mailbox.claimable()) {
		const message = entry.message;
		if (message.recipient.agentId !== options.registration.agentId) continue;
		if (message.recipient.sessionId !== options.registration.sessionId) continue;
		if (message.recipient.generation !== options.registration.generation) continue;
		received.push(message);
	}
	return received;
}

/**
 * Acknowledge the delivery of a plan.
 */
export function acknowledgePlan(
	agentId: string,
	messageId: string,
	mailbox?: Mailbox,
): boolean {
	const acknowledged = (mailbox ?? planHandoffMailbox(agentId)).acknowledge(
		messageId,
	);
	return acknowledged?.state === "delivered";
}

/**
 * Claim a plan for this instance.
 */
export function claimPlan(
	agentId: string,
	messageId: string,
	mailbox?: Mailbox,
): boolean {
	const claimed = (mailbox ?? planHandoffMailbox(agentId)).claim(messageId);
	return claimed?.state === "claimed";
}

/**
 * Refuse a plan for this instance.
 *
 * The refusal says that the recipient will not hand the plan over: the
 * artifact of the plan was not the one that was published. The refused
 * plan leaves the claimable set, so the round does not refuse it again and
 * again, and an explicit publication of the same plan hands it over once
 * more.
 */
export function refusePlan(
	agentId: string,
	messageId: string,
	mailbox?: Mailbox,
): boolean {
	const refused = (mailbox ?? planHandoffMailbox(agentId)).refuse(messageId);
	return refused?.state === "refused";
}
