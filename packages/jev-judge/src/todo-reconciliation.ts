/**
 * The reconciliation of the todos before a continuation or a completion.
 *
 * A request owns a list of todos. The agent finishes the work of an item and
 * the item keeps the status `in_progress`, because closing a todo needs the
 * todo tool of the agent. The controller then steers the same item again and
 * the work loops forever.
 *
 * The reconciliation checkpoint breaks that loop: the agent is asked to
 * compare every open item with the work and the validation that already
 * happened, and to close the verified items with the real todo tool. The
 * reminder never closes anything by itself - only the agent may, and only
 * after it compared the item with the work.
 */

import type { TodoItem } from "./todo-provider.js";
import type { ValidationState } from "./validation-plan.js";

/**
 * The reminder the agent receives before a continuation or a completion.
 *
 * The text is fixed: it is the checkpoint that the agent has to pass, and a
 * varying wording would let a continuation slip past it.
 */
export const TODO_RECONCILIATION_REMINDER: string =
	"Before continuing or reporting completion, reconcile this request's open todos with the work already performed. Update completed items using the todo tool. Preserve unfinished checks and blockers. Do not repeat completed work or start unrelated backlog items.";

/**
 * The open items of a request, with what the agent needs to compare them.
 */
export interface TodoReconciliationItem {
	id: number;
	subject: string;
	status: string;
	/** The validation state of the item, when the item declares one. */
	validation?: ValidationState;
	/**
	 * Why the item waits, when the item declares a blocker.
	 *
	 * A blocked item keeps an open status: the provider knows no other one.
	 * The reason travels in the metadata of the item, so the checkpoint can
	 * name it in the report instead of guessing it.
	 */
	blockedReason?: string;
}

/**
 * The metadata key that carries the reason an item waits.
 *
 * The provider knows no status for a blocked item, so the reason is
 * metadata of the item. The checkpoint reads this key, and the agent is
 * told to write it: a blocked item without a reason cannot be reported.
 */
export const TODO_BLOCKED_REASON_METADATA_KEY = "blockedReason";

/** The statuses of an item that is still open. */
const OPEN_STATUSES = new Set(["pending", "in_progress"]);

/**
 * The reason an item waits, when the item declares one.
 *
 * The metadata of the provider is untyped, so the value is read defensively:
 * a reason that is not a string is no reason at all.
 */
