/**
 * The adapter between the decisions of a message and the bundle.
 *
 * The notification package detects the decisions of a message; the harness
 * owns the facts that decide what happens with them: the request of the
 * human, the delegations of the workspace and the rules of the workspace.
 * The adapter is the seam between the two: it turns the detected units into
 * the facts of the authorization, resolves every unit on its own and hands
 * the result to the bundle.
 *
 * The adapter reads no store and asks no model: the caller supplies the
 * facts, so the fixtures can decide the whole schedule without a session.
 */

import {
	resolveDecisionAuthorization,
	type DecisionAuthorization,
	type DecisionAuthorizationFacts,
} from "./decision-authorization.ts";
import {
	DecisionBundleScheduler,
	type BundleEntry,
	type BundleUnit,
	type DecisionBundlePlan,
} from "./decision-bundle.ts";
import {
	operationKindsOfClause,
	privilegedOperationKindsOf,
	type DecisionOperationKind,
	type Delegation,
} from "./delegated-approval-types.ts";

/** A decision of a message, as the notification package reports it. */
export interface MessageDecisionUnit {
	/** The stable id of the unit. */
	id: string;
	/** The concrete action of the decision. */
	action: string;
	/** The sentence that carries the decision. */
	text?: string;
	/** The alternatives the decision offers. */
	alternatives?: string[];
	/** The kind of the decision. */
	kind?: string;
	/** The grounding of the action. */
	grounding?: "grounded" | "ambiguous" | "unresolved";
	/** Did the unit carry a question mark? */
	explicit?: boolean;
}

/** What the caller knows about one decision. */
export interface DecisionUnitPolicy {
	/**
	 * Does the request of the human ask for this action?
	 *
	 * An explicit authorization of the human is a fact that is consumed,
	 * not a permission that is asked for again.
	 */
	explicitlyAuthorized?: boolean;
	/**
	 * Is the action inside the request and independent of the other work?
	 *
	 * A reversible local implementation of the request is such an action:
	 * it needs no permission and no judge.
	 */
	independent?: boolean;
	/** Does a rule of the workspace require the approval of the human? */
	humanApprovalRequired?: boolean;
	/** The name of the rule that requires the approval of the human. */
	humanApprovalRule?: string;
	/** Does the decision propose work that the request did not ask for? */
	proposesNewScope?: boolean;
	/** The fact that the decision needs and that nobody has. */
	missingFact?: string;
}

/** The facts of the session that the adapter reads. */
export interface SessionDecisionFacts {
	/** The session of the request. */
	sessionId: string;
	/** The generation of the request. */
	generation: number;
	/** The workspace of the session. */
	workspace: string;
	/** The clock. */
	now: number;
	/**
	 * The operations the request of the human already authorizes.
	 *
	 * A request that asks for a commit authorizes a commit and not a push.
	 */
	authorizedKinds?: readonly DecisionOperationKind[];
	/** The delegations of the workspace. */
	delegations?: Delegation[];
	/** The window of the answer of the owner, in milliseconds. */
	responseWindowMs?: number;
}

/**
 * The operations a request authorizes.
 *
 * The text of the request is the fact: a request that asks for a commit
 * authorizes a commit and not a push.
 *
 * The privileged operations are read as well: a request that names a
 * reboot authorizes a reboot, and the silence of the owner is not the
 * permission for the decisions that propose one.
 */
export function authorizedOperationsOfRequest(
	requestText: string | undefined,
): DecisionOperationKind[] {
	if (!requestText) return [];
	const kinds = new Set<DecisionOperationKind>();
	for (const clause of requestText.toLowerCase().split(/[.!?\n]+/)) {
		for (const kind of operationKindsOfClause(clause).kinds) kinds.add(kind);
		for (const kind of privilegedOperationKindsOf(clause)) kinds.add(kind);
	}
	return [...kinds].sort((a, b) => a.localeCompare(b));
}

/**
 * The facts of the authorization of one decision.
 *
 * The unit is read on its own: the action and the alternatives of the unit
 * decide the operations, never a sentence of another decision of the same
 * message.
 */
export function decisionFactsOf(
	unit: MessageDecisionUnit,
	session: SessionDecisionFacts,
	policy: DecisionUnitPolicy = {},
): DecisionAuthorizationFacts {
	return {
		unit: {
			action: unit.action,
			alternatives: unit.alternatives ?? [],
			grounding: unit.grounding,
		},
		workspace: session.workspace,
		authorizedKinds: session.authorizedKinds ?? [],
		explicitlyAuthorized: policy.explicitlyAuthorized,
		independent: policy.independent,
		delegations: session.delegations ?? [],
		now: session.now,
		humanApprovalRequired: policy.humanApprovalRequired,
		humanApprovalRule: policy.humanApprovalRule,
		proposesNewScope: policy.proposesNewScope,
		missingFact: policy.missingFact,
	};
}

/**
 * The authorization of every decision of a message.
 *
 * Every decision is resolved on its own: a decision that is blocked never
 * changes the authorization of another decision.
 */
export function resolveDecisionAuthorizations(
	units: readonly MessageDecisionUnit[],
	session: SessionDecisionFacts,
	policies: Record<string, DecisionUnitPolicy> = {},
): Record<string, DecisionAuthorization> {
	const resolved = units.map((unit) => {
		const authorization = resolveDecisionAuthorization(
			decisionFactsOf(unit, session, policies[unit.id] ?? {}),
		);
		return [unit.id, authorization] as const;
	});
	return Object.fromEntries(resolved);
}

/** The units of the bundle, as the bundle reads them. */
function bundleUnits(units: readonly MessageDecisionUnit[]): BundleUnit[] {
	return units.map((unit) => ({
		id: unit.id,
		action: unit.action,
		text: unit.text,
		kind: unit.kind,
		alternatives: unit.alternatives,
		grounding: unit.grounding,
	}));
}

/**
 * The plan of the decisions of a message.
 *
 * The plan is the schedule of the decisions: what may run now, what waits
 * for the window of the owner, what is blocked and what proposes a new
 * scope. The scheduler holds the state, so a decision is never dispatched
 * twice and a decision of an older generation is never dispatched at all.
 */
export function planSessionDecisions(
	scheduler: DecisionBundleScheduler,
	units: readonly MessageDecisionUnit[],
	session: SessionDecisionFacts,
	policies: Record<string, DecisionUnitPolicy> = {},
): DecisionBundlePlan {
	const authorizations = resolveDecisionAuthorizations(units, session, policies);
	return scheduler.plan({
		sessionId: session.sessionId,
		generation: session.generation,
		units: bundleUnits(units),
		authorizations,
		now: session.now,
		responseWindowMs: session.responseWindowMs,
	});
}

/**
 * The decisions that must never reach the judge.
 *
 * A decision that the request already authorizes is a decision that nobody
 * has to answer: the work continues through the ordinary path. A decision
 * that is blocked or that proposes a new scope is not a decision of the
 * judge either: it waits for the human or for the owner. Only the bounded
 * decisions that wait for the window of the owner reach the judge.
 */
export function decisionsForTheJudge(
	plan: DecisionBundlePlan,
): BundleEntry[] {
	return plan.entries.filter((entry) => entry.answer === "judge");
}
