/**
 * The boundary between a message of the human and a message of the harness.
 *
 * Pi sends the messages of the harness with `sendUserMessage`, and the
 * message that arrives carries nothing but its text: the source of the
 * prompt is not part of the message, and the `input` event of Pi cannot tell
 * a message of the harness from a message that a channel relayed - every
 * `sendUserMessage` of an extension carries the source `extension`.
 *
 * The origin of a message is therefore decided where the message is sent.
 * The harness has two seams, one for the messages that it writes itself and
 * one for the words of the human that a channel relays, and the text of the
 * message is the evidence that connects the send to the arrival.
 *
 * The boundary matters. A message of the harness is not an answer of the
 * human: it must not close a pending question, it must not end a wait and it
 * must not count as the activity of the human. A reminder of the harness that
 * closes the question of the agent would leave the question without a
 * decision, and the wait would end without the human ever answering.
 *
 * The words of the human keep their precedence. A message that the human
 * types in Pi is remembered when Pi reports the input, and a message that
 * the human relays through a channel is remembered by the seam that relays
 * it: a message of the human that repeats the words of the harness is the
 * message of the human.
 */

import { ownerIntentOf } from "./resume-control.ts";

/** The origin of a message that reaches Pi. */
export type MessageOrigin = "harness" | "human";

/**
 * The texts of the harness messages that are known by their content.
 *
 * The list is the fallback for a message whose text was never noted: a
 * package of the harness sends the instruction that asks the agent to record
 * its work, and that message is the message of the harness that arrives most
 * often. The texts are long and distinctive, so a message of the human is
 * never mistaken for one of them.
 */
const KNOWN_HARNESS_TEXTS = [
	"Please record the work of this request in the task list",
	"Please add all tasks to task list todo",
];

/** A send that waits for the message it produced. */
interface ProvenanceRecord {
	/** The text of the message. */
	text: string;
	/** The origin of the message. */
	origin: MessageOrigin;
}

/** The boundary between the messages of the human and the messages of the harness. */
export interface MessageProvenance {
	/** Remember a message that the harness writes itself. */
	noteHarness(text: string): void;
	/** Remember a message that carries the words of the human. */
	noteHuman(text: string): void;
	/** The origin of the message that arrives. */
	originOf(text: string): MessageOrigin;
	/** Is this text the text of a message of the harness? */
	isHarnessText(text: string): boolean;
	/**
	 * The newest message that the human wrote.
	 *
	 * It is the instruction of the human that is running: a message of the
	 * human ends a wait, so while a question waits, the newest message of
	 * the human is the instruction that started the work.
	 */
	lastHumanText(): string | undefined;
}

/**
 * The messages that the harness sent, remembered until they arrive.
 *
 * The remembers are bounded: a message that is long past cannot be the
 * message that arrives now, and the history of a session is bounded as well.
 */
export function createMessageProvenance(limit = 100): MessageProvenance {
	/** The sends that wait for their message, in the order they were made. */
	const pending: ProvenanceRecord[] = [];
	/** The texts that the harness wrote, for the history of a session. */
	const harnessTexts: string[] = [];
	/** The texts that the human wrote, for the history of a session. */
	const humanTexts: string[] = [];

	const remember = (text: string, origin: MessageOrigin): void => {
		if (!text) return;
		pending.push({ text, origin });
		while (pending.length > limit) pending.shift();
		const history = origin === "harness" ? harnessTexts : humanTexts;
		history.push(text);
		while (history.length > limit) history.shift();
	};

	return {
		noteHarness(text: string): void {
			remember(text, "harness");
		},
		noteHuman(text: string): void {
			remember(text, "human");
		},
		originOf(text: string): MessageOrigin {
			if (!text) return "human";
			// The oldest send of this text is the one that arrives first:
			// the sends and the arrivals keep the same order.
			const index = pending.findIndex((record) => record.text === text);
			if (index >= 0) {
				const [record] = pending.splice(index, 1);
				return record.origin;
			}
			// A message that nobody noted is the message of the human,
			// unless its text is a text that the harness is known to send.
			return isKnownHarnessText(text) ? "harness" : "human";
		},
		isHarnessText(text: string): boolean {
			if (!text) return false;
			// The human has the precedence: a text that the human used is
			// the text of the human, also when the harness wrote it once.
			if (humanTexts.includes(text)) return false;
			if (harnessTexts.includes(text)) return true;
			return isKnownHarnessText(text);
		},
		lastHumanText(): string | undefined {
			for (let index = humanTexts.length - 1; index >= 0; index -= 1) {
				const text = humanTexts[index];
				if (text && text.trim()) return text;
			}
			return undefined;
		},
	};
}

/**
 * Is this text a text that the harness is known to send?
 *
 * The texts are long and distinctive, so the answer is a fact about the
 * message and not a guess about a short word of the human.
 *
 * A text that is wholly a block of the harness is a message of the
 * harness, even when the harness wrote it with new words: the block is
 * recognized by its own wording and not by a sentence of the owner that
 * mentions the words of the harness. A text that carries the words of the
 * owner around such a block is a message of the owner, because the intent
 * of the owner is never thrown away.
 */
function isKnownHarnessText(text: string): boolean {
	if (KNOWN_HARNESS_TEXTS.some((known) => text.includes(known))) return true;
	return ownerIntentOf(text).harnessOnly;
}

/**
 * The text of a message.
 *
 * The text is built the way the handler of the messages builds it, so that
 * the origin of a message and the message itself agree.
 */
export function harnessMessageText(content: unknown): string {
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		return content
			.map((part) =>
				typeof part === "object" && part !== null && "text" in part
					? String((part as { text?: unknown }).text ?? "")
					: "",
			)
			.join("\n");
	}
	return "";
}
