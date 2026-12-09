/**
 * The typed contract of a session diagnostic event.
 *
 * A session diagnostic is the structured trace of one session: what the
 * harness observed, in the order it observed it. The trace has to answer
 * one question without a source code reading:
 *
 *   question detected -> options captured -> wait scheduled ->
 *   deadline reached -> evaluation -> selected option -> policy ->
 *   dispatch -> resumed / blocked / failed
 *
 * Rules of the contract:
 *
 *   1. The identity of an event is opaque. The identifiers are random or
 *      assigned by the harness; they are never derived from a username, a
 *      workspace path or a line of the transcript.
 *   2. The fields are bounded and structured. A field is a fact with a
 *      name, not a blob of text: `askType` is a kind, `optionIds` is a
 *      list of opaque ids.
 *   3. The three judgments of a decision stay apart. The recommendation of
 *      the model (`recommendationKind`), the rule of the code
 *      (`policyRule`) and the outcome of the application
 *      (`applicationOutcome`) are three different fields, because a
 *      reader has to be able to tell them apart.
 *   4. The critical transitions are never sampled. A lifecycle, a
 *      decision and an error are the events the trace is made of; a
 *      missing one breaks the chain.
 *
 * The schema is versioned. A reader that does not know the version must
 * not guess: `schemaVersion` travels with every event.
 */
/**
 * The version of the event contract.
 *
 * v1 is the first shape: the identity fields, the event name, the
 * producer, the bounded fields and the criticality flag.
 */
export const SESSION_DIAGNOSTICS_SCHEMA_VERSION = 1;
/**
 * The names of the events of the contract.
 *
 * The names describe what was OBSERVED, not what was decided: the decision
 * of the judge is the content of `evaluation.result`, and the rule of the
 * policy is the content of `policy.override`.
 */
export const SESSION_DIAGNOSTIC_EVENTS = {
    /** The session started. */
    sessionStart: "session.diagnostics.session.start",
    /** The session was resumed. */
    sessionResume: "session.diagnostics.session.resume",
    /** The session ended. */
    sessionEnd: "session.diagnostics.session.end",
    /** A request became the work of the session. */
    requestScoped: "session.diagnostics.request.scoped",
    /** A Todo changed its state. */
    todoTransition: "session.diagnostics.todo.transition",
    /** The phase of the work changed. */
    phaseTransition: "session.diagnostics.phase.transition",
    /** A validation tier changed its state. */
    validationTransition: "session.diagnostics.validation.transition",
    /** A pending question was detected. */
    questionDetected: "session.diagnostics.question.detected",
    /** The alternatives of the question were captured. */
    questionOptions: "session.diagnostics.question.options",
    /** A question was answered. */
    questionAnswered: "session.diagnostics.question.answered",
    /** A question was refused. */
    questionRefused: "session.diagnostics.question.refused",
    /** The countdown of the question was scheduled. */
    countdownScheduled: "session.diagnostics.countdown.scheduled",
    /** The countdown of the question reached its deadline. */
    countdownExpired: "session.diagnostics.countdown.expired",
    /** The countdown of the question was cancelled. */
    countdownCancelled: "session.diagnostics.countdown.cancelled",
    /** The evaluation of the judge started. */
    evaluationStarted: "session.diagnostics.evaluation.started",
    /** The evaluation of the judge produced a result. */
    evaluationResult: "session.diagnostics.evaluation.result",
    /** The evaluation of the judge failed. */
    evaluationError: "session.diagnostics.evaluation.error",
    /** The policy of the code changed the outcome. */
    policyOverride: "session.diagnostics.policy.override",
    /** A dispatch was queued. */
    dispatchQueued: "session.diagnostics.dispatch.queued",
    /** A dispatch was sent to the host. */
    dispatchSent: "session.diagnostics.dispatch.sent",
    /** A dispatch failed. */
    dispatchFailed: "session.diagnostics.dispatch.failed",
    /** The work resumed after a decision. */
    workResumed: "session.diagnostics.work.resumed",
    /** The work settled after a decision. */
    workSettled: "session.diagnostics.work.settled",
    /** The session waits for a human approval. */
    approvalWait: "session.diagnostics.approval.wait",
    /** The session waits for a quota. */
    quotaWait: "session.diagnostics.quota.wait",
    /** Something was cancelled. */
    cancelled: "session.diagnostics.cancelled",
    /**
     * A run was stopped, and the component that stopped it is named.
     *
     * The record of a run that ends in an abort says only that the run
     * was aborted. That is not enough: a stop of the guard of a repetition,
     * a stop of the harness itself and the Escape of the human are three
     * different things, and only the last one is a decision of the human.
     * The name of the component belongs to the record, so a reader of the
     * archive does not have to guess it from the text of the host.
     */
    runStopped: "session.diagnostics.run.stopped",
    /**
     * A turn of the provider failed, and the failure is described.
     *
     * The host hands the extension the MESSAGE of a failed turn and never
     * its stack, so the record of a provider failure has to say which
     * evidence it has: the kind of the failure, the function that threw
     * when a stack named it, and the kind of the evidence itself. A reader
     * of the archive must never read a text signature as a stack.
     */
    providerFailure: "session.diagnostics.provider.failure",
};
/**
 * The events that are never sampled.
 *
 * A trace is a chain: a missing link breaks the reconstruction. These are
 * the links, so they are written whatever the sampling says. Everything
 * else (the high volume transitions) may be sampled.
 */
export const CRITICAL_SESSION_DIAGNOSTIC_EVENTS = new Set([
    SESSION_DIAGNOSTIC_EVENTS.sessionStart,
    SESSION_DIAGNOSTIC_EVENTS.sessionResume,
    SESSION_DIAGNOSTIC_EVENTS.sessionEnd,
    SESSION_DIAGNOSTIC_EVENTS.questionDetected,
    SESSION_DIAGNOSTIC_EVENTS.questionOptions,
    SESSION_DIAGNOSTIC_EVENTS.questionAnswered,
    SESSION_DIAGNOSTIC_EVENTS.questionRefused,
    SESSION_DIAGNOSTIC_EVENTS.countdownScheduled,
    SESSION_DIAGNOSTIC_EVENTS.countdownExpired,
    SESSION_DIAGNOSTIC_EVENTS.countdownCancelled,
    SESSION_DIAGNOSTIC_EVENTS.evaluationStarted,
    SESSION_DIAGNOSTIC_EVENTS.evaluationResult,
    SESSION_DIAGNOSTIC_EVENTS.evaluationError,
    SESSION_DIAGNOSTIC_EVENTS.policyOverride,
    SESSION_DIAGNOSTIC_EVENTS.dispatchQueued,
    SESSION_DIAGNOSTIC_EVENTS.dispatchSent,
    SESSION_DIAGNOSTIC_EVENTS.dispatchFailed,
    SESSION_DIAGNOSTIC_EVENTS.workResumed,
    SESSION_DIAGNOSTIC_EVENTS.workSettled,
    SESSION_DIAGNOSTIC_EVENTS.cancelled,
    SESSION_DIAGNOSTIC_EVENTS.runStopped,
    SESSION_DIAGNOSTIC_EVENTS.providerFailure,
]);
/** True when the event is a link of the chain and must not be sampled. */
export function isCriticalSessionDiagnostic(event) {
    return CRITICAL_SESSION_DIAGNOSTIC_EVENTS.has(event);
}
//# sourceMappingURL=session-diagnostics.js.map