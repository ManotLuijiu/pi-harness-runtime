/**
 * The gate of the recovery of a repeated output.
 *
 * A run that repeats itself is stopped, and the request it belongs to
 * gets one bounded recovery. The decision is a pure function: the session
 * reads the facts of the session and asks this module what may happen.
 *
 * The gate is deliberately narrow. A recovery is a message that sends the
 * agent back into its work, and a message that goes to the wrong work is
 * worse than no message at all. So the recovery is refused when:
 *
 * - no repetition was found,
 * - the run was not stopped by the guard of the repetition,
 * - the human replaced the request that repeated itself,
 * - the recovery was already tried and the repetition came back,
 * - the work is paused,
 * - a question of the human is open and an answer waits,
 * - the budget of the validation is spent,
 * - the work of the request is complete,
 * - the live todos of the request cannot be read,
 * - the request owns no open todo.
 *
 * The open todo of the request is the work that a recovery continues, so it
 * is required: an unknown state of the work is not a work. The state of the
 * work is read from another seam and it stays uncertain; the list of the
 * todos is the seam that names the work of the request.
 *
 * The repetition that came back is read before the facts that refuse the
 * recovery: the last one is the blocked state, and the loop survives one
 * recovery. A repetition that is only skipped is a repetition that nobody
 * hears of.
 */

/**
 * The state of the work of the request.
 */
export type RepetitionWorkState = "unfinished" | "complete" | "unknown" | "pending";

/**
 * What the gate allows.
 */
export type RepetitionRecoveryAction = "recover" | "block" | "skip";

/**
 * The facts of the session.
 */
export interface RepetitionRecoveryInput {
	/** A repetition was found in the output of the run. */
	detected: boolean;
	/**
	 * The guard of the repetition stopped the run.
	 *
	 * The Escape of the human is a decision of the human, and it is never
	 * overridden: a run that the human stopped is not a run that the guard
	 * stopped.
	 */
	stoppedByGuard: boolean;
	/** The recovery was already tried for this run. */
	recoveryTried: boolean;
	/** The request that repeated itself is still the request that runs. */
	requestMatches: boolean;
	/** The work of the request. */
	work: RepetitionWorkState;
	/**
	 * The live todos of the request could be read.
	 *
	 * A list that cannot be read says nothing: an unreadable list is not an
	 * empty list, and the recovery of a request whose work nobody can see is
	 * a resume into work that may not exist.
	 */
	todosReadable: boolean;
	/**
	 * The request owns an open todo.
	 *
	 * The open todo of the request is the work that the recovery continues.
	 * A todo of another request is not the work of this one, and a request
	 * whose todos are all done owns no work.
	 */
	ownedOpenTodo: boolean;
	/** The work is paused. */
	paused: boolean;
	/** A question of the human waits for an answer. */
	questionOpen: boolean;
	/** The budget of the validation is spent. */
	budgetSpent: boolean;
}

/**
 * The decision of the gate.
 */
export interface RepetitionRecoveryDecision {
	/** What may happen. */
	action: RepetitionRecoveryAction;
	/** The reason of the decision, for the log and for the report. */
	reason: string;
}

/**
 * The first fact of the session that would refuse the recovery.
 */
function refusalReasonOf(input: RepetitionRecoveryInput): string | undefined {
	if (input.paused) return "the work is paused";
	if (input.questionOpen) return "a question of the human waits for an answer";
	if (input.budgetSpent) return "the budget of the validation is spent";
	if (input.work === "complete") return "the work of the request is complete";
	if (input.work === "pending")
		return "the request waits for the review phase of its workflow";
	if (!input.todosReadable) return "the task list of the session could not be read";
	if (!input.ownedOpenTodo) return "the request owns no open todo";
	return undefined;
}

/**
 * The decision of the gate.
 *
 * An unknown state is not a completion: the uncertainty is preserved. A
 * recovery that is refused for an unknown reason is refused for a named
 * reason, and the reason is in the report.
 *
 * The open todo of the request is required. The state of the work is read
 * from another seam, and it may be unknown while the request still owns an
 * open todo; the reverse is not true: an unknown state of the work is not a
 * work, and the recovery of a request without an open todo would send the
 * agent into work that nobody can name.
 */
export function decideRepetitionRecovery(
	input: RepetitionRecoveryInput,
): RepetitionRecoveryDecision {
	if (!input.detected) {
		return { action: "skip", reason: "no repetition was found" };
	}
	if (!input.stoppedByGuard) {
		// The run was not stopped by the guard: the human stopped it, or it
		// ended on its own. Neither is a repetition that may be recovered.
		return {
			action: "skip",
			reason: "the run was not stopped by the guard of the repetition",
		};
	}
	if (!input.requestMatches) {
		return {
			action: "skip",
			reason: "the request that repeated itself was replaced by a newer request",
		};
	}
	// The repetition that came back after the recovery is read before the
	// facts that would refuse the recovery: the block is the state of the
	// loop, and it is reported even when the work is paused or the budget
	// is spent. A repetition that is only skipped is a repetition that
	// nobody hears of.
	if (input.recoveryTried) {
		// The block is the state of the loop, and the fact that would have
		// refused the recovery is kept in the reason: the human hears
		// both.
		const refusal = refusalReasonOf(input);
		return {
			action: "block",
			reason: refusal
				? `the repetition came back after the recovery (${refusal})`
				: "the repetition came back after the recovery",
		};
	}
	if (input.paused) {
		return { action: "skip", reason: "the work is paused" };
	}
	if (input.questionOpen) {
		return {
			action: "skip",
			reason: "a question of the human waits for an answer",
		};
	}
	if (input.budgetSpent) {
		return {
			action: "skip",
			reason: "the budget of the validation is spent",
		};
	}
	if (input.work === "complete") {
		return {
			action: "skip",
			reason: "the work of the request is complete",
		};
	}
	if (input.work === "pending") {
		// The request waits for the review phase of its workflow: the
		// harness must not recover it into a step that is not the work of
		// the agent.
		return {
			action: "skip",
			reason: "the request waits for the review phase of its workflow",
		};
	}
	if (!input.todosReadable) {
		return {
			action: "skip",
			reason: "the task list of the session could not be read",
		};
	}
	if (!input.ownedOpenTodo) {
		return {
			action: "skip",
			reason: "the request owns no open todo",
		};
	}
	return {
		action: "recover",
		reason:
			input.work === "unknown"
				? "the request owns an open todo and the repetition was stopped"
				: "the request is unfinished and the repetition was stopped",
	};
}
