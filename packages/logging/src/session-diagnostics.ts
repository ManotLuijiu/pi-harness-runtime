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
} as const;

/** The name of one event of the contract. */
export type SessionDiagnosticEventName =
	(typeof SESSION_DIAGNOSTIC_EVENTS)[keyof typeof SESSION_DIAGNOSTIC_EVENTS];

/**
 * The events that are never sampled.
 *
 * A trace is a chain: a missing link breaks the reconstruction. These are
 * the links, so they are written whatever the sampling says. Everything
 * else (the high volume transitions) may be sampled.
 */
export const CRITICAL_SESSION_DIAGNOSTIC_EVENTS: ReadonlySet<string> = new Set([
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
export function isCriticalSessionDiagnostic(event: string): boolean {
	return CRITICAL_SESSION_DIAGNOSTIC_EVENTS.has(event);
}

/**
 * The known fields of an event.
 *
 * The names are chosen so that a fact can travel to an owner-controlled
 * server: a field whose name carries private content (`prompt`, `answer`,
 * `path`, `text`) is dropped by the classifier of the pipeline, so the
 * fact would never arrive. The facts of the decision therefore use names
 * that describe the fact and not the sentence it came from.
 */
export interface SessionDiagnosticFields {
	// --- the session -------------------------------------------------------
	/** The kind of the question that was captured. */
	askType?: string;
	/**
	 * The kind of the question of the session.
	 *
	 * The name avoids the word "question": the server drops a field whose
	 * name carries private content with a substring match, and a field
	 * that is dropped on the wire is a fact that never arrives.
	 */
	askKind?: string;
	/** The number of the alternatives of the question. */
	optionCount?: number;
	/** The opaque ids of the alternatives. */
	optionIds?: string[];
	/** The bounded descriptions of the alternatives. */
	optionDescriptions?: string[];
	/** The scope of a decision. */
	scope?: string;
	/** The reason of a state, as a code and not as a sentence. */
	reason?: string;

	// --- the recommendation of the model ------------------------------------
	/** `explicit`, `conditional` or `none`. */
	recommendationKind?: string;
	/** The condition of a conditional recommendation. */
	recommendationCondition?: string;

	// --- the judgment of the judge -----------------------------------------
	/** The option the judge picked. */
	selectedOption?: string;
	/** The outcome of the judge. */
	outcome?: string;
	/** A short summary of the decision, not the reasoning of the model. */
	decisionSummary?: string;
	/** The provider that answered. */
	providerName?: string;
	/** The model that answered. */
	modelId?: string;
	/** How long the evaluation took. */
	latencyMs?: number;
	/**
	 * The confidence of the judge.
	 *
	 * The judge reports a word (high, medium, low). It is the judgment of
	 * the model, so it stays a word.
	 */
	confidence?: string;
	/**
	 * The probability the judge gave for its outcome, from 0 to 1.
	 *
	 * It is a different fact from the confidence: the confidence is the
	 * word of the model about itself, the probability is the number it
	 * put behind the outcome.
	 */
	probability?: number;

	// --- the policy of the code --------------------------------------------
	/** The rule that decided the outcome. */
	policyRule?: string;
	/** The outcome before the policy changed it. */
	outcomeBefore?: string;
	/** The outcome after the policy changed it. */
	outcomeAfter?: string;

	// --- the application ---------------------------------------------------
	/** What happened to the decision in the host. */
	applicationOutcome?: string;
	/** Why the decision could not be applied. */
	blocker?: string;

	// --- the time ----------------------------------------------------------
	/** The canonical deadline of the wait. */
	deadlineAt?: string;
	/** How long the wait lasted. */
	elapsedMs?: number;

	// --- the stop of a run -------------------------------------------------
	/**
	 * The component that stopped the run.
	 *
	 * The value is a code and not a sentence: `guard`, `internal` or
	 * `human`. The host says only that a run was aborted, and the three
	 * are three different things: only `human` is a decision of the human.
	 */
	stopCause?: string;

	// --- the failure of a provider ------------------------------------------
	/**
	 * The kind of the failure, as a code and not as a sentence.
	 *
	 * The body of the message of the failure is never kept: the class of
	 * the error is the fact, the sentence that described it is content.
	 */
	failureKind?: string;
	/**
	 * The function that threw, when a stack named it.
	 *
	 * The value is a name and a basename and a line, never a directory: the
	 * layout of the machine is the shape of the private workspace.
	 */
	failureSite?: string;
	/**
	 * The frames of the stack, sanitized and bounded.
	 *
	 * The list is empty when the boundary handed over no stack: an empty
	 * list is a fact, and it is different from a missing field.
	 */
	failureFrames?: string[];
	/**
	 * The kind of the evidence the capture has.
	 *
	 * `text` is the provider boundary, where the host hands over the
	 * message and nothing else. `stack` is a boundary the harness owns,
	 * where the error arrives as an object. The value says which one it is,
	 * so a text signature is never read as a stack.
	 */
	failureEvidence?: string;
	/**
	 * The name of the last structured event before the failure.
	 *
	 * It is the last link of the chain that was written before the failure
	 * arrived, so a reader of the archive knows what the harness had
	 * observed when the turn failed.
	 */
	lastEventType?: string;

	// --- the work ----------------------------------------------------------
	/** The state of a Todo. */
	todoStatus?: string;
	/** The phase of the work. */
	phase?: string;
	/** The state of a validation tier. */
	validationStatus?: string;
	/** The name of a validation tier. */
	tier?: string;
	/** A counter of something that happened. */
	count?: number;
}

/**
 * One event of the trace.
 *
 * The shape is flat on purpose: a reader of the archive (a human with a
 * text editor, a review agent with a tool) reads one line per event and
 * does not have to know where a fact lives.
 */
export interface SessionDiagnosticEvent {
	/** The version of the contract. */
	schemaVersion: number;
	/** The opaque id of the event. */
	eventId: string;
	/** The position of the event in the session, starting at 1. */
	seq: number;
	/** The ISO-8601 moment of the event. */
	ts: string;
	/** The name of the event. */
	event: SessionDiagnosticEventName;
	/** The component that observed the event. */
	producer: string;
	/** The opaque id of the session. */
	sessionId: string;
	/** The stable id of the installation, when it is known. */
	installationId?: string;
	/** The opaque id of the request, when the event belongs to one. */
	requestId?: string;
	/** The opaque id of the question, when the event belongs to one. */
	questionId?: string;
	/** The opaque id of the action, when the event belongs to one. */
	actionId?: string;
	/** The version of the application that produced the event. */
	appVersion?: string;
	/** The version of the host that ran the application. */
	hostVersion?: string;
	/** True when the event must not be sampled. */
	critical: boolean;
	/** The bounded, redacted facts of the event. */
	fields: SessionDiagnosticFields;
}

/** What a producer hands to the recorder. */
export interface SessionDiagnosticInput {
	/** The name of the event. */
	event: SessionDiagnosticEventName;
	/** The component that observed the event. */
	producer: string;
	/** The opaque id of the session. */
	sessionId: string;
	/** The opaque id of the request. */
	requestId?: string;
	/** The opaque id of the question. */
	questionId?: string;
	/** The opaque id of the action. */
	actionId?: string;
	/** The facts of the event. */
	fields?: SessionDiagnosticFields;
}
