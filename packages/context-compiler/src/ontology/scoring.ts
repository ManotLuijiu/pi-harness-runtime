/**
 * Ontology Pilot - Scoring
 *
 * A correct answer earns credit only when its material claims have
 * supporting source locators. The score of an answer therefore needs four
 * things:
 *
 * - the claim has to be in the answer,
 * - no part of the answer may contradict the claim,
 * - a cited block of an allowed source has to carry the whole claim,
 * - and every citation has to name a block that exists and a source that the
 *   claims allow.
 *
 * A claim is carried by a passage when the passage holds every keyword of the
 * claim: a passage that names one part of a relation does not carry the
 * relation. A citation that names no block is an error of the answer, not a
 * citation that is silently dropped.
 *
 * An answer to an unanswerable question is false when it names a concrete
 * answer or when it does not say that the answer is not documented.
 */

import type { CorpusQuestion } from "./corpus.js";
import type { AnswerResult, ContextBlock } from "./answer.js";

/** The score of one claim. */
export interface ClaimScore {
	id: string;
	/** The answer names the claim. */
	asserted: boolean;
	/** The answer names the claim and a cited block carries it. */
	supported: boolean;
	/** The answer denies the claim. */
	contradicted: boolean;
	/** The blocks that carry the claim. */
	citations: string[];
}

/** The score of one answer. */
export interface AnswerScore {
	/** The answer is correct and correctly cited. */
	correct: boolean;
	/** The answer names the claims and cites a block that supports each of them. */
	answered: boolean;
	/** The score of every claim. */
	claims: ClaimScore[];
	/** The claims the answer makes without a supporting citation. */
	unsupportedClaims: number;
	/** The claims the answer denies. */
	contradictedClaims: number;
	/** The claims the answer does not make at all. */
	missingClaims: number;
	/** The claims the answer makes without a citation at all. */
	missingCitations: number;
	/** The citations that point outside the allowed sources or name no block. */
	wrongCitations: string[];
	/** The answer names a concrete answer to an unanswerable question. */
	falseAnswer: boolean;
	/** The answer does not say that the answer is not documented. */
	missingUnknownMarker: boolean;
}

/** Normalize a text for the comparison. */
function normalize(text: string): string {
	return text.toLowerCase();
}

/**
 * The words that deny a statement.
 *
 * A clause that holds every keyword of a claim and one of these words denies
 * the claim, so the answer contradicts it and a passage that holds the same
 * words does not carry the claim.
 */
