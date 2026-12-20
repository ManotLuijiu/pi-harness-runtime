/**
 * Ontology Pilot - Bounded process
 *
 * A command that must always return. The deadline is absolute and monotonic,
 * the captured output is bounded, and the cleanup ends only the process group
 * the probe created and reaps it.
 */
/** Bounds of a bounded run. */
export interface BoundedOptions {
    /** Absolute deadline of the run, measured on the monotonic clock. */
    deadlineMs: number;
    /** Hard cap of the captured stdout. */
    maxOutputBytes: number;
    /** Milliseconds between SIGTERM and SIGKILL. */
    graceMs?: number;
    /** Working directory of the child. */
    cwd?: string;
    /** The environment of the child. Nothing is inherited implicitly. */
    env?: Record<string, string>;
}
/** The result of a bounded run. */
export interface BoundedResult {
    exitCode: number | null;
    signal: string | null;
    stdout: string;
    stderr: string;
    /** Bytes that were produced beyond the cap. */
    droppedBytes: number;
    timedOut: boolean;
    truncated: boolean;
    durationMs: number;
}
/**
 * Run a command under an absolute deadline.
 *
 * The child leads its own process group, so the cleanup can end the whole
 * group without touching a process of an unrelated parent. The child is
 * always reaped, and the run always returns.
 */
export declare function runBounded(command: string, args: string[], options: BoundedOptions): Promise<BoundedResult>;
//# sourceMappingURL=bounded-process.d.ts.map