/**
 * The request that a message of the human carries when Pi delivers it.
 *
 * Pi reports the input of the human before the message arrives, and a
 * message that is queued while a run goes is drained inside that run: the
 * message of a request arrives later than the request itself, and the
 * order of the arrivals is the order of the accepts.
 *
 * The generation of a request is the identity of that request, so a
 * delivered message has to be told apart from a request that the human
 * wrote later and that Pi has not delivered yet. Two prompts can wait in
 * the queue of Pi at the same time, and the message that arrives first
 * is the one that Pi delivered first: Pi drains the steering queue
 * before the follow-up queue.
 *
 * The tracker holds that association: the accept remembers the generation
 * with the words of the message, and the delivery takes it back. A message
 * that no accept names carries no request of its own, and the request that
 * the run answers stays what it is.
 *
 * Pi can return the messages of its queue to the editor without delivering
 * them, and no event tells the harness. Pi clears both of its queues at
 * once, and it reports an input before it queues it: when an input arrives
 * and the queue of Pi is empty, no message that was queued before it can
 * still arrive. Those entries are withdrawn then. While Pi still holds a
 * message, every entry stays, because two messages of the same words can
 * wait at the same time and Pi delivers both.
 */

/**
 * A request that was accepted and whose message has not arrived yet.
 */
interface PendingRequest {
	/**
	 * The generation of the request.
	 *
	 * A message that carries no request has no generation: the message of
	 * the harness that starts no request names no request of its own.
	 */
	generation: number | undefined;
	/**
	 * The words of the message that carries the request.
	 *
	 * A request that the harness starts has no known words: the message
	 * that carries it is written after the request began.
	 */
	text?: string;
	/**
	 * The queue the message waits in until Pi delivers it.
	 *
	 * Pi drains the steering queue before the follow-up queue, and the
	 * delivery of a message follows that order.
	 */
	queue: DeliveryQueue;
	/**
	 * Pi may write other words before it delivers the message.
	 *
	 * Pi expands a skill command and a prompt template before it queues
	 * the message (agent-session.js:992-994), so the words that arrive are
	 * not the words that the harness wrote. A prompt that begins with a
	 * slash may be expanded in that way.
	 */
	expandable: boolean;
	/**
	 * The human wrote the message while a run was going, so it waits in
	 * the queue of Pi. A prompt that starts a run never enters that queue,
	 * and an empty queue says nothing about it.
	 */
	queued: boolean;
	/**
	 * The human wrote the message while no run was going, so it starts a
	 * run. Pi can refuse such a prompt, for example when the login of the
	 * provider is not valid, and it does not tell the harness.
	 */
	startsRun: boolean;
}

/**
 * The words of a message that Pi may write otherwise.
 *
 * Pi expands a skill command ("/skill:name") and a prompt template
 * ("/name") before it queues the message, and both begin with a slash.
 * A prompt that begins with something else arrives with the words that
 * the harness wrote.
 */
function mayExpand(text: string): boolean {
	return text.startsWith("/");
}

/**
 * The queue a message waits in until Pi delivers it.
 *
 * Pi drains the steering queue before the follow-up queue, and it takes
 * the first message of the same words from the queue it checks. The
 * tracker follows the same rule, so two messages of the same words are
 * attributed to the request that Pi delivered first.
 */
export type DeliveryQueue = "steer" | "followUp";

/**
 * The requests that wait for their message.
 */
export class DeliveredRequestTracker {
	/** The accepts that wait for their message. */
	private pending: PendingRequest[] = [];
	/** The history of the session is bounded, so the memory of it is too. */
	private readonly limit: number;

	constructor(limit = 100) {
		this.limit = limit;
	}

	/**
	 * A request was accepted: its message arrives later.
	 *
	 * The words of the message name the request when they are known: the
	 * input of the human carries them, and Pi delivers the message with
	 * them. A request that the harness starts has no known words, because
	 * the message that carries it is written after the request began.
	 *
	 * The words of a request that was accepted without them can be named
	 * later: the accept that waits for the message of that request takes
	 * them, so the request keeps one message and not two. Words that are
	 * empty are words: only the absence of words (undefined) says that
	 * the harness does not know the message.
	 *
	 * The queue is the queue the message waits in: Pi drains the steering
	 * queue before the follow-up queue, and the rule of the delivery
	 * follows that order. A prompt that starts a run waits in no queue,
	 * and its queue is left out.
	 */
	accept(generation: number, text?: string, queue?: DeliveryQueue): void {
		if (text !== undefined) {
			// The words of the message name the request that waits for
			// them: the request keeps one message and not two, and the
			// queue of the message is the one that the seam knows.
			const unnamed = this.pending.findIndex(
				(entry) => entry.generation === generation && entry.text === undefined,
			);
			if (unnamed >= 0) {
				const entry = this.pending[unnamed];
				entry.text = text;
				entry.queue = queue ?? "steer";
				entry.expandable = mayExpand(text);
				entry.queued = queue !== undefined;
				entry.startsRun = queue === undefined;
				return;
			}
		}
		const entry = this.entry(generation, text, queue ?? "steer");
		entry.queued = queue !== undefined;
		entry.startsRun = text !== undefined && queue === undefined;
		this.push(entry);
	}

	/**
	 * The harness queued a message of its own.
	 *
	 * The message carries the request that waits for its words: the
	 * harness writes the message of the request right after it begins it,
	 * so the oldest request without words of that generation is the one
	 * that the message carries.
	 *
	 * A message that no request waits for carries no request: it is
	 * recorded as it is, so that its delivery names no request and does
	 * not take the message of another request.
	 */
	noteQueuedMessage(text: string, queue: DeliveryQueue, generation: number): void {
		const unnamed = this.pending.findIndex(
			(entry) => entry.generation === generation && entry.text === undefined,
		);
		if (unnamed >= 0) {
			const entry = this.pending[unnamed];
			entry.text = text;
			entry.queue = queue;
			entry.expandable = mayExpand(text);
			return;
		}
		this.push(this.entry(undefined, text, queue));
	}

