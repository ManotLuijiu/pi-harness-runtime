/**
 * The item of the session that carries the validation of the task.
 *
 * The plan of a task lives in the metadata of the item of the test
 * phase, and the ledger holds the runs of that plan. The item that
 * carries the plan of the work that runs is therefore the item whose
 * run proves the code of the task.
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
 * The states of an item that still waits for work.
 */
const OPEN_STATES = ["pending", "in_progress"];

/**
 * Does the item carry a plan of a validation?
 */
export function carriesValidationPlan(
	item: ValidationPlanItem,
): boolean {
	return item.metadata?.validationPlan !== undefined;
}

/**
 * The item that carries the validation of the work that runs.
 *
 * The item is `undefined` when no item carries a plan, when no item
 * with a plan is still open, and when more than one item with a plan is
 * still open: in all three cases the validation of the task is not
 * known.
 */
export function validationItemOf(
	items: readonly ValidationPlanItem[],
): ValidationPlanItem | undefined {
	const open = items.filter(
		(item) =>
			carriesValidationPlan(item) &&
			(item.status === undefined || OPEN_STATES.includes(item.status)),
	);
	return open.length === 1 ? open[0] : undefined;
}
