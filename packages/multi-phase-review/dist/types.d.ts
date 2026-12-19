/**
 * Types of the three-phase implementation, review and validation workflow.
 *
 * The workflow separates implementation (Phase 1), comprehensive review
 * (Phase 2) and validation (Phase 3). A
 * review signal that arrives during Phase 1 is recorded, never executed.
 */
import type { IndexEntry } from "./scope.js";
/** The phase the task currently is in. */
export type TwoPhasePhase = "implementation" | "review_pending" | "review" | "review_fixes" | "test_pending" | "complete";
/** What a todo item represents. */
export type TodoKind = "implement" | "review" | "review_fix" | "test" | "other";
/** A "review now" signal that arrived while the implementation was running. */
export interface ReviewSignal {
    /** Who raised the signal (tool name, agent name, command). */
    source: string;
    /** The files the signal points at (best effort). */
    files: string[];
    /** Why the signal was raised, in one short line. */
    reason: string;
    /** ISO timestamp of the signal. */
    at: string;
}
/** One review unit: a logical scope of the task diff. */
export interface ReviewChunk {
    id: string;
    label: string;
    files: string[];
    status: "pending" | "done";
    /**
     * The command that shows the change of a file of the chunk.
     *
     * The reviewer needs the patch of the task, not the patch of the
     * session: a file that was already changed before the task started is
     * shown against the snapshot it started from.
     */
    evidence?: Record<string, string>;
    /** The files of the chunk that the task deleted. */
    deletedFiles?: string[];
}
/** A confirmed finding of the review. */
export interface ReviewFinding {
    id: string;
    severity: "low" | "medium" | "high";
    summary: string;
    chunkId?: string;
    /** A finding the user accepted as a known issue. */
    accepted?: boolean;
    at: string;
}
/** The persisted state of the workflow for one task. */
export interface TwoPhaseState {
    phase: TwoPhasePhase;
    /** The task the state belongs to (the session id). */
    taskId: string;
    /**
     * The workflow of the task.
     *
     * A session runs several tasks, and the authorship of a task belongs
     * to the task and not to the session: the second task of a session
     * does not inherit the authors of the first one. The id is created
     * with the workflow and kept by the state file, so a restart does
     * not change it and the next work of the session gets a new one.
     */
    workflowId: string;
    /** The revision the task started at: the review scope is the diff since then. */
    startRevision: string | null;
    /**
     * The identity of the work the state belongs to.
     *
     * The phase belongs to the work and not to the session: a session that
     * runs two tasks has two workflows, and a finished workflow never
     * finishes the work that comes after it. The identity is recorded when
     * the workflow finishes, so a later request can tell the work of the
     * finished workflow from the work that follows it.
     */
    taskIdentity?: string;
    /**
     * The content hash of the files that were already changed when the task
     * started.
     *
     * The baseline separates the work of this task from the work that came
     * before it: a file that was already changed and that did not change
     * again is not part of the scope of the review.
     */
    baselineFiles?: Record<string, string>;
    /**
     * The index of the task start: the files that were staged when the
     * task started, with their content and their mode.
     *
     * The work that was staged before the task began is not the work of
     * the task. A review compares the index of now with this snapshot, so
     * that work stays out of the review.
     */
    baselineIndex?: Record<string, IndexEntry>;
    /** The files the review covers. */
    scopeFiles: string[];
    /** The review chunks the scope was split into. */
    chunks: ReviewChunk[];
    /** Every review signal that was recorded (deduplicated). */
    signals: ReviewSignal[];
    /** The findings the review produced. */
    findings: ReviewFinding[];
    /** The subject of the queued review todo (one item, not many). */
    reviewTodoSubject?: string;
    /** The description of the queued review todo. */
    reviewTodoDescription?: string;
    /** ISO timestamp of the last write. */
    updatedAt: string;
}
//# sourceMappingURL=types.d.ts.map