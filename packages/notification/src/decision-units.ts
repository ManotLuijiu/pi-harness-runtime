/**
 * The decision units of a message.
 *
 * A message that mixes a decision with the rest of the work holds more
 * than one decision: "say the word and I repair the receiver race" beside
 * "commit them or leave them in the index" beside a blocker that waits for
 * the owner. The controller of the pending question reads one question at a
 * time, so it never sees the other decisions of such a message, and the
 * risk and the authorization of the whole message fall over every unit.
 *
 * This module extracts the units of a message separately. Every unit owns
 * its own span, its own concrete action, its own alternatives, its own
 * local context and its own kind, so that the authorization and the risk
 * of a unit are decided on the action of that unit and not on a sentence
 * of another one.
 *
 * The extraction is bounded: the text that is read is capped, the number
 * of the units is capped, and every scan is linear.
 */

import { extractAlternatives } from "./alternatives.js";

/** The kind of a decision unit. */
export type DecisionUnitKind = "choice" | "approval" | "clarification";

/** A decision of a message, with everything that belongs to it. */
export interface DecisionUnit {
	/**
	 * The stable id of the unit.
	 *
	 * The id is derived from the text of the unit, so the same decision
	 * keeps its id across a reload and across the turns of a session. The
	 * session and the request generation scope it further.
	 */
	id: string;
	/** The kind of the decision. */
	kind: DecisionUnitKind;
	/** The sentence that carries the decision. */
	text: string;
	/** The span of the sentence in the message. */
	span: { start: number; end: number };
	/**
	 * The concrete action the unit is about.
	 *
	 * An action is never empty: a unit without an action is not a
	 * decision, it is a remark.
	 */
	action: string;
	/** The explicit alternatives of the unit (a choice has two). */
	alternatives: string[];
	/** The local context of the unit: the section it lives in. */
	context: string;
	/** The heading of the section the unit lives in. */
	section?: string;
	/** Did the unit carry a question mark? */
	explicit: boolean;
	/**
	 * The recommendation that belongs to the unit.
	 *
	 * A recommendation is a suggestion, not an authorization: the
	 * authorization of a unit is decided on the action and on the rules
	 * that cover it, never on a recommendation.
	 */
	recommendation?: string;
	/** The conditions under which the recommendation holds. */
	conditions?: string[];
	/** The generation of the request the unit belongs to. */
	requestGeneration?: number;
	/** The Todo items the unit is about. */
	relatedTodoIds?: number[];
	/** The durable issues the unit is about. */
	relatedIssueIds?: string[];
	/**
	 * The grounding of the action.
	 *
	 * "grounded" means that the action names its own target. "ambiguous"
	 * means that the action uses a reference ("them") and the files of the
	 * section may resolve it. "unresolved" means that an ambiguous
	 * reference has no file to resolve it: the uncertainty is preserved
	 * instead of a guess.
	 */
	grounding?: "grounded" | "ambiguous" | "unresolved";
	/** The files of the section that may resolve an ambiguous reference. */
	contextFiles?: string[];
}

/** The bounds of the extraction. */
export interface DecisionUnitOptions {
	/** The longest text that is read. */
	maxTextLength?: number;
	/** The most units that are returned. */
	limit?: number;
}

/** The longest text that is read. */
const MAX_TEXT_LENGTH = 20_000;

/** The most units that are returned. */
const MAX_UNITS = 32;

/** The longest action that is kept. */
const MAX_ACTION_LENGTH = 240;

/** The longest context that is kept. */
const MAX_CONTEXT_LENGTH = 600;

/**
 * The stems of an implicit ask.
 *
 * An ask without a question mark is still a decision: "say the word and I
 * repair the receiver race" waits for the same answer as a question. The
 * stems name the ask and the action that follows them.
 */
