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
import { orderByPriority, todoPriority } from "./priority-scheduling.js";

/**
 * The reminder the agent receives before a continuation or a completion.
 *
 * The text is fixed: it is the checkpoint that the agent has to pass, and a
 * varying wording would let a continuation slip past it.
 */
export const TODO_RECONCILIATION_REMINDER: string =
	"Before continuing or reporting completion, reconcile this request's open todos with the work already performed. Update completed items using the todo tool. Preserve unfinished checks and blockers. Do not repeat completed work or start unrelated backlog items.";

/**
 * The shape of a todo item as the reconciliation reads it.
 *
 * The provider numbers its items, and the session may hand the items over
 * without a number at all. The reconciliation therefore reads the identity
 * of an item in a way that accepts both, and it reads the metadata of an
 * item from the one bag the provider and the session both write.
 */
export interface ReconciliationTodo {
	/** The identity of the item, when the list gives one. */
	id?: number | string;
	/** The subject of the item. */
	subject?: string;
	/** The status of the item. */
	status?: string;
	/** The metadata of the item: the contract of the blocker. */
	metadata?: Record<string, unknown> | null;
	/**
	 * The items this item waits for.
	 *
	 * A dependency that is not done holds the item that waits for it.
	 */
	blockedBy?: readonly (number | string)[];
	/** The validation state of the item, when the item declares one. */
	validation?: ValidationState;
	/**
	 * Why the item waits, when the list already resolved the blocker.
	 *
	 * The metadata is the contract; the flat fields are the same facts in
	 * the shape the provider hands them over in. A list that carries one of
	 * them says the same thing as a list that carries the other.
	 */
	blockedReason?: string;
	/**
	 * The check that makes the item complete.
	 *
	 * The condition is written by the agent when the item is created, so
	 * that the item decides itself and nobody has to guess what "done"
	 * means for it.
	 */
	completionCondition?: string;
	/**
	 * Who can clear the blocker of the item.
	 *
	 * The owner of a blocker decides what the request waits for, so the
	 * name of the owner travels with the reason.
	 */
	whoCanClear?: string;
	/**
	 * The exact next action that clears the blocker of the item.
	 */
	nextAction?: string;
}

/**
 * The open items of a request, with what the agent needs to compare them.
 */
export interface TodoReconciliationItem extends ReconciliationTodo {
	id: number | string;
	subject: string;
	status: string;
}

/**
 * The metadata key that carries the reason an item waits.
 *
 * The provider knows no status for a blocked item, so the reason is
 * metadata of the item. The checkpoint reads this key, and the agent is
 * told to write it: a blocked item without a reason cannot be reported.
 */
export const TODO_BLOCKED_REASON_METADATA_KEY = "blockedReason";

/**
 * The metadata key that holds the completion condition of an item.
 *
 * The condition is the check that makes the item complete. It is written by
 * the agent when the item is created, so that the item decides itself and
 * nobody has to guess what "done" means for it.
 */
export const TODO_COMPLETION_CONDITION_METADATA_KEY = "completionCondition";

/**
 * The metadata key that holds who can clear the blocker of an item.
 *
 * The owner of a blocker decides what the request waits for, so the name of
 * the owner travels beside the reason.
 */
export const TODO_BLOCKER_OWNER_METADATA_KEY = "whoCanClear";

/**
 * The metadata key that holds the exact next action of a blocker.
 */
export const TODO_BLOCKER_NEXT_ACTION_METADATA_KEY = "nextAction";
/**
 * The shape of a structured blocker in the metadata.
 *
 * The value of the one blocker key is either a plain string (a Todo that was
 * written before the structured form) or this object.
 */
export interface TodoBlockerMetadata {
	/** Why the item waits. */
	reason?: string;
	/** Who can clear the blocker. */
	whoCanClear?: string;
	/** The exact next action that clears the blocker. */
	nextAction?: string;
}

/** The statuses of an item that is still open. */
const OPEN_STATUSES = new Set(["pending", "in_progress"]);

/**
 * The carrier of the metadata of an item.
 *
 * The provider of the list and the harness of the session both keep the
 * metadata of an item in a plain bag, so the contract of the blocker has
 * exactly one reader.
 */
export interface TodoMetadataSource {
	/** The metadata of the item. */
	metadata?: Record<string, unknown> | null;
}

/**
 * The reason an item waits, when the item declares one.
 *
 * The metadata of the provider is untyped, so the value is read defensively:
 * a reason that is not a string is no reason at all.
 */
export function blockedReasonOf(item: TodoMetadataSource): string | undefined {
	const raw = item.metadata?.[TODO_BLOCKED_REASON_METADATA_KEY];
	if (typeof raw === "string") {
		const trimmed = raw.trim();
		return trimmed.length > 0 ? trimmed : undefined;
	}
	if (raw && typeof raw === "object") {
		const reason = (raw as TodoBlockerMetadata).reason;
		if (typeof reason !== "string") return undefined;
		const trimmed = reason.trim();
		return trimmed.length > 0 ? trimmed : undefined;
	}
	return undefined;
}