export function blockedReasonOf(item: TodoItem): string | undefined {
	const raw = item.metadata?.[TODO_BLOCKED_REASON_METADATA_KEY];
	if (typeof raw !== "string") return undefined;
	const trimmed = raw.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * A credential in free text: the name of the secret and its value.
 */
const CREDENTIAL_PATTERN =
	/\b(api[_-]?key|apikey|secret|token|password|passwd|credential|authorization|bearer)\b(\s*[:=]\s*)(\S+)/gi;

/** An absolute path: it names a place on the machine, not the work. */
const ABSOLUTE_PATH_PATTERN = /(^|\s)(\/[^\s]*)/g;

/**
 * Remove what must not leave the machine: a credential and an absolute path.
 *
 * The subject of a todo is written by the agent, so it can hold anything.
 * The block only needs the name of the work.
 */
function sanitizeText(value: string): string {
	const flattened = value.replace(/\s+/g, " ").trim();
	return flattened
		.replace(CREDENTIAL_PATTERN, "$1$2<redacted>")
		.replace(ABSOLUTE_PATH_PATTERN, "$1<path>");
}

/**
 * The open items of a task list (pending and in_progress).
 *
 * A completed item is not open, and a deleted one is not work either. The
 * validation state is not derived here: it comes from the ledger of the
 * runs, so the caller attaches it.
 */
export function todoReconciliationItems(tasks: TodoItem[]): TodoReconciliationItem[] {
	return tasks
		.filter((task) => OPEN_STATUSES.has(task.status))
		.map((task) => ({
			id: task.id,
			subject: task.subject,
			status: task.status,
			blockedReason: blockedReasonOf(task),
		}));
}

/**
 * The validation state of an item, in words.
 *
 * An item without validation evidence names the missing validation instead
 * of hiding it: the agent has to see that the check never ran.
 */
function describeValidation(validation: ValidationState | undefined): string {
	if (!validation || !validation.hasPlan) {
		return "validation: no evidence (the validation of this item never ran)";
	}
	const parts = [`fast=${validation.fast.status}`, `full=${validation.full.status}`];
	if (validation.finalTierRequired && validation.finalTierPending) {
		parts.push("final tier pending");
	}
	if (validation.planIncomplete) {
		const reasons =
			validation.planIncompleteReasons && validation.planIncompleteReasons.length > 0
				? validation.planIncompleteReasons.join("; ")
				: "the plan requires a final tier but declares none";
		parts.push(`plan incomplete: ${reasons}`);
	}
	return `validation: ${parts.join(", ")}`;
}

/**
 * The text that rides along with a continuation: the reminder and the open
 * items, one per line, with their validation state.
 *
 * The block is empty when there is no open item: a request without open work
 * has nothing to reconcile.
 */
export function buildTodoReconciliationBlock(open: TodoReconciliationItem[]): string {
	if (open.length === 0) return "";
	const lines: string[] = [TODO_RECONCILIATION_REMINDER, "", "Open todos of this request:"];
	for (const item of open) {
		lines.push(
			`- #${item.id} (${item.status}) ${sanitizeText(item.subject)} - ${describeValidation(item.validation)}`,
		);
	}
	return lines.join("\n");
}

/**
 * The evidence of an item, in the words that decide whether it may close.
 *
 * The evidence is what the agent compares the work with: the state of the
 * validation and the fact that the item waits for something. Two items
 * with the same subject but a different evidence are not the same state.
 */
export function reconciliationEvidenceOf(item: TodoReconciliationItem): string {
	const validation = item.validation;
	const state = validation
		? `${validation.fast.status}/${validation.full.status}/${
				validation.finalTierPending ? "final-pending" : "final-settled"
			}/${validation.planIncomplete ? "plan-incomplete" : "plan-complete"}`
		: "no-validation";
	const blocked = item.blockedReason ? "blocked" : "not-blocked";
	return `${state}/${blocked}`;
}

/**
 * The fingerprint of the open work and its evidence.
 *
 * The checkpoint asks the agent to reconcile the list. It must ask again
 * when the work or the evidence changed materially, and it must not ask
 * again for the very same state: a repeated request is a repeated
 * completion message that nobody reads.
 *
 * The fingerprint covers the open items themselves and the evidence of
 * each: an item that was closed, opened again or whose validation moved is
 * a different state.
 *
 * The wording of an item is NOT part of the fingerprint. The agent rewrites
 * a subject while it reconciles the list, and a rewritten sentence is not a
 * new state: a fingerprint that counted it would ask again after every
 * rewrite and the request would never come to rest.
 */
export function reconciliationFingerprint(open: TodoReconciliationItem[]): string {
	return open
		.map((item) => `${item.id}:${item.status}:${reconciliationEvidenceOf(item)}`)
		.sort(compareText)
		.join("|");
}

/** The order of two texts, so a fingerprint does not depend on the order. */
function compareText(left: string, right: string): number {
	if (left < right) return -1;
	if (left > right) return 1;
	return 0;
}

/**
 * The counts of the open work, from a fresh snapshot.
 *
 * The counts come from the list that was just read, never from the prose
 * of a message and never from a truncated list: a count that is guessed is
 * a count that lies about what is still open.
 */
export interface ReconciliationCounts {
	/** Every item that is still open. */
	open: number;
	/** The open items that wait for something outside the work. */
	blocked: number;
	/** The open items that have no blocker and may be closed. */
	closable: number;
}

/**
 * The counts of the open items.
 *
 * An item that waits for a blocker is not closable: closing it would
 * claim a proof that never happened.
 */
export function reconciliationCounts(open: TodoReconciliationItem[]): ReconciliationCounts {
	const blocked = open.filter((item) => item.blockedReason !== undefined).length;
	return { open: open.length, blocked, closable: open.length - blocked };
}

/**
 * The wording of a partial completion.
 *
 * A request whose implementation is done but whose live proof is blocked
 * is not complete and not broken: it is partially complete, and the
 * blocked checks are named with the reason they wait. The wording is
 * fixed, so two runs of the harness report the same state the same way.
 */
export const TODO_PARTIAL_COMPLETION_REMINDER: string =
	"Partially complete—live verification blocked. Report this request as partially complete: name the work that is finished, name every check that is still blocked with the reason it waits, and give the number of items that remain open. Do not report a blocked check as done, and do not close an item whose validation has not passed.";

/**
 * The request that asks the agent to reconcile the list before the wait.
 *
 * It names the open items with their evidence, the accurate counts of a
 * fresh snapshot, and the reason every blocked item waits. The agent
 * closes what it verified with the real todo tool; the harness never
 * closes an item by itself.
 */
export function buildReconciliationRequest(
	open: TodoReconciliationItem[],
	counts: ReconciliationCounts,
): string {
	if (open.length === 0) return "";
	const lines: string[] = [
		TODO_RECONCILIATION_REMINDER,
		"",
		`This request has ${counts.open} open item(s): ${counts.blocked} blocked, ${counts.closable} ready to close.`,
		"",
		"Open todos of this request:",
	];
	for (const item of open) {
		const blocked = item.blockedReason
			? ` - blocked: ${sanitizeText(item.blockedReason)}`
			: "";
		lines.push(
			`- #${item.id} (${item.status}) ${sanitizeText(item.subject)} - ${describeValidation(item.validation)}${blocked}`,
		);
	}
	lines.push("", TODO_PARTIAL_COMPLETION_REMINDER);
	return lines.join("\n");
}
