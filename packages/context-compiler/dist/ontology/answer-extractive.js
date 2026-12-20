/**
 * Ontology Pilot - Extractive answerer
 *
 * A deterministic answerer for the runs without an answer model. It picks the
 * blocks that share the most words with the question and quotes the lines
 * that carry the answer.
 *
 * The answerer measures how easily the evidence can be sourced, not how well
 * a model reasons. The report says so, and the model answerer is the one
 * that decides the adoption.
 */
import { parseCitations, } from "./answer.js";
const STOP_WORDS = new Set([
    "about",
    "after",
    "which",
    "where",
    "does",
    "what",
    "when",
    "whose",
    "there",
    "these",
    "those",
    "their",
    "them",
    "then",
    "than",
    "that",
    "this",
    "with",
    "from",
    "have",
    "has",
    "was",
    "were",
    "are",
    "for",
    "and",
    "the",
    "a",
    "an",
    "of",
    "to",
    "in",
    "on",
    "it",
    "its",
    "is",
    "be",
    "by",
    "or",
    "as",
    "at",
    "not",
    "no",
    "does",
]);
/** The words of a question that carry meaning. */
export function keywordsOf(question) {
    const words = question
        .toLowerCase()
        .split(/[^a-z0-9-]+/)
        .filter((word) => word.length > 2 && !STOP_WORDS.has(word));
    return [...new Set(words)];
}
/** The answerer. */
export async function extractiveAnswer(request) {
    const keywords = keywordsOf(request.question);
    const ranked = request.blocks
        .map((block) => {
        const content = block.content.toLowerCase();
        const hits = keywords.filter((keyword) => content.includes(keyword));
        return { block, hits };
    })
        .filter((entry) => entry.hits.length > 0)
        .sort((a, b) => {
        if (b.hits.length !== a.hits.length)
            return b.hits.length - a.hits.length;
        return a.block.id.localeCompare(b.block.id);
    })
        .slice(0, 3);
    if (ranked.length === 0) {
        return {
            text: "The context does not document the answer.\nCITATIONS:",
            citations: [],
            model: "extractive",
            calls: 0,
            inputTokens: 0,
            outputTokens: 0,
            costUsd: 0,
            durationMs: 0,
        };
    }
    const lines = [];
    for (const entry of ranked) {
        const matching = entry.block.content
            .split("\n")
            .filter((line) => keywords.some((keyword) => line.toLowerCase().includes(keyword)))
            .slice(0, 2);
        for (const line of matching.length > 0 ? matching : [entry.block.content.split("\n")[0] ?? ""]) {
            const clean = line.trim();
            if (clean.length > 0)
                lines.push(clean);
        }
    }
    const citations = ranked.map((entry) => entry.block.id);
    const text = `${lines.join("\n")}\nCITATIONS: ${citations.join(", ")}`;
    return {
        text,
        citations: parseCitations(text),
        model: "extractive",
        calls: 0,
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0,
        durationMs: 0,
    };
}
//# sourceMappingURL=answer-extractive.js.map