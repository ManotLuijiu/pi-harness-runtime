/**
 * The validation of the task: the item that carries its plan, or the
 * run of the test suite that proves the code.
 *
 * The plan of a task lives in the metadata of the item of the test
 * phase, and the ledger holds the runs of that plan. The item that
 * carries the plan of the work that runs is therefore the item whose
 * run proves the code of the task.
 *
 * The item of the test phase stays open while the suites run, and the
 * writer closes it when the plan is done. A selection that reads only
 * the open items therefore loses the plan of a task the moment it is
 * closed, and the run that proved the code with it. The selection
 * reads the open items first, and then the items whose last run of the
 * final tier measured exactly the code that is now: the run binds the
 * item to the code, and the code is the fact that is shared by the
 * task and the run.
 *
 * A task without a plan has no item of the test phase. Its proof is a
 * run of the test suite, and the run is bound to the task by the digest
 * of the code it measured. The run must be unique: two runs of two
 * tasks that measured the same code do not say which of them proves
 * the code of this task, so the task waits.
 *
 * The selection fails closed. A session with two open plans has no
 * known validation: the run of one task may not satisfy another one, so
 * the task waits instead of borrowing a run that belongs to a task
 * that is not its own.
 */

/**
 * The item of the list of the session that the selection reads.
 */
export interface ValidationPlanItem {
	/** The id of the item. */
	id: number;
	/** The state of the item. */
	status?: string;
	/** The metadata of the item. The plan of the task lives in it. */
	metadata?: Record<string, unknown>;
}

/**
 * One run of the ledger, as the selection reads it.
 *
 * The list of the runs is in the order the runs were recorded, so the
 * last run of a list is the last run that happened.
 */
export interface ValidationRunFact {
	/** The item of the session the run belongs to. */
	itemId?: number;
	/** The tier of the run. */
	tier: string;
	/** The state of the run. */
	status: string;
	/** The digest of the code the run measured. */
	codeDigest?: string;
	/** The workspace the run measured. */
	workspace?: string;
	/** The session that ran the tier. */
	sessionId?: string;
	/** The workflow the run belongs to. */
	workflowId?: string;
}

/**
 * The identity of the task that the runs are compared with.
 *
 * The ledger of the runs is shared by every session of the machine, and
 * the ids of the items are session-local: the run 42 of one session and
 * the run 42 of another session are two different runs. The identity
 * says which run belongs to the work of the task.
 */
export interface ValidationTaskIdentity {
	/** The workspace the task works in. */
	workspace?: string;
	/** The session that runs the task. */
	sessionId?: string;
	/** The workflow the task belongs to. */
	workflowId?: string;
}

/**
 * The outcome of the selection.
 */
export type ValidationSelection =
	/** The item that carries the plan of the task. */
	| { kind: "planned"; item: ValidationPlanItem }
	/** The task carries no plan: a run of the test suite proves the code. */
	| { kind: "planless"; run?: ValidationRunFact }
	/** The validation of the task is not known: it waits. */
	| { kind: "ambiguous"; reason: string };

/**
 * The states of an item that still waits for work.
 */
const OPEN_STATES = ["pending", "in_progress"];

/**
 * The tier of the run that proves the code.
 */
const FINAL_TIER = "full";

/**
 * Does the item carry a plan of a validation?
 */
export function carriesValidationPlan(
	item: ValidationPlanItem,
): boolean {
	return item.metadata?.validationPlan !== undefined;
}

/**
 * Is the item still open?
 */
export function isOpenItem(item: ValidationPlanItem): boolean {
	return item.status === undefined || OPEN_STATES.includes(item.status);
}

/**
 * The last run of the final tier of an item.
 */
export function finalRunOf(
	item: ValidationPlanItem,
	runs: readonly ValidationRunFact[],
): ValidationRunFact | undefined {
	const ofItem = runs.filter(
		(run) => run.itemId === item.id && run.tier === FINAL_TIER,
	);
	return ofItem.length > 0 ? ofItem[ofItem.length - 1] : undefined;
}

/**
 * Is the identity of a task known?
 *
 * The workspace says where the work is, and the workflow says which work
 * it is. The session says who ran the tier. A task whose identity is
 * not known cannot attribute the runs of the shared ledger to it, so the
 * runs of another task may not prove its code.
 *
 * @param {ValidationTaskIdentity | undefined} identity
 * @returns {boolean}
 */
export function identityIsKnown(
	identity: ValidationTaskIdentity | undefined,
): boolean {
	return (
		typeof identity?.workspace === "string" &&
		identity.workspace !== "" &&
		typeof identity?.workflowId === "string" &&
		identity.workflowId !== ""
	);
}

/**
 * Does a run belong to the work of an identity?
 *
 * The comparison is strict: a field that the identity names and the run
 * does not is a mismatch, not a match. A run of no session is a run of
 * no session.
 *
 * @param {ValidationRunFact} run
 * @param {ValidationTaskIdentity} identity
 * @returns {boolean}
 */
export function runBelongsTo(
	run: ValidationRunFact,
	identity: ValidationTaskIdentity,
): boolean {
	if (identity.workspace !== undefined && run.workspace !== identity.workspace) {
		return false;
	}
	if (identity.sessionId !== undefined && run.sessionId !== identity.sessionId) {
		return false;
	}
	if (identity.workflowId !== undefined && run.workflowId !== identity.workflowId) {
		return false;
	}
	return true;
}

/**
 * The selection of the validation of the task.
 *
 * The order of the rules is the order of the trust: the plan that is
 * open is the plan of the work that runs, the plan whose run measured
 * the code that is now is the plan of a task that is done, and a task
 * without any plan is proved by a run of the test suite.
 *
 * The runs are evidence of the work of the task only when they belong to
 * its identity. A caller that names no identity asks for the runs of
 * every session, and a caller that names an identity that is not known
 * gets no evidence at all: the task waits.
 */
export function validationSelectionOf(
	items: readonly ValidationPlanItem[],
	runs: readonly ValidationRunFact[],
	codeDigest: string | undefined,
	identity?: ValidationTaskIdentity,
): ValidationSelection {
	const plans = items.filter(carriesValidationPlan);
	const open = plans.filter(isOpenItem);
	if (open.length === 1) {
		return { kind: "planned", item: open[0] };
	}
	if (open.length > 1) {
		return {
			kind: "ambiguous",
			reason:
				"more than one open plan of the session could belong to the task: the validation of the task is not known",
		};
	}
	if (identity !== undefined && !identityIsKnown(identity)) {
		return {
			kind: "ambiguous",
			reason:
				"the identity of the task is not known: the runs of the ledger cannot be attributed to it",
		};
	}
	const own =
		identity === undefined
			? runs
			: runs.filter((run) => runBelongsTo(run, identity));
	const bound = plans.filter((item) => {
		const run = finalRunOf(item, own);
		return run !== undefined && run.codeDigest === codeDigest;
	});
	if (bound.length === 1) {
		return { kind: "planned", item: bound[0] };
	}
	if (bound.length > 1) {
		return {
			kind: "ambiguous",
			reason:
				"more than one plan of the session measured the code that is now: the validation of the task is not known",
		};
	}
	const matching = own.filter(
		(run) => run.tier === FINAL_TIER && run.codeDigest === codeDigest,
	);
	if (matching.length === 0) {
		return { kind: "planless" };
	}
	const owners = new Set(matching.map((run) => run.itemId));
	if (owners.size > 1) {
		return {
			kind: "ambiguous",
			reason:
				"more than one run of the test suite measured the code that is now: the validation of the task is not known",
		};
	}
	return { kind: "planless", run: matching[matching.length - 1] };
}
