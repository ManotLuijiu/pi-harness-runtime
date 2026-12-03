/**
 * The recorder of the session diagnostics.
 *
 * The recorder is the only writer of the trace. It has two destinations and
 * one rule about the order of the work:
 *
 *   producer -> redact -> local archive -> ship
 *
 * The redaction happens BEFORE the local write and before the
 * transmission, because a credential that reaches the disk is a
 * credential that has to be deleted from the disk.
 *
 * The local archive is written first, and it is written synchronously. A
 * critical event is durable before the recorder returns, so a crash of the
 * process cannot lose the link of the chain. The remote delivery is
 * asynchronous: the work of the agent never waits for the network.
 *
 * Two failure rules:
 *
 *   1. A failure of the archive is counted, never logged through the
 *      pipeline that failed. A logging failure that logs itself is an
 *      infinite loop.
 *   2. A drop is visible. When a limit of the archive is reached, the
 *      number of dropped events is counted and exposed, so nobody has to
 *      guess whether a chain is complete.
 */
import { type RedactionOptions } from "./redact.js";
import { type SessionDiagnosticEvent, type SessionDiagnosticInput } from "./session-diagnostics.js";
import type { SessionDiagnosticsConfig } from "./session-diagnostics-config.js";
/**
 * The redaction limits of the trace.
 *
 * The limits are tighter than the limits of the log pipeline: a trace is
 * read by a human and by a review agent, and a fact that is long enough
 * to be a sentence is a fact that carries content.
 */
export declare const SESSION_REDACTION_OPTIONS: RedactionOptions;
export interface SessionDiagnosticsRecorderOptions {
    /** The resolved policy. */
    config: SessionDiagnosticsConfig;
    /** The clock. The tests drive it. */
    now?: () => number;
    /** The id factory of the events. The tests drive it. */
    createEventId?: () => string;
    /** The id factory of the installation. */
    installationId?: string;
    /** The version of the application. */
    appVersion?: string;
    /** The version of the host. */
    hostVersion?: string;
    /** The remote delivery. The recorder does not know how it works. */
    ship?: (event: SessionDiagnosticEvent) => void;
}
/** The counters of the recorder. */
export interface SessionDiagnosticsCounters {
    /** The events that were recorded. */
    recorded: number;
    /** The events that were written to the local archive. */
    archived: number;
    /** The events that were handed to the remote delivery. */
    shipped: number;
    /** The events that were dropped because a limit was reached. */
    dropped: number;
    /** The events whose write failed. */
    failed: number;
}
/**
 * The recorder of the trace.
 */
export declare class SessionDiagnosticsRecorder {
    private readonly config;
    private readonly now;
    private readonly createEventId;
    private readonly installationId;
    private readonly appVersion;
    private readonly hostVersion;
    private readonly ship;
    private readonly counters;
    /** The position of the last event of a session. */
    private readonly sequence;
    constructor(options: SessionDiagnosticsRecorderOptions);
    /** The counters of the recorder. */
    getCounters(): SessionDiagnosticsCounters;
    /** The resolved policy. */
    getConfig(): SessionDiagnosticsConfig;
    /**
     * Record one event of the trace.
     *
     * Never throws: a failure of the diagnostics must never break the
     * work of the agent.
     */
    record(input: SessionDiagnosticInput): SessionDiagnosticEvent | undefined;
    /**
     * Build the event of an input.
     *
     * Exposed for the tests: the shape of an event is a fact of the
     * contract, not a side effect of the write.
     */
    buildEvent(input: SessionDiagnosticInput): SessionDiagnosticEvent;
    /** Write the event to the local archive. */
    private appendToArchive;
    /** The file of the day of the event. */
    private archiveFile;
    /**
     * Rotate the file when the write would exceed the limit.
     *
     * When every rotation slot is taken, the oldest file is removed and
     * its events are counted as dropped: a chain that lost a link must
     * never look complete.
     */
    private rotateIfNeeded;
    /** Delete the archive files that are too old or too many. */
    private enforceRetention;
    /**
     * Remove a file of the archive and count the events it held.
     *
     * The count is what makes the drop visible: a reader of the status
     * has to know that the archive does not hold the whole chain.
     */
    private dropFile;
}
/**
 * Read the events of the local archive.
 *
 * The reader is the query path of the trace: a review agent and the owner
 * read the archive the same way, so the same filters apply to both.
 */
export declare function readSessionArchive(dir: string, filters?: {
    sessionId?: string;
    requestId?: string;
    questionId?: string;
    eventId?: string;
    since?: string;
    until?: string;
    limit?: number;
}): SessionDiagnosticEvent[];
/**
 * The gaps of a chain.
 *
 * A chain is a sequence: the events of a session carry their position. A
 * gap means that an event is missing, so a reader never has to assume
 * that a chain is complete because it looks complete.
 */
export declare function archiveGaps(events: SessionDiagnosticEvent[]): {
    sessionId: string;
    from: number;
    to: number;
}[];
//# sourceMappingURL=session-diagnostics-recorder.d.ts.map