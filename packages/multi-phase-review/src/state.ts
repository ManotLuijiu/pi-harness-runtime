/**
 * The persisted state of the three-phase workflow.
 *
 * The state survives a restart and a compaction, so the phase, the task start
 * revision, the review scope, the finished chunks and the open findings are
 * never lost.
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import type { IndexEntry } from "./scope.js";
import type {
	ReviewChunk,
	ReviewFinding,
	ReviewSignal,
	TwoPhasePhase,
	TwoPhaseState,
} from "./types.js";

/** The directory the state files live in. */
export const TWO_PHASE_STATE_DIR = join(
	homedir(),
	".pi-harness-runtime",
	"two-phase-review",
);

const PHASE_ORDER: Record<TwoPhasePhase, number> = {
	implementation: 0,
	review_pending: 1,
	review: 2,
	review_fixes: 3,
	test_pending: 4,
	complete: 5,
};

/** Makes the name of a temporary state file unique. */
let writeCounter = 0;

/** A fresh state for a task. */
export function createState(taskId: string, startRevision: string | null = null): TwoPhaseState {
	return {
		phase: "implementation",
		taskId,
		// The workflow of the task: a session that runs a second task
		// gets a new workflow, and the authorship of the first task does
		// not carry over to it.
		workflowId: randomUUID(),
		startRevision,
		scopeFiles: [],
		chunks: [],
		signals: [],
		findings: [],
		updatedAt: new Date().toISOString(),
	};
}

/** Make a file name safe for the file system. */
export function safeFileName(taskId: string): string {
	return (taskId || "default").replace(/[^A-Za-z0-9._-]+/g, "_");
}

/** The entries of a directory, for a readable error message. */
function listDir(dir: string): string {
	try {
		return readdirSync(dir).join(",");
	} catch {
		return "<unreadable>";
	}
}

function isPhase(value: unknown): value is TwoPhasePhase {
	return (
		typeof value === "string" &&
		[
			"implementation",
			"review_pending",
			"review",
			"review_fixes",
			"test_pending",
			"complete",
		].includes(value)
	);
}

/** Repair a state that was read from disk. */
export function normalizeState(value: unknown, taskId: string): TwoPhaseState {
	const raw = (value ?? {}) as Partial<TwoPhaseState>;
	return {
		phase: isPhase(raw.phase) ? raw.phase : "implementation",
		taskId: typeof raw.taskId === "string" && raw.taskId ? raw.taskId : taskId,
		// The workflow of the task survives the restart: without it the
		// authorship of the task would be keyed by the session, and the
		// next task of the session would inherit it.
		workflowId: workflowIdOf(raw),
		startRevision: typeof raw.startRevision === "string" ? raw.startRevision : null,
		// The identity of the work survives the restart: without it every
		// work would look new after the session came back.
		taskIdentity: typeof raw.taskIdentity === "string" ? raw.taskIdentity : undefined,
		// The baseline of the task survives the restart: without it the
		// scope of the review would cover the work that came before it.
		baselineFiles: isStringRecord(raw.baselineFiles) ? raw.baselineFiles : undefined,
		// The index of the task start survives the restart too: without
		// it a review cannot tell the staged work of the task from the
		// work that was staged before the task began. A snapshot that is
		// not whole is no snapshot at all: a half known index would
		// decide the scope of the review on a fact that is not there.
		baselineIndex: isIndexRecord(raw.baselineIndex) ? raw.baselineIndex : undefined,
		scopeFiles: Array.isArray(raw.scopeFiles) ? raw.scopeFiles.filter((f) => typeof f === "string") : [],
		chunks: normalizedList(raw.chunks, isChunk).map(normalizeChunk),
		signals: normalizedList(raw.signals, isSignal),
		findings: normalizedList(raw.findings, isFinding),
		reviewTodoSubject:
			typeof raw.reviewTodoSubject === "string" ? raw.reviewTodoSubject : undefined,
		reviewTodoDescription:
			typeof raw.reviewTodoDescription === "string" ? raw.reviewTodoDescription : undefined,
		updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : new Date().toISOString(),
	};
}

/** The usable entries of a list of the persisted state. */
function normalizedList<T>(value: unknown, usable: (entry: unknown) => entry is T): T[] {
	if (!Array.isArray(value)) return [];
	return value.filter((entry) => usable(entry));
}

/**
 * The workflow of a state that was read from the disk.
 *
 * A state of an older version names no workflow: it gets one, and the
 * runtime writes it with the next state. The id of a state that names a
 * workflow stays the same, so a restart does not change the authorship
 * of the task.
 */
