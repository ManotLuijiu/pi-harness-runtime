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
     * the server has answered with its acknowledgement.
     */
    verified: boolean;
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
    private readonly state;
    private batchCounter;
    /**
     * The chain of the deliveries.
     *
     * The events of a chain must arrive in the order of the chain. One
     * unawaited request per event can reorder them, so the requests are
     * serialized: the next request waits for the previous one.
     */
    private deliveryChain;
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
     * Deliver the events and keep the spool in step.
     *
     * The events of the spool go first: they are the oldest, and a chain
     * is read in order. When the delivery fails, the events are written
     * to the spool, so a server that is unreachable for a while does not
     * lose the links of the chain.
     */
    private deliver;
    /**
     * Write the events to the spool after a failed delivery.
     *
     * The events are the redacted ones, and the spool is bounded: the
     * events that do not fit are dropped from the oldest end and counted.
     */
    private spoolFailed;
    /** Read the counters of the spool. */
    private refreshSpoolCounters;
    /**
     * The counters of the spool, for the status.
     */
    getSpoolCounters(): SessionSpoolCounters;
    /** The POST of one batch. */
    private post;
    /** Build the batch of the events. */
    private buildBatch;
    /** Record a failed delivery. */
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