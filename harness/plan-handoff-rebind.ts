/**
 * The rebind of a retained handoff to a later instance.
 *
 * A handoff that was published while no Pi instance ran in its workspace
 * waits. When an instance registers in that workspace, the handoff is
 * claimed by that instance and published into its mailbox, so the work
 * reaches a session instead of waiting for a sender that never comes back.
 *
 * The rebind is explicit and bounded:
 *
 * - only a handoff whose canonical workspace matches the workspace of a
 *   live registration is rebound: a handoff never crosses into another
 *   project,
 * - the claim of the handoff names the instance that takes it, so the
 *   agent id of the recipient is never substituted silently,
 * - a handoff that several live instances match is not rebound: the
 *   routing asks the user instead of guessing,
 * - the handoff keeps its identity, its sender, its intent, its revision
 *   and its hold: a rebind delivers the same work, not another one.
 */

import {
	canonicalizePath,
	createPlanHandoffMessage,
	type AgentRegistration,
	type Mailbox,
	type PendingHandoff,
	type PendingHandoffStore,
	type PlanHandoffAction,
	type PlanHandoffMessage,
} from "../packages/plan-handoff/dist/index.js";
import { resolveMigrations } from "./plan-handoff-migration.ts";

/**
 * What the rebind decided.
 */
export interface RebindResult {
	/** The handoffs that were published into a mailbox. */
	rebound: PendingHandoff[];
	/** The handoffs that waited, with the reason. */
	waiting: { handoff: PendingHandoff; reason: string }[];
}

/**
 * The options of a rebind.
 */
export interface RebindOptions {
	/** The store of the retained handoffs. */
	retained: PendingHandoffStore;
	/** The live registrations of the instances. */
	registrations: readonly AgentRegistration[];
	/** The mailbox of an instance. */
	mailbox: (agentId: string) => Mailbox;
	/** The workspace whose handoffs are rebound. */
	workspace: string;
	/** The clock. */
	now?: () => number;
}

/**
 * Rebind the handoffs of a workspace to the instance that runs there.
 *
 * The rebind never throws: a handoff that cannot be published waits, and
 * the reason says why.
 */
export function rebindRetainedHandoffs(options: RebindOptions): RebindResult {
	const now = options.now ? options.now() : Date.now();
	const root = canonicalizePath(options.workspace);
	const rebound: PendingHandoff[] = [];
	const waiting: { handoff: PendingHandoff; reason: string }[] = [];

	// A move that a crash left unfinished is finished first. A record that
	// carries the marker of a move is never dispatched: the copy that waits
	// in a mailbox and the record are one work, and only one of them may
	// hand it over.
	//
	// A store that cannot be written leaves the move unfinished: the work
	// waits, and nothing that is not proven is handed over.
	try {
		resolveMigrations({
			retained: options.retained,
			registrations: options.registrations,
			mailbox: options.mailbox,
		});
	} catch {
		// The store of the retained handoffs cannot be written: the records
		// that carry the marker of a move keep it, and they wait below.
	}

	const candidates = options.registrations.filter((registration) => {
		if (!registration.workspace) return false;
		return canonicalizePath(registration.workspace) === root;
	});

	for (const handoff of options.retained.awaiting(now)) {
		if (canonicalizePath(handoff.workspace) !== root) {
			// The handoff belongs to another project: it is never delivered
			// into this one.
			continue;
		}
		const outcome = rebindOneHandoff(handoff, options, candidates, now);
		if (outcome.rebound) rebound.push(outcome.rebound);
		else waiting.push({ handoff, reason: outcome.reason ?? "the handoff waits" });
	}

	return { rebound, waiting };
}

/**
 * What the rebind decided about one handoff.
 */
interface RebindOutcome {
	/** The handoff that was handed over, when it was handed over. */
	rebound?: PendingHandoff;
	/** The reason the handoff waits, when it waits. */
	reason?: string;
}

/**
 * Hand one handoff over to the instance that runs in its workspace.
 *
 * A handoff that cannot be handed over waits, and the reason says why: the
 * rebind never guesses and never hands the same work over twice.
 */
function rebindOneHandoff(
	handoff: PendingHandoff,
	options: RebindOptions,
	candidates: readonly AgentRegistration[],
	now: number,
): RebindOutcome {
	if (handoff.migration) {
		// The move of the work is not finished: the work is not handed
		// over a second time.
		return {
			reason:
				"the move of the handoff into the store of the retained handoffs is not finished",
		};
	}
	if (candidates.length === 0) {
		return { reason: "no instance runs in the workspace of the handoff" };
	}
	if (candidates.length > 1) {
		// Several instances match: the routing asks the user, and the
		// rebind never guesses which one takes the work.
		return {
			reason: `${candidates.length} instances run in the workspace of the handoff, so the user chooses`,
		};
	}
	const registration = candidates[0] as AgentRegistration;
	if (handoff.held) {
		// The human holds this handoff: the hold survives the rebind.
		return { reason: "the handoff is held by the human" };
	}
	const claimed = options.retained.claim(handoff.id, registration, now);
	if (!claimed) {
		return {
			reason: "the handoff was claimed by somebody else or it expired",
		};
	}
	try {
		options.mailbox(registration.agentId).publish(
			messageOfClaimed(claimed, registration, now),
		);
		return { rebound: claimed };
	} catch {
		// The publication failed: the handoff goes back into the state
		// it was in, so a later round hands it over again. A failure of
		// one round does not lose the work.
		options.retained.retain({ ...handoff });
		return { reason: "the handoff could not be published into the mailbox" };
	}
}

/**
 * The message of a claimed handoff.
 *
 * The identity of the work, its exchange, its scope and its hold travel
 * with the message: a rebind never widens the scope of the work and never
 * hands over a plan that the human holds.
 */
function messageOfClaimed(
	claimed: PendingHandoff,
	registration: AgentRegistration,
	now: number,
): PlanHandoffMessage {
	return createPlanHandoffMessage({
		id: claimed.id,
		correlationId: claimed.correlationId,
		sender: {
			agentId: claimed.sender?.agentId ?? "codex",
			sessionId: claimed.sender?.sessionId ?? "unknown",
			workspace: claimed.workspace,
			...(claimed.sender?.label ? { label: claimed.sender.label } : {}),
		},
		recipient: {
			agentId: registration.agentId,
			sessionId: registration.sessionId,
			generation: registration.generation,
			workspace: registration.workspace,
		},
		plan: {
			revision: claimed.revision ?? "rebound-1",
			hash: claimed.hash ?? "",
			summary: claimed.summary,
			...(claimed.reference ? { reference: claimed.reference } : {}),
			...(claimed.payload ? { payload: claimed.payload } : {}),
		},
		action: (claimed.action ?? "inform") as PlanHandoffAction,
		...(claimed.scope ? { scope: claimed.scope } : {}),
		...(claimed.held !== undefined ? { held: claimed.held } : {}),
		now: () => now,
	});
}