function workflowIdOf(raw: Partial<TwoPhaseState>): string {
	return typeof raw.workflowId === "string" && raw.workflowId
		? raw.workflowId
		: randomUUID();
}

/** Is the value a record of strings (the baseline of the task)? */
function isStringRecord(value: unknown): value is Record<string, string> {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	return Object.values(value).every((entry) => typeof entry === "string");
}

/** Is the value an entry of the index of the task start? */
function isIndexEntry(value: unknown): value is IndexEntry {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const entry = value as Partial<IndexEntry>;
	return (
		(entry.blob === null || typeof entry.blob === "string") &&
		(entry.mode === null || typeof entry.mode === "string")
	);
}

/** Is the value the index of the task start? */
function isIndexRecord(value: unknown): value is Record<string, IndexEntry> {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	return Object.values(value).every((entry) => isIndexEntry(entry));
}

/** Is the chunk of a persisted state usable? */
function isChunk(value: unknown): value is ReviewChunk {
	if (!value || typeof value !== "object") return false;
	const chunk = value as Partial<ReviewChunk>;
	return (
		typeof chunk.id === "string" &&
		typeof chunk.label === "string" &&
		Array.isArray(chunk.files) &&
		chunk.files.every((file) => typeof file === "string") &&
		(chunk.status === "pending" || chunk.status === "done")
	);
}

/**
 * The chunk of a persisted state, with its optional fields in a usable shape.
 *
 * The evidence of a chunk names the command that shows the change of a file
 * of the task. A persisted value that is not a map of commands is dropped,
 * so the reviewer never sees a broken command.
 */
function normalizeChunk(chunk: ReviewChunk): ReviewChunk {
	const next: ReviewChunk = { ...chunk };
	const evidence = chunk.evidence;
	if (evidence && typeof evidence === "object" && !Array.isArray(evidence)) {
		const usable: Record<string, string> = {};
		for (const [file, command] of Object.entries(evidence)) {
			if (typeof command === "string") usable[file] = command;
		}
		next.evidence = Object.keys(usable).length > 0 ? usable : undefined;
	} else {
		delete next.evidence;
	}
	if (Array.isArray(chunk.deletedFiles)) {
		const deleted = chunk.deletedFiles.filter((file) => typeof file === "string");
		next.deletedFiles = deleted.length > 0 ? deleted : undefined;
	} else {
		delete next.deletedFiles;
	}
	return next;
}

/** Is the signal of a persisted state usable? */
function isSignal(value: unknown): value is ReviewSignal {
	if (!value || typeof value !== "object") return false;
	const signal = value as Partial<ReviewSignal>;
	return (
		typeof signal.source === "string" &&
		typeof signal.reason === "string" &&
		Array.isArray(signal.files) &&
		signal.files.every((file) => typeof file === "string")
	);
}

/** Is the finding of a persisted state usable? */
function isFinding(value: unknown): value is ReviewFinding {
	if (!value || typeof value !== "object") return false;
	const finding = value as Partial<ReviewFinding>;
	return typeof finding.id === "string" && typeof finding.summary === "string";
}

/** The state of one task on disk. */
export class TwoPhaseStateStore {
	constructor(private readonly dir: string = TWO_PHASE_STATE_DIR) {}

	/** The file the state of the task lives in. */
	path(taskId: string): string {
		return join(this.dir, `${safeFileName(taskId)}.json`);
	}

	/**
	 * Read the state of the task.
	 *
	 * `null` means that there is no state. A state that exists but cannot be
	 * read is an error: it must not be mistaken for a fresh task, because that
	 * would lose the revision the task started at and the progress of the
	 * review.
	 */
	read(taskId: string): TwoPhaseState | null {
		const path = this.path(taskId);
		if (!existsSync(path)) return null;
		let content: string;
		try {
			content = readFileSync(path, "utf8");
		} catch (error) {
			throw new Error(
				`the state file could not be read: ${(error as Error).message}; path=${path}`,
				{ cause: error },
			);
		}
		let parsed: unknown;
		try {
			parsed = JSON.parse(content);
		} catch (error) {
			throw new Error(
				`the state file is not valid JSON: ${(error as Error).message}; path=${path}`,
				{ cause: error },
			);
		}
		if (!parsed || typeof parsed !== "object") {
			throw new Error(`the state file does not contain a state: path=${path}`);
		}
		return normalizeState(parsed, taskId);
	}

