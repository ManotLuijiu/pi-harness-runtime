/**
 * Ontology Pilot - Documents
 *
 * The source material of the corpus: the markdown documents and the rows of
 * the exports become context candidates with their line range, so a citation
 * of an answer points at a place of the original file. Both arms of the
 * evaluation receive these sources, so a difference between the arms comes
 * from the extracted facts and not from different files.
 */
import type { ContextCandidate } from "../types.js";
import type { CorpusFile, CorpusTable } from "./corpus.js";
/** The options of the chunking. */
export interface ChunkOptions {
    /** The largest number of lines of one block. */
    maxLines?: number;
}
/**
 * Split a document into blocks that keep their line range.
 *
 * A document that fits into one block is one passage: the passage then holds
 * the whole document, so that it can carry a claim of the corpus. A longer
 * document is split at its headings, and every block starts at a heading and
 * holds the lines until the next heading.
 */
export declare function chunkDocument(document: CorpusFile, options?: ChunkOptions): ContextCandidate[];
/** Chunk every document of the corpus. */
export declare function chunkDocuments(documents: CorpusFile[], options?: ChunkOptions): ContextCandidate[];
/**
 * Make a candidate of every row of every export.
 *
 * A row is a passage of its own: it carries the values of its columns with
 * their names and the line of the file it came from, so that a citation of
 * an answer points at the row that says it.
 */
export declare function chunkTables(tables: CorpusTable[]): ContextCandidate[];
//# sourceMappingURL=documents.d.ts.map