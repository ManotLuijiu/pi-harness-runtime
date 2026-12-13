/**
 * The shared configuration of a receiver of the centralized logs.
 *
 * Every entry point of a receiver resolves the bounds of the receiver here:
 * the unified webhook server and the standalone diagnostics receiver. A
 * deployment that builds its stores by hand can still miss the bounds, so
 * the stores and the pruning worker come from one place.
 *
 * The bounds are the four approved values. Without a variable the approved
 * default applies, so a receiver that sets nothing is still bounded.
 */
import { LogIndexStore } from "./index-store.js";
import { IncidentStore } from "./incident-store.js";
import { LogOutbox } from "./outbox.js";
import { type RetentionResult, type ServerRetentionLimits } from "./retention.js";
/** The directories a receiver writes to. */
export interface ReceiverPaths {
    /** The durable queue of the accepted batches. */
    outboxDir: string;
    /** The human readable copy of the accepted batches. */
    localCopyDir: string;
    /** The metadata index of the query endpoint. */
    indexDir: string;
    /** The derived incidents, one file per tenant and day. */
    incidentDir: string;
}
/** The stores of a receiver, built with the bounds of the receiver. */
export interface ReceiverStores {
    /** The bounds that apply to the receiver. */
    limits: ServerRetentionLimits;
    outbox: LogOutbox;
    index: LogIndexStore;
    incidents: IncidentStore;
}
/**
 * Build the stores of a receiver with the bounds of the receiver.
 *
 * @param paths the directories of the receiver
 * @param limits the bounds. Without them the approved defaults apply.
 */
export declare function createReceiverStores(paths: ReceiverPaths, limits?: ServerRetentionLimits): ReceiverStores;
export interface ReceiverRetentionWorkerOptions {
    /** The durable queue of the accepted batches. */
    outbox: LogOutbox;
    /** The directories of the receiver that hold files. */
    dirs?: string[];
    /** The bounds of the receiver. */
    limits: ServerRetentionLimits;
    /** Interval between two prunes. Default 60000 ms. */
    intervalMs?: number;
    /** Clock injection (tests). */
    now?: () => number;
}
/**
 * The worker that keeps the receiver inside its bounds.
 *
 * The stores prune themselves when they write, but the queue of the
 * accepted batches needs a worker: a batch that waits for the destination
 * is only expired or freed when the worker runs. An entry point without an
 * upload (the standalone diagnostics receiver) has no outbox worker, so it
 * runs this one.
 */
export declare class ReceiverRetentionWorker {
    private readonly outbox;
    private readonly dirs;
    private readonly limits;
    private readonly intervalMs;
    private readonly now;
    private timer;
    private running;
    constructor(options: ReceiverRetentionWorkerOptions);
    /** Start the periodic prune. */
    start(): void;
    /** Stop the periodic prune. */
    stop(): void;
    /**
     * Prune the receiver once.
     *
     * The queue comes first: its prune frees the room of the uploaded
     * batches, and the directories follow.
     */
    runOnce(): RetentionResult;
}
//# sourceMappingURL=receiver.d.ts.map