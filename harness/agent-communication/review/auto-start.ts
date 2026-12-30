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
	/**
	 * The id of the item, when the list has one.
	 *
	 * The id is what tells the item of the test phase of the task
	 * apart from another item of the same kind.
	 */
	id?: number;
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
 * reads: the plan, the final tier and its state. The three states of
 * the validation are three different shapes, because a task without a
 * plan is not a task whose plan asks for no final tier, and a task
 * whose validation is not known is not a task whose validation failed.
 */
export type SatisfactionValidation =
	| {
			/** The task carries a plan of a validation. */
			kind: "planned";
			/**
			 * The id of the item that carries the plan of the task.
			 *
			 * The item of the test phase may stay open while the
			 * suites run: the validation facts carry the truth about
			 * it, so it does not block the decision.
			 */
			itemId?: number;
			/** Whether the plan of the task requires a final tier. */
			finalTierRequired: boolean;
			/** Whether the final tier is still pending. */
			finalTierPending: boolean;
			/** The state of the final tier. */
			full: { status: string };
	  }
	| {
			/**
			 * The task carries no plan of a validation.
			 *
			 * A run of the test suite proves the code of such a task.
			 */
			kind: "planless";
			/** The state of the run of the test suite, when there was one. */
			full: { status: string };
	  }
	| {
			/**
			 * The validation of the task is not known.
			 *
			 * More than one plan, or more than one run, could belong
			 * to the task, so the task waits.
			 */
			kind: "unknown";
			/** Why the validation of the task is not known. */
			reason: string;
	  };

/**
 * The last run of the final tier.
 */
export interface FinalRun {
	/** The state of the run. */
	status: string;
	/** The tier of the run. */
	tier?: string;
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
	/**
	 * The digest of the code now.
	 *
	 * The digest is unknown when the code cannot be read, and an unknown
	 * digest is never the digest of the code that was validated.
	 */
	codeDigest: string | undefined;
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
		(item) =>
			!allowed.includes(kindOfWorkItem(item)) &&
			!isValidationItemOfTask(item, facts.validation),
	);
	if (open.length > 0) {
		return {
			satisfied: false,
			reason: `the work item "${open[0].subject}" is still open`,
			...validation,
		};
	}
	if (facts.validation.kind === "unknown") {
		// The validation of the task is not known: more than one plan or
		// more than one run could belong to it, so the task waits.
		return {
			satisfied: false,
			reason: facts.validation.reason,
			...validation,
		};
	}
	if (facts.validation.kind === "planned") {
		const refusal = plannedRefusal(facts, facts.validation, validation);
		if (refusal) return refusal;
	} else {
		const refusal = planlessRefusal(facts, validation);
		if (refusal) return refusal;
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
 * The refusal of a task that carries a plan of a validation.
 *
 * The plan asks for a final tier, the final tier has to be run, and
 * the run has to have measured the code that is now.
 */
function plannedRefusal(
	facts: SatisfactionFacts,
	planned: Extract<SatisfactionValidation, { kind: "planned" }>,
	validation: {
		validatedDigest?: string;
		validationPassed?: boolean;
		codeDigest?: string;
	},
): SatisfactionDecision | undefined {
	if (!planned.finalTierRequired) {
		// A plan that asks for no final tier has no run that proves the
		// code: the task is not satisfied, and the reason says why.
		return {
			satisfied: false,
			reason: "the plan of the task asks for no final tier of the validation",
			...validation,
		};
	}
	if (planned.finalTierPending) {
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
			reason:
				"the last run of the final tier does not name the code it measured",
			...validation,
		};
	}
	if (!facts.codeDigest) {
		return {
			satisfied: false,
			reason: "the digest of the code is unknown: the validation of the task is not known",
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
	return undefined;
}

/**
 * The refusal of a task that carries no plan of a validation.
 *
 * A task without a plan is proved by a run of the test suite, and the
 * run has to be the run of the suite that measured the code that is
 * now.
 */
function planlessRefusal(
	facts: SatisfactionFacts,
	validation: {
		validatedDigest?: string;
		validationPassed?: boolean;
		codeDigest?: string;
	},
): SatisfactionDecision | undefined {
	if (!facts.finalRun) {
		return {
			satisfied: false,
			reason:
				"the task carries no plan of a validation and no run of the test suite passed",
			...validation,
		};
	}
	if (facts.finalRun.tier !== "full") {
		return {
			satisfied: false,
			reason: "the run that proves the code is not a run of the test suite",
			...validation,
		};
	}
	if (facts.finalRun.status !== "passed") {
		return {
			satisfied: false,
			reason: "the run of the test suite did not pass",
			...validation,
		};
	}
	if (!facts.finalRun.codeDigest) {
		return {
			satisfied: false,
			reason: "the run of the test suite does not name the code it measured",
			...validation,
		};
	}
	if (!facts.codeDigest) {
		return {
			satisfied: false,
			reason: "the digest of the code is unknown: the validation of the task is not known",
			...validation,
		};
	}
	if (facts.finalRun.codeDigest !== facts.codeDigest) {
		return {
			satisfied: false,
			reason: "the code changed after the run of the test suite",
			...validation,
		};
	}
	return undefined;
}

/**
 * Is the work item the validation item of the task?
 *
 * The item of the test phase may stay open while the suites run. The
 * validation facts carry the truth about it, so the item of the test
 * phase of the task does not block the decision. Every other item
 * blocks it as before.
 */
function isValidationItemOfTask(
	item: OpenWorkItem,
	validation: SatisfactionValidation,
): boolean {
	if (validation.kind !== "planned") return false;
	if (validation.itemId === undefined || item.id === undefined) return false;
	return item.id === validation.itemId;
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