const IMPLICIT_ASKS: Array<{ pattern: RegExp; action: RegExp }> = [
	{ pattern: /\bsay the word\b/i, action: /\bsay the word\b[^.]*?\b(?:and|then)\s+(?:i|we)\b\s*(.+)/i },
	{
		pattern: /\bawait(?:s|ing)?\s+your\s+(?:decision|approval|answer|call|confirmation)\b/i,
		action: /\b(?:i|we)\s+(?:will|would|can|should)\s+(.+)/i,
	},
	{
		pattern: /\b(?:needs?|requires?|waits? for|waiting for)\s+your\s+(?:decision|approval|answer|call|confirmation)\b/i,
		action: /\b(?:i|we)\s+(?:will|would|can|should)\s+(.+)/i,
	},
	{ pattern: /\byour call\b/i, action: /\b(?:i|we)\s+(?:will|would|can|should)\s+(.+)/i },
	{ pattern: /\blet me know whether\b/i, action: /\b(?:i|we)\s+(?:will|would|can|should)\s+(.+)/i },
];

/**
 * The stems of an approval.
 *
 * The same stems as the controller of the pending question, so a unit and
 * the question of the controller never disagree about the kind.
 */
const APPROVAL_STEMS: RegExp[] = [
	/\bwant me to\b/i,
	/\bwould you like me to\b/i,
	/\bshall i\b/i,
	/\bshould i\b/i,
	/\bshould we\b/i,
	/\bdo you want me to\b/i,
	/\bcan i (?:start|proceed|add|implement)\b/i,
	/\bmay i\b/i,
];

/**
 * The patterns of a missing-fact question.
 *
 * A question that asks for a fact that the agent does not have is a
 * clarification: the answer is not a choice between two actions.
 */
const CLARIFICATION_PATTERNS: RegExp[] = [
	/\bdo you mean\b/i,
	/\bwhich (?:one|option|approach)\b/i,
	/\bshould i use\b/i,
	/\bprefers?\b/i,
];

/**
 * The stems of a choice.
 *
 * A choice names two concrete alternatives. The stem may sit anywhere in
 * the sentence: "commit them or leave them in the index" has no approval
 * stem and no comma, and it is a choice all the same.
 */
const CHOICE_STEMS: RegExp[] = [
	/\b(?:do you want|do you prefer|would you like|should i|shall i|can i|could i|which)\b[^?]*\bor\b/i,
	/\beither\b[^?]*\bor\b/i,
];

/** Is the character whitespace? */
function isSpace(character: string | undefined): boolean {
	return typeof character === "string" && /\s/.test(character);
}

/** The hash of a text, as a short stable string. */
function hashOf(text: string): string {
	let hash = 0x811c9dc5;
	for (let index = 0; index < text.length; index += 1) {
		hash ^= text.charCodeAt(index);
		hash = Math.imul(hash, 0x01000193) >>> 0;
	}
	return hash.toString(36);
}

/** The normalized form of a text, for the hash of the id. */
function normalize(text: string): string {
	return text.toLowerCase().replace(/\s+/g, " ").trim();
}

/** A section of the message: a heading and the lines that belong to it. */
interface Section {
	/** The heading of the section. */
	heading?: string;
	/** The text of the section. */
	text: string;
	/** The offset of the section in the message. */
	offset: number;
}

/**
 * The sections of a message.
 *
 * A heading opens a section, and the items under the heading belong to it
 * until the next heading. The fenced code blocks are not a section: the
 * code of a report is never a decision.
 *
 * The items of a section are not sections of their own: the files that
 * sit beside a decision ("commit them") are the files of the section, and
 * a decision of one heading never reads the files of another heading.
 */