	/**
	 * An input arrived and the queue of Pi is empty: the messages of the
	 * human that waited in it were returned to the editor.
	 *
	 * The caller must have seen the empty queue. A message that Pi still
	 * holds will be delivered, and its entry has to stay.
	 */
	withdrawQueued(): void {
		this.pending = this.pending.filter((entry) => !entry.queued);
	}

	/**
	 * The human wrote these words and the queue of Pi is empty: an entry
	 * that waits for the same words belongs to a message that never
	 * arrived, for example a prompt that Pi refused to start.
	 *
	 * Such an entry would win the delivery of the prompt that the human
	 * writes now, and the recovery of the next leak would be refused as
	 * the work of an old request. The caller must have seen the empty
	 * queue, for the same reason as in withdrawQueued.
	 */
	withdrawRewritten(text: string): void {
		this.pending = this.pending.filter((entry) => entry.text !== text);
	}

	/**
	 * The harness sends these words and the queue of Pi is empty: an older
	 * entry of the same words belongs to a message that never arrived.
	 *
	 * The harness notes its message before Pi reports the input, so the
	 * newest entry of these words is the message that is on its way and it
	 * stays. Other words stay as well: two messages of a channel can be
	 * sent in one moment, and the first one is then not in the queue yet.
	 */
	withdrawOlderCopies(text: string): void {
		const newest = this.pending
			.map((entry) => entry.text)
			.lastIndexOf(text);
		this.pending = this.pending.filter(
			(entry, index) => entry.text !== text || index === newest,
		);
	}

	/**
	 * Pi delivered a message: the generation of the request it carries.
	 *
	 * Pi checks the steering queue first and removes the first message of
	 * the same words from it, and it checks the follow-up queue only when
	 * the steering queue holds no message of those words. The tracker
	 * takes the request in the same order, so two messages of the same
	 * words are attributed to the requests that Pi delivered in that
	 * order.
	 *
	 * Inside one queue the words of the message decide before a guess
	 * about expanded words. Between the queues the order of Pi decides: a
	 * follow-up is delivered only when no steering message waits, so a
	 * steering message whose words Pi may have changed comes before a
	 * follow-up, also when the follow-up carries exactly these words.
	 *
	 * A request that the harness started carries no words: the message
	 * that arrives without a name takes the oldest of them, because the
	 * harness writes the message of the request right after it begins it.
	 *
	 * A message that no accept names carries no request: the answer is
	 * undefined, and the request that the run answers stays what it is.
	 */
	generationOf(text: string): number | undefined {
		// The words that Pi delivers name the request.
		for (const queue of ["steer", "followUp"] as const) {
			const exact = this.pending.findIndex(
				(entry) =>
					entry.queue === queue &&
					entry.text !== undefined &&
					entry.text === text,
			);
			if (exact >= 0) {
				return this.take(exact);
			}
			if (queue === "followUp") break;
			// A prompt that starts a run arrives before the messages that
			// were queued after it, so the oldest of them is the one.
			const steering = (entry: PendingRequest) =>
				entry.queue === "steer" && entry.expandable;
			if (this.pending.some((entry) => steering(entry) && entry.queued)) {
				const waiting = this.pending.findIndex(steering);
				return this.take(waiting);
			}
		}
		// The words of the message are not the words the harness wrote:
		// Pi expands a skill command and a prompt template before it
		// queues the message. The request that waits in the steering
		// queue with words that Pi may change carries it before the one
		// that waits in the follow-up queue, because Pi drains the
		// steering queue first.
		for (const queue of ["steer", "followUp"] as const) {
			const expanded = this.pending.findIndex(
				(entry) => entry.queue === queue && entry.expandable,
			);
			if (expanded >= 0) {
				return this.take(expanded);
			}
		}
		// The words of the message are not the words the harness wrote
		// and the harness does not know that Pi changes them: the oldest
		// request that waits without words carries it.
		const unnamed = this.pending.findIndex((entry) => entry.text === undefined);
		if (unnamed < 0) return undefined;
		return this.take(unnamed);
	}

	/**
	 * Take the entry of a delivered message.
	 *
	 * A prompt that starts a run arrives before everything that was written
	 * after it. When a later message arrives first, Pi refused that prompt,
	 * and a template of it must not claim the message of another request.
	 * An entry without a template claims nothing but its own words, so it
	 * stays.
	 */
	private take(index: number): number | undefined {
		const { generation } = this.pending[index];
		this.pending = this.pending.filter(
			(entry, position) =>
				position !== index &&
				!(position < index && entry.startsRun && entry.expandable),
		);
		return generation;
	}

	/**
	 * A message of the tracker: its request and its words.
	 */
	private entry(
		generation: number | undefined,
		text: string | undefined,
		queue: DeliveryQueue,
	): PendingRequest {
		const entry: PendingRequest = {
			generation,
			queue,
			expandable: false,
			queued: false,
			startsRun: false,
		};
		if (text !== undefined) {
			entry.text = text;
			entry.expandable = mayExpand(text);
		}
		return entry;
	}

	/**
	 * A message waits for its delivery, and the history of the session is
	 * bounded, so the memory of it is bounded as well: a request that is
	 * long past cannot be the one that arrives now.
	 */
	private push(entry: PendingRequest): void {
		this.pending.push(entry);
		while (this.pending.length > this.limit) this.pending.shift();
	}

	/**
	 * The session was replaced: the requests that wait for their message
	 * are history.
	 */
	reset(): void {
		this.pending = [];
	}
}
