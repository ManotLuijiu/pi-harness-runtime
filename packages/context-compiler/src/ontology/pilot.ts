/**
 * Ontology Pilot - Runner
 *
 * The pilot runs end to end: it reads the corpus, extracts the facts with
 * the pinned CLI, validates them, maps them onto context candidates, follows
 * one explicit relationship query and hands everything to the context
 * compiler.
 *
 * When the extraction is not available the reason is reported and the
 * raw-document run still works.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { compileContext, type CompiledContextOutput } from "../compiler.js";
import type { ContextCandidate } from "../types.js";

import { loadCorpus, type Corpus, type CorpusTable } from "./corpus.js";
import { chunkDocuments, chunkTables } from "./documents.js";
import {
	extractFacts,
	type ExtractionLimits,
	type ExtractionResult,
} from "./extract.js";
import { mapFactsToCandidates, FACT_NAMESPACE } from "./mapping.js";
import { buildIndex, lookupFacts, resolveQuery, type QueryMatch } from "./query.js";
import {
	parsePilotSchema,
	validateGraphs,
	type Diagnostic,
	type Fact,
	type SourceTable,
} from "./validate.js";

/** The options of a pilot run. */
export interface PilotOptions {
	/** The path of the pinned CLI. */
	cliPath: string;
	/** The root of the corpus. */
	corpusRoot?: string;
	/** The revision of the exports, e.g. `rev2`. */
	revision?: string;
	/** The entity the lookup starts at, an id or a display name. */
	query?: string;
	/** The token budget of the compilation. */
	maximumTokens?: number;
	/** The limits of the extraction. */
	limits?: Partial<ExtractionLimits>;
	/** Run without the extraction, with the raw documents only. */
	rawOnly?: boolean;
	/** The file that holds the fact ids of the last run. */
	statePath?: string;
}

/** The result of a pilot run. */
export interface PilotResult {
	/** `ok` when the extraction worked, `unavailable` when it did not. */
	status: "ok" | "unavailable";
	/** The reason of an unavailable extraction. */
	reason?: string;
	/** The code of an unavailable extraction. */
	code?: string;
	/** The facts that were admitted. */
	facts: Fact[];
	/** The facts that were excluded, with the reason. */
	diagnostics: Diagnostic[];
	/** The result of the relationship lookup. */
	lookup?: {
		match: QueryMatch;
		hops: number;
		factIds: string[];
	};
	/** The candidates that were handed to the compiler. */
	candidates: ContextCandidate[];
	/** The compiled context. */
	compiled?: CompiledContextOutput;
	/** The facts of the last run that are not in this run. */
	removedFacts: string[];
	/** The facts that are new in this run. */
	addedFacts: string[];
	/** How long the steps took. */
	timings: { extractionMs: number; compileMs: number };
	/** The command that was run, for the report. */
	command?: string[];
	/** The corpus that was used. */
	corpusRoot: string;
}

/** The default place of the state file of the pilot. */
export function defaultStatePath(): string {
	return join(
		process.env.HOME ?? "/tmp",
		".pi-harness-runtime/pilot/ontology-anything/state.json",
	);
}

/**
 * Select the exports of a run.
 *
 * Every table of `exports/` is used, except the revisions. A revision
 * replaces the table of the same base name.
 */
export function selectInputs(
	corpus: Corpus,
	revision?: string,
): CorpusTable[] {
	const selected: CorpusTable[] = [];
	for (const table of corpus.tables) {
		if (table.path.startsWith("exports/revisions/")) continue;
		if (revision) {
			const base = table.path.split("/").pop() ?? "";
			const stem = base.replace(/\.csv$/, "");
			const replacement = corpus.tables.find((candidate) =>
				candidate.path.startsWith("exports/revisions/") &&
				candidate.path.includes(`${stem}.${revision}.`),
			);
			if (replacement) {
				selected.push(replacement);
				continue;
			}
		}
		selected.push(table);
	}
	return selected;
}

/** The source tables of the validation. */
function sourceTables(corpus: Corpus): Map<string, SourceTable> {
	const tables = new Map<string, SourceTable>();
	for (const table of corpus.tables) {
		tables.set(table.absolutePath, {
			path: table.path,
			header: table.header,
			text: readFileSync(table.absolutePath, "utf8"),
		});
	}
	return tables;
}