	/**
	 * Write the state of the task.
	 *
	 * A failing write is reported to the caller: the runtime decides whether
	 * the session may continue without the state, the test sees the reason.
	 */
	write(state: TwoPhaseState): TwoPhaseState {
		const next: TwoPhaseState = { ...state, updatedAt: new Date().toISOString() };
		mkdirSync(this.dir, { recursive: true });
		const path = this.path(next.taskId);
		// Every writer uses its own temporary file, so two writers cannot
		// rename the content of each other.
		const temporary = `${path}.${process.pid}.${writeCounter++}.tmp`;
		try {
			writeFileSync(temporary, JSON.stringify(next, null, 2), "utf8");
			renameSync(temporary, path);
		} catch (error) {
			throw new Error(
				`the state file could not be written: ${(error as Error).message}; dir=${this.dir}; entries=${listDir(this.dir)}`,
				{ cause: error },
			);
		}
		return next;
	}

	/** Remove the state of the task. */
	clear(taskId: string): void {
		try {
			rmSync(this.path(taskId), { force: true });
		} catch {
			// Nothing to remove.
		}
	}
}

/** Move to a phase, never backwards. */
export function moveToPhase(state: TwoPhaseState, phase: TwoPhasePhase): TwoPhaseState {
	if (PHASE_ORDER[phase] <= PHASE_ORDER[state.phase]) return state;
	return { ...state, phase };
}

/** Record a review signal. The phase does not change. */
export function recordSignal(state: TwoPhaseState, signal: ReviewSignal): TwoPhaseState {
	const key = `${signal.source}::${[...signal.files].sort().join(",")}::${signal.reason
		.trim()
		.toLowerCase()}`;
	if (state.signals.some((entry) => `${entry.source}::${[...entry.files]
		.sort()
		.join(",")}::${entry.reason.trim().toLowerCase()}` === key)) {
		return state;
	}
	return { ...state, signals: [...state.signals, signal] };
}

/** The implementation is done: the review waits for its scope. */
export function transitionToReviewPending(
	state: TwoPhaseState,
	scopeFiles: string[],
): TwoPhaseState {
	return { ...moveToPhase(state, "review_pending"), scopeFiles };
}

/** The review starts with the given chunks. */
export function startReview(state: TwoPhaseState, chunks: ReviewChunk[]): TwoPhaseState {
	return { ...moveToPhase(state, "review"), chunks };
}

/** Mark a review chunk as finished. */
export function markChunkDone(state: TwoPhaseState, chunkId: string): TwoPhaseState {
	const chunks = state.chunks.map((chunk) =>
		chunk.id === chunkId ? { ...chunk, status: "done" as const } : chunk,
	);
	return { ...state, chunks };
}

/** Record a confirmed finding. */
export function recordFinding(state: TwoPhaseState, finding: ReviewFinding): TwoPhaseState {
	return { ...state, findings: [...state.findings, finding] };
}

/**
 * The review found something: the fixes are now the work.
 *
 * The fixes start when the review is finished: a fix phase before the review
 * ran would hide the work that is still open.
 */
export function transitionToReviewFixes(state: TwoPhaseState): TwoPhaseState {
	if (state.phase !== "review") return state;
	if (!allChunksDone(state)) return state;
	return moveToPhase(state, "review_fixes");
}

/**
 * The review is done: the validation of the task is now the work.
 *
 * The phase only moves when the review really ran over every chunk: a test
 * phase before the review would hide the work that is still open.
 */
export function transitionToTestPending(state: TwoPhaseState): TwoPhaseState {
	if (state.phase !== "review" && state.phase !== "review_fixes") return state;
	if (!allChunksDone(state)) return state;
	return moveToPhase(state, "test_pending");
}

/** Every chunk is finished. */
export function allChunksDone(state: TwoPhaseState): boolean {
	return state.chunks.length > 0 && state.chunks.every((chunk) => chunk.status === "done");
}

/**
 * The work is finished.
 *
 * The task is only complete when the review ran over every chunk. The
 * implementation phase never completes the task on its own.
 */
export function markComplete(state: TwoPhaseState): TwoPhaseState {
	if (state.phase === "implementation" || state.phase === "review_pending") return state;
	if (!allChunksDone(state)) return state;
	return moveToPhase(state, "complete");
}

/**
 * The task changed no file, so there is nothing to review.
 *
 * This is the one case in which the implementation phase completes the task
 * on its own: a review without a diff has nothing to cover. A scope with
 * files never completes here - that scope needs the review.
 */
export function completeWithoutReview(
	state: TwoPhaseState,
	scopeFiles: string[] = [],
): TwoPhaseState {
	if (state.phase !== "implementation") return state;
	if (scopeFiles.length > 0) return state;
	return moveToPhase(state, "complete");
}

/** Is a review queued? */
export function hasQueuedReview(state: TwoPhaseState): boolean {
	return state.signals.length > 0;
}
