/**
 * The review starts on its own when the writer is satisfied.
 *
 * The owner decided on 2026-12-28: a reviewer of another vendor reads
 * the change only after the writer is satisfied with its own work. The
 * writer runs its tests as many times as it wants, and the reviewer is
 * not called in between. Today the writer has to remember to ask, and
 * a writer that forgets never gets a review.
 *
 * "The writer is satisfied" is a check in code, and it is a check of
 * facts, not an opinion:
 *
 * 1. The work items of the task are done. Only the review and the
 *    commit are open.
 * 2. The last run of the final tier in the validation ledger is
 *    `passed`. A task without a validation plan needs a passed run of
 *    the test suite instead.
 * 3. The code did not change after that run: the digest of the code of
 *    the record is compared with the digest of the code now. It is the
 *    same digest as the one of the review.
 * 4. The own reviewer of the writer has no open finding, and no test or
 *    subagent still runs.
 *
 * The decision is a pure function of the facts, so it can be read
 * without a session, and the same function answers the question for
 * the runtime: a review that is asked before the writer is satisfied is
 * refused with the reason, and the reason names the fact that is
 * missing.
 */

/**
 * One work item of the task.
 */
export interface OpenWorkItem {
	/** The subject of the item, in the imperative. */
	subject: string;
	/**
	 * The kind of the item.
	 *
	 * The kind is read from the metadata of the item first and from the
	 * prefix of its title second. An item without a kind is a work item
	 * that is not the review and not the commit.
	 */
	kind?: string;
}

/**
 * The state of the validation of the task.
 *
 * The shape is the part of the state of the ledger that the decision
 * reads: the plan, the final tier and its state.
 */
export interface SatisfactionValidation {
	/** Whether the plan of the task requires a final tier. */
	finalTierRequired: boolean;
	/** Whether the final tier is still pending. */
	finalTierPending: boolean;
	/** The state of the final tier. */
	full: { status: string };
}

/**
 * The last run of the final tier.
 */
export interface FinalRun {
	/** The state of the run. */
	status: string;
	/** The digest of the code the run measured. */
	codeDigest?: string;
}

/**
 * The facts of the decision.
 */
export interface SatisfactionFacts {
	/** The work items of the task that are still open. */
	openWorkItems: readonly OpenWorkItem[];
	/** The state of the validation of the task. */
	validation: SatisfactionValidation;
	/** The last run of the final tier, when there was one. */
	finalRun?: FinalRun;
	/** The digest of the code now. */
	codeDigest: string;
	/** The findings of the own reviewer that are still open. */
	openFindings: readonly string[];
	/** Whether a test or a subagent still runs. */
	running: boolean;
	/**
	 * The kinds of a work item that may stay open.
	 *
	 * The review of the task and the commit of the task are the two
	 * steps that are open when the work is done.
	 */
	allowedOpenKinds?: readonly string[];
}

/**
 * The decision.
 */
export interface SatisfactionDecision {
	/** Whether the writer is satisfied. */
	satisfied: boolean;
	/** The reason, in one line. */
	reason: string;
	/**
	 * The digest of the code the last run of the final tier measured.
	 *
	 * The digest is the fact that binds a run of the suites to a code:
	 * a run without a digest says nothing about the code it measured.
	 */
	validatedDigest?: string;
	/**
	 * Whether the last run of the final tier passed.
	 *
	 * The fact is separate from the satisfaction: a task can be
	 * unsatisfied for another reason and its validation still passed.
	 */
	validationPassed?: boolean;
	/**
	 * The digest of the code at the moment of the decision.
	 *
	 * The decision is a fact of a moment: a code that changed after it
	 * is a code the decision was not made of, and the reader of the
	 * decision refuses the review of it.
	 */
	codeDigest?: string;
}

/**
 * The kinds that may stay open by default.
 */
export const DEFAULT_ALLOWED_OPEN_KINDS = ["review", "commit"] as const;

/**
 * The kind of a work item.
 *
 * The metadata of the item names the kind, and the prefix of its title
 * names it when the metadata does not.
 */
export function kindOfWorkItem(item: OpenWorkItem): string {
	const kind = item.kind?.trim();
	if (kind) return kind;
	const match = /^\[([a-z-]+)\]/i.exec(item.subject);
	return match ? match[1].toLowerCase() : "";
}

/**
 * Is the writer satisfied with its own work?
 *
 * The order of the checks is the order of the plan: the work first, the
 * validation second, the code third and the findings of the own
 * reviewer last. The reason names the first fact that is missing.
 */
export function evaluateSatisfaction(
	facts: SatisfactionFacts,
): SatisfactionDecision {
	const validation = validationFactsOf(facts);
	const allowed = facts.allowedOpenKinds ?? DEFAULT_ALLOWED_OPEN_KINDS;
	const open = facts.openWorkItems.filter(
		(item) => !allowed.includes(kindOfWorkItem(item)),
	);
	if (open.length > 0) {
		return {
			satisfied: false,
			reason: `the work item "${open[0].subject}" is still open`,
			...validation,
		};
	}
	if (!facts.validation.finalTierRequired) {
		// A plan that asks for no final tier has no run that proves the
		// code: the task is not satisfied, and the reason says why.
		return {
			satisfied: false,
			reason: "the plan of the task asks for no final tier of the validation",
			...validation,
		};
	}
	if (facts.validation.finalTierPending) {
		return {
			satisfied: false,
			reason: "the final tier of the validation is still pending",
			...validation,
		};
	}
	if (!facts.finalRun || facts.finalRun.status !== "passed") {
		return {
			satisfied: false,
			reason: "the last run of the final tier of the validation did not pass",
			...validation,
		};
	}
	if (!facts.finalRun.codeDigest) {
		return {
			satisfied: false,
			reason: "the last run of the final tier does not name the code it measured",
			...validation,
		};
	}
	if (facts.finalRun.codeDigest !== facts.codeDigest) {
		return {
			satisfied: false,
			reason: "the code changed after the last run of the final tier",
			...validation,
		};
	}
	if (facts.openFindings.length > 0) {
		return {
			satisfied: false,
			reason: `the finding "${facts.openFindings[0]}" of the own reviewer is still open`,
			...validation,
		};
	}
	if (facts.running) {
		return {
			satisfied: false,
			reason: "a test or a subagent still runs",
			...validation,
		};
	}
	return {
		satisfied: true,
		reason: "the work of the task is done and the code is validated",
		...validation,
	};
}

/**
 * The facts of the validation of the task.
 *
 * The facts are the run of the final tier and the digest of the code it
 * measured. They are facts of the run, and they do not depend on the
 * other checks: a task that is unsatisfied for another reason still
 * knows whether its suites passed and on which code.
 */
function validationFactsOf(facts: SatisfactionFacts): {
	validatedDigest?: string;
	validationPassed?: boolean;
	codeDigest?: string;
} {
	const run = facts.finalRun;
	return {
		...(run?.codeDigest ? { validatedDigest: run.codeDigest } : {}),
		validationPassed: run?.status === "passed",
		// The digest of the code now is a fact of every decision, also
		// of a decision that refuses: the reader of the decision knows
		// which code the decision was made of.
		codeDigest: facts.codeDigest,
	};
}
