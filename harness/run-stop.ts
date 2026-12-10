/**
 * The stop of a run that the harness caused itself.
 *
 * A turn that carried nothing but an obsolete control message is stopped
 * by the harness: the provider is not called, and the human did not ask
 * for the stop. The boundary of the run has to tell that stop apart from
 * the stop of the human (Escape) and from the stop of the guard of a
 * repetition, because the three are handled differently.
 *
 * The fact belongs to the run that is going: the next run of the model
 * does not inherit it. The reader therefore takes it, and the flag is
 * empty afterwards.
 */
let internalStop = false;

/**
 * The harness stopped the run itself.
 *
 * The caller calls this right before it aborts the run, so the boundary
 * of the run reads the fact even when the host ends the run while the
 * abort is still on the stack.
 */
export function markInternalControlTurnStop(): void {
	internalStop = true;
}

/**
 * Read the fact that the harness stopped the run itself.
 *
 * The fact belongs to the run that is going, and the next run does not
 * inherit it: the start of a run forgets it. The reader therefore reads
 * it, and the boundary of the run and the end of the run both read it.
 */
export function readInternalControlTurnStop(): boolean {
	return internalStop;
}

/**
 * Take the fact that the harness stopped the run itself.
 *
 * The fact is empty when the run was not stopped by the harness.
 */
export function takeInternalControlTurnStop(): boolean {
	const stopped = internalStop;
	internalStop = false;
	return stopped;
}

/**
 * Forget the fact that the harness stopped the run.
 *
 * A run that ended without an assistant message leaves no boundary that
 * could take the fact, so the next run must not inherit it.
 */
export function clearInternalControlTurnStop(): void {
	internalStop = false;
}
