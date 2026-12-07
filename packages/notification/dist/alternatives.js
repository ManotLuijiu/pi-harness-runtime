/**
 * The alternatives of a choice.
 *
 * The alternatives of a decision are what the decision has to choose
 * between, so they must be concrete: "the current staging state is
 * intended" is an alternative, "is the current staging state intended?" is
 * not.
 *
 * The helper lives in its own module because the extraction of the
 * decision units and the controller of the pending question share it: one
 * implementation, no import cycle.
 */
/**
 * The stem of a question: the part that carries no alternative.
 */
const QUESTION_STEM = /^(?:want me to|do you want(?: me to)?|do you prefer|would you like me to|should i|should we|shall i|shall we|may i|can i|could i|is it|are you|which|what|do)\s+/i;
/** The auxiliary verb of the second alternative. */
const ALTERNATIVE_AUXILIARY = /^(?:is|are|was|were|should|would|do|does|did|can|could|shall|will|to)\s+/i;
/** The intent tail of an alternative ("... is intended"). */
const ALTERNATIVE_INTENT = /\s+(intended|expected|needed|required|desired|meant|correct|right|preferred)$/i;
/**
 * The longest question text that is parsed.
 *
 * A question is a sentence. The cap keeps the work of the parser
 * bounded: the alternatives of a question are not longer than a line,
 * and a bounded input cannot make a slow pattern slow.
 */
const MAX_QUESTION_LENGTH = 500;
/** Is the character whitespace? */
export function isSpace(character) {
    return typeof character === "string" && /\s/.test(character);
}
/** Is the character the end of a sentence? */
function isSentenceEnd(character) {
    return character === "?" || character === "!" || character === ".";
}
/**
 * The question without the punctuation that ends the sentence.
 *
 * The punctuation is removed by a scan and not by a pattern: a pattern
 * with two unbounded repetitions next to each other takes quadratic time
 * on a long run of the same character.
 */
function withoutSentenceEnd(text) {
    let end = text.length;
    while (end > 0 && isSentenceEnd(text[end - 1]))
        end -= 1;
    return text.slice(0, end).trimEnd();
}
/**
 * The index where the "or" of two alternatives starts.
 *
 * The separator is the word "or" with whitespace around it. A comma in
 * front of it belongs to the separator. The search is a scan over the
 * string: a pattern with two unbounded repetitions can take quadratic
 * time, and a question is not a fixed length.
 *
 * @returns the boundaries of the separator, or null when there is none.
 */
function findOrSeparator(text) {
    const lower = text.toLowerCase();
    for (let index = 0; index + 1 < text.length; index += 1) {
        if (lower[index] !== "o" || lower[index + 1] !== "r")
            continue;
        if (!isSpace(text[index - 1]) || !isSpace(text[index + 2]))
            continue;
        // The whitespace in front of the word, and the comma that may
        // come with it.
        let start = index;
        while (start > 0 && isSpace(text[start - 1]))
            start -= 1;
        const leftEnd = text[start - 1] === "," ? start - 1 : start;
        return { leftEnd, orIndex: index };
    }
    return null;
}
/**
 * Extract the alternatives of a choice question.
 *
 * The result is what the decision has to choose between, so it must be
 * concrete: "the current staging state is intended" is an alternative,
 * "is the current staging state intended?" is not. An empty or unusable
 * half means the question is not a choice after all.
 */
export function extractAlternatives(question) {
    const text = withoutSentenceEnd(question.trim().slice(0, MAX_QUESTION_LENGTH));
    const separator = findOrSeparator(text);
    if (!separator)
        return [];
    // The left half ends before the separator, the right half after the
    // word "or".
    const left = text
        .slice(0, separator.leftEnd)
        .replace(QUESTION_STEM, "")
        .replace(/[\s,]+$/, "")
        .trim();
    const rightRaw = text.slice(separator.orIndex + 2).trim();
    const right = rightRaw.replace(ALTERNATIVE_AUXILIARY, "").trim();
    if (!left || !right)
        return [];
    // "the current staging state intended" -> "the current staging state is intended"
    const intent = right.match(ALTERNATIVE_INTENT);
    const normalizedRight = intent
        ? `${right.slice(0, intent.index).trimEnd()} is ${intent[1]}`
        : right;
    return [left, normalizedRight];
}
//# sourceMappingURL=alternatives.js.map