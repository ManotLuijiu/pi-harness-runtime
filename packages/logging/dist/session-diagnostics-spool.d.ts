/**
 * The bounded retry spool of the session diagnostics.
 *
 * The spool is NOT an archive. It is the temporary home of the events
 * that the server has not acknowledged yet, and it exists so that a
 * delivery that fails during an outage is not a lost link of the chain.
 *
 * The rules of the spool:
 *
 *   1. It is bounded. The number of events is limited, and the events
 *      that do not fit are dropped from the OLDEST end. The number of
 *      dropped events is counted, so nobody has to guess whether a chain
 *      is complete.
 *   2. It is durable. The events are written synchronously, so a crash
 *      of the process between the failed delivery and the next attempt
 *      does not lose them.
 *   3. It is not a secret store. The events in the spool are the REDACTED
 *      events: the redaction happened before the transport saw them.
 *   4. It never leaks one session into another. A drained event is
 *      delivered with its own session id, and the spool keeps the events
 *      of every session that has not been acknowledged.
 */
import type { SessionDiagnosticEvent } from "./session-diagnostics.js";
/** The counters of the spool. */
export interface SessionSpoolCounters {
    /** The number of events in the spool. */
    depth: number;
    /** The number of events that were dropped by the bound. */
    dropped: number;
    /** The age of the oldest event in milliseconds. */
    oldestAgeMs: number;
}
/**
 * The number of events that the spool dropped since it was created.
 *
 * The count is read from the file of the counters, so it survives a
 * restart of the process.
 */
export declare function readSpoolDropped(dir: string | undefined): number;
/**
 * Append the events to the spool.
 *
 * The write is synchronous and the bound is applied after it, so the
 * events of the chain are never lost by a crash of the process. The
 * events that do not fit are removed from the oldest end.
 */
export declare function appendToSpool(dir: string, events: SessionDiagnosticEvent[], maxEvents: number): {
    depth: number;
    dropped: number;
};
/**
 * The ids of the slice that waits for its acknowledgement.
 *
 * The boundary is the identity of the in-flight slice: the events that
 * arrive while it waits stay BEHIND it, so a new event never changes
 * the identity of the retry.
 */
export declare function readInflightSlice(dir: string | undefined): string[];
/**
 * Remember the slice that waits for its acknowledgement.
 *
 * The write is best effort: a boundary that cannot be written still
 * holds for the process that selected the slice.
 */
export declare function writeInflightSlice(dir: string | undefined, ids: string[]): void;
/**
 * Forget the slice that waits for its acknowledgement.
 */
export declare function clearInflightSlice(dir: string | undefined): void;
/**
 * The events of the spool, oldest first.
 */
export declare function readSpool(dir: string): SessionDiagnosticEvent[];
/**
 * Remove the events that the server acknowledged.
 *
 * The removal is by identity: the event id. An event that was never
 * spooled is not removed, and an event that was spooled twice is
 * removed once.
 */
export declare function acknowledgeSpool(dir: string, acknowledged: SessionDiagnosticEvent[]): number;
/**
 * The counters of the spool.
 */
export declare function spoolCounters(dir: string | undefined, _maxEvents: number): SessionSpoolCounters;
/**
 * Remove the events of the spool that are too many.
 *
 * The spool is temporary storage: an event that has waited longer than
 * the retention of the archive has no value anymore.
 */
export declare function pruneSpool(dir: string, maxEvents: number): {
    depth: number;
    dropped: number;
};
/**
 * The files of the spool directory.
 *
 * Exposed for the status: the spool must be visible, not a hidden
 * directory that nobody knows about.
 */
export declare function spoolFiles(dir: string | undefined): string[];
/**
 * The size of the spool directory in bytes.
 */
export declare function spoolSizeBytes(dir: string | undefined): number;
//# sourceMappingURL=session-diagnostics-spool.d.ts.map