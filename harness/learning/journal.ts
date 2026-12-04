/**
 * The durable journal of the candidates.
 *
 * The journal is the memory of the workflow between two runs: it holds
 * the candidates that were observed, the fingerprints that were already
 * handled, the cursor of the run and the lease of the worker.
 *
 * The state is a small JSON document and the candidates are an NDJSON
 * file, so a reader with a text editor sees the history of the machine
 * without a database. Two rules keep it honest:
 *
 *   - the journal is written before the work starts, so a crash never
 *     loses an observation,
 *   - the lease is taken before a batch is claimed and released after
 *     it, so two workers never process the same candidate at once.
 */

import {
	existsSync,
	mkdirSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { LearningCandidate } from "./types.ts";

/** The state of the journal. */
export interface JournalState {
	/** The number of the candidates that were processed. */
	cursor: number;
	/** The fingerprints of the candidates that were observed. */
	known: string[];
	/** The fingerprints of the candidates that were handled. */
	handled: string[];
	/** The owner of the lease, when a worker holds it. */
	lease?: { owner: string; at: string };
	/** The moment of the last run, for the debounce. */
	lastRunAt?: string;
}

/** The default directory of the journal of the machine. */
export function defaultLearningDir(
	home: string = process.env.HOME ?? "/tmp",
): string {
	return join(home, ".pi-harness-runtime", "learning");
}

/** The path of the state of the journal. */
export function journalStatePath(dir: string): string {
	return join(dir, "state.json");
}

/** The path of the file of the candidates. */
export function journalCandidatesPath(dir: string): string {
	return join(dir, "candidates.ndjson");
}

/**
 * The state of the journal.
 *
 * A journal that cannot be read is an unknown, not an empty journal: an
 * unreadable state would make every candidate look new again.
 */
export function readJournalState(dir: string): JournalState | undefined {
	const path = journalStatePath(dir);
	if (!existsSync(path)) return undefined;
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8")) as JournalState;
		if (!parsed || typeof parsed !== "object") return undefined;
		return {
			cursor: Number(parsed.cursor) || 0,
			known: knownOf(parsed),
			handled: Array.isArray(parsed.handled) ? parsed.handled : [],
			lease: parsed.lease,
			lastRunAt: parsed.lastRunAt,
		};
	} catch {
		return undefined;
	}
}

/**
 * The fingerprints of the candidates that were observed.
 *
 * A state of an older run carries the list under the name `seen`; it is
 * read as the list of the known candidates, so a state is never lost.
 */
function knownOf(parsed: JournalState): string[] {
	if (Array.isArray(parsed.known)) return parsed.known;
	const legacy = (parsed as { seen?: unknown }).seen;
	if (Array.isArray(legacy)) return legacy as string[];
	return [];
}

/** Write the state of the journal. */
export function writeJournalState(
	dir: string,
	state: JournalState,
): void {
	mkdirSync(dir, { recursive: true });
	writeFileSync(journalStatePath(dir), `${JSON.stringify(state, null, 2)}\n`);
}

/**
 * Append a candidate to the journal.
 *
 * A candidate that was already seen is not appended twice: the
 * fingerprint is the identity of the observation.
 */
export function appendCandidate(
	dir: string,
	candidate: LearningCandidate,
): boolean {
	const state = readJournalState(dir) ?? { cursor: 0, known: [], handled: [] };
	if (state.known.includes(candidate.candidateId)) return false;
	mkdirSync(dir, { recursive: true });
	const file = journalCandidatesPath(dir);
	const line = `${JSON.stringify(candidate)}\n`;
	const existing = existsSync(file) ? readFileSync(file, "utf8") : "";
	writeFileSync(file, `${existing}${line}`);
	state.known = [...state.known, candidate.candidateId].slice(-5000);
	writeJournalState(dir, state);
	return true;
}

/** The candidates of the journal. */
export function readCandidates(dir: string): LearningCandidate[] {
	const file = journalCandidatesPath(dir);
	if (!existsSync(file)) return [];
	const candidates: LearningCandidate[] = [];
	for (const line of readFileSync(file, "utf8").split("\n")) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		try {
			candidates.push(JSON.parse(trimmed) as LearningCandidate);
		} catch {
			// A truncated last line is expected after a crash.
		}
	}
	return candidates;
}

/**
 * Take the lease of the journal.
 *
 * The lease is the promise that one worker processes the candidates.
 * A lease that is already held by another owner is refused, so a second
 * worker waits instead of doubling the work.
 */
export function takeLease(
	dir: string,
	owner: string,
	now: string,
): boolean {
	const state = readJournalState(dir) ?? {
		cursor: 0,
		known: [],
		handled: [],
	};
	if (state.lease && state.lease.owner !== owner) return false;
	state.lease = { owner, at: now };
	writeJournalState(dir, state);
	return true;
}

/** Release the lease of the journal. */
export function releaseLease(dir: string, owner: string): void {
	const state = readJournalState(dir);
	if (!state?.lease || state.lease.owner !== owner) return;
	state.lease = undefined;
	writeJournalState(dir, state);
}

/**
 * The candidates of one batch.
 *
 * The batch holds the candidates that were not handled yet, at most
 * `limit` of them, and it leaves out the ones whose evidence is
 * incomplete: an incomplete observation is not a lesson.
 */
export function claimBatch(
	dir: string,
	options: { limit: number; includeIncomplete?: boolean },
): LearningCandidate[] {
	const state = readJournalState(dir) ?? {
		cursor: 0,
		known: [],
		handled: [],
	};
	const handled = new Set(state.handled);
	return readCandidates(dir)
		.filter((candidate) => !handled.has(candidate.candidateId))
		.filter(
			(candidate) =>
				options.includeIncomplete === true ||
				candidate.completeness === "complete",
		)
		.slice(0, Math.max(0, options.limit));
}

/**
 * Mark the candidates of a batch as handled.
 *
 * The cursor moves with the batch, so a restart continues where the
 * last run stopped instead of starting over.
 */
export function completeBatch(
	dir: string,
	candidates: LearningCandidate[],
): number {
	const state = readJournalState(dir) ?? {
		cursor: 0,
		known: [],
		handled: [],
	};
	const known = new Set(state.handled);
	for (const candidate of candidates) known.add(candidate.candidateId);
	state.handled = [...known].slice(-5000);
	state.cursor = state.cursor + candidates.length;
	writeJournalState(dir, state);
	return state.cursor;
}

/** Record the moment of a run, for the debounce of the worker. */
export function recordRun(dir: string, at: string): void {
	const state = readJournalState(dir) ?? {
		cursor: 0,
		known: [],
		handled: [],
	};
	state.lastRunAt = at;
	writeJournalState(dir, state);
}