function sectionsOf(text: string): Section[] {
	const sections: Section[] = [];
	let heading: string | undefined;
	let buffer: string[] = [];
	let bufferOffset = 0;
	let fenced = false;

	const flush = () => {
		const body = buffer.join("\n").trim();
		if (body.length > 0) {
			sections.push({ heading, text: body, offset: bufferOffset });
		}
		buffer = [];
	};

	let offset = 0;
	for (const line of text.split("\n")) {
		const lineOffset = offset;
		offset += line.length + 1;
		const trimmed = line.trim();
		const isFence = trimmed.startsWith("```") || trimmed.startsWith("~~~");
		if (isFence) {
			fenced = !fenced;
			flush();
			continue;
		}
		if (fenced) continue;

		const isHeading = /^#{1,6}\s+\S/.test(trimmed);
		if (isHeading) {
			flush();
			heading = trimmed.replace(/^#{1,6}\s+/, "");
			bufferOffset = lineOffset;
		} else if (buffer.length === 0) {
			bufferOffset = lineOffset;
		}
		buffer.push(line);
	}
	flush();
	return sections;
}

/** A candidate sentence of a section. */
interface Sentence {
	/** The text of the sentence. */
	text: string;
	/** The offset of the sentence in the message. */
	offset: number;
	/** Did the sentence end with a question mark? */
	explicit: boolean;
}

/**
 * The sentences of a section.
 *
 * A sentence ends at a question mark, at an exclamation mark, at a line
 * end or at a dot that a space follows, so a file name keeps its dot. A
 * sentence inside an unbalanced pair of double quotes is a quoted
 * example: it is not a decision.
 */
function sentencesOf(section: Section): Sentence[] {
	const sentences: Sentence[] = [];
	const text = section.text;
	let start = 0;
	let quotes = 0;

	for (let index = 0; index < text.length; index += 1) {
		const character = text[index];
		if (character === '"') quotes += 1;

		const ends =
			character === "?" ||
			character === "!" ||
			character === "\n" ||
			(character === "." &&
				(index + 1 >= text.length || isSpace(text[index + 1])));
		if (!ends) continue;

		const raw = text.slice(start, index + 1);
		const trimmed = raw.trim();
		if (trimmed.length > 0 && quotes % 2 === 0) {
			// The marker of a list item is not a part of the sentence, but
			// it counts for the span of the unit.
			const marker = trimmed.match(/^(?:\d+[.)]|[-*+])\s+/);
			const body = marker ? trimmed.slice(marker[0].length) : trimmed;
			if (body.length > 0) {
				sentences.push({
					text: body,
					offset:
						section.offset +
						start +
						raw.indexOf(trimmed) +
						(marker ? marker[0].length : 0),
					explicit: character === "?",
				});
			}
		}
		start = index + 1;
	}
	return sentences;
}

/**
 * The kind of a decision.
 *
 * A concrete action choice is a choice, even when it names no approval
 * stem: "commit them or leave them in the index" is a choice, and it is
 * not a missing-fact clarification.
 */
function kindOf(
	sentence: string,
	alternatives: string[],
	implicit: boolean,
): DecisionUnitKind {
	for (const pattern of CLARIFICATION_PATTERNS) {
		if (pattern.test(sentence)) return "clarification";
	}
	if (alternatives.length === 2) return "choice";
	// An implicit ask is an approval: the agent proposes an action and
	// waits for the word, even without a question mark.
	if (implicit) return "approval";
	for (const pattern of APPROVAL_STEMS) {
		if (pattern.test(sentence)) return "approval";
	}
	for (const pattern of CHOICE_STEMS) {
		if (pattern.test(sentence)) return "choice";
	}
	return "clarification";
}

/**
 * The concrete action of a decision.
 *
 * The action is what the decision is about: the first alternative of a
 * choice, the imperative of an ask, and the sentence itself when nothing
 * more precise is known.
 */
function actionOf(
	sentence: string,
	alternatives: string[],
	implicit: { action: RegExp } | undefined,
): string {
	if (alternatives.length > 0) return alternatives[0];
	if (implicit) {
		const match = sentence.match(implicit.action);
		if (match?.[1]) return match[1].trim().slice(0, MAX_ACTION_LENGTH);
	}
	return sentence
		.replace(/\s*[?!.]+\s*$/, "")
		.trim()
		.slice(0, MAX_ACTION_LENGTH);
}

