/**
 * The recommendation provenance of an option.
 *
 * The agent that offers alternatives often says which one it prefers. That
 * statement is evidence, and it is evidence about ONE option: a marker that
 * belongs to another option must never be attributed to this one.
 *
 * The provenance is therefore per option and structured, so the evaluation
 * can weigh it without reading the whole message again.
 */

/** How strongly the source recommends an option. */
export type RecommendationKind =
	/** The source recommends the option without a condition. */
	| "explicit"
	/** The source suggests the option under a condition. */
	| "conditional"
	/** The source says nothing about the option. */
	| "none";

/** The recommendation provenance of one option. */
export interface OptionRecommendation {
	/** How strongly the source recommends the option. */
	kind: RecommendationKind;
	/**
	 * The condition of a conditional recommendation.
	 *
	 * The condition is what the source named as the reason of the
	 * suggestion ("to preserve the optical size"). It is empty when the
	 * source gave none.
	 */
	condition?: string;
	/** The wording the provenance was read from. */
	evidence?: string;
}

/**
 * The words that mark an explicit recommendation.
 *
 * The list is deliberately small and literal: a word that merely looks
 * like a recommendation in another language or in a different context must
 * not become one.
 */
const EXPLICIT_MARKERS = [
	"recommended",
	"recommendation",
	"prefer this",
	"preferred option",
	"my pick",
	"best option",
	"go with",
	"i suggest",
	"suggestion:",
];

/**
 * The words that mark a conditional recommendation.
 *
 * A conditional recommendation names the condition under which the option
 * is the right one, so the condition has to be readable from the source.
 */
const CONDITIONAL_MARKERS = [
	"conditionally",
	"conditional on",
	"if you",
	"if the",
	"when the",
	"unless",
	"in case",
	"only if",
	"only when",
	"to preserve",
	"to keep",
	"to retain",
	"to avoid",
	"for preserving",
	"for keeping",
	"for retaining",
	"for avoiding",
];

/**
 * The words that name a condition without naming a recommendation.
 *
 * A condition can be introduced by a preposition ("for preserving the
 * optical size"), and the recommendation itself is a separate word.
 */
const CONDITION_CUES = [
	"for ",
	"to ",
	"if ",
	"when ",
	"unless ",
	"in case ",
	"to preserve ",
	"to keep ",
	"to retain ",
	"to avoid ",
];

/** How much of the condition has to reach the comparison. */
const MAX_CONDITION_CHARS = 160;

/**
 * The option the recommendation belongs to.
 *
 * The extractor needs the region of the option in the source, so that a
 * marker of another option is never attributed to this one.
 */
export interface RecommendationOptionInput {
	/** The stable id of the option: `option_1`, `option_2`, ... */
	id: string;
	/** The label of the option, unchanged. */
	label: string;
	/** The tokens that name the option in prose. */
	mentionAnchors: string[];
	/**
	 * The region of the option in the source message.
	 *
	 * The region covers the header of the option and the text that follows
	 * it until the next option starts. The region is empty when the option
	 * has no header of its own.
	 */
	region?: { start: number; end: number };
}

/** The input of the extractor. */
export interface RecommendationExtractionInput {
	/** The complete assistant message the question was detected in. */
	source: string;
	/** The options, with their region in the source. */
	options: RecommendationOptionInput[];
}

/**
 * Is the word a word boundary match of the anchor?
 *
 * The anchor has to be a whole word: "A" must not match inside "Adapter",
 * and a marker of one option must not leak into the option whose name is a
 * prefix of it. The scan is a plain search, so the anchor of an option
 * never becomes a pattern.
 */
function mentionsAnchor(text: string, anchor: string): boolean {
	if (anchor.length === 0) return false;
	const lowerText = text.toLowerCase();
	const lowerAnchor = anchor.toLowerCase();
	let from = 0;
	for (;;) {
		const index = lowerText.indexOf(lowerAnchor, from);
		if (index === -1) return false;
		const before = index > 0 ? text.charAt(index - 1) : "";
		const after = text.charAt(index + lowerAnchor.length);
		if (
			(before === "" || !/[A-Za-z0-9+]/.test(before)) &&
			(after === "" || !/[A-Za-z0-9+]/.test(after))
		) {
			return true;
		}
		from = index + 1;
	}
}

