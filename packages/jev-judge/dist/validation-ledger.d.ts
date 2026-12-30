/**
 * Validation Ledger - a durable record of which validation tier ran, when,
 * how long it took and whether it passed.
 *
 * The harness never runs the tests itself, so the ledger is written by the
 * agent (or by any tool that knows the result) through
 * `scripts/validation-run.ts`. The ledger is the only mechanical source for
 * the question "did the final tier already pass?" - without it the harness
 * would have to trust the agent's own report, and a todo could be completed
 * while its final acceptance check is still pending.
 *
 * Storage is plain NDJSON (one JSON object per line) so the file stays
 * inspectable with `tail`, `jq` or `less`:
 *
 * ```text
 * ~/.pi-harness-runtime/logs/validation-runs.jsonl
 * ```
 *
 * The file is rotated when it grows past `maxBytes` (the previous content
 * becomes `<path>.1`).
 */
import type { TodoItem } from "./todo-provider.js";
import { type ValidationState, type ValidationTierKind, type ValidationTierState } from "./validation-plan.js";
/**
 * Result of a single validation run.
 */
export type ValidationRunStatus = "passed" | "failed" | "timeout" | "error" | "skipped";
/**
 * One recorded validation run.
 */
export interface ValidationRunRecord {
    /** ISO timestamp of the end of the run. */
    ts: string;
    /** Which tier was executed. */
    tier: ValidationTierKind;
    /** Outcome of the run. */
    status: ValidationRunStatus;
    /** Todo item the run belongs to. */
    itemId?: number;
    /** Subject of the todo item (denormalized for readable logs). */
    itemSubject?: string;
    /** The command that was executed. */
    command?: string;
    /** Human label of the tier. */
    label?: string;
    /** Wall-clock duration of the run in milliseconds. */
    durationMs?: number;
    /** Number of records the tier exercised, when it is data-volume bound. */
    datasetSize?: number;
    /** Exit code of the command, when it produced one. */
    exitCode?: number;
    /**
     * The digest of the code that the run measured.
     *
     * A run says that the tests were green, but not on which code. The
     * digest names the content of the files of the scope of the run, so a
     * later check can tell whether the code changed after the run: the
     * same function computes the digest again, and two digests that are
     * equal mean that the code did not change.
     */
    codeDigest?: string;
    /**
     * The files the digest was taken over.
     *
     * The scope is part of the record: a digest without the files it
     * covers cannot be compared with anything.
     */
    codeFiles?: string[];
    /**
     * The workspace the run measured.
     *
     * The ledger is shared by every workspace of the machine, and the
     * digest of the code of one workspace says nothing about the code of
     * another one.
     */
    workspace?: string;
    /**
     * The session that ran the tier.
     *
     * The ids of the items are session-local, so the run 42 of one
     * session and the run 42 of another session are two different runs.
     * The session says which run is which.
     */
    sessionId?: string;
    /**
     * The workflow the run belongs to.
     *
     * The workflow is the task: a session that runs a second task gets a
     * new workflow, and the run of the first task is not the run of the
     * second one.
     */
    workflowId?: string;
    /** Free-form note (e.g. "5 of 320 tests failed"). */
    note?: string;
}
/**
 * The identity of the work a run belongs to.
 *
 * A run is evidence of the work of the session that recorded it, and of
 * nothing else. Every field that the identity names has to be equal in
 * the run and in the identity: a run that names no session belongs to no
 * session, and a run of no session is evidence of nothing.
 */
export interface ValidationIdentity {
    /** The workspace of the work. */
    workspace?: string;
    /** The session that ran the tier. */
    sessionId?: string;
    /** The workflow the run belongs to. */
    workflowId?: string;
}
/**
 * Does a run belong to the work of an identity?
 *
 * The comparison is strict: a field that the identity names and the run
 * does not is a mismatch, not a match.
 *
 * @param {ValidationRunRecord} run
 * @param {ValidationIdentity} identity
 * @returns {boolean}
 */
export declare function runMatchesIdentity(run: ValidationRunRecord, identity: ValidationIdentity): boolean;
/**
 * Aggregated validation state of a todo item.
 */
export type { ValidationState, ValidationTierState };
/**
 * Options for the ledger.
 */
export interface ValidationLedgerOptions {
    /** Path of the NDJSON ledger file. */
    path?: string;
    /** Rotation threshold in bytes (default 5 MB). */
    maxBytes?: number;
    /**
     * Mirror sink: called for every recorded run.
     *
     * The harness uses it to ship the ledger through the central logging
     * pipeline, so the runs are archived next to the other application logs.
     */
    onRecord?: (record: ValidationRunRecord) => void;
}
/**
 * Default location of the ledger.
 */
export declare function defaultLedgerPath(): string;
/**
 * Parse one ledger line. Returns `null` for malformed lines.
 */
export declare function parseRunRecord(line: string): ValidationRunRecord | null;
/**
 * Parse a whole ledger file. Malformed lines are skipped, not fatal.
 */
export declare function parseLedgerContent(content: string): ValidationRunRecord[];
/**
 * Durable ledger of validation runs.
 */
export declare class ValidationLedger {
    private readonly path;
    private readonly maxBytes;
    private readonly onRecord?;
    constructor(options?: ValidationLedgerOptions);
    /** Path of the ledger file. */
    get filePath(): string;
    /**
     * Record a validation run.
     *
     * Never throws: a broken ledger must not break the work it describes.
     */
    record(input: Omit<ValidationRunRecord, "ts"> & {
        ts?: string;
    }): ValidationRunRecord | null;
    /**
     * Read every recorded run.
     */
    read(): ValidationRunRecord[];
    /**
     * Every run recorded for one todo item.
     *
     * An identity narrows the runs to the ones of that work: the ledger
     * is shared by every session of the machine, and the ids of the
     * items are session-local.
     */
    runsFor(itemId: number, identity?: ValidationIdentity): ValidationRunRecord[];
    /**
     * The latest run of one tier for one todo item.
     */
    latestFor(itemId: number, tier: ValidationTierKind, identity?: ValidationIdentity): ValidationRunRecord | undefined;
    /**
     * The aggregated validation state of a todo item.
     */
    stateFor(item: TodoItem | null | undefined, identity?: ValidationIdentity): ValidationState;
    /**
     * True when the item must not be completed yet because its final tier is
     * still pending.
     */
    isFinalTierPending(item: TodoItem | null | undefined, identity?: ValidationIdentity): boolean;
    private append;
    private rotateIfNeeded;
}
//# sourceMappingURL=validation-ledger.d.ts.map