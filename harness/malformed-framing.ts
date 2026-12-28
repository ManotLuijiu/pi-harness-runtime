/**
 * The guard of a malformed provider framing in the answer of a model.
 *
 * A provider may deliver the frame of its own tool invocation as text. The
 * model then answers with that frame instead of doing the work, the turn
 * ends without an error, and nothing fails: no failure path of the harness
 * can recover such a run, so the work of the request is stranded behind a
 * garbage answer.
 *
 * The guard recognizes the framing in the answer of the model and gives the
 * request one bounded continuation:
 *
 * - the detection is exact: the answer carried no real tool call, and the
 *   text of the answer carries the frame of an invocation or the marker
 *   that the provider leaked,
 * - the continuation is bounded: one per run, and at most
 *   MALFORMED_FRAMING_MAX_RECOVERIES per request,
 * - the stop of the human is never overridden: the continuation is refused
 *   when the human aborted the run or paused the work, and a question that
 *   waits for an answer holds it back,
 * - the continuation continues the request that runs and nothing else: the
 *   scope guard of the resume owns that decision.
 *
 * The module owns the pure parts: the detection of the framing, the gate of
 * the continuation and the state of the runs. The runtime that binds them to
 * the session lives in the extension.
 */

/**
 * The marker that the provider leaked into its answer.
 *
 * The unit was measured byte by byte: thirteen ASCII bytes, and no zero
 * width space. It is the fragment of the provider and the name of its model
 * behind it.
 */
export const MALFORMED_FRAMING_MARKER = "]<]minimax[>[";

/**
 * The reason of the continuation that repairs a stranded request.
 *
 * The reason is named, so the scope guard of a resume can tell a repair of
 * a stranded request from a resume that looks for work.
 */
export const MALFORMED_FRAMING_REASON = "malformed-framing";

/**
 * The frame of an invocation that arrived as text.
 *
 * The frame is the shape of a tool call of the provider: an opening tag
 * with the name of the tool, or its closing tag. The name is bounded, so
 * the pattern stays bounded.
 */
const INVOKE_FRAME = /<invoke\s+name="[^"]{1,64}">|<\/invoke>/;

