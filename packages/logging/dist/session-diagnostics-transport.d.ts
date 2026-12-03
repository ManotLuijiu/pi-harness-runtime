/**
 * The transport of the session diagnostics.
 *
 * The trace leaves the machine over the same authenticated endpoint the
 * log pipeline uses, but on its own path:
 *
 *   recorder -> projection -> batch -> authenticated POST -> acknowledgement
 *
 * Why a path of its own and not the shared shipper:
 *
 *   1. The shared shipper samples BEFORE it buffers. A trace is a chain,
 *      and a missing link breaks the reconstruction, so the links of the
 *      chain must never be sampled.
 *   2. The shared classifier decides by an event allowlist that knows
 *      nothing about the trace. The trace has its own explicit opt-in
 *      (`PI_SESSION_DIAGNOSTICS=server|both`), so it must not inherit a
 *      decision from a different configuration.
 *
 * The delivery proof is the acknowledgement of the server. A configured
 * URL is not a delivery: the server answers 202 only after the durable
 * write, and a 401 or a 503 is a failed delivery that the status reports
 * as such.
 */
import { type SessionSpoolCounters } from "./session-diagnostics-spool.js";
import type { LogRecord } from "./types.js";
import type { SessionDiagnosticEvent } from "./session-diagnostics.js";
/** The source of the trace records. */
export declare const SESSION_DIAGNOSTICS_SOURCE = "harness.session-diagnostics";
/**
 * The maximum number of records in one request.
 *
 * The number is the limit of the receiver: the ingest contract refuses
 * a batch with more records, so a request that exceeds it is refused and
 * the queue would never drain.
 */
export declare const SESSION_DIAGNOSTICS_MAX_RECORDS = 1000;
/**
 * The maximum size of the body of one request in bytes.
 *
 * The budget stays well below the size of the body that the receiver
 * reads, so a batch of the record limit still fits.
 */
export declare const SESSION_DIAGNOSTICS_MAX_BATCH_BYTES: number;
/**
 * The field names of the wire projection.
 *
 * The server drops a field whose name carries private content, and the
 * check is a substring match. The identifiers of the trace therefore
 * travel under names that say what they are without naming the private
 * thing they point at: the pending question is `askRef`, not `questionId`.
 */
export interface SessionDiagnosticWireFields {
    eventId: string;
    seq: number;
    critical: boolean;
    requestRef?: string;
    askRef?: string;
    actionRef?: string;
    [key: string]: unknown;
}
/**
 * Project a diagnostic event onto the fields of a log record.
 *
 * The projection is the last chance to drop a field that may not leave
 * the machine, so it applies the same rule the server applies. A fact
 * whose name carries private content is dropped here rather than there.
 */
export declare function projectDiagnosticFields(event: SessionDiagnosticEvent): SessionDiagnosticWireFields;
/**
 * Build the log record of a diagnostic event.
 *
 * The record carries no message: the facts travel in the fields, and a
 * message is a sentence that could carry content.
 */
export declare function diagnosticRecord(event: SessionDiagnosticEvent): LogRecord;
export interface SessionDiagnosticsTransportOptions {
    /** The full URL of the ingest endpoint. */
    url: string;
    /** The bearer token of the ingest endpoint. */
    token?: string;
    /** The stable id of the installation. */
    installationId: string;
    /** The version of the application. */
    appVersion?: string;
    /** The timeout of the request in milliseconds. Default 10000. */
    timeoutMs?: number;
    /** The fetch implementation (tests). */
    fetchImpl?: typeof fetch;
    /**
     * The directory of the bounded retry spool.
     *
     * The spool is the temporary home of the events that the server has
     * not acknowledged yet. It is not an archive.
     */
    spoolDir?: string;
    /** The maximum number of events in the spool. */
    maxSpoolEvents?: number;
    /**
     * The maximum number of records in one request.
     *
     * The number is the limit of the receiver, so a request that exceeds
     * it is refused and the queue would never drain.
     */
    maxRecordsPerBatch?: number;
    /**
     * The maximum size of the body of one request in bytes.
     *
     * The budget stays well below the size of the body that the receiver
     * reads, so a batch of the record limit still fits.
     */
    maxBatchBytes?: number;
}
/** The state of the delivery. */
export interface SessionDiagnosticsDeliveryState {
    /** The number of batches that were acknowledged. */
    acknowledged: number;
    /** The number of batches that were refused or that failed. */
    failed: number;
    /** The time of the last acknowledgement. */
    lastAcknowledgedAt?: string;
    /** The reason of the last failure. */
    lastError?: string | undefined;
    /**
     * True when the server confirmed a delivery.
     *
     * A configured endpoint is not a delivery, so this stays false until
     * the server has answered with its acknowledgement. This is the
     * HISTORICAL fact: it stays true after a later failure.
     */
    verified: boolean;
    /**
     * True when the last delivery attempt succeeded.
     *
     * The historical fact (`verified`) and the current health are two
     * facts: a leg that was delivered once and that fails now has to
     * report the failure and not the old success.
     */
    healthy: boolean;
    /** The time of the last delivery attempt. */
    lastAttemptAt?: string;
    /** The number of the attempts that failed in a row. */
    consecutiveFailures: number;
    /**
     * The number of events that are waiting in the retry spool.
     */
    spoolDepth: number;
    /**
     * The number of events that the spool had to drop.
     */
    spoolDropped: number;
    /**
     * The age of the oldest event in the spool.
     */
    spoolOldestAgeMs: number;
}
/**
 * The transport of the trace.
 */
