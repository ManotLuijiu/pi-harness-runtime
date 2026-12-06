/**
 * Is the review work of a request still to come?
 *
 * The workflow of the session owns the review: it derives the chunks of
 * the diff, moves the phase of the request to the review and steers the
 * agent once. The agent creates the `[REVIEW]` todo of every chunk in the
 * turn that follows.
 *
 * The phase of the workflow alone does not answer the question. The
 * workflow moves the phase to the review as soon as it derived the
 * chunks, which is before the agent created the review todos. A request
 * whose implementation todos are done is not finished while the review
 * work of that request is not on the list: the review is work that
 * remains, and it belongs to the request.
 *
 * The harness does not create the review todos: the agent owns the task
 * list. The harness observes the materialization of the review and keeps
 * the request in the pending state until it happens.
 */

/** The subject of a todo, as far as this decision needs it. */
export interface ReviewTodoLike {
	subject?: string;
	status?: string;
}

/** The phases of the workflow that own a review. */
const REVIEW_PHASES = new Set(["review", "review_fixes"]);

/** The phases of the workflow in which the review is still to come. */
const PENDING_REVIEW_PHASES = new Set(["implementation", "review_pending"]);

/**
 * Is the todo a review todo of the request?
 *
 * The workflow asks the agent for one `[REVIEW]` todo per chunk, and the
 * chunk id is in its subject. A `[REVIEW-FIX]` todo is a confirmed finding
 * of the review, not the review itself.
 */
export function isReviewTodo(item: ReviewTodoLike): boolean {
	const subject = (item.subject ?? "").trim().toUpperCase();
	return subject === "[REVIEW]" || subject.startsWith("[REVIEW] ");
}

/**
 * Is the review work of the request still to come?
 *
 * The phase is the phase of the workflow of the session. An unknown phase
 * does not hold the request back: a phase that nobody can read is not a
 * reason to keep the request waiting.
 */
export function reviewPendingOf(
	phase: string | undefined | null,
	items: readonly ReviewTodoLike[],
): boolean {
	if (!phase) return false;
	if (PENDING_REVIEW_PHASES.has(phase)) return true;
	if (REVIEW_PHASES.has(phase)) {
		return !items.some((item) => isReviewTodo(item));
	}
	return false;
}
