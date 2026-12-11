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
} from "../packages/plan-handoff/dist/index.js";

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
		if (candidates.length === 0) {
			waiting.push({
				handoff,
				reason: "no instance runs in the workspace of the handoff",
			});
			continue;
		}
		if (candidates.length > 1) {
			// Several instances match: the routing asks the user, and the
			// rebind never guesses which one takes the work.
			waiting.push({
				handoff,
				reason: `${candidates.length} instances run in the workspace of the handoff, so the user chooses`,
			});
			continue;
		}
		const registration = candidates[0] as AgentRegistration;
		if (handoff.held) {
			// The human holds this handoff: the hold survives the rebind.
			waiting.push({
				handoff,
				reason: "the handoff is held by the human",
			});
			continue;
		}
		const claimed = options.retained.claim(handoff.id, registration, now);
		if (!claimed) {
			waiting.push({
				handoff,
				reason: "the handoff was claimed by somebody else or it expired",
			});
			continue;
		}
		try {
			const message = createPlanHandoffMessage({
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
				// The scope and the hold of the record travel with the
				// message: a rebind never widens the scope of the work and
				// never hands over a plan that the human holds.
				...(claimed.scope ? { scope: claimed.scope } : {}),
				...(claimed.held !== undefined ? { held: claimed.held } : {}),
				now: () => now,
			});
			options.mailbox(registration.agentId).publish(message);
			rebound.push(claimed);
		} catch {
			// The publication failed: the handoff goes back into the state
			// it was in, so a later round hands it over again. A failure of
			// one round does not lose the work.
			options.retained.retain({ ...handoff });
			waiting.push({
				handoff,
				reason: "the handoff could not be published into the mailbox",
			});
		}
	}

	return { rebound, waiting };
}
