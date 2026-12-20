/**
 * Ontology Pilot - Corpus
 *
 * Loads the synthetic, committed pilot corpus: the extraction schema, the
 * structured exports that the Ontology Anything CLI reads, the markdown
 * documents that form the raw-document context, and the pre-labelled
 * questions that both arms of the evaluation are scored against.
 *
 * The corpus is project-local and disposable: it lives in the package under
 * `pilot/ontology-anything/` and never in `~/.pi/okf/`.
 */
/** A source file of the corpus, addressed relative to the corpus root. */
export interface CorpusFile {
    /** Path relative to the corpus root, e.g. `docs/incidents/INC-17.md`. */
    path: string;
    absolutePath: string;
    text: string;
}
/** One row of a structured export. */
export interface CorpusRow {
    /** 1-based line number of the row in its file. */
    line: number;
    cells: string[];
}
/** A structured export the extractor reads. */
export interface CorpusTable {
    /** Path relative to the corpus root, e.g. `exports/incidents.csv`. */
    path: string;
    absolutePath: string;
    header: string[];
    rows: CorpusRow[];
}
/** One expected claim of a question. */
export interface CorpusQuestionClaim {
    id: string;
    /** Every keyword has to appear in the answer. */
    keywords: string[];
    /** Files that are allowed to support the claim. */
    sources: string[];
}
/** One pre-labelled question. */
export interface CorpusQuestion {
    id: string;
    type: "single" | "cross" | "unanswerable";
    prompt: string;
    claims: CorpusQuestionClaim[];
    /** Patterns that make an answer to an unanswerable question false. */
    forbiddenPatterns?: string[];
    /** Markers that show the answer stated that the answer is not documented. */
    unknownMarkers?: string[];
}
/** The whole corpus. */
export interface Corpus {
    root: string;
    schemaPath: string;
    schemaText: string;
    tables: CorpusTable[];
    documents: CorpusFile[];
    questions: CorpusQuestion[];
}
/**
 * Resolve the corpus root.
 *
 * The pilot runs from the sources (`src/ontology/`) and from the build
 * output (`dist/ontology/`), so both layouts are tried. The environment
 * variable wins, which lets a caller point at another corpus.
 */
export declare function resolveCorpusRoot(override?: string): string;
/** Parse a CSV file into a header and its rows. */
export declare function parseCsv(text: string): {
    header: string[];
    rows: CorpusRow[];
};
/** The largest file of a corpus that is read. */
export declare const MAX_CORPUS_FILE_BYTES: number;
/** The largest number of files of a corpus that is read. */
export declare const MAX_CORPUS_FILES = 512;
/**
 * The real path of a file of the corpus.
 *
 * A symlink that points out of the corpus is refused: the corpus reads the
 * files it holds and nothing else.
 */
export declare function containedPath(root: string, absolute: string): string;
/**
 * Read a file of the corpus.
 *
 * The real path of the file is checked against the root of the corpus and
 * the size is checked before the file is read.
 */
export declare function readCorpusFile(root: string, absolute: string): string;
/** Load the question labels of the corpus. */
export declare function loadQuestions(path: string, root?: string): CorpusQuestion[];
/** Load the whole pilot corpus. */
export declare function loadCorpus(override?: string): Corpus;
//# sourceMappingURL=corpus.d.ts.map