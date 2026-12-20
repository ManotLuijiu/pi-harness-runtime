/**
 * Ontology Pilot - Answering
 *
 * Both arms of the evaluation answer the same question with the same prompt
 * and the same model. The only difference is the context: the raw arm sees
 * the documents, the facts arm sees the documents and the extracted facts.
 */
/** The system prompt of the pilot. It is the same for both arms. */
export const ANSWER_SYSTEM_PROMPT = [
    "You answer questions about an incident, component and runbook corpus.",
    "Answer only from the context blocks you are given.",
    "Name the ids of the blocks you used, so every claim can be checked.",
    "If the context does not contain the answer, say that it is not documented",
    "in the context and name the blocks you checked.",
].join(" ");
/** The instruction of the pilot. It is the same for both arms. */
export const ANSWER_INSTRUCTION = [
    "Answer in at most 80 words.",
    'Finish with a line "CITATIONS: S1, S3" that names the blocks you used.',
].join(" ");
/** Build the prompt of a question. */
export function buildPrompt(request) {
    const blocks = request.blocks
        .map((block) => {
        const lines = block.startLine && block.endLine
            ? ` lines ${block.startLine}-${block.endLine}`
            : "";
        return `[${block.id}] source=${block.source}${lines}\n${block.content}`;
    })
        .join("\n\n");
    return [
        "Context blocks:",
        blocks || "(no context)",
        "",
        `Question: ${request.question}`,
        ANSWER_INSTRUCTION,
    ].join("\n\n");
}
/** Read the cited block ids out of an answer. */
export function parseCitations(text) {
    const cited = new Set();
    const line = text.match(/CITATIONS:\s*(.+)/i);
    if (line?.[1]) {
        for (const id of line[1].split(/[,\s]+/)) {
            const clean = id.trim().replace(/[[\]]/g, "");
            if (/^S\d+$/.test(clean))
                cited.add(clean);
        }
    }
    for (const match of text.matchAll(/\[(S\d+)\]/g)) {
        if (match[1])
            cited.add(match[1]);
    }
    return [...cited].sort();
}
//# sourceMappingURL=answer.js.map