/**
 * The completion condition of an item, when it declares one.
 */
export function completionConditionOf(
	item: TodoMetadataSource,
): string | undefined {
	const raw = item.metadata?.[TODO_COMPLETION_CONDITION_METADATA_KEY];
	if (typeof raw !== "string") return undefined;
	const trimmed = raw.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * A text of the metadata, when the metadata holds one.
 */
function metadataText(
	metadata: Record<string, unknown> | null | undefined,
	key: string,
): string | undefined {
	const raw = metadata?.[key];
	if (typeof raw !== "string") return undefined;
	const trimmed = raw.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * The blocker of an item, in the shape the reconciliation reads it.
 *
 * The blocker is the reason the item waits, the party that can clear it and
 * the exact next action that clears it. The provider of the list has no
 * blocked status, so an item that waits is pending and carries the blocker
 * in its metadata; the label of the blocker is derived from it.
 */
export interface TodoBlocker {
	/** Why the item waits. */
	reason: string;
	/** Who can clear the blocker. */
	whoCanClear?: string;
	/** The exact next action that clears the blocker. */
	nextAction?: string;
}

/**
 * The blocker of an item, when the item declares one.
 *
 * The reason lives under the one key the provider already knows, so a Todo
 * that was written before this rule keeps its blocker and the structured
 * parts of the blocker are read from the keys beside it.
 */
export function blockerOf(item: TodoMetadataSource): TodoBlocker | undefined {
	const reason = blockedReasonOf(item);
	if (!reason) return undefined;
	const raw = item.metadata?.[TODO_BLOCKED_REASON_METADATA_KEY];
	const structured =
		raw && typeof raw === "object" ? (raw as TodoBlockerMetadata) : undefined;
	const metadata = item.metadata;
	const whoCanClear =
		metadataText(metadata, TODO_BLOCKER_OWNER_METADATA_KEY) ??
		(typeof structured?.whoCanClear === "string"
			? structured.whoCanClear.trim() || undefined
			: undefined);
	const nextAction =
		metadataText(metadata, TODO_BLOCKER_NEXT_ACTION_METADATA_KEY) ??
		(typeof structured?.nextAction === "string"
			? structured.nextAction.trim() || undefined
			: undefined);
	const blocker: TodoBlocker = { reason };
	if (whoCanClear) blocker.whoCanClear = whoCanClear;
	if (nextAction) blocker.nextAction = nextAction;
	return blocker;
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
		.map((task) => {
			const blocker = blockerOf(task);
			const completionCondition = completionConditionOf(task);
			const blockedBy =
				task.blockedBy && task.blockedBy.length > 0 ? task.blockedBy : undefined;
			const entry: TodoReconciliationItem = {
				id: task.id,
				subject: task.subject,
				status: task.status,
			};
			if (blocker) entry.blockedReason = blocker.reason;
			if (blocker?.whoCanClear) entry.whoCanClear = blocker.whoCanClear;
			if (blocker?.nextAction) entry.nextAction = blocker.nextAction;
			if (completionCondition) entry.completionCondition = completionCondition;
			if (blockedBy) entry.blockedBy = blockedBy;
			return entry;
		});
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
/**
 * The shape of an item that the messages about the list read.
 *
 * The messages read the plain items of the provider and the classified
 * items of the classifier: both name the work of the request the same way.
 */
export interface ReconciliationBlockItem {
	/** The identity of the item, when the list gives one. */
	id?: number | string;
	/** The stable identity of the item. */
	key?: string;
	/** The subject of the item. */
	subject: string;
	/** The status of the item. */
	status: string;
	/** The validation state of the item, when the list carries one. */
	validation?: ValidationState;
}

export function buildTodoReconciliationBlock(
	open: readonly ReconciliationBlockItem[],
): string {
	if (open.length === 0) return "";
	const lines: string[] = [TODO_RECONCILIATION_REMINDER, "", "Open todos of this request:"];
	for (const item of open) {
		lines.push(
			`- #${item.id ?? item.key} (${item.status}) ${sanitizeText(item.subject)} - ${describeValidation(item.validation)}`,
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
 * The fingerprint of the state lives with the classifier below, because
 * the state of a request is the state of its classified items. There is
 * exactly one fingerprint, and every surface of the harness reads it.
 */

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
 * The shape of an item that the counts read.
 *
 * The counts are read from the classified items and from the open items of
 * the plain list: both say the same thing about a blocked item.
 */
export interface ReconciliationCountItem {
	/** The reason the item waits, in the plain shape of the provider. */
	blockedReason?: string;
	/** What the item needs, in the classified shape. */
	classification?: ReconciliationClass;
}

/**
 * The counts of the open items.
 *
 * An item that waits for a blocker is not closable: closing it would
 * claim a proof that never happened.
 */
export function reconciliationCounts(
	open: readonly ReconciliationCountItem[],
): ReconciliationCounts {
	const blocked = open.filter(
		(item) => item.classification === "blocked" || item.blockedReason !== undefined,
	).length;
	return { open: open.length, blocked, closable: open.length - blocked };
}

/**
 * What an item of the list needs.
 *
 * - "ready": the work of the item is done and proven. The agent records
 *   the evidence and marks the item complete.
 * - "actionable": an authorized next step is available. The request
 *   continues with that item.
 * - "blocked": the item needs approval, deployment or external evidence.
 *   It stays open and shows what it waits for.
 * - "uncertain": the evidence about the item is missing or unreadable. The
 *   item stays open and names the exact check that is still needed.
 */
export type ReconciliationClass =
	| "ready"
	| "actionable"
	| "blocked"
	| "uncertain";

/**
 * The state of the validation of an item, as the ledger reports it.
 *
 * The projection keeps what decides: the status of the tier that counts,
 * whether the final tier is still pending and whether the tier failed.
 */
export interface ReconciliationValidation {
	/** Does the item declare a validation plan? */
	hasPlan?: boolean;
	/** Is the final tier still pending? */
	finalTierPending?: boolean;
	/** Did the tier that counts fail? */
	finalTierFailed?: boolean;
	/** Is the plan itself defective? */
	planIncomplete?: boolean;
	/** Why the plan is defective. */
	planIncompleteReasons?: readonly string[];
	/** The status of the tier that counts. */
	tierStatus?: string;
}

/** The statuses of a tier that did not pass. */
const FAILED_TIER_STATUSES = new Set(["failed", "timeout", "error"]);

/**
 * The state of the validation of an item, from the state of the plan.
 *
 * The package holds the state of the plan, the harness holds the
 * projection of the ledger. Both name the same facts, so the classifier
 * reads one shape and never has to know who produced it.
 *
 * The tier that counts decides: a failed fast tier behind a passed full
 * tier does not hold an item that the full tier proves.
 */
export function validationFactsOf(
	item: ReconciliationTodo,
): ReconciliationValidation | undefined {
	const validation = item.validation;
	if (!validation) return undefined;
	const tierStatus = validation.finalTierRequired
		? validation.full.status
		: validation.full.status !== "not-run"
			? validation.full.status
			: validation.fast.status;
	return {
		hasPlan: Boolean(validation.hasPlan),
		finalTierPending: Boolean(validation.finalTierPending),
		finalTierFailed: FAILED_TIER_STATUSES.has(tierStatus),
		planIncomplete: Boolean(validation.planIncomplete),
		planIncompleteReasons: validation.planIncompleteReasons,
		tierStatus,
	};
}

/**
 * The identity of an item, for the comparison of two lists.
 *
 * The identity is stable: an item that has a number keeps it, and an item
 * without one keeps its subject. A fingerprint that changed with the shape
 * of the list would ask again for the very same work.
 */
export function reconciliationKeyOf(item: ReconciliationTodo): string {
	if (item.id === undefined || item.id === null) {
		return `subject:${(item.subject ?? "").trim()}`;
	}
	return `id:${item.id}`;
}

/**
 * What one item of the request needs.
 *
 * The item is generic over the shape of the list it came from: the
 * provider of the list and the session of the harness hand over different
 * shapes, and the classifier must not care which one it reads. The item
 * keeps its source, so the caller keeps the identity of the original.
 */
export interface ReconciliationItem<
	T extends ReconciliationTodo = ReconciliationTodo,
> {
	/** The stable identity of the item. */
	key: string;
	/** The identity of the item, when the list gives one. */
	id?: number | string;
	/** The subject of the item. */
	subject: string;
	/** The status of the item. */
	status: string;
	/** What the item needs. */
	classification: ReconciliationClass;
	/** Why the item needs the attention it needs. */
	reason: string;
	/** The check that decides the item, when it is recorded. */
	completionCondition?: string;
	/** The blocker of the item, when it waits for something outside. */
	blocker?: TodoBlocker;
	/** The exact next action of the item. */
	nextAction?: string;
	/** The items the item waits for that are not done yet. */
	pendingDependencies?: readonly (number | string)[];
	/** The state of the validation of the item, when the list carries one. */
	validation?: ValidationState;
	/** The facts of the validation that decided the item. */
	facts?: ReconciliationValidation;
	/**
	 * The priority of the item: a lower number is a higher priority.
	 *
	 * The number comes from the metadata of the item, and an item without
	 * a usable number keeps the default.
	 */
	priority?: number;
	/** The item itself, so the caller keeps the identity of the original. */
	source: T;
}

/**
 * The item the report selected, with its priority.
 *
 * The selection is the work that may run now, ordered by the priority
 * rule: the highest priority wins, and at equal priority the work that
 * is in progress continues first.
 */
export interface ReconciliationSelection<
	T extends ReconciliationTodo = ReconciliationTodo,
> {
	/** The stable identity of the item. */
	key: string;
	/** The identity of the item, when the list gives one. */
	id?: number | string;
	/** The subject of the item. */
	subject: string;
	/** The priority of the item: a lower number is a higher priority. */
	priority: number;
	/** The item itself. */
	source: T;
}

/**
 * The item of a higher priority that the gates hold back.
 *
 * The item is named with the gate that holds it: an item that waits for
 * an approval, a dependency, or evidence that could not be read. The
 * report says what holds the work that matters most, so the blocker is
 * never invisible.
 */
export interface ReconciliationHeld<
	T extends ReconciliationTodo = ReconciliationTodo,
> {
	/** The stable identity of the item. */
	key: string;
	/** The identity of the item, when the list gives one. */
	id?: number | string;
	/** The subject of the item. */
	subject: string;
	/** The priority of the item: a lower number is a higher priority. */
	priority: number;
	/** The gate that holds the item. */
	gate: string;
	/** Why the gate holds the item. */
	reason: string;
	/** The item itself. */
	source: T;
}

/**
 * The counts of the items, one bucket per class.
 */
export interface ReconciliationClassCounts {
	/** Every item that was classified. */
	open: number;
	/** The items whose work is done and proven. */
	ready: number;
	/** The items the request may continue with. */
	actionable: number;
	/** The items that wait for something outside the agent. */
	blocked: number;
	/** The items whose evidence is missing or unreadable. */
	uncertain: number;
	/**
	 * The work that can run now.
	 *
	 * The count is what makes a large pending total actionable: the agent
	 * sees how much work it may do now, and how much of the rest waits for
	 * an owner or for the outside.
	 */
	runnable: number;
	/**
	 * The items that wait for an owner or for something outside.
	 *
	 * The count names the blockers that a human or an outside system has
	 * to clear, so they stay visible instead of disappearing into the
	 * total.
	 */
	externalBlockers: number;
}

/**
 * The reconciliation of the open items of a request.
 */
export interface ReconciliationReport<
	T extends ReconciliationTodo = ReconciliationTodo,
> {
	/** Every classified item. */
	items: ReconciliationItem<T>[];
	/** The items whose work is done and proven. */
	ready: ReconciliationItem<T>[];
	/** The items the request may continue with. */
	actionable: ReconciliationItem<T>[];
	/** The items that wait for something outside the agent. */
	blocked: ReconciliationItem<T>[];
	/** The items whose evidence is missing or unreadable. */
	uncertain: ReconciliationItem<T>[];
	/** The blocker that leads the report. */
	leading?: ReconciliationItem<T>;
	/**
	 * The item the report selected, with its priority.
	 *
	 * The Priority habit names the work that comes next: the selected item
	 * and the priority that selected it.
	 */
	selected?: ReconciliationSelection<T>;
	/**
	 * The item of a higher priority that the gates hold back.
	 *
	 * The item stays visible: a release blocker that waits for an approval
	 * is named with the gate that holds it, so the report never looks like
	 * a report of ordinary work.
	 */
	held?: ReconciliationHeld<T>;
	/** The state of the items, seen as one thing. */
	fingerprint: string;
	/** The counts of the items, one bucket per class. */
	counts: ReconciliationClassCounts;
}

/**
 * The state the reconciliation reads the list in.
 */
export interface ReconciliationContext<
	T extends ReconciliationTodo = ReconciliationTodo,
> {
	/**
	 * The items of the list that are already done.
	 *
	 * A dependency that is done does not hold the item that waits for it.
	 */
	completedItems?: readonly T[];
	/**
	 * The state of the validation of an item.
	 *
	 * `undefined` means that the ledger does not know the item: the state
	 * of its validation is unknown, and an unknown state is never a passed
	 * validation.
	 */
	validationState?: (item: T) => ReconciliationValidation | undefined;
	/** Is the ledger of the validation readable at all? */
	validationAvailable?: boolean;
}

/**
 * The blocker of an item, in the shape the classifier reads it.
 *
 * The metadata is the contract of the blocker; the flat fields are the
 * same facts in the shape the provider hands them over in. A list that
 * carries one of them says the same thing as a list that carries the
 * other.
 */
function blockerOfItem(item: ReconciliationTodo): TodoBlocker | undefined {
	const fromMetadata = blockerOf(item);
	if (fromMetadata) return fromMetadata;
	const reason = item.blockedReason?.trim();
	if (!reason) return undefined;
	const blocker: TodoBlocker = { reason };
	if (item.whoCanClear) blocker.whoCanClear = item.whoCanClear;
	if (item.nextAction) blocker.nextAction = item.nextAction;
	return blocker;
}

/**
 * The completion condition of an item, in the shape the classifier reads
 * it.
 */
function completionConditionOfItem(
	item: ReconciliationTodo,
): string | undefined {
	const fromMetadata = completionConditionOf(item);
	if (fromMetadata) return fromMetadata;
	const flat = item.completionCondition?.trim();
	return flat ? flat : undefined;
}

/**
 * The dependencies of an item that are not done yet.
 */
function pendingDependenciesOf<T extends ReconciliationTodo>(
	item: T,
	context: ReconciliationContext<T>,
): (number | string)[] {
	const done = new Set((context.completedItems ?? []).map(reconciliationKeyOf));
	return (item.blockedBy ?? []).filter((id) => !done.has(`id:${id}`));
}

/**
 * The facts of the validation of an item.
 *
 * A ledger that throws is a ledger that could not be read: the facts are
 * unknown then, and an unknown state is never a passed validation.
 */
function factsFor<T extends ReconciliationTodo>(
	item: T,
	context: ReconciliationContext<T>,
): ReconciliationValidation | undefined {
	if (!context.validationState) return validationFactsOf(item);
	try {
		return context.validationState(item);
	} catch {
		return undefined;
	}
}

/**
 * What the validation of an item decides.
 *
 * - "unknown": the ledger could not be read, or it does not know the item.
 * - "failed": the tier that counts failed.
 * - "pending": the tier that counts has not passed yet.
 * - "passed": the tier that counts passed.
 * - "none": the item declares no validation, so it has no tier to wait for.
 */
function verdictOf(
	facts: ReconciliationValidation | undefined,
	validationAvailable: boolean,
): "unknown" | "failed" | "pending" | "passed" | "none" {
	if (!validationAvailable) return "unknown";
	if (!facts) return "unknown";
	if (facts.planIncomplete) return "unknown";
	if (facts.finalTierFailed) return "failed";
	if (facts.finalTierPending) return "pending";
	if (!facts.hasPlan) return "none";
	const status = (facts.tierStatus ?? "").trim().toLowerCase();
	if (status === "passed") return "passed";
	if (FAILED_TIER_STATUSES.has(status)) return "failed";
	return "pending";
}

/**
 * Classify one item of the list.
 *
 * The rules, in the order they decide:
 *
 * 1. A declared blocker makes the item blocked, even when its validation
 *    is also pending: the item waits for a person, not for a test.
 * 2. A dependency that is not done blocks the item that waits for it.
 * 3. A validation state that cannot be read is uncertain: the evidence is
 *    missing, and a missing evidence never closes an item.
 * 4. A failed tier is uncertain: the check ran and it did not pass.
 * 5. A pending tier is actionable: the next step is to run the tier.
 * 6. A passed tier is ready: the work is done and proven. Only a passed
 *    tier makes an item ready; a plan without a passed tier never does.
 * 7. An item without a declared plan is actionable: the work of the item
 *    is the next step.
 */
export function classifyReconciliationItem<
	T extends ReconciliationTodo,
>(
	item: T,
	context: ReconciliationContext<T> = {},
): ReconciliationItem<T> {
	const key = reconciliationKeyOf(item);
	const subject = (item.subject ?? "").trim();
	const status = (item.status ?? "").trim();
	const condition = completionConditionOfItem(item);
	const blocker = blockerOfItem(item);
	const dependencies = pendingDependenciesOf(item, context);
	const facts = factsFor(item, context);
	const verdict = verdictOf(facts, context.validationAvailable !== false);

	const classified: ReconciliationItem<T> = {
		key,
		subject,
		status,
		classification: "actionable",
		reason: "the item continues as work of the request",
		source: item,
	};
	if (item.id !== undefined && item.id !== null) classified.id = item.id;
	// The priority of the item travels with the classification: the report
	// orders the work and names the gate that holds a higher priority.
	classified.priority = todoPriority(item);
	if (condition) classified.completionCondition = condition;
	if (facts) classified.facts = facts;
	if (item.validation) classified.validation = item.validation;

	if (blocker) {
		classified.classification = "blocked";
		classified.reason = `it waits for ${blocker.reason}`;
		classified.blocker = blocker;
		if (blocker.nextAction) classified.nextAction = blocker.nextAction;
		return classified;
	}
	if (dependencies.length > 0) {
		classified.classification = "blocked";
		classified.reason = `it waits for the item(s) ${dependencies.join(", ")}`;
		classified.nextAction =
			"the item can start when the item(s) it depends on are done";
		classified.pendingDependencies = dependencies;
		return classified;
	}
	if (verdict === "unknown") {
		classified.classification = "uncertain";
		classified.reason = reasonWithAcceptance(
			"the state of its required validation could not be read, so the check that decides it cannot be named",
			condition,
		);
		return classified;
	}
	if (verdict === "failed") {
		classified.classification = "uncertain";
		classified.reason = reasonWithAcceptance(
			"the required validation of the item failed, so the check that decides it must pass first",
			condition,
		);
		return classified;
	}
	if (verdict === "passed") {
		classified.classification = "ready";
		classified.reason = reasonWithAcceptance(
			"the work of the item is proven by its validation",
			condition,
		);
		classified.nextAction = "record the evidence and mark the item complete";
		return classified;
	}
	if (verdict === "pending") {
		classified.classification = "actionable";
		classified.reason = reasonWithAcceptance(
			"the work of the item continues: its required validation has not passed yet",
			condition,
		);
		return classified;
	}
	classified.reason = reasonWithAcceptance(
		"the item continues as work of the request",
		condition,
	);
	return classified;
}

/**
 * The reason of an item, with the acceptance of the item when it declares
 * one.
 *
 * The acceptance is the check that makes the item complete. The agent has
 * to know it while it works on the item, and not only when the item is
 * already done.
 */
function reasonWithAcceptance(
	reason: string,
	condition: string | undefined,
): string {
	return condition ? `${reason}; its acceptance is: ${condition}` : reason;
}

/**
 * The reconciliation of the open items of a request.
 *
 * The report is the state of the items seen as one thing: what every item
 * needs, what leads the report and the fingerprint of the state.
 */
export function reconcileTodos<T extends ReconciliationTodo>(
	items: readonly T[],
	context: ReconciliationContext<T> = {},
): ReconciliationReport<T> {
	const classified = items.map((item) =>
		classifyReconciliationItem(item, context),
	);
	const ready = classified.filter((entry) => entry.classification === "ready");
	const actionable = classified.filter(
		(entry) => entry.classification === "actionable",
	);
	const blocked = classified.filter(
		(entry) => entry.classification === "blocked",
	);
	const uncertain = classified.filter(
		(entry) => entry.classification === "uncertain",
	);
	// The blocker that leads the report is the first one of the items of
	// the request, in the order of the list: the list is the order of the
	// work, and the report names the blocker the human clears first.
	const leading = blocked[0] ?? uncertain[0];
	// The Priority habit names the work that comes next. The selection is
	// made among the items that may run now: the gates ran before, so an
	// item that waits for an owner is not in the eligible set. The
	// eligible set is the one of the lifecycle of the request, so the
	// report and the continuation name the same work.
	const eligible = eligibleEntries(classified);
	const selected = selectReconciliationItem(eligible);
	// The item of a higher priority that the gates hold back stays visible:
	// the report says what holds the work that matters most. The candidates
	// keep the order of the request, so a candidate that the request lists
	// later never hides one that it lists earlier.
	const held = selectHeldItem(
		selected,
		classified.filter(
			(entry) =>
				entry.classification === "blocked" ||
				entry.classification === "uncertain",
		),
	);
	return {
		items: classified,
		ready,
		actionable,
		blocked,
		uncertain,
		leading,
		...(selected ? { selected } : {}),
		...(held ? { held } : {}),
		fingerprint: reconciliationFingerprint(classified),
		counts: {
			open: classified.length,
			ready: ready.length,
			actionable: actionable.length,
			blocked: blocked.length,
			uncertain: uncertain.length,
			// The work that can run now: the items the request may continue
			// with, the items whose evidence is missing but whose work
			// continues, and the items that are proven and ready for
			// closure.
			runnable: actionable.length + uncertain.length + ready.length,
			// The blockers that a human or an outside system has to clear.
			// The item whose evidence cannot be read is not one of them:
			// its work continues, it only waits for its own check.
			externalBlockers: blocked.length,
		},
	};
}

/**
 * The item of the eligible set that the report selected.
 *
 * The rule is the rule of the priority: the highest priority wins, and at
 * equal priority the work that is in progress continues first. The rule
 * lives in one place, so the continuation of Jev and the lifecycle of the
 * request select the same item.
 */
function selectReconciliationItem<
	T extends ReconciliationTodo,
>(
	eligible: readonly ReconciliationItem<T>[],
): ReconciliationSelection<T> | undefined {
	const entry = eligible[0];
	if (!entry) return undefined;
	const selection: ReconciliationSelection<T> = {
		key: entry.key,
		subject: entry.subject,
		priority: todoPriority(entry.source),
		source: entry.source,
	};
	if (entry.id !== undefined && entry.id !== null) selection.id = entry.id;
	return selection;
}

/**
 * The items that the request may continue now.
 *
 * The eligible set is built once, so the report and the lifecycle of the
 * request read the same set and name the same work. The work whose
 * validation cannot be read is eligible: the work continues, it only waits
 * for its own check. The work that waits for a person or for the outside
 * is not eligible. The work that is ready for closure follows the work
 * that still has to be done, and the rule of the priority orders both
 * groups.
 */
export function eligibleReconciliationItems<
	T extends ReconciliationTodo,
>(
	report: ReconciliationReport<T>,
): T[] {
	return eligibleEntries(report.items).map((entry) => entry.source);
}

/**
 * The eligible entries of the report, in the order of the continuation.
 *
 * The eligible set holds the work that the request may continue now: the
 * work that is actionable, the work whose validation cannot be read (the
 * work continues, it only waits for its own check), and the work that is
 * proven and ready for closure. The work that waits for a person or for
 * the outside is not eligible.
 *
 * The order of the request breaks the tie of an equal priority: the
 * entries keep the order of the list they came from, so the work that the
 * request lists first continues first.
 */
function eligibleEntries<T extends ReconciliationTodo>(
	classified: readonly ReconciliationItem<T>[],
): ReconciliationItem<T>[] {
	const continuing = classified.filter(
		(entry) =>
			entry.classification === "actionable" ||
			entry.classification === "uncertain",
	);
	const ready = classified.filter(
		(entry) => entry.classification === "ready",
	);
	const ordered = (
		entries: readonly ReconciliationItem<T>[],
	): ReconciliationItem<T>[] => {
		const sources = orderByPriority(entries.map((entry) => entry.source));
		return sources
			.map((source) =>
				entries.find((candidate) => candidate.source === source),
			)
			.filter(
				(entry): entry is ReconciliationItem<T> => entry !== undefined,
			);
	};
	return [...ordered(continuing), ...ordered(ready)];
}

/**
 * The item of a higher priority that the gates hold back.
 *
 * An item that waits for an approval, for a dependency or for evidence
 * that could not be read is not eligible. When such an item has a higher
 * priority than the selected one, the report names it and the gate that
 * holds it: the blocker of the work that matters most is never invisible.
 *
 * The candidate is the one of the highest priority, and the order of the
 * request breaks the tie: the rule of the priority is the rule of the
 * report, so the report and the continuation of Jev name the same work.
 * When no work runs now, every gated item is a candidate: the gate of the
 * most important work stays visible even without a selection.
 */
function selectHeldItem<
	T extends ReconciliationTodo,
>(
	selected: ReconciliationSelection<T> | undefined,
	held: readonly ReconciliationItem<T>[],
): ReconciliationHeld<T> | undefined {
	const candidates = selected
		? held.filter((entry) => todoPriority(entry.source) < selected.priority)
		: held;
	if (candidates.length === 0) return undefined;
	const sources = orderByPriority(candidates.map((entry) => entry.source));
	const source = sources[0];
	if (!source) return undefined;
	const candidate = candidates.find((entry) => entry.source === source);
	if (!candidate) return undefined;
	const result: ReconciliationHeld<T> = {
		key: candidate.key,
		subject: candidate.subject,
		priority: todoPriority(candidate.source),
		gate: candidate.classification,
		reason: candidate.reason,
		source: candidate.source,
	};
	if (candidate.id !== undefined && candidate.id !== null) {
		result.id = candidate.id;
	}
	return result;
}

/**
 * The fingerprint of the state of the items.
 *
 * The fingerprint is what decides whether the state changed: the identity
 * of the item, its status, its class, its dependencies, the condition that
 * completes it, the facts of its blocker and the facts of its validation.
 * The wording of an item is NOT part of it: the agent rewrites a subject
 * while it reconciles the list, and a rewritten sentence is not a new
 * state.
 */
export function reconciliationFingerprint(
	items: readonly ReconciliationItem[],
): string {
	return items
		.map((entry) => {
			const dependencies = (entry.pendingDependencies ?? [])
				.map((dependency) => String(dependency))
				.sort(compareText)
				.join(",");
			const blocker = entry.blocker
				? `${entry.blocker.reason}|${entry.blocker.whoCanClear ?? ""}|${
						entry.blocker.nextAction ?? ""
					}`
				: "";
			const facts = entry.facts
				? [
						entry.facts.tierStatus ?? "",
						entry.facts.hasPlan ? "planned" : "unplanned",
						entry.facts.finalTierPending ? "pending" : "settled",
						entry.facts.finalTierFailed ? "failed" : "passed",
						entry.facts.planIncomplete ? "incomplete" : "complete",
					].join("|")
				: "";
			return [
				entry.key,
				entry.status,
				entry.classification,
				dependencies,
				entry.completionCondition ?? "",
				String(entry.priority ?? ""),
				blocker,
				facts,
			].join(":");
		})
		.sort(compareText)
		.join("|");
}

/**
 * The label of the leading blocker of a report.
 *
 * A blocker that names the owner waits for the approval of the owner. Any
 * other blocker waits for evidence that comes from outside.
 */
export function reconciliationLabel<
	T extends ReconciliationTodo,
>(report: ReconciliationReport<T>): string {
	const who = report.leading?.blocker?.whoCanClear?.toLowerCase() ?? "";
	if (who.includes("owner")) return "Waiting for owner approval";
	return "Waiting for external evidence";
}

/**
 * The row of the status of the task list.
 *
 * The row names the counts and the blocker that leads them, so that the
 * reason of the stop of Pi is visible without reading the list.
 */
export function reconciliationStatusText<
	T extends ReconciliationTodo,
>(report: ReconciliationReport<T>): string {
	const blocked = report.blocked.length;
	const actionable = report.counts.runnable;
	const selected = report.selected
		? ` · next #${report.selected.id ?? report.selected.key} (priority ${report.selected.priority})`
		: "";
	const held = report.held
		? ` · held #${report.held.id ?? report.held.key} by ${report.held.gate}`
		: "";
	return `[TASK] ${reconciliationLabel(report)} · ${blocked} blocked · ${actionable} actionable${selected}${held}`;
}

/**
 * The marker of the instruction of the reconciliation.
 *
 * The lifecycle recognizes the instruction it already sent, so the agent
 * is not told twice about the same state of the list.
 */
export const RECONCILIATION_INSTRUCTION_MARKER = "[harness:request-reconciliation]";

/**
 * The instruction of the reconciliation.
 *
 * The instruction names the items and the reason each one needs the
 * attention it needs. It asks the agent to verify the evidence before it
 * closes an item, and it leaves an item that waits for someone else open.
 */
export function buildReconciliationInstruction<
	T extends ReconciliationTodo,
>(report: ReconciliationReport<T>): string {
	const lines = [
		`${RECONCILIATION_INSTRUCTION_MARKER} The task list of this request holds open items that need a decision.`,
	];
	if (report.selected) {
		const identity =
			report.selected.id !== undefined && report.selected.id !== null
				? String(report.selected.id)
				: report.selected.key;
		lines.push(
			`The work that comes first: ${identity} (priority ${report.selected.priority}): ${report.selected.subject}`,
		);
	}
	if (report.held) {
		const identity =
			report.held.id !== undefined && report.held.id !== null
				? String(report.held.id)
				: report.held.key;
		// The wording names the relation only while work runs now: without
		// a selection the held work is not higher than anything, it is
		// simply the work that a gate holds back.
		const relation = report.selected
			? "A work of a higher priority is held by the gate"
			: "A work is held by the gate";
		lines.push(
			`${relation} "${report.held.gate}": ${identity} (priority ${report.held.priority}): ${report.held.reason}`,
		);
	}
	lines.push(
		`${report.counts.runnable} work item(s) can run now, ${report.counts.externalBlockers} item(s) wait for an owner or for the outside.`,
	);
	for (const entry of report.items) {
		const identity =
			entry.id !== undefined && entry.id !== null
				? String(entry.id)
				: entry.key;
		const subject = entry.subject.length > 0 ? entry.subject : identity;
		lines.push(`- ${identity} (${entry.classification}): ${subject} - ${entry.reason}`);
		if (entry.nextAction) lines.push(`  the next action: ${entry.nextAction}`);
	}
	lines.push(
		"Verify the evidence of every item before you close it, and record that evidence in the item.",
		"Close an item only when its acceptance is met, and leave an item that waits for someone else open with its blocker.",
		"Do not start, resume or expand any other work, and do not look for other tasks.",
	);
	return lines.join("\n");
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
 * The shape of an item that the request of the reconciliation reads.
 *
 * The blocker of an item is read from the plain field of the provider and
 * from the classified blocker: both name the reason the item waits.
 */
export interface ReconciliationRequestItem extends ReconciliationBlockItem {
	/** The reason the item waits, in the plain shape of the provider. */
	blockedReason?: string;
	/** The blocker of the item, in the classified shape. */
	blocker?: TodoBlocker;
}

/**
 * The request that asks the agent to reconcile the list before the wait.
 *
 * It names the open items with their evidence, the accurate counts of a
 * fresh snapshot, and the reason every blocked item waits. The agent
 * closes what it verified with the real todo tool; the harness never
 * closes an item by itself.
 */
export function buildReconciliationRequest(
	open: readonly ReconciliationRequestItem[],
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
		const reason = item.blockedReason ?? item.blocker?.reason;
		const blocked = reason ? ` - blocked: ${sanitizeText(reason)}` : "";
		lines.push(
			`- #${item.id ?? item.key} (${item.status}) ${sanitizeText(item.subject)} - ${describeValidation(item.validation)}${blocked}`,
		);
	}
	lines.push("", TODO_PARTIAL_COMPLETION_REMINDER);
	return lines.join("\n");
}