/**
 * The references that name a target that the sentence does not name.
 *
 * "commit them" does not say what "them" is. The files of the section may
 * resolve it, and an unresolved reference keeps its uncertainty: a guess
 * is not a grounding.
 */
const AMBIGUOUS_REFERENCES =
	/\b(?:them|they|those|these|it|that|the same)\b/i;

/** The longest path-like token that is read. */
const MAX_PATH_LENGTH = 200;

/** The most files of a section that are read. */
const MAX_CONTEXT_FILES = 10;

/**
 * The files of a section.
 *
 * A path is a token that holds a slash and a dot ("deploy/x.sh") or that
 * ends with a known suffix. The files are the candidates that resolve an
 * ambiguous reference of the section, not a claim about the action.
 */
function filesOf(section: string): string[] {
	const files: string[] = [];
	const seen = new Set<string>();
	const tokens = section.match(/[\w./@-]+/g) ?? [];
	for (const token of tokens) {
		if (token.length > MAX_PATH_LENGTH) continue;
		const looksLikePath =
			(token.includes("/") && token.includes(".")) ||
			/\.(?:ts|tsx|js|mjs|cjs|sh|md|json|yaml|yml|toml)$/.test(token);
		if (!looksLikePath) continue;
		if (seen.has(token)) continue;
		seen.add(token);
		files.push(token);
		if (files.length >= MAX_CONTEXT_FILES) break;
	}
	return files;
}

/**
 * The grounding of an action.
 *
 * The action names its own target, or it uses a reference that the files
 * of the section may resolve, or it stays unresolved.
 */
function groundingOf(
	action: string,
	section: string,
): {
	grounding: "grounded" | "ambiguous" | "unresolved";
	contextFiles: string[];
} {
	const files = filesOf(section);
	if (!AMBIGUOUS_REFERENCES.test(action)) {
		return { grounding: "grounded", contextFiles: files };
	}
	return {
		grounding: files.length > 0 ? "ambiguous" : "unresolved",
		contextFiles: files,
	};
}

/** The words that ask the reader for something. */
const ASKS_THE_READER =
	/\b(?:i|we|you|your|us|me|my|should|shall|may|can|could|would|want|prefer|which|approve|confirm|ok|okay|proceed|continue|go ahead)\b/i;

/** An instruction to the reader that follows a question: "Reply by 3 p.m." */
const INSTRUCTS_THE_READER =
	/^(?:please|reply|answer|respond|tell|let|say|choose|pick|select|decide|check|send|type|enter|press|click|tap|give|provide|specify|advise|note|waiting|awaiting|yes\s*(?:\/|or)\s*no)\b/i;

/** The text answers the question itself: "Yes, staging is offline." */
const ANSWERED_WITH_YES_OR_NO = /^(?:yes|no)\s*[,.;:\u2013\u2014]/i;

/** The text lists the possible answers: "Yes, no, or partially complete." */
const LISTS_THE_ANSWERS =
	/^(?:yes|no)\b(?:[^.!?]*\bor\b|\s*[,;:]\s*(?:yes|no)\s*(?:[,;.!?]|$))/i;

