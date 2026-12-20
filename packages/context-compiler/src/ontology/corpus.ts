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

import {
	existsSync,
	lstatSync,
	readFileSync,
	readdirSync,
	realpathSync,
	statSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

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
export function resolveCorpusRoot(override?: string): string {
	const candidates: string[] = [];
	if (override) candidates.push(resolve(override));
	const envRoot = process.env.PI_ONTOLOGY_PILOT_CORPUS;
	if (envRoot) candidates.push(resolve(envRoot));

	const here = dirname(fileURLToPath(import.meta.url));
	candidates.push(resolve(here, "../../pilot/ontology-anything/corpus"));
	candidates.push(resolve(here, "../pilot/ontology-anything/corpus"));
	candidates.push(resolve(here, "../../../pilot/ontology-anything/corpus"));

	for (const candidate of candidates) {
		if (existsSync(join(candidate, "schema.yaml"))) return candidate;
	}
	throw new Error(
		`Ontology pilot corpus not found. Looked in: ${candidates.join(", ")}`,
	);
}

/** Parse a CSV file into a header and its rows. */
export function parseCsv(text: string): { header: string[]; rows: CorpusRow[] } {
	const lines = text
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => line.length > 0);

	if (lines.length === 0) return { header: [], rows: [] };

	const header = splitCsvLine(lines[0] ?? "");
	const rows: CorpusRow[] = [];
	for (let index = 1; index < lines.length; index++) {
		const line = lines[index] ?? "";
		rows.push({ line: index + 1, cells: splitCsvLine(line) });
	}
	return { header, rows };
}

function splitCsvLine(line: string): string[] {
	const cells: string[] = [];
	let current = "";
	let quoted = false;
	for (const char of line) {
		if (quoted) {
			if (char === '"') {
				quoted = false;
				continue;
			}
			current += char;
			continue;
		}
		if (char === '"') {
			quoted = true;
			continue;
		}
		if (char === ",") {
			cells.push(current.trim());
			current = "";
			continue;
		}
		current += char;
	}
	cells.push(current.trim());
	return cells;
}

/** The largest file of a corpus that is read. */
export const MAX_CORPUS_FILE_BYTES = 2 * 1024 * 1024;

/** The largest number of files of a corpus that is read. */
export const MAX_CORPUS_FILES = 512;

/**
 * The real path of a file of the corpus.
 *
 * A symlink that points out of the corpus is refused: the corpus reads the
 * files it holds and nothing else.
 */
export function containedPath(root: string, absolute: string): string {
	const real = realpathSync(absolute);
	const rel = relative(root, real);
	if (rel.startsWith("..") || isAbsolute(rel)) {
		throw new Error(
			`the corpus file ${absolute} points outside the corpus root (${real})`,
		);
	}
	return real;
}

/**
 * Read a file of the corpus.
 *
 * The real path of the file is checked against the root of the corpus and
 * the size is checked before the file is read.
 */
export function readCorpusFile(root: string, absolute: string): string {
	const real = containedPath(root, absolute);
	const size = statSync(real).size;
	if (size > MAX_CORPUS_FILE_BYTES) {
		throw new Error(
			`the corpus file ${real} is bigger than the limit of ${MAX_CORPUS_FILE_BYTES} bytes`,
		);
	}
	return readFileSync(real, "utf8");
}

/** Read every file of a directory tree, sorted by relative path. */
function readTree(root: string, dir: string): CorpusFile[] {
	const files: CorpusFile[] = [];
	const absoluteDir = join(root, dir);
	if (!existsSync(absoluteDir)) return files;

	const walk = (current: string) => {
		for (const entry of readdirSync(current).sort()) {
			const absolute = join(current, entry);
			const stats = lstatSync(absolute);
			if (stats.isSymbolicLink()) {
				const real = containedPath(root, absolute);
				if (!statSync(real).isFile()) {
					throw new Error(
						`the corpus file ${absolute} does not point at a file`,
					);
				}
				files.push({
					path: relative(root, absolute).split("\\").join("/"),
					absolutePath: real,
					text: readCorpusFile(root, absolute),
				});
				continue;
			}
			if (stats.isDirectory()) {
				walk(absolute);
				continue;
			}
			if (!stats.isFile()) continue;
			if (files.length >= MAX_CORPUS_FILES) {
				throw new Error(
					`the corpus holds more than the limit of ${MAX_CORPUS_FILES} files`,
				);
			}
			files.push({
				path: relative(root, absolute).split("\\").join("/"),
				absolutePath: absolute,
				text: readCorpusFile(root, absolute),
			});
		}
	};
	walk(absoluteDir);
	return files;
}

/** Load the question labels of the corpus. */
export function loadQuestions(path: string, root?: string): CorpusQuestion[] {
	const text = root
		? readCorpusFile(root, path)
		: readFileSync(path, "utf8");
	const parsed = JSON.parse(text) as {
		questions: CorpusQuestion[];
	};
	return parsed.questions;
}

/** Load the whole pilot corpus. */
export function loadCorpus(override?: string): Corpus {
	const root = realpathSync(resolveCorpusRoot(override));
	const schemaPath = join(root, "schema.yaml");
	const schemaText = readCorpusFile(root, schemaPath);

	const tables: CorpusTable[] = [];
	for (const file of readTree(root, "exports")) {
		if (!file.path.endsWith(".csv")) continue;
		const { header, rows } = parseCsv(file.text);
		tables.push({
			path: file.path,
			absolutePath: file.absolutePath,
			header,
			rows,
		});
	}
	tables.sort((a, b) => a.path.localeCompare(b.path));

	const documents = readTree(root, "docs");

	return {
		root,
		schemaPath,
		schemaText,
		tables,
		documents,
		questions: loadQuestions(join(root, "questions.json"), root),
	};
}
