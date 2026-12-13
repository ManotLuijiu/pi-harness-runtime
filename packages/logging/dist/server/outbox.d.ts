/**
 * Durable server-side outbox.
 *
 * The ingest endpoint must not tell a client "accepted" before the batch
 * survived a crash. The outbox is the durable hand-off point between the
 * HTTP request and the R2 upload:
 *
 *   request -> validate -> enqueue (durable) -> 202
 *                                         |
 *                                         v
 *                               worker -> upload -> done
 *
 * The queue is a directory of JSON files, one per accepted batch:
 *
 *   <dir>/pending/<key>.json        the batch payload
 *   <dir>/pending/<key>.meta.json   attempts, next attempt, last error
 *   <dir>/done/<key>.json           uploaded batches (pruned after a while)
 *
 * A plain file queue is used on purpose: the server runs under Bun, which
 * has no `node:sqlite`, and the queue stays inspectable with `ls`/`jq`.
 *
 * The key is derived from (tenant, installation, batch), so the same batch
 * is enqueued only once - the ingest endpoint is idempotent.
 */
import type { LogRecord } from "../types.js";
import { type ServerRetentionLimits } from "./retention.js";
export interface OutboxBatch {
    tenantId: string;
    installationId: string;
    batchId: string;
    app: string;
    appVersion?: string;
    hostLabel?: string;
    sessionId?: string;
    /** The project of the batch, when it names one. */
    project?: string;
    sentAt: string;
    records: LogRecord[];
}
export interface OutboxEntry {
    /** File name key of the batch. */
    key: string;
    /** Absolute path of the payload file. */
    path: string;
    batch: OutboxBatch;
    attempts: number;
    nextAttemptAt: number;
    lastError?: string;
    createdAt: number;
    /** The order of the batch in the queue. */
    sequence?: number;
}
export interface OutboxStats {
    /** Batches waiting for an upload. */
    pending: number;
    /** Age of the oldest pending batch in milliseconds. */
    oldestPendingAgeMs: number;
    /** Batches that failed at least once. */
    failures: number;
    /** Last upload error (message only, never a payload). */
    lastError?: string;
}
/**
 * The reasons a batch is refused at the admission of the queue.
 *
 * `queue_full` is retryable: the queue is busy, the client keeps the batch
 * and sends it again later. `too_large` is permanent: the payload can never
 * be uploaded, so retrying it would block the queue forever. A batch that
 * holds more events than the bound can never be accepted, not even when the
 * queue is empty, so it is refused as permanent too.
 */
export type EnqueueRefusal = "queue_full" | "too_large";
export interface EnqueueResult {
    accepted: boolean;
    /** True when the same batch was already queued (idempotent replay). */
    duplicate: boolean;
    /** Why the batch was refused. Absent when the batch was accepted. */
    reason?: EnqueueRefusal;
}
export interface LogOutboxOptions {
    /** Directory of the queue. */
    dir: string;
    /**
     * How long uploaded batches are kept, in milliseconds.
     *
     * The default is the retention of the limits (14 days), so the age of
     * the archive of the receiver is one bound and not two.
     */
    retentionMs?: number;
    /**
     * The bounds of the receiver: the age, the number of files, the size of a
     * file and the number of events. Without them the approved defaults apply.
     */
    limits?: ServerRetentionLimits;
}
/** Make a value safe to use inside a file name. */
export declare function safeSegment(value: string, maxLength?: number): string;
/**
 * Build the queue key of a batch.
 *
 * The key is unique per (tenant, installation, batch) and contains no
 * user controlled path segment.
 */
export declare function outboxKey(batch: {
    tenantId: string;
    installationId: string;
    batchId: string;
}): string;
export declare class LogOutbox {
    private readonly dir;
    private readonly pendingDir;
    private readonly doneDir;
    private readonly retentionMs;
    private readonly maxFiles;
    private readonly maxFileBytes;
    private readonly maxEntries;
    /** The order of the batches that entered the queue. */
    private nextSequence;
    constructor(options: LogOutboxOptions);
    /**
     * The highest sequence of the batches that are already queued.
     *
     * The sequence decides the order of the batches that entered the queue in
     * the same millisecond, so the queue stays deterministic after a restart.
     */
    private highestSequence;
    /** Directory of the queue. */
    get directory(): string;
    /**
     * Store a batch durably.
     *
     * The write is atomic (write to a temp file, then rename), so a crash
     * can never leave a half written batch behind.
     *
     * The admission decides what the receiver accepts. A batch that the
     * receiver accepted stays in the queue until the destination
     * acknowledges it, so a bound is never reached by dropping accepted
     * work: a new batch is refused instead.
     */
    enqueue(batch: OutboxBatch): EnqueueResult;
    /**
     * The usage of the pending queue: the batches that wait for the
     * destination and the events they carry.
     *
     * The count of the events comes from the meta of the batch, so the
     * admission does not read every payload.
     */
    private pendingUsage;
    /** The number of events of a pending batch. */
    private eventsOf;
    /** The batches waiting for an upload, oldest first. */
    listPending(limit?: number): OutboxEntry[];
    /**
     * The payloads of the queue: every batch that was accepted.
     *
     * The pending directory holds the batches that wait for the upload and
     * the done directory the batches that were uploaded and are still
     * inside the retention. The queue is the truth of what was accepted,
     * so a rebuild of the metadata index reads both directories.
     */
    listPayloads(limit?: number): OutboxBatch[];
    /** Mark a batch as uploaded and move it out of the pending directory. */
    markUploaded(entry: OutboxEntry): void;
    /**
     * Record a failed upload and schedule the next attempt.
     */
    markFailed(entry: OutboxEntry, error: string, nextAttemptAt: number): void;
    /** Queue depth, oldest pending age and failure information. */
    stats(now?: number): OutboxStats;
    /**
     * Delete the batches that the receiver must not keep.
     *
     * The rules are the approved ones: a batch that is older than the
     * retention expires, the queue keeps at most `maxFiles` batches, a
     * payload bigger than `maxFileBytes` can never be uploaded and goes, and
     * the queue keeps at most `maxEntries` events.
     *
     * Only the uploaded batches are removed. A pending batch is a batch the
     * receiver accepted and the destination has not acknowledged yet: it
     * leaves the queue when the upload succeeds, never because a bound was
     * reached. The bounds count the pending batches, so the receiver stays
     * inside them, and the room is made in the uploaded ones - which the
     * destination already holds.
     */
    prune(now?: number): number;
    /** Remove the files of a directory that are older than the retention. */
    private removeExpired;
    /** The cap on the number of files and on the number of events. */
    private enforceLimits;
    /** The batches of the queue with their age and their size. */
    private queueFiles;
    /** The order of a batch in the queue. */
    private sequenceOf;
    /** Remove a batch and its metadata. */
    private removeBatch;
    /** The number of events of a batch payload. */
    private countEvents;
    private writeMeta;
    /** The meta of a batch, or an empty meta when it cannot be read. */
    private readMeta;
    private readEntry;
}
//# sourceMappingURL=outbox.d.ts.map