export declare class SessionDiagnosticsTransport {
    private readonly options;
    /** The directory of the bounded retry spool, when there is one. */
    private readonly spoolDir;
    /** The bound of the durable queue. */
    private readonly maxSpoolEvents;
    private readonly state;
    /**
     * The events that wait for the delivery when there is no durable
     * queue.
     *
     * A transport without a spool has no durable queue, so the events
     * wait in the memory. The queue of a transport WITH a spool is the
     * spool itself.
     */
    private readonly memoryQueue;
    /** True while a delivery is running. */
    private draining;
    /** The promise of the running delivery. */
    private drainPromise;
    constructor(options: SessionDiagnosticsTransportOptions);
    /** The state of the delivery. */
    getState(): SessionDiagnosticsDeliveryState;
    /**
     * Send the events to the server.
     *
     * The events travel as one batch, so a chain keeps its order. The
     * server acknowledges only after the durable write, so a successful
     * answer is the delivery proof.
     *
     * The requests are serialized: the next batch waits for the previous
     * one, so the sequence numbers of a chain arrive in the order of the
     * chain.
     */
    send(events: SessionDiagnosticEvent[]): Promise<boolean>;
    /**
     * Put the events into the durable queue.
     *
     * The queue is written BEFORE the delivery, so an event that was in
     * flight when the process exited survives the exit. The queue is the
     * source of truth of an unacknowledged event; the archive is not.
     */
    private queue;
    /**
     * Run one delivery and return its result.
     *
     * The loop reads the queue again after every accepted batch, so the
     * queue drains completely. It stops at the first refused batch: the
     * events behind it stay queued and the next attempt continues.
     */
    private startDrain;
    /**
     * Deliver the queue, batch after batch.
     */
    private drainQueue;
    /** The events that wait for the delivery, oldest first. */
    private pendingEvents;
    /** The number of the events that wait for the delivery. */
    private pendingCount;
    /**
     * Remove the events that the server acknowledged.
     */
    private removeDelivered;
    /**
     * Take the next batch of the queue.
     *
     * The batch is bounded twice: by the number of records that the
     * receiver accepts and by the size of the body that it reads. A batch
     * that exceeds either limit is refused, so the queue would never
     * drain.
     */
    private chunk;
    /**
     * The size of one event in the body of a batch.
     *
     * The size is an estimate: the record of the event plus the small
     * overhead of the envelope of the batch. The budget of the batch is
     * far below the limit of the receiver, so the estimate does not have
     * to be exact to stay inside the limit.
     */
    private encodedSize;
    /** Read the counters of the spool. */
    private refreshSpoolCounters;
    /**
     * The counters of the spool, for the status.
     */
    getSpoolCounters(): SessionSpoolCounters;
    /** The POST of one batch. */
    private post;
    /**
     * Read the acknowledgement of the ingest.
     *
     * The answer of the server carries the batch that it queued. An answer
     * without that body is not an acknowledgement.
     */
    private readAcknowledgement;
    /**
     * Build the batch of the events.
     *
     * The batch id is derived from the events of the batch, so a retry of
     * the same slice carries the same id. The server can therefore
     * recognize the retry of a batch whose acknowledgement was lost.
     */
    private buildBatch;
    /**
     * The stable id of a batch of events.
     *
     * The id is a digest of the ids of the events, so the same slice of
     * the queue always carries the same id - also after a restart of the
     * process. A retry is therefore recognizable as a retry.
     */
    private batchIdFor;
    /** Record a delivered batch. */
    private noteSuccess;
    /**
     * Record a failed delivery.
     *
     * The failure does not erase the historical acknowledgement: the leg
     * WAS delivered once. It does change the current health, so a reader
     * of the status sees the failure and not the old success.
     */
    private noteFailure;
}
/**
 * Resolve the endpoint and the credential of the trace.
 *
 * The endpoint is explicit: `PI_SESSION_DIAGNOSTICS_URL`, or the webhook
 * of the log pipeline when it is configured. The credential is the token
 * of the ingest endpoint, from the environment or from the key file. A
 * trace without a credential is not sent: the server refuses it anyway,
 * and a silent failure would hide the refusal.
 */
export declare function resolveSessionDiagnosticsEndpoint(options: {
    env?: Record<string, string | undefined>;
    keysDir?: string;
}): {
    url?: string;
    token?: string;
    reason?: string;
};
//# sourceMappingURL=session-diagnostics-transport.d.ts.map