/**
 * The words that carry a marker, in the order they appear.
 */
function markerHits(
	text: string,
	markers: string[],
): Array<{ marker: string; index: number }> {
	const lower = text.toLowerCase();
	const hits: Array<{ marker: string; index: number }> = [];
	for (const marker of markers) {
		let from = 0;
		for (;;) {
			const index = lower.indexOf(marker, from);
			if (index < 0) break;
			hits.push({ marker, index });
			from = index + marker.length;
		}
	}
	hits.sort((left, right) => left.index - right.index);
	return hits;
}

/**
 * The condition of a recommendation, read from the wording around it.
 *
 * The condition is what follows the marker: "to preserve the optical size"
 * after "recommended". The text is bounded and cut at the end of the
 * sentence, so a condition never becomes the rest of the message.
 */
function conditionOf(text: string, markerIndex: number): string {
	const tail = text.slice(markerIndex).slice(0, MAX_CONDITION_CHARS);
	const cue = CONDITION_CUES.find((candidate) =>
		tail.toLowerCase().startsWith(candidate),
	);
	const start = cue ? cue.length : 0;
	const body = tail.slice(start);
	const cut = body.search(/[.;!?\n]/);
	const condition = (cut >= 0 ? body.slice(0, cut) : body).trim();
	return condition.slice(0, MAX_CONDITION_CHARS);
}

/**
 * Does the region of the option contain the wording?
 *
 * The region is the option's own text: a marker in the header of another
 * option lies outside it, so it can never be attributed to this option.
 */
function regionText(
	source: string,
	region: { start: number; end: number } | undefined,
): string {
	if (!region) return "";
	return source.slice(region.start, region.end);
}

/**
 * The options a piece of text names.
 *
 * A text that names two options says something about both of them, and it
 * is not the evidence of one of them.
 */
function namedOptions(
	text: string,
	options: RecommendationOptionInput[],
): RecommendationOptionInput[] {
	return options.filter((option) =>
		option.mentionAnchors.some((anchor) => mentionsAnchor(text, anchor)),
	);
}

/**
 * Read the recommendation provenance of every option.
 *
 * The rules are:
 *
 * - A marker inside the region of an option is that option's evidence.
 * - A marker in a text that names one option is the evidence of that
 *   option; a marker in a text that names several options is a conditional
 *   statement about each of them, because the wording does not say which
 *   one it recommends.
 * - An explicit recommendation is stronger than a conditional one, so a
 *   later conditional suggestion never overwrites an earlier explicit
 *   recommendation.
 */
