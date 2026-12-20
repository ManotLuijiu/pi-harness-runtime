/**
 * Ontology Pilot - Documents
 *
 * The source material of the corpus: the markdown documents and the rows of
 * the exports become context candidates with their line range, so a citation
 * of an answer points at a place of the original file. Both arms of the
 * evaluation receive these sources, so a difference between the arms comes
 * from the extracted facts and not from different files.
 */
import { createHash } from "node:crypto";
/** The content hash of a candidate. */
function hash(content) {
    return createHash("sha256").update(content).digest("hex").slice(0, 32);
}
/**
 * Split a document into blocks that keep their line range.
 *
 * A document that fits into one block is one passage: the passage then holds
 * the whole document, so that it can carry a claim of the corpus. A longer
 * document is split at its headings, and every block starts at a heading and
 * holds the lines until the next heading.
 */
export function chunkDocument(document, options = {}) {
    const maxLines = options.maxLines ?? 14;
    const lines = document.text.split("\n");
    const content = document.text.trim();
    if (lines.filter((line) => line.trim().length > 0).length <= maxLines) {
        return [
            {
                id: `doc-${hash(`${document.path}:1`)}`,
                kind: "source_file",
                content,
                source: document.path,
                priority: 1,
                required: false,
                trust: "authoritative",
                contentHash: hash(content),
                filePath: document.path,
                startLine: 1,
                endLine: countLines(document.text),
            },
        ];
    }
    const candidates = [];
    let block = [];
    let blockStart = 1;
    const flush = (end) => {
        if (block.length === 0)
            return;
        const content = block.join("\n").trim();
        if (content.length === 0) {
            block = [];
            return;
        }
        candidates.push({
            id: `doc-${hash(`${document.path}:${blockStart}`)}`,
            kind: "source_file",
            content,
            source: document.path,
            priority: 1,
            required: false,
            trust: "authoritative",
            contentHash: hash(content),
            filePath: document.path,
            startLine: blockStart,
            endLine: end,
        });
        block = [];
    };
    for (let index = 0; index < lines.length; index++) {
        const line = lines[index] ?? "";
        const isHeading = /^#{1,6}\s/.test(line);
        if (isHeading && block.length > 0) {
            flush(index);
            blockStart = index + 1;
        }
        if (block.length >= maxLines && !isHeading) {
            flush(index);
            blockStart = index + 1;
        }
        block.push(line);
    }
    flush(lines.length);
    return candidates;
}
/** Chunk every document of the corpus. */
export function chunkDocuments(documents, options = {}) {
    const candidates = [];
    for (const document of documents) {
        candidates.push(...chunkDocument(document, options));
    }
    return candidates;
}
/**
 * Make a candidate of every row of every export.
 *
 * A row is a passage of its own: it carries the values of its columns with
 * their names and the line of the file it came from, so that a citation of
 * an answer points at the row that says it.
 */
export function chunkTables(tables) {
    const candidates = [];
    for (const table of tables) {
        for (const row of table.rows) {
            const content = renderRow(table.header, row.cells);
            const line = row.line;
            candidates.push({
                id: `row-${hash(`${table.path}:${line}`)}`,
                kind: "source_file",
                content,
                source: table.path,
                priority: 1,
                required: false,
                trust: "authoritative",
                contentHash: hash(content),
                filePath: table.path,
                startLine: line,
                endLine: line,
            });
        }
    }
    return candidates;
}
/** Render one row of an export with the names of its columns. */
function renderRow(header, cells) {
    return header
        .map((column, index) => `${column}=${cells[index] ?? ""}`)
        .join(", ");
}
/** The number of lines of a text. */
function countLines(text) {
    return text.replace(/\n+$/, "").split("\n").length;
}
//# sourceMappingURL=documents.js.map