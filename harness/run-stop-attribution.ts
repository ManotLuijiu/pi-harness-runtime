/**
 * The component that stopped a run.
 *
 * The record of a run that ends in an abort says only that the run was
 * aborted. That is not enough: a stop of the guard of a repetition, a
 * stop of the harness itself and the Escape of the human are three
 * different things, and only the last one is a decision of the human.
 *
 * Two seams observe the stop of a run:
 *
 *   - the boundary of the run (the end of an assistant message), which
 *     reads the facts of the harness and the reason of the end,
 *   - the end of the run (the settlement of the agent), which reads the
 *     same facts and the abort of the run.
 *
 * Both seams see the same stop, so the record of the stop belongs to one
 * run and is written once. This module owns that ownership:
 *
 *   attributeRunStop(cause)    remembers the cause of the stop of the run
 *   readRunStopAttribution()    the strongest cause seen so far
 *   claimRunStopRecord()        the cause to write, exactly once per run
 *   clearRunStopAttribution()   the start of the next run forgets it
 *
 * The facts of the harness are set before the run is aborted, so the
 * cause that the boundary reads is already the final cause of the run.
 * The arbitration below is a safety net for the case in which the two
 * seams disagree: the strongest cause wins, because the most specific
 * fact about a stop is the better name for it.
 */

import { classifyRunStop } from "./repetition-guard.ts";

/** The component that stopped a run. */
export type RunStopCause = "guard" | "internal" | "human";

/**
 * The strength of a cause.
 *
 * The guard of a repetition knows that it stopped the run, and the
 * harness knows that it stopped the run itself. The Escape of the human
 * is the weakest fact: it only says that the run was aborted, and the
 * reason of the abort may belong to the harness.
 */
const CAUSE_STRENGTH: Record<RunStopCause, number> = {
	human: 1,
	internal: 2,
	guard: 3,
};

/** The strongest cause that the seams of the current run have seen. */
let observedCause: RunStopCause | undefined;

/** The record of the stop of the current run was already written. */
let recordClaimed = false;

/**
 * Remember the cause of the stop of the run that is going.
 *
 * The strongest cause wins: a seam that sees a stop of the guard after
 * a seam that saw only an abort of the run names the guard, because the
 * guard is the component that really stopped the run.
 *
 * The cause belongs to the run that is going: the start of the next run
 * forgets it.
 */
export function attributeRunStop(cause: RunStopCause): RunStopCause | undefined {
	if (
		observedCause === undefined ||
		CAUSE_STRENGTH[cause] > CAUSE_STRENGTH[observedCause]
	) {
		observedCause = cause;
	}
	return observedCause;
}

/**
 * The strongest cause that the seams of the current run have seen.
 *
 * The cause is empty when no seam has seen a stop.
 */
export function readRunStopAttribution(): RunStopCause | undefined {
	return observedCause;
}

/**
 * Attribute the stop of a run from the facts that a seam read.
 *
 * The facts are the same facts that the seams of the harness keep: the
 * guard of a repetition, the stop of the harness itself and the abort of
 * the run. The mapping of the facts to a cause is the one of the guard,
 * so both seams of the harness and this module name a stop the same way.
 *
 * A run that was not aborted has no cause: nothing is attributed, and the
 * run does not leave a record of a stop it never had.
 *
 * The return is the strongest cause that the seams of the run have seen,
 * so a seam that sees a stronger cause than another seam upgrades the
 * attribution of the run.
 */
export function attributeRunStopFromFacts(input: {
	/** The run was aborted. */
	aborted: boolean;
	/** The guard of a repetition stopped the run. */
	stoppedByGuard: boolean;
	/** The harness stopped the run itself. */
	stoppedInternally: boolean;
}): RunStopCause | undefined {
	const stop = classifyRunStop({
		stoppedByGuard: input.stoppedByGuard,
		stoppedInternally: input.stoppedInternally,
		// The abort of the run is the fact that makes the run a stopped
		// run; the reason of the end of the run is read by the seam that
		// has it.
		stopReason: input.aborted ? "aborted" : undefined,
	});
	if (stop === "none") return undefined;
	return attributeRunStop(stop);
}

/**
 * Settle the stop of the run that is over.
 *
 * The facts of a seam are read, the cause of the stop is attributed and
 * the record of the stop is claimed. The return is the cause to write in
 * the durable record of the session, and it is empty when there is no
 * record to write:
 *
 *   - the run was not stopped, and it leaves no record of a stop,
 *   - the record of the stop of this run was already written.
 *
 * A cause that the boundary of the run already named is kept: the
 * boundary may know that the run was aborted while the seam that settles
 * the run does not see the abort (a core without the flag of the event
 * and without the signal of the run).
 */
export function settleRunStop(input: {
	/** The run was aborted. */
	aborted: boolean;
	/** The guard of a repetition stopped the run. */
	stoppedByGuard: boolean;
	/** The harness stopped the run itself. */
	stoppedInternally: boolean;
}): RunStopCause | undefined {
	attributeRunStopFromFacts(input);
	const cause = readRunStopAttribution();
	if (cause === undefined) return undefined;
	return claimRunStopRecord();
}

/**
 * The cause to write in the durable record of the stop of the run.
 *
 * The record of a run is written once: the second seam that sees the
 * same stop gets nothing, so the archive does not carry the same stop
 * twice. The cause of the record is the strongest cause that the seams
 * have seen when the record is claimed.
 */
export function claimRunStopRecord(): RunStopCause | undefined {
	if (recordClaimed || observedCause === undefined) return undefined;
	recordClaimed = true;
	return observedCause;
}

/**
 * Forget the stop of the run that is over.
 *
 * The stop belongs to the run that was going: the next run of the model
 * does not inherit it, and the next run does not inherit the record of
 * it either.
 */
export function clearRunStopAttribution(): void {
	observedCause = undefined;
	recordClaimed = false;
}
