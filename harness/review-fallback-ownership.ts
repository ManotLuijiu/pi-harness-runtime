/**
 * The ownership of the decision of an unanswered review.
 *
 * The fallback of the review reads the facts of the request, and the read
 * is asynchronous: while the facts are read, the human may answer the
 * question, replace it, refuse the action, pause the work, or the session
 * may change. A decision that was made for a question that no longer waits
 * is a stale decision. It must not steer the session, it must not propose
 * the closure of an issue, and it must not clear a wait that belongs to a
 * newer question.
 *
 * The rules live in this helper, so that the runtime only has to say what
 * it sees: the ownership before the read and the ownership after it. The
 * comparison is pure, and the tests of the helper are the tests of the
 * safeguard.
 */

/** What a decision of the fallback belongs to. */
export interface ReviewFallbackOwnership {
	/** The session that the decision belongs to. */
	sessionId?: string;
	/** The request that the decision belongs to. */
	requestId?: string;
	/**
	 * The identity of the question that waits for the answer.
	 *
	 * The request id of the question is its identity: a question that is
	 * replaced has another one, even when its text is the same.
	 */
	questionRequestId?: string;
	/** Is the question still open? */
	questionOpen: boolean;
	/** Is the work of the request paused? */
	paused: boolean;
}

/** The verdict of a comparison of two ownerships. */
export interface ReviewFallbackOwnershipVerdict {
	/** May the decision still be applied? */
	current: boolean;
	/** Why the decision is obsolete. */
	reason: string;
}

/**
 * Compare the ownership before the read of the facts with the ownership
 * after it.
 *
 * A decision is current when the session, the request and the question are
 * the same, when the question still waits for an answer and when the work
 * was not paused in the meantime. Every other case names its reason, so
 * the log says why the decision was discarded.
 */
export function compareFallbackOwnership(
	before: ReviewFallbackOwnership,
	after: ReviewFallbackOwnership,
): ReviewFallbackOwnershipVerdict {
	if (before.sessionId !== after.sessionId) {
		return {
			current: false,
			reason: "the session changed while the facts were read",
		};
	}
	if (before.requestId !== after.requestId) {
		return {
			current: false,
			reason: "the request changed while the facts were read",
		};
	}
	if (before.questionRequestId !== after.questionRequestId) {
		return {
			current: false,
			reason: "the question was replaced while the facts were read",
		};
	}
	if (before.questionOpen && !after.questionOpen) {
		return {
			current: false,
			reason: "the question was answered or closed while the facts were read",
		};
	}
	if (!before.paused && after.paused) {
		return {
			current: false,
			reason: "the work was paused while the facts were read",
		};
	}
	return {
		current: true,
		reason: "the request, the question and the session are the same",
	};
}