// Require the provider marker next to an opening tag before interrupting a
// live stream. Either signal on its own can appear in ordinary prose.
const STREAMED_INVOCATION = /\]<\]minimax\[>\[\s{0,32}<invoke\s{1,32}name="[\w.:-]{1,64}">/;
const STREAMED_INVOCATION_TAIL = MALFORMED_FRAMING_MARKER.length + 145;

export function withoutStreamedInvocation(text: string): string {
	const start = text.search(STREAMED_INVOCATION);
	if (start < 0) return text;
	// The leak of the provider can carry a run of markers. The cleanup
	// starts at the first marker of that run, so that no marker of the
	// provider stays in the answer that is rendered. A marker that the prose
	// mentions apart from the leak is left alone.
	let from = start;
	while (from > 0) {
		const previous = text.lastIndexOf(MALFORMED_FRAMING_MARKER, from - 1);
		if (previous < 0) break;
		const between = text.slice(
			previous + MALFORMED_FRAMING_MARKER.length,
			from,
		);
		if (between.trim().length > 0) break;
		from = previous;
	}
	return text.slice(0, from).trimEnd();
}

/**
 * The number of the continuations that one request may receive.
 *
 * The cap is the retry cap of the guard: a provider that delivers the
 * framing again and again does not get an unbounded number of turns, and
 * the work of the request stays open with the reason that is reported.
 */
export const MALFORMED_FRAMING_MAX_RECOVERIES = 2;

/**
 * The continuation that the guard sends.
 *
 * The prompt names what happened and asks for the work of the request that
 * runs, not for the backlog. The frame of the provider is named as noise
 * that belongs to no request.
 */
export const MALFORMED_FRAMING_RESUME_PROMPT = [
	"The provider delivered the frame of a tool call as text instead of calling the tool.",
	"The answer of the provider was therefore not an answer of the request.",
	"Continue the request that runs: do the work that it names and record it.",
	"Never copy the frame of the provider into the work, and never look for other work.",
].join(" ");

/**
 * What the detection found.
 */
export interface MalformedFramingFinding {
	/** The framing was found in the answer. */
	detected: boolean;
	/** Why the framing was found. */
	reason?: string;
	/** The text of the answer carried the marker of the provider. */
	marker: boolean;
	/** The text of the answer carried the frame of an invocation. */
	frame: boolean;
}

/**
 * The detection of the framing in the answer of a model.
 *
 * An answer that called a tool is not detected: the work ran, and a frame
 * beside it is at most noise. The frame of an invocation is the strong
 * signal, and the marker of the provider is the second one: the marker is
 * also the text of the documentation of this repository, so a frame that
 * arrived as text is what makes the detection exact.
 */
export function detectMalformedFraming(input: {
	/** The text of the answer of the model. */
	text: string | undefined;
	/** The answer carried a real tool call. */
	hadToolCall: boolean;
}): MalformedFramingFinding {
	const text = input.text ?? "";
	const marker = text.includes(MALFORMED_FRAMING_MARKER);
	const frame = INVOKE_FRAME.test(text);
	if (input.hadToolCall) {
		return { detected: false, marker, frame };
	}
	if (frame) {
		return {
			detected: true,
			reason: "the frame of an invocation of the provider arrived as text",
			marker,
			frame,
		};
	}
	if (marker) {
		return {
			detected: true,
			reason: "the marker of the provider arrived as text",
			marker,
			frame,
		};
	}
	return { detected: false, marker, frame };
}

/**
 * The state of the work of the request.
 */
export type MalformedFramingWorkState =
	| "unfinished"
	| "complete"
	| "unknown"
	| "pending";

/**
 * What the gate allows.
 */
export type MalformedFramingRecoveryAction = "recover" | "block" | "skip";

/**
 * The facts of the session.
 */
export interface MalformedFramingRecoveryInput {
	/** The framing was found in the answer of the run. */
	detected: boolean;
	/** The recovery was already tried for this run. */
	recoveryTried: boolean;
	/** The request that carried the framing is still the request that runs. */
	requestMatches: boolean;
	/** The work of the request. */
	work: MalformedFramingWorkState;
	/** The work is paused. */
	paused: boolean;
	/** A question of the human waits for an answer. */
	questionOpen: boolean;
	/** The budget of the continuations of the request is spent. */
	budgetSpent: boolean;
	/** The human aborted the run. */
	abortedByHuman: boolean;
	/** The guard of the harness stopped the run while it was going. */
	stoppedByStream?: boolean;
	/** Who paused the work, when it is paused. */
	pauseOwner?: "user" | "question" | "refusal" | null;
}

/**
 * The decision of the gate.
 */
export interface MalformedFramingRecoveryDecision {
	/** What may happen. */
	action: MalformedFramingRecoveryAction;
	/** The reason of the decision, for the log and for the report. */
	reason: string;
}

/**
 * What the harness interrupted, the harness continues.
 *
 * A run that was going while a question was open did not wait for the answer.
 * When the guard stops such a run, the open question is no reason to leave it
 * stopped: the continuation restores the state that the guard took away, and
 * the question stays open for the human. A pause of the human and a refusal
 * hold the work in every case, and so does a pause that nobody classified.
 */
function withoutWaitOfInterruptedRun(
	input: MalformedFramingRecoveryInput,
): MalformedFramingRecoveryInput {
	if (!input.stoppedByStream) return input;
	return {
		...input,
		questionOpen: false,
		paused: input.paused && input.pauseOwner !== "question",
	};
}

/**
 * The first fact of the session that would refuse the continuation.
 */
function refusalReasonOf(input: MalformedFramingRecoveryInput): string | undefined {
	if (input.abortedByHuman) return "the human stopped the run";
	if (input.paused) return "the work is paused";
	if (input.questionOpen) return "a question of the human waits for an answer";
	if (input.budgetSpent) return "the budget of the continuations is spent";
	if (input.work === "complete") return "the work of the request is complete";
	return undefined;
}

/**
 * The decision of the gate.
 *
 * The stop of the human is read before everything else: a continuation that
 * fights the human is worse than a stranded request.
 *
 * A framing that came back after the continuation is read before the facts
 * that would refuse it: the block is the state of the loop, and the reason
 * of the refusal is kept in it, so the human hears both.
 *
 * An unknown state is not a completion: the uncertainty is preserved, and
 * the continuation goes on.
 */
export function decideMalformedFramingRecovery(
	facts: MalformedFramingRecoveryInput,
): MalformedFramingRecoveryDecision {
	const input = withoutWaitOfInterruptedRun(facts);
	if (!input.detected) {
		return { action: "skip", reason: "no malformed framing was found" };
	}
	if (input.abortedByHuman) {
		return {
			action: "skip",
			reason: "the human stopped the run; the continuation is not sent",
		};
	}
	if (!input.requestMatches) {
		return {
			action: "skip",
			reason:
				"the request that carried the framing was replaced by a newer request",
		};
	}
	if (input.recoveryTried) {
		const refusal = refusalReasonOf(input);
		return {
			action: "block",
			reason: refusal
				? `the framing came back after the continuation (${refusal})`
				: "the framing came back after the continuation",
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
	if (input.work === "complete") {
		return {
			action: "skip",
			reason: "the work of the request is complete",
		};
	}
	// Open work that gets no further continuation is stranded, so the
	// human has to hear about it: a skip is only written to the log.
	if (input.budgetSpent) {
		return {
			action: "block",
			reason: "the budget of the continuations is spent",
		};
	}
	return {
		action: "recover",
		reason: reasonOfWork(input.work),
	};
}

/**
 * The reason of the continuation, by the state of the work.
 *
 * The state "pending" does not stop the continuation: the request waits
 * for the review phase of its workflow, and the framing is the reason why
 * its work was never done. Only a proven completion stops it.
 */
function reasonOfWork(work: MalformedFramingWorkState): string {
	if (work === "unknown") {
		return "the state of the work of the request is unknown and the framing was found";
	}
	if (work === "pending") {
		return "the request waits for the review phase of its workflow and the framing stranded its work";
	}
	return "the request is unfinished and the framing was found";
}

/**
 * The request that carried the framing is the request that is current.
 *
 * The mark of a framing carries the session and the generation of the
 * request that the run answered. The settlement compares them with the
 * session and the generation of this moment: a framing that belongs to a
 * request that the human replaced in the meantime is not the work of the
 * request that is current, and its recovery belongs to a request that is
 * gone.
 *
 * The third pair is the request that the run answers now: a delivery that
 * followed the framing took the run to another request, and the framing of
 * the answer before that delivery is not the framing of the answer now.
 */
export function framingRequestMatches(
	marked: { sessionId: string; requestGeneration: number },
	current: { sessionId: string; requestGeneration: number },
	answered: { requestGeneration: number },
): boolean {
	return (
		marked.sessionId === current.sessionId &&
		marked.requestGeneration === current.requestGeneration &&
		marked.requestGeneration === answered.requestGeneration
	);
}

/**
 * The state of a run whose answer carried a malformed framing.
 */
export interface MalformedFramingState {
	/** The session the run belongs to. */
	sessionId: string;
	/** The generation of the request the run belongs to. */
	requestGeneration: number;
	/** Why the framing was found. */
	reason: string;
	/** When the framing was found. */
	detectedAt: number;
	/** The continuation of the run was already sent. */
	recovered: boolean;
	/** The guard stopped the run that carried the framing. */
	stoppedByStream: boolean;
}

/**
 * The guard of the runs whose answer carries a malformed framing.
 *
 * The state of the run is consumed by the decision: the decision sees the
 * framing once. The claim of the continuation belongs to the run, so a
 * framing that comes back after its continuation is not continued again.
 * The budget belongs to the request, so a request that meets the framing
 * again and again is continued at most a few times.
 */
export class MalformedFramingGuard {
	private streamTail = "";
	private stopped = false;
	/**
	 * The generation of the request that the run that is going answers.
	 *
	 * The generation is the identity of the request. The mark of a framing
	 * carries the generation of the request that the run answered when the
	 * framing was found, so that an answer of a request that the human
	 * replaced in the meantime cannot continue the request that replaced
	 * it.
	 *
	 * The generation 0 is the generation that the guard does not know: the
	 * first request of a session has the generation 1, so 0 names no
	 * request and a mark without a generation is refused by the
	 * comparison.
	 */
	private requestGeneration = 0;

	startMessage(): void {
		this.streamTail = "";
	}

	observeTextDelta(delta: string): boolean {
		if (this.stopped) return false;
		const text = this.streamTail + delta;
		this.streamTail = text.slice(-STREAMED_INVOCATION_TAIL);
		return STREAMED_INVOCATION.test(text);
	}

	noteStreamStop(): void {
		this.stopped = true;
		// The stop belongs to the run that was marked: the state that the
		// settlement reads carries the cause of the stop with it, so that a
		// later mark of a second run does not inherit the stop of the first.
		if (this.live) this.live.stoppedByStream = true;
	}

	stoppedStream(): boolean {
		return this.stopped;
	}

	/**
	 * The stop of the run that was marked.
	 *
	 * The stop of the stream is the gate of the observation of the run that
	 * is alive, and it is cleared when the next run of the session begins.
	 * The stop of a run that was marked has to survive that: Pi can start
	 * the next loop of the session before the settlement of the run that
	 * leaked, and the settlement reads the cause of that stop.
	 */
	stoppedMarkedRun(): boolean {
		return this.live?.stoppedByStream === true;
	}

	clearStreamStop(): void {
		this.stopped = false;
		this.startMessage();
	}

	/** The framing of the run that is alive now. */
	private live: MalformedFramingState | undefined;
	/** The continuation of the run was already sent. */
	private recovered = false;
	/** The request that the claim of the continuation belongs to. */
	private claimGeneration: number | undefined;
	/** The number of the continuations that every request received. */
	private readonly recoveries = new Map<number, number>();

	/**
	 * The run that is going belongs to the request that runs now.
	 *
	 * The seam of the run records it, because a run that starts answers the
	 * request that runs at that moment.
	 */
	noteRunStart(requestGeneration: number): void {
		this.requestGeneration = requestGeneration;
	}

	/**
	 * Pi delivered a user message inside the run that goes.
	 *
	 * A prompt of the human that is queued while an answer arrives is
	 * drained inside that run: Pi starts no run of its own for it, so the
	 * seam of the run never sees it and the generation of the request that
	 * the message started would stay unknown to the guard. The run answers
	 * that message now, so the generation follows the message: a framing
	 * that is found from here on belongs to the request that the message
	 * started, and the recovery of that framing is not refused as the work
	 * of a request that the human replaced.
	 */
	noteDeliveredUserMessage(requestGeneration: number): void {
		this.requestGeneration = requestGeneration;
	}

	/**
	 * The generation of the request that the run answers.
	 */
	currentRequestGeneration(): number {
		return this.requestGeneration;
	}

	/**
	 * Mark the run whose answer carried the framing.
	 */
	mark(input: {
		sessionId: string;
		/**
		 * The generation of the request that the run answered. It defaults
		 * to the generation that the guard tracks, because the guard knows
		 * the request that the run answers.
		 */
		requestGeneration?: number;
		reason: string;
		now?: () => number;
	}): MalformedFramingState {
		const state: MalformedFramingState = {
			sessionId: input.sessionId,
			requestGeneration: input.requestGeneration ?? this.requestGeneration,
			reason: input.reason,
			detectedAt: (input.now ?? Date.now)(),
			// The claim of the continuation belongs to the run: a framing
			// that comes back after its continuation is not continued again.
			recovered: this.recovered,
			// The stop of the run is read at the settlement: the run that was
			// marked may have been stopped after the mark.
			stoppedByStream: false,
		};
		this.live = state;
		return state;
	}

	/**
	 * The state of the run that is alive now.
	 */
	current(): MalformedFramingState | undefined {
		return this.live;
	}

	/**
	 * Take the state of the run: the decision sees it once.
	 */
	takeState(): MalformedFramingState | undefined {
		const state = this.live;
		this.live = undefined;
		return state;
	}

	/**
	 * Was the continuation of the run already sent?
	 *
	 * The claim survives new messages until a tool succeeds. Another leak
	 * before tool progress is a failed recovery.
	 */
	recoveryTried(): boolean {
		return this.recovered;
	}

	/** Rearm after tool progress without replenishing the request budget. */
	noteSuccessfulToolResult(): void {
		this.recovered = false;
		this.claimGeneration = undefined;
	}

	/**
	 * Claim the one continuation of the run.
	 *
	 * The second call is refused: a framing that survives a continuation is
	 * not continued forever.
	 */
	claimRecovery(requestGeneration: number): boolean {
		if (this.recovered || this.budgetSpent(requestGeneration)) return false;
		this.recovered = true;
		// The claim belongs to the request that made it: a release of
		// another request does not touch it.
		this.claimGeneration = requestGeneration;
		this.recoveries.set(
			requestGeneration,
			(this.recoveries.get(requestGeneration) ?? 0) + 1,
		);
		return true;
	}

	/**
	 * Release the claim of a continuation that was not sent.
	 *
	 * The claim belongs to the run: a continuation that the dispatch refused
	 * never left, so the run may claim one again. The budget of the request
	 * counts the continuations that were sent, so one that did not leave
	 * does not spend it.
	 */
	releaseRecovery(requestGeneration: number): void {
		// The claim of another request is not released: a dispatch that
		// failed belongs to the request that claimed it.
		if (this.claimGeneration !== requestGeneration) return;
		this.recovered = false;
		this.claimGeneration = undefined;
		const sent = this.recoveries.get(requestGeneration) ?? 0;
		if (sent > 0) this.recoveries.set(requestGeneration, sent - 1);
	}

	/**
	 * The number of the continuations that a request received.
	 */
	recoveriesOf(requestGeneration: number): number {
		return this.recoveries.get(requestGeneration) ?? 0;
	}

	/**
	 * Is the budget of the continuations of the request spent?
	 */
	budgetSpent(requestGeneration: number): boolean {
		return this.recoveriesOf(requestGeneration) >= MALFORMED_FRAMING_MAX_RECOVERIES;
	}

	/**
	 * Forget the run.
	 *
	 * A new request is a new run: the state of the old run does not belong
	 * to it, and the claim of the continuation goes with it. The budget
	 * belongs to the request, so it stays.
	 */
	resetRun(): void {
		this.live = undefined;
		this.recovered = false;
		this.claimGeneration = undefined;
		this.clearStreamStop();
	}

	/**
	 * Forget everything.
	 *
	 * A new session has a new transcript: the framing of the old session is
	 * not in it, and the request that the old session answered is not the
	 * request of the new one.
	 */
	reset(): void {
		this.resetRun();
		this.recoveries.clear();
		this.requestGeneration = 0;
	}
}
