/**
 * The authorization of a decision.
 *
 * A decision that reaches the judge has to be authorized first. The
 * authorization is a fact that the session already holds: the request of
 * the human asked for this work, the policy of the workspace demands the
 * approval of the human, or the human delegated the outcome of the
 * timeout in advance. Asking the judge is the last step of the decision,
 * not the first one.
 *
 * The decision of this module is a pure function of the facts of the
 * decision. It names one of five outcomes:
 *
 *   - already-authorized: the work continues through the ordinary path,
 *   - routine: the owner is notified and the judge decides after the
 *     window,
 *   - delegated: a delegation of the workspace covers the operation,
 *   - blocked: a fact is missing or the human has to approve,
 *   - new-scope: the unit proposes work that the request did not ask for.
 *
 * The facts are read per decision, so a blocked decision never hides an
 * eligible one and an operation that nobody authorized is never covered by
 * the authorization of another operation.
 */

import {
	delegationCoversAll,
	isDelegatedOperationKind,
	operationKindsOfClause,
	privilegedOperationKindsOf,
	type DecisionOperationKind,
	type DelegatedOperationKind,
	type Delegation,
	type PrivilegedOperationKind,
} from "./delegated-approval-types.ts";

/** The facts of a decision that the authorization reads. */
export interface DecisionFactsLike {
	/** The concrete action of the decision. */
	action: string;
	/** The explicit alternatives of the decision. */
	alternatives?: string[];
	/** The kind of the decision. */
	kind?: string;
	/**
	 * The grounding of the action.
	 *
	 * "unresolved" means that the action names its target with a
	 * reference that nothing of the section resolves.
	 */
	grounding?: string;
}

/** Where an authorization comes from. */
export type DecisionAuthority =
	/** The request of the human asked for this action. */
	| "user"
	/** The action is inside the request and needs no permission. */
	| "independent"
	/** A delegation of the workspace covers the operation. */
	| "delegation"
	/** The human has to answer. */
	| "owner"
	/** The human has to approve, by a rule. */
	| "human";

/** The authorization of a decision. */
export type DecisionAuthorization =
	| {
			/** The work continues without asking anybody. */
			outcome: "already-authorized";
			/** Where the authorization comes from. */
			authority: Extract<DecisionAuthority, "user" | "independent" | "policy">;
			/** The reason of the outcome, in one line. */
			reason: string;
	  }
	| {
			/** The owner is notified and the judge decides after the window. */
			outcome: "routine";
			/** The owner is the authority of the decision. */
			authority: Extract<DecisionAuthority, "owner">;
			/** The reason of the outcome, in one line. */
			reason: string;
	  }
	| {
			/** A delegation of the workspace covers the operation. */
			outcome: "delegated";
			/** The delegation is the authority of the decision. */
			authority: Extract<DecisionAuthority, "delegation">;
			/** The delegation that covers the operation. */
			delegationId: string;
			/** The operations the delegation covers. */
			kinds: DelegatedOperationKind[];
			/** The reason of the outcome, in one line. */
			reason: string;
	  }
	| {
			/** The decision waits for a fact or for the approval of the human. */
			outcome: "blocked";
			/** Who has to act. */
			authority: Extract<DecisionAuthority, "human">;
			/** The missing fact or the permission that is missing. */
			blocker: string;
			/** The reason of the outcome, in one line. */
			reason: string;
	  }
	| {
			/** The decision proposes work that the request did not ask for. */
			outcome: "new-scope";
			/** Nobody is the authority of the decision yet. */
			authority: Extract<DecisionAuthority, "owner">;
			/** The reason of the outcome, in one line. */
			reason: string;
	  };

/** The facts that decide the authorization of a decision. */
export interface DecisionAuthorizationFacts {
	/** The decision itself. */
	unit: DecisionFactsLike;
	/** The workspace of the decision. */
	workspace: string;
	/**
	 * The operations the current request already authorizes.
	 *
	 * The list is the operations the human named in the request: a request
	 * that asks for a commit authorizes a commit and not a push.
	 */
	authorizedKinds?: readonly DecisionOperationKind[];
	/**
	 * Does the request ask for this action?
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
	/** The delegations of the workspace. */
	delegations?: Delegation[];
	/** The clock. */
	now: number;
	/**
	 * Does a rule of the workspace require the approval of the human?
	 *
	 * The rule stays binding: it is not overridden by the authorization of
	 * the request and not by a delegation of the workspace.
	 */
	humanApprovalRequired?: boolean;
	/** The name of the rule that requires the approval of the human. */
	humanApprovalRule?: string;
	/**
	 * Does the decision propose work that the request did not ask for?
	 *
	 * The proposal keeps its own path: it is not a decision that the judge
	 * may take on its own.
	 */
	proposesNewScope?: boolean;
	/** The fact that the decision needs and that nobody has. */
	missingFact?: string;
}

/**
 * The operations a decision proposes.
 *
 * The action and the alternatives are read together: a choice between a
 * commit and a push proposes both, and a delegation that covers only the
 * commit must not cover the push.
 *
 * The privileged operations are read as well: they are the release and the
 * deployment actions, and a delegation never covers them.
 */
