/**
 * The answer of the session to a handoff.
 *
 * A sender that asks a question needs the words of the answer and not only
 * the state of the work. The session answers with the last message of its
 * run, so the tracker connects that message with the handoff that asked.
 *
 * The rules:
 *
 * - The capture starts when the text of the handoff arrives in the session,
 *   and not when it was sent: a message that never arrived has no answer.
 * - A message of the human ends the capture. What the session says to the
 *   human after that belongs to the human and never reaches the sender.
 * - The answer is final when the run settled. Until then the words of the
 *   session are the words of a work that goes on.
 * - Handoffs that arrive together, with no word of the session in between,
 *   share the answer: the session answered all of them at once.
 */

/** The longest answer that travels back, in characters. */
export const HANDOFF_ANSWER_MAX_LENGTH = 20_000;

/** The handoffs that are remembered: the history of a session is bounded. */
const HANDOFF_ANSWER_HISTORY = 100;

/** What the session said about a handoff. */
export interface HandoffAnswer {
	/** Is the run that works on the handoff over? */
	settled: boolean;
	/** The last words of the session, when it said something. */
	text?: string;
}

/** The origin of a message that arrives in the session. */
export interface ArrivingMessage {
	role?: string;
	text: string;
	/** Did the harness write the message? */
	fromHarness?: boolean;
}

/** The tracker of the answers of the session. */
export class HandoffAnswerTracker {
	/** The texts that were sent and that did not arrive yet. */
	private readonly sent = new Map<string, string>();
	private readonly answers = new Map<string, HandoffAnswer>();
	/** The handoffs that the run answers now. */
	private current: string[] = [];
	/** Did the session speak since the last handoff arrived? */
	private spoke = false;

	/** Remember the text of a handoff that is sent into the session. */
	noteDelivery(handoffId: string, text: string): void {
		this.sent.set(text, handoffId);
		trim(this.sent);
	}

	/** Forget a delivery that failed. */
	forgetDelivery(text: string): void {
		this.sent.delete(text);
	}

	/** Read a message of the session that is finished. */
	noteMessage(message: ArrivingMessage): void {
		if (message.role === "user") {
			this.noteUserMessage(message);
			return;
		}
		if (message.role !== "assistant" || this.current.length === 0) return;
		this.spoke = true;
		const text = message.text.trim();
		for (const id of this.current) {
			const previous = this.answers.get(id);
			this.answers.set(id, {
				// The words of a continuation reopen the answer.
				settled: false,
				text: text ? bounded(text) : previous?.text,
			});
		}
	}

	/** The run settled: the words of the session are its answer. */
	noteSettled(): void {
		for (const id of this.current) this.settle(id);
	}

	/** The answer to a handoff, when the session received the handoff. */
	answerOf(handoffId: string): HandoffAnswer | undefined {
		return this.answers.get(handoffId);
	}

	private noteUserMessage(message: ArrivingMessage): void {
		const handoffId = this.sent.get(message.text);
		if (handoffId !== undefined) {
			this.sent.delete(message.text);
			if (this.spoke) this.close();
			this.current.push(handoffId);
			this.answers.set(handoffId, { settled: false });
			trim(this.answers);
			return;
		}
		// A reminder of the harness continues the work of the handoff.
		if (message.fromHarness) return;
		this.close();
	}

	/** End the capture: the words that follow belong to somebody else. */
	private close(): void {
		for (const id of this.current) this.settle(id);
		this.current = [];
		this.spoke = false;
	}

	private settle(handoffId: string): void {
		const answer = this.answers.get(handoffId);
		if (answer) this.answers.set(handoffId, { ...answer, settled: true });
	}
}

/** The words of a message, without its thoughts and its tool calls. */
export function spokenText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter(
			(part): part is { type: "text"; text: string } =>
				typeof part === "object" &&
				part !== null &&
				(part as { type?: unknown }).type === "text" &&
				typeof (part as { text?: unknown }).text === "string",
		)
		.map((part) => part.text)
		.join("\n");
}

function bounded(text: string): string {
	if (text.length <= HANDOFF_ANSWER_MAX_LENGTH) return text;
	return `${text.slice(0, HANDOFF_ANSWER_MAX_LENGTH)}\n[the answer was cut at ${HANDOFF_ANSWER_MAX_LENGTH} characters]`;
}

function trim(map: Map<string, unknown>): void {
	for (const key of map.keys()) {
		if (map.size <= HANDOFF_ANSWER_HISTORY) return;
		map.delete(key);
	}
}