export function extractOptionRecommendations(
	input: RecommendationExtractionInput,
): Map<string, OptionRecommendation> {
	const result = new Map<string, OptionRecommendation>();
	const source = input.source;
	const options = input.options;
	for (const option of options) {
		result.set(option.id, { kind: "none" });
	}
	if (source.length === 0) return result;

	// The words of the source, split into the pieces that can carry a
	// marker. A piece is a paragraph of the message.
	const paragraphs = source.split(/\n\s*\n/);

	for (const paragraph of paragraphs) {
		const text = paragraph.trim();
		if (text.length === 0) continue;
		const named = namedOptions(text, options);
		const explicit = markerHits(text, EXPLICIT_MARKERS);
		const conditional = markerHits(text, CONDITIONAL_MARKERS);
		if (explicit.length === 0 && conditional.length === 0) continue;
		if (named.length === 0) continue;

		// The wording names more than one option: it is a comparison of
		// them, and a marker in it does not say which one it recommends.
		// It is a conditional statement about each option it names.
		if (named.length > 1) {
			for (const option of named) {
				const current = result.get(option.id);
				if (!current || current.kind === "none") {
					result.set(option.id, {
						kind: "conditional",
						condition: conditionOf(text, conditional[0]?.index ?? 0),
						evidence: text.slice(0, MAX_CONDITION_CHARS),
					});
				}
			}
			continue;
		}

		const option = named[0] as RecommendationOptionInput;
		const current = result.get(option.id);

		// An explicit recommendation in the region of the option is the
		// strongest evidence there is.
		const own = regionText(source, option.region);
		const ownExplicit =
			own.length > 0 ? markerHits(own, EXPLICIT_MARKERS) : [];
		if (ownExplicit.length > 0) {
			if (!current || current.kind !== "explicit") {
				result.set(option.id, {
					kind: "explicit",
					evidence: own.slice(0, MAX_CONDITION_CHARS),
				});
			}
			continue;
		}

		if (explicit.length > 0) {
			// An explicit recommendation that names exactly one option
			// recommends that option.
			if (!current || current.kind === "none") {
				result.set(option.id, {
					kind: "explicit",
					evidence: text.slice(0, MAX_CONDITION_CHARS),
				});
			}
			continue;
		}

		// A conditional suggestion names the condition under which the
		// option is the right one.
		if (conditional.length > 0) {
			if (!current || current.kind === "none") {
				result.set(option.id, {
					kind: "conditional",
					condition: conditionOf(text, conditional[0]?.index ?? 0),
					evidence: text.slice(0, MAX_CONDITION_CHARS),
				});
			}
		}
	}

	return result;
}

/**
 * The preference weight of a provenance.
 *
 * The weight orders the options for the evaluation: an explicit
 * recommendation outweighs a conditional one, and a conditional one
 * outweighs nothing.
 */
export function recommendationWeight(
	recommendation: OptionRecommendation | undefined,
): number {
	if (!recommendation) return 0;
	if (recommendation.kind === "explicit") return 2;
	if (recommendation.kind === "conditional") return 1;
	return 0;
}

/**
 * Does the condition of a recommendation match the goal of the request?
 *
 * A conditional recommendation is only a preference when its condition is
 * the thing the request asked for. The comparison is a bounded overlap of
 * the content words: an empty condition never matches, because a condition
 * that was not read is not a condition.
 */
export function conditionMatchesGoal(
	condition: string | undefined,
	goal: string | undefined,
): boolean {
	const wanted = contentWords(condition);
	if (wanted.size === 0) return false;
	const target = contentWords(goal);
	if (target.size === 0) return false;
	let matched = 0;
	for (const word of wanted) {
		if (target.has(word)) matched += 1;
	}
	// Every content word of the condition has to be part of the goal: a
	// condition that is only half the goal is a different goal.
	return matched === wanted.size;
}

/** The words that carry the meaning of a text. */
function contentWords(text: string | undefined): Set<string> {
	const words = new Set<string>();
	if (!text) return words;
	for (const raw of text.toLowerCase().split(/[^a-z0-9]+/)) {
		if (raw.length < 4) continue;
		if (STOP_WORDS.has(raw)) continue;
		words.add(raw);
	}
	return words;
}

/** The words that carry no meaning for a comparison. */
const STOP_WORDS = new Set([
	"that",
	"this",
	"with",
	"from",
	"into",
	"when",
	"then",
	"than",
	"also",
	"only",
	"more",
	"most",
	"some",
	"such",
	"they",
	"them",
	"their",
	"there",
	"these",
	"those",
	"will",
	"would",
	"could",
	"should",
	"about",
	"after",
	"before",
	"because",
	"which",
	"while",
	"where",
	"keep",
	"keeps",
	"kept",
	"make",
	"makes",
	"made",
	"must",
	"need",
	"needs",
	"want",
	"wants",
	"use",
	"uses",
	"used",
	"using",
	"prefer",
	"preferred",
	"recommend",
	"recommended",
	"recommendation",
	"option",
	"options",
	"choice",
	"alternative",
	"alternatives",
	"preserve",
	"preserving",
	"retain",
	"retaining",
	"avoid",
	"avoiding",
	"size",
]);
