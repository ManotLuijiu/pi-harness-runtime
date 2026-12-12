/**
 * The link between a handoff and the local Todo of its work.
 *
 * The harness cannot create a Todo: the list of the session belongs to the
 * agent, and the provider of the runtime is read-only for the harness. The
 * link is therefore carried by the delivery itself: the text that hands the
 * plan to the session names the handoff, and the session records a Todo
 * that carries the same name in its metadata.
 *
 * The link has one purpose: a retry of a delivery, or a crash between the
 * delivery and the acknowledgement, must reconcile instead of starting the
 * work a second time. The receiver asks whether the work of a handoff is
 * already recorded, and a plan whose work is recorded is acknowledged
 * without being handed to the session again.
 */

/**
 * The metadata key of a Todo that carries the handoff it belongs to.
 */
export const HANDOFF_TODO_METADATA_KEY = "handoffId";

/**
 * A Todo of the session, as the provider of the runtime reads it.
 */
export interface HandoffTodoLike {
	/** The identity of the item. */
	id?: number;
	/** The subject of the item. */
	subject?: string;
	/** The description of the item. */
	description?: string;
	/** The state of the item. */
	status?: string;
	/** The metadata of the item. */
	metadata?: Record<string, unknown> | null;
}

/**
 * The name of the handoff in the metadata of a Todo.
 *
 * The value is a name, never a path: the metadata of an item carries the
 * identity of the handoff, and the identity of a handoff is a name.
 */
export function handoffIdOfTodo(todo: HandoffTodoLike | null | undefined):
	| string
	| undefined {
	const metadata = todo?.metadata;
	if (!metadata) return undefined;
	const value = metadata[HANDOFF_TODO_METADATA_KEY];
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

/**
 * Does a Todo belong to a handoff?
 *
 * A Todo without the name of a handoff belongs to no handoff, so it never
 * matches.
 */
export function todoCarriesHandoff(
	todo: HandoffTodoLike | null | undefined,
	handoffId: string,
): boolean {
	return handoffIdOfTodo(todo) === handoffId;
}

/**
 * The Todo of a handoff, when the list of the session carries one.
 *
 * The first Todo of the handoff wins: a handoff that was retried may have
 * more than one record, and the oldest one is the work that started.
 */
export function findTodoForHandoff(
	todos: readonly HandoffTodoLike[],
	handoffId: string,
): HandoffTodoLike | undefined {
	return todos.find((todo) => todoCarriesHandoff(todo, handoffId));
}

/**
 * Is the work of a handoff already recorded in the list of the session?
 *
 * A list that could not be read is not an answer: the caller decides what
 * an unknown list means, because an empty list that is really a failure
 * must not look like a list without work.
 */
export function handoffAlreadyRecorded(
	todos: readonly HandoffTodoLike[] | null | undefined,
	handoffId: string,
): boolean {
	if (!todos) return false;
	return findTodoForHandoff(todos, handoffId) !== undefined;
}