export function operationKindsOfDecision(
	unit: DecisionFactsLike,
): DecisionOperationKind[] {
	const kinds = new Set<DecisionOperationKind>();
	for (const text of [unit.action, ...(unit.alternatives ?? [])]) {
		if (!text) continue;
		// The words of the vocabulary are lower case, so the clause is read
		// in lower case: "Commit" names the same operation as "commit".
		for (const kind of operationKindsOfClause(text.toLowerCase()).kinds) {
			kinds.add(kind);
		}
		for (const kind of privilegedOperationKindsOf(text)) {
			kinds.add(kind);
		}
	}
	return [...kinds].sort((a, b) => a.localeCompare(b));
}

/**
 * The authorization of a decision.
 *
 * The order of the checks is the order of the strength of the facts: a
 * missing fact and a rule that demands the human come first, because they
 * are not permissions that anybody may give on the fly. The authorization
 * of the request comes before the delegation, because the request is the
 * stronger fact. Everything that is left is a bounded decision inside the
 * scope of the request: the owner is notified and the judge decides after
 * the window.
 */
/**
 * The privileged operations of a decision that the request does not cover.
 *
 * The silence of the owner is not the permission to publish, to deploy or
 * to reboot: a decision that proposes such an operation waits for the
 * owner unless the request named the operation itself.
 */
function privilegedOutsideOfRequest(
	action: string | undefined,
	authorized: readonly DecisionOperationKind[],
): PrivilegedOperationKind[] {
	return privilegedOperationKindsOf(action).filter(
		(kind) => !authorized.includes(kind),
	);
}

export function resolveDecisionAuthorization(
	facts: DecisionAuthorizationFacts,
): DecisionAuthorization {
	const kinds = operationKindsOfDecision(facts.unit);
	const authorized = facts.authorizedKinds ?? [];

	// A decision that waits for a fact waits for the fact, whoever else
	// is authorized: an authorized action on an unknown target is not an
	// authorized action.
	const missingFact =
		facts.missingFact ??
		(facts.unit.grounding === "unresolved"
			? "the target of the action is not resolved"
			: undefined);
	if (missingFact) {
		return {
			outcome: "blocked",
			authority: "human",
			blocker: missingFact,
			reason: "the decision needs a fact that nobody has",
		};
	}

	// A rule of the workspace that demands the approval of the human
	// stays binding. It is not overridden by the request and not by a
	// delegation.
	if (facts.humanApprovalRequired) {
		return {
			outcome: "blocked",
			authority: "human",
			blocker:
				facts.humanApprovalRule ??
				"the approval of the human is required for this action",
			reason: "a rule of the workspace requires the approval of the human",
		};
	}

	// A proposal of new scope keeps its own path.
	if (facts.proposesNewScope) {
		return {
			outcome: "new-scope",
			authority: "owner",
			reason: "the decision proposes work that the request did not ask for",
		};
	}

	// The operations the request does not authorize are not authorized by
	// the request: a request that asks for a commit authorizes a commit
	// and not a push.
	const uncovered = kinds.filter((kind) => !authorized.includes(kind));
	if (uncovered.length === 0 && (facts.explicitlyAuthorized || facts.independent)) {
		return {
			outcome: "already-authorized",
			authority: facts.independent ? "independent" : "user",
			reason: facts.independent
				? "the action is inside the request and needs no permission"
				: "the request already authorizes this action",
		};
	}

	// A delegation of the workspace covers the operation when it covers
	// every operation of the decision, in this workspace and unexpired.
	for (const delegation of facts.delegations ?? []) {
		if (delegation.defaultOutcome !== "continue") continue;
		if (kinds.length === 0) continue;
		if (!delegationCoversAll(delegation, kinds, facts.workspace, facts.now)) {
			continue;
		}
		return {
			outcome: "delegated",
			authority: "delegation",
			delegationId: delegation.id,
			// The delegation names the operations of its own vocabulary, so
			// the kinds of the decision that it covers are the ones of that
			// vocabulary.
			kinds: kinds.filter((kind) => isDelegatedOperationKind(kind)),
			reason: "a delegation of the workspace covers this operation",
		};
	}

	// A release or a deployment action that neither the request nor a
	// delegation covers is not a bounded decision inside the scope of the
	// request: the silence of the owner is not the permission to publish,
	// to deploy or to reboot. The decision waits for the owner.
	const outside = privilegedOutsideOfRequest(facts.unit.action, authorized);
	if (outside.length > 0) {
		return {
			outcome: "blocked",
			authority: "human",
			blocker: `the ${outside[0]} of the decision needs the approval of the owner`,
			reason: "the operation of the decision is outside the request",
		};
	}

	// Everything that is left is a bounded decision inside the scope of the
	// request: the owner is notified and the judge decides after the
	// window.
	return {
		outcome: "routine",
		authority: "owner",
		reason: "the decision is bounded and inside the scope of the request",
	};
}