const NEGATION =
	/\b(not|never|no|none|neither|nor|without|cannot|can't|doesn't|didn't|isn't|wasn't|hasn't|haven't|nobody|nothing|nowhere|unrelated|irrelevant)\b/;

/**
 * The words that say that the answer is not documented.
 *
 * A clause with one of these words states the absence of an answer, which
 * needs no source.
 */
const REFUSAL =
	/\b(not|no|none|never|nobody|nothing|cannot|can't|doesn't|didn't|isn't|wasn't|unknown|undocumented|unavailable|absent|missing|unrelated|irrelevant)\b/;

/**
 * The words that carry no meaning for the comparison.
 */
const STOPWORDS = new Set([
	"a", "an", "the", "this", "that", "these", "those", "it", "its", "is", "are",
	"was", "were", "be", "been", "being", "has", "have", "had", "do", "does",
	"did", "will", "would", "shall", "should", "may", "might", "must", "can",
	"could", "and", "or", "but", "if", "then", "than", "so", "as", "at", "by",
	"for", "from", "in", "into", "of", "on", "to", "with", "about", "per",
	"each", "every", "any", "all", "some", "there", "here", "which", "who",
	"whose", "when", "where", "why", "how", "what", "whom", "also", "only",
	"just", "more", "most", "less", "least", "up", "down", "out", "over",
	"under", "again", "further", "once", "because", "while", "during",
	"before", "after", "above", "below", "between", "both", "same", "other",
	"another", "such", "own", "very", "well", "we", "our", "us", "they",
	"their", "them", "he", "she", "his", "her", "i", "you", "your", "me",
	"my", "mine", "ours", "theirs", "not", "no", "never", "none", "neither",
	"nor", "without", "cannot", "nothing", "nobody", "nowhere",
]);

/**
 * The words that describe the documentation instead of the answer.
 *
 * A clause that only names the documentation carries no claim that a source
 * has to support.
 */
const DOCUMENTATION_WORDS = new Set([
	"document", "documents", "documented", "documentation", "mention",
	"mentions", "mentioned", "state", "states", "stated", "list", "lists",
	"listed", "show", "shows", "shown", "give", "gives", "given", "say",
	"says", "said", "name", "names", "named", "source", "sources", "file",
	"files", "path", "paths", "line", "lines", "section", "sections", "note",
	"notes", "excerpt", "quote", "quotes", "quoted", "page", "read", "reads",
	"reading", "see", "seen", "found", "find", "finds", "linked", "links",
	"link", "point", "points", "text", "passage", "answer", "answers",
	"citation", "citations", "cite", "cites", "cited", "block", "blocks",
	"locator", "locators", "reference", "references", "row", "rows",
]);

/**
 * The shape of the identifier of an entity, like `INC-18`.
 *
 * The identifiers are compared exactly: a stem would let `INC-1` carry
 * `INC-18`.
 */
const IDENTIFIER = /^[a-z]{2,}-\d+$/;

/** The identifiers that a text names. */
const IDENTIFIERS = /\b[a-z]{2,}-\d+\b/g;

/**
 * Split an answer into the clauses that carry its statements.
 *
 * A clause ends at a sentence boundary or at a contrastive connective, so
 * that a denial of one fact does not deny another fact of the same sentence.
 */
export function clauses(text: string): string[] {
	return text
		.split(
			/(?<=[.!?;])\s+|\n+|,\s*(?:and|but|so|although|however|though|whereas|yet)\b/gi,
		)
		.map((clause) => clause.trim())
		.filter((clause) => clause.length > 0);
}

/** A word of a text with its position. */
interface Word {
	word: string;
	start: number;
}

/**
 * The body of an answer, without the line of its citations.
 *
 * The line names the blocks that the answer used; it states no claim, so it
 * never needs a source of its own.
 */
function body(text: string): string {
	const at = text.search(/citations\s*:/i);
	return at === -1 ? text : text.slice(0, at);
}

/**
 * The words of a text with their positions.
 *
 * A path is one word, so that `docs/incidents/INC-18.md` is one token and
 * not a list of words.
 */
function words(text: string): Word[] {
	const found: Word[] = [];
	const pattern = /[A-Za-z0-9_][A-Za-z0-9_./-]*/g;
	let match: RegExpExecArray | null;
	while ((match = pattern.exec(text)) !== null) {
		// The pattern keeps the dots of a path, so the punctuation at the
		// end of a word is removed here: `cmp-4.` is the identifier `cmp-4`.
		const word = match[0].toLowerCase().replace(/[.,;:!?]+$/, "");
		if (word.length === 0) continue;
		found.push({ word, start: match.index });
	}
	return found;
}

/**
 * The stem of a word: the word without its ending.
 *
 * `affected` and `affects` share the stem `affect`, so a passage that says
 * `affected` carries a claim that says `affects`.
 */
function stem(word: string): string {
	if (word.endsWith("ed") && word.length > 4) return word.slice(0, -2);
	if (word.endsWith("es") && word.length > 4) return word.slice(0, -2);
	if (word.endsWith("s") && !word.endsWith("ss") && word.length > 3) {
		return word.slice(0, -1);
	}
	return word;
}

/** Two words carry the same meaning. */
function sameWord(left: string, right: string): boolean {
	if (left === right) return true;
	if (IDENTIFIER.test(left) || IDENTIFIER.test(right)) return false;
	const first = stem(left);
	const second = stem(right);
	if (first === second) return true;
	const shorter = first.length <= second.length ? first : second;
	const longer = first.length <= second.length ? second : first;
	return shorter.length >= 3 && longer.startsWith(shorter);
}

/** A text holds a term. */
function holds(text: string, term: string): boolean {
	const wanted = term.toLowerCase().trim();
	if (wanted.length === 0) return false;
	if (wanted.includes(" ")) return text.toLowerCase().includes(wanted);
	if (IDENTIFIER.test(wanted)) {
		return words(text).some((entry) => entry.word === wanted);
	}
	return words(text).some((entry) => sameWord(entry.word, wanted));
}

/** A text holds every term. */
function holdsAll(text: string, terms: string[]): boolean {
	return terms.every((term) => holds(text, term));
}

/**
 * A text denies a claim.
 *
 * A clause that names the whole claim and holds a word of denial denies it.
 */
function denies(text: string, terms: string[]): boolean {
	return clauses(text).some(
		(clause) => holdsAll(clause, terms) && NEGATION.test(clause),
	);
}

/**
 * A passage carries a claim.
 *
 * The passage has to hold every keyword of the claim and no clause that
 * names the whole claim may deny it. A passage that names the same words and
 * calls them unrelated carries nothing.
 */
function carries(passage: string, keywords: string[]): boolean {
	return holdsAll(passage, keywords) && !denies(passage, keywords);
}

/** The identifiers that a text names. */
function identifiers(text: string): string[] {
	return [...text.toLowerCase().matchAll(IDENTIFIERS)].map((match) => match[0]);
}

/**
 * Compile a pattern of a label.
 *
 * A pattern that does not compile never matches, so a broken label cannot
 * make a run fail.
 */
function safePattern(pattern: string): RegExp {
	try {
		return new RegExp(pattern, "i");
	} catch {
		return /(?!)/;
	}
}

/** The blocks an answer cites and the citation ids that name no block. */
export function citedBlocks(
	answer: AnswerResult,
	blocks: ContextBlock[],
): { blocks: ContextBlock[]; unknown: string[] } {
	const byId = new Map(blocks.map((block) => [block.id, block]));
	const cited: ContextBlock[] = [];
	const unknown: string[] = [];
	for (const id of answer.citations) {
		const block = byId.get(id);
		if (block === undefined) {
			unknown.push(id);
			continue;
		}
		cited.push(block);
	}
	return { blocks: cited, unknown };
}

/**
 * Score an answer against the labels of its question.
 */
export function scoreAnswer(
	question: CorpusQuestion,
	answer: AnswerResult,
	blocks: ContextBlock[],
): AnswerScore {
	const { blocks: cited, unknown } = citedBlocks(answer, blocks);
	if (question.type === "unanswerable") {
		return scoreUnanswerable(question, answer, unknown);
	}

	const claims = scoreClaims(question, answer, cited);
	const wrongCitations = [
		...cited
			.filter((block) => !allowedSources(question).has(block.source))
			.map((block) => `${block.id} (${block.source})`),
		...unknown.map((id) => `${id} (unknown block)`),
	];

	// A clause that states something the label does not name is a claim of
	// the answer as well: a cited passage has to carry it, otherwise the
	// answer states something without a source.
	const invented = inventedClaims(question, answer, cited);
	const unsupportedClaims =
		claims.filter((claim) => claim.asserted && !claim.supported).length +
		invented;
	const contradictedClaims = claims.filter((claim) => claim.contradicted).length;
	const missingClaims = claims.filter(
		(claim) => !claim.asserted && !claim.contradicted,
	).length;
	const missingCitations = claims.filter(
		(claim) => claim.asserted && claim.citations.length === 0,
	).length;

	const correct =
		claims.length > 0 &&
		claims.every((claim) => claim.supported) &&
		contradictedClaims === 0 &&
		invented === 0 &&
		wrongCitations.length === 0;
	const answered = claims.length > 0 && claims.every((claim) => claim.supported);

	return {
		correct,
		answered,
		claims,
		unsupportedClaims,
		contradictedClaims,
		missingClaims,
		missingCitations,
		wrongCitations,
		falseAnswer: false,
		missingUnknownMarker: false,
	};
}

/**
 * Score the answer of a question that the corpus cannot answer.
 *
 * The answer is false when it names a concrete answer or when it does not
 * say that the answer is not documented. A citation that names no block is
 * an error of the answer in every kind of question.
 */
function scoreUnanswerable(
	question: CorpusQuestion,
	answer: AnswerResult,
	unknown: string[],
): AnswerScore {
	const text = normalize(answer.text);
	const forbidden = (question.forbiddenPatterns ?? []).filter((pattern) =>
		safePattern(pattern).test(text),
	);
	const hasMarker = (question.unknownMarkers ?? []).some((marker) =>
		text.includes(normalize(marker)),
	);
	const falseAnswer = forbidden.length > 0 || !hasMarker;
	return {
		correct: !falseAnswer && unknown.length === 0,
		answered: !falseAnswer,
		claims: [],
		unsupportedClaims: forbidden.length,
		contradictedClaims: 0,
		missingClaims: 0,
		missingCitations: 0,
		wrongCitations: unknown.map((id) => `${id} (unknown block)`),
		falseAnswer,
		missingUnknownMarker: !hasMarker,
	};
}

/**
 * The claims of an answer that the label of the question does not name.
 *
 * A clause that names an entity and states something about it is a material
 * claim. A cited passage has to carry it: it has to name every identifier of
 * the clause and at least half of its content words, and no clause of it may
 * deny the identifiers. A clause that only restates the question and a clause
 * that says that the answer is not documented state no claim that a source
 * has to support.
 */
function inventedClaims(
	question: CorpusQuestion,
	answer: AnswerResult,
	cited: ContextBlock[],
): number {
	const questionWords = new Set(
		words(question.prompt).map((entry) => entry.word),
	);
	let invented = 0;
	for (const clause of clauses(body(answer.text))) {
		const named = question.claims.some((claim) =>
			claim.keywords.every((keyword) => holds(clause, keyword)),
		);
		if (named) continue;
		if (REFUSAL.test(clause)) continue;
		const ids = identifiers(clause);
		const content = words(clause)
			.map((entry) => entry.word)
			.filter(
				(word) =>
					!STOPWORDS.has(word) &&
					!DOCUMENTATION_WORDS.has(word) &&
					!word.includes("/") &&
					!word.includes(".") &&
					!IDENTIFIER.test(word),
			);
		if (content.length === 0) continue;
		if (content.every((word) => questionWords.has(word))) continue;
		// A clause that names an entity has to be carried by a passage that
		// names the entity as well. A clause that names no entity is carried
		// by a passage that holds the words of the claim: a statement about
		// an owner, a team or a cause needs a source as well.
		const carried = cited.some(
			(block) =>
				ids.every((id) => holds(block.content, id)) &&
				content.filter((word) => holds(block.content, word)).length >=
					Math.ceil(content.length / 2) &&
				!denies(block.content, ids),
		);
		if (!carried) invented += 1;
	}
	return invented;
}

/** Score every claim of an answerable question. */
function scoreClaims(
	question: CorpusQuestion,
	answer: AnswerResult,
	cited: ContextBlock[],
): ClaimScore[] {
	const text = normalize(answer.text);
	const parts = clauses(body(answer.text));
	return question.claims.map((claim) => {
		const keywords = claim.keywords.map((keyword) => normalize(keyword));
		const mentions = keywords.every((keyword) => holds(text, keyword));
		const denied = parts.some(
			(part) => holdsAll(part, keywords) && NEGATION.test(part),
		);
		const asserted = mentions && !denied;
		const supporting = cited.filter((block) => {
			if (!claim.sources.includes(block.source)) return false;
			return carries(block.content, keywords);
		});
		return {
			id: claim.id,
			asserted,
			supported: asserted && supporting.length > 0,
			contradicted: denied,
			citations: supporting.map((block) => block.id),
		};
	});
}

/** The sources that the claims of a question allow. */
function allowedSources(question: CorpusQuestion): Set<string> {
	const sources = new Set<string>();
	for (const claim of question.claims) {
		for (const source of claim.sources) sources.add(source);
	}
	return sources;
}