/** Read the fact ids of the last run. */
function readState(path: string | undefined): string[] {
	if (!path || !existsSync(path)) return [];
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8")) as {
			factIds?: string[];
		};
		return parsed.factIds ?? [];
	} catch {
		return [];
	}
}

/** Write the fact ids of this run. */
function writeState(path: string | undefined, factIds: string[]): void {
	if (!path) return;
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, `${JSON.stringify({ factIds }, null, 2)}\n`);
}

/** Run the pilot. */
export async function runPilot(options: PilotOptions): Promise<PilotResult> {
	const corpus = loadCorpus(options.corpusRoot);
	const limits: ExtractionLimits = {
		deadlineMs: 60_000,
		maxOutputBytes: 8 * 1024 * 1024,
		maxFiles: 64,
		maxFileBytes: 2 * 1024 * 1024,
		concurrency: 1,
		...options.limits,
	};

	const documents = chunkDocuments(corpus.documents);
	const rows = chunkTables(selectInputs(corpus, options.revision));
	const statePath = options.statePath;
	const previousFacts = readState(statePath);

	let extraction: ExtractionResult | undefined;
	let facts: Fact[] = [];
	let diagnostics: Diagnostic[] = [];
	let command: string[] | undefined;
	let status: "ok" | "unavailable" = "ok";
	let reason: string | undefined;
	let code: string | undefined;
	let extractionMs = 0;

	if (!options.rawOnly) {
		const inputs = selectInputs(corpus, options.revision);
		const extractionStartedAt = Date.now();
		extraction = await extractFacts({
			cliPath: options.cliPath,
			schemaPath: corpus.schemaPath,
			inputs: inputs.map((table) => table.absolutePath),
			root: corpus.root,
			limits,
		});
		extractionMs = Date.now() - extractionStartedAt;

		if (extraction.status === "unavailable") {
			status = "unavailable";
			reason = extraction.reason;
			code = extraction.code;
		} else {
			command = extraction.command;
			const schema = parsePilotSchema(corpus.schemaText);
			const validated = validateGraphs({
				graphs: extraction.graphs,
				schema,
				tables: sourceTables(corpus),
				root: corpus.root,
			});
			facts = validated.facts;
			diagnostics = validated.diagnostics;
		}
	}

	const factCandidates = mapFactsToCandidates(facts);
	const index = buildIndex(facts);

	let lookup: PilotResult["lookup"];
	let selected = factCandidates;
	if (options.query && facts.length > 0) {
		const match = resolveQuery(options.query, index);
		const result = lookupFacts(match.ids, index, { maxHops: 2 });
		const selectedIds = new Set(result.facts.map((fact) => fact.id));
		const prefix = `${FACT_NAMESPACE}-`;
		selected = factCandidates.filter((candidate) =>
			selectedIds.has(
				candidate.id.startsWith(prefix)
					? candidate.id.slice(prefix.length)
					: candidate.id,
			),
		);
		lookup = {
			match,
			hops: result.hops,
			factIds: result.facts.map((fact) => fact.id),
		};
	}

	const candidates = [...documents, ...rows, ...selected];
	const maximumTokens = options.maximumTokens ?? 8_000;
	const objective =
		options.query ??
		"Which runbook covers the component affected by the incident, and where does it document the workaround?";

	const compileStartedAt = Date.now();
	const compiled = await compileContext({
		jobId: "ontology-pilot",
		taskId: "ontology-pilot",
		taskObjective: objective,
		maximumTokens,
		worktreePath: corpus.root,
		candidates,
	});
	const compileMs = Date.now() - compileStartedAt;

	const factIds = facts.map((fact) => fact.id);
	// A run whose extraction was unavailable knows nothing about the facts, so
	// it neither adds nor removes any and it keeps the state of the last run.
	const addedFacts =
		status === "ok" ? factIds.filter((id) => !previousFacts.includes(id)) : [];
	const removedFacts =
		status === "ok" ? previousFacts.filter((id) => !factIds.includes(id)) : [];
	if (status === "ok") writeState(statePath, factIds);

	return {
		status,
		reason,
		code,
		facts,
		diagnostics,
		lookup,
		candidates,
		compiled,
		removedFacts,
		addedFacts,
		timings: {
			extractionMs,
			compileMs,
		},
		command,
		corpusRoot: corpus.root,
	};
}
