/**
 * The priority of a todo, and the rule that selects the next one.
 *
 * The habit of the Priority says that the work that matters most moves
 * first: a release blocker comes before routine follow-up. The priority
 * of a todo is a number in its metadata, and a lower number means a
 * higher priority. A todo without a usable number keeps the default of
 * `2`, the default the todo-to-bd sync already reads.
 *
 * The rule lives here, in one place, because two paths choose the next
 * todo: the continuation of Jev and the lifecycle of the request. When
 * both paths used their own order, the same list could produce two
 * different answers, and the work that the report names as the next one
 * would not be the work that runs.
 *
 * The rule never grants authority and never interrupts work: it only
 * orders the items that are already eligible. The gates before it
 * (ownership, phase, dependency, queued handoff, validation budget and
 * approval) stay the gates: an item that waits for an owner answer stays
 * visible as blocked, and a lower-priority eligible item advances.
 */

/**
 * The priority of a todo without a usable number.
 *
 * The value is the default of the sync (`packages/todo-bd-sync`), so a
 * todo that never declared a priority and a todo of the sync carry the
 * same number.
 */
export const DEFAULT_TODO_PRIORITY = 2;

/** The status of a todo that is being worked on. */
const IN_PROGRESS_STATUS = "in_progress";

/**
 * A todo, as the priority rule reads it.
 *
 * The rule is generic over the shape of the list: the provider of Jev and
 * the harness of the request read different shapes, and the rule must not
 * care which one it reads.
 */
export interface PriorityTodoLike {
	/** The identity of the item. */
	id?: number | string;
	/** The status of the item. */
	status?: string;
	/** The metadata of the item. */
	metadata?: Record<string, unknown> | null;
}

/**
 * The priority of a todo.
 *
 * The number comes from `metadata.priority`. A missing value, a value
 * that is not a number and a value that is not finite all use the
 * default: an item without a priority is an ordinary item, and it never
 * outranks an item that declared one.
 *
 * A value that carries a number in a string is not a number: the
 * contract of the priority is a number, and a string is a value the
 * contract calls invalid. Such a value uses the default, so a string
 * never silently outranks the default.
 */
export function todoPriority(
	item: PriorityTodoLike | null | undefined,
): number {
	const raw = item?.metadata?.["priority"];
	if (typeof raw === "number") {
		return Number.isFinite(raw) ? raw : DEFAULT_TODO_PRIORITY;
	}
	return DEFAULT_TODO_PRIORITY;
}

/**
 * Is the item being worked on?
 *
 * The status decides, and only the status: an item that was started and
 * is in progress is continued before an item of the same priority that
 * was never started.
 */
export function isInProgress(
	item: PriorityTodoLike | null | undefined,
): boolean {
	return String(item?.status ?? "").trim().toLowerCase() === IN_PROGRESS_STATUS;
}

/**
 * Compare two priorities.
 *
 * The result is negative when the first priority is the higher one, that
 * is when its number is the smaller one. Two equal priorities compare
 * equal, so the caller keeps its own order as the tie-break.
 */
export function comparePriority(a: number, b: number): number {
	return a - b;
}

/**
 * The selection of the priority rule.
 */
export interface PrioritySelection<T extends PriorityTodoLike = PriorityTodoLike> {
	/** The item that was selected. */
	item: T;
	/** The priority of the item. */
	priority: number;
	/** Is the item being worked on? */
	inProgress: boolean;
}

/**
 * The item of the eligible set that comes first.
 *
 * The highest priority wins: the smaller number is the higher priority.
 * At equal priority the eligible in-progress work continues first, and
 * the order of the list is the final tie-break. The rule never returns an
 * item that the caller did not offer, so a gate that kept an item out of
 * the list keeps it out of the selection.
 */
export function selectByPriority<
	T extends PriorityTodoLike = PriorityTodoLike,
>(candidates: readonly T[]): T | undefined {
	return orderByPriority(candidates)[0];
}

/**
 * The selection of the priority rule, with its facts.
 *
 * The caller reports the selected item, so the report of the work names
 * the item and the priority that selected it.
 */
export function selectWithPriority<
	T extends PriorityTodoLike = PriorityTodoLike,
>(candidates: readonly T[]): PrioritySelection<T> | undefined {
	const item = selectByPriority(candidates);
	if (!item) return undefined;
	return {
		item,
		priority: todoPriority(item),
		inProgress: isInProgress(item),
	};
}

/**
 * The eligible set, ordered by the priority rule.
 *
 * The order is stable: two items of the same priority keep the order of
 * the list, so a list of legacy todos without a priority behaves exactly
 * as it did before the rule existed.
 */
export function orderByPriority<T extends PriorityTodoLike = PriorityTodoLike>(
	candidates: readonly T[],
): T[] {
	return candidates
		.map((item, index) => ({ item, index, priority: todoPriority(item) }))
		.sort((a, b) => {
			const byPriority = comparePriority(a.priority, b.priority);
			if (byPriority !== 0) return byPriority;
			// At equal priority the work that is in progress continues first.
			const aInProgress = isInProgress(a.item);
			const bInProgress = isInProgress(b.item);
			if (aInProgress !== bInProgress) return aInProgress ? -1 : 1;
			// The order of the list is the final tie-break.
			return a.index - b.index;
		})
		.map((entry) => entry.item);
}