/** The line is an item of a list or a heading. */
const LIST_ITEM_OR_HEADING = /^\s*(?:[-*+\u2022]|#{1,6}|\d+[.)])\s/;

/** A letter of a script whose words the patterns above cannot read. */
const NON_LATIN_LETTER = /[^\P{L}\p{Script=Latin}]/u;

/**
 * A question that the agent asks itself and not the human.
 *
 * A report carries such questions as asides ("the test files (do they prove
 * the behaviour?)") and as list items that it answers on the same line ("- Is
 * it a defect? The guard says so."). Nobody can answer them, so a wait for the
 * answer would hold the work for nothing.
 *
 * The rule is narrow on purpose: a question that speaks to the reader, and a
 * question in a script that the rule cannot read, always count as real.
 *
 * @param text the message
 * @param start where the sentence of the question starts
 * @param end the position of its question mark
 */
export function isRhetoricalQuestion(
	text: string,
	start: number,
	end: number,
): boolean {
	const sentence = text.slice(start, end + 1);
	if (ASKS_THE_READER.test(sentence) || NON_LATIN_LETTER.test(sentence)) {
		return false;
	}
	const lineStart = text.lastIndexOf("\n", end) + 1;
	const nextLine = text.indexOf("\n", end);
	const before = text.slice(lineStart, end);
	const opened = before.split("(").length - before.split(")").length;
	if (opened > 0) return true;
	const after = text
		.slice(end + 1, nextLine === -1 ? text.length : nextLine)
		.replace(/^[\s*_`]+/, "");
	return (
		(LIST_ITEM_OR_HEADING.test(before) || ANSWERED_WITH_YES_OR_NO.test(after)) &&
		/^[\p{Lu}\d]/u.test(after) &&
		!after.includes("?") &&
		!INSTRUCTS_THE_READER.test(after) &&
		!LISTS_THE_ANSWERS.test(after) &&
		!ASKS_THE_READER.test(after)
	);
}

/**
 * The decision units of a message.
 *
 * The units come back in the order of the message, each one with its own
 * span, its own action, its own alternatives and its own local context.
 * A message without a decision yields no unit: the outcome of a message
 * that asks nothing is a real outcome and not a failure.
 */
export function extractDecisionUnits(
	text: string,
	options?: DecisionUnitOptions,
): DecisionUnit[] {
	if (typeof text !== "string" || text.trim().length === 0) return [];
	const limit = Math.max(1, options?.limit ?? MAX_UNITS);
	const maxTextLength = Math.max(1, options?.maxTextLength ?? MAX_TEXT_LENGTH);
	const bounded = text.slice(0, maxTextLength);

	const units: DecisionUnit[] = [];
	for (const section of sectionsOf(bounded)) {
		for (const sentence of sentencesOf(section)) {
			if (units.length >= limit) return units;

			const alternatives = extractAlternatives(sentence.text);
			const implicit = IMPLICIT_ASKS.find((ask) => ask.pattern.test(sentence.text));
			// An explicit question is a decision; an implicit ask is one as
			// well; a sentence without either is a remark.
			if (!sentence.explicit && !implicit) continue;
			// A question that the agent asks itself is a remark as well.
			if (
				sentence.explicit &&
				isRhetoricalQuestion(
					bounded,
					sentence.offset,
					bounded.indexOf("?", sentence.offset),
				)
			) {
				continue;
			}

			const kind = kindOf(sentence.text, alternatives, implicit !== undefined);
			const action = actionOf(sentence.text, alternatives, implicit);
			if (action.length === 0) continue;

			const normalized = normalize(`${kind}|${section.heading ?? ""}|${sentence.text}`);
			const grounding = groundingOf(action, section.text);
			units.push({
				id: `du-${hashOf(normalized)}`,
				kind,
				text: sentence.text,
				span: {
					start: sentence.offset,
					end: sentence.offset + sentence.text.length,
				},
				action,
				alternatives,
				context: section.text.slice(0, MAX_CONTEXT_LENGTH),
				section: section.heading,
				explicit: sentence.explicit,
				grounding: grounding.grounding,
				contextFiles: grounding.contextFiles,
			});
		}
	}
	return units;
}

/**
 * The decision units that carry a concrete action choice.
 *
 * A choice is the decision that a model may take without the owner: the
 * alternatives are known, so the decision is a selection and not a
 * question.
 */
export function choiceUnits(units: readonly DecisionUnit[]): DecisionUnit[] {
	return units.filter((unit) => unit.kind === "choice" && unit.alternatives.length === 2);
}
