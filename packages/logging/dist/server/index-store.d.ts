/**
 * Metadata index for the log query service.
 *
 * R2 is an archive, not a search API, so the server keeps a small metadata
 * index next to it: tenant, machine, session, timestamp, severity,
 * source/event, batch id and the object key of the archived batch.
 *
 * The index deliberately holds NO message text. Prompts, responses and
 * command output never enter it, and an agent asking "which errors happened
 * in this session" gets metadata, not content.
 *
 * Storage is one NDJSON file per tenant and day:
 *
 *   <dir>/<tenant>/2026-10-24.ndjson
 *
 * The index is tenant scoped by construction: every query is filtered by the
 * tenant of the authenticated caller, and the tenant of the request body is
 * never used.
 */
import type { LogLevel } from "../types.js";
import { type LogIndexEntry } from "./index-entries.js";
import { type IndexRebuildOptions, type IndexRebuildReport } from "./index-rebuild.js";
import { type OutboxBatch } from "./outbox.js";
import { type ServerRetentionLimits } from "./retention.js";
export type { LogIndexEntry } from "./index-entries.js";
export type { IndexRebuildOptions, IndexRebuildReport } from "./index-rebuild.js";
export interface LogQueryParams {
    /** Tenant of the authenticated caller. Required. */
    tenantId: string;
    installationId?: string;
    /**
     * The installations of a query.
     *
     * A read credential with a filter names the machines it may see, and
     * the limit belongs to the credential: the server applies it, so a
     * querying agent cannot widen its own view.
     */
    installationIds?: string[];
    sessionId?: string;
    /** The sessions of a read credential with a filter. */
    sessions?: string[];
    /** The projects of a read credential with a filter. */
    projects?: string[];
    /** ISO timestamp, inclusive lower bound. */
    since?: string;
    /** ISO timestamp, exclusive upper bound. */
    until?: string;
    levels?: LogLevel[];
    source?: string;
    event?: string;
    /** Maximum number of entries. Default 100, hard maximum 500. */
    limit?: number;
    /** Opaque cursor of the previous page. */
    cursor?: string;
}
export interface LogQueryResult {
    entries: LogIndexEntry[];
    /** Cursor of the next page, when there is one. */
    nextCursor?: string;
    hasMore: boolean;
    /** Number of day files that were read. */
    scannedFiles: number;
    /**
     * True when the scan hit its day budget.
     *
     * The budget is hit when the range of the query is longer than the
     * window, and when the caller asked for everything the store has while
     * the store holds days that the window does not reach. A truncated
     * result is complete for the window and incomplete for the store.
     */
    truncated: boolean;
}
/**
 * The state of the metadata index.
 *
 * The index is a view of the accepted batches and never a precondition of
 * accepting one, so a failing write must not fail the request. It must
 * not disappear either: a batch that never reached the index is invisible
 * to the query, and only a visible failure can be repaired.
 */
export interface LogIndexStats {
    /** Number of index writes that failed. */
    failures: number;
    /**
     * The code of the last failure (for example "EACCES").
     *
     * It is the code and never the message: the message of a file system
     * error carries the path of the store, and the health route answers to
     * every valid credential.
     */
    lastError?: string;
    /** When the last failure happened, in milliseconds since the epoch. */
    lastFailureAt?: number;
}
export interface LogIndexStoreOptions {
    dir: string;
    /** Days a query may scan back. Default 7, hard maximum 31. */
    maxScanDays?: number;
    /** Entries per page by default. */
    defaultLimit?: number;
    /** Hard maximum of entries per page. */
    maxLimit?: number;
    /**
     * The clock of the scan window.
     *
     * The window of a query ends at "now", so the clock decides which days
     * a query can reach. It is injected, so a test pins the window instead
     * of waiting for the wall clock to drift away from the fixtures.
     */
    now?: () => number;
    /**
     * The bounds of the index of the receiver.
     *
     * The index is a derived view, so it may be pruned: without the bounds it
     * would grow for ever.
     */
    limits?: ServerRetentionLimits;
    /**
     * The interval between two prunes of the index.
     *
     * The prune walks the directory, so it runs at most once per interval.
     */
    pruneIntervalMs?: number;
}
export declare class LogIndexStore {
    private readonly dir;
    private readonly maxScanDays;
    private readonly defaultLimit;
    private readonly maxLimit;
    private readonly now;
    /** The bounds of the index of the receiver. */
    private readonly limits?;
    /** The interval between two prunes of the index. */
    private readonly pruneIntervalMs;
    /** Number of index writes that failed. */
    private failures;
    /** The last failure: the code and the time, never the message. */
    private lastFailure?;
    constructor(options: LogIndexStoreOptions);
    /**
     * Index the metadata of a batch.
     *
     * Returns the number of entries that were written. The write is best
     * effort: a failing index must not lose the batch itself. The failure
     * is counted, so the drift between the queue and the index is visible
     * instead of silent.
     */
    append(batch: OutboxBatch, r2Key?: string): number;
    /**
     * The state of the index: the failures of the writes.
     */
    stats(): LogIndexStats;
    private recordFailure;
    /**
     * Rebuild the metadata index from the accepted batches.
     *
     * The queue is the truth: it holds the payload of every accepted batch
     * until the retention ends. The rebuild re-derives the entries of those
     * batches, so a write that failed is repaired, and it merges them with
     * the entries that are already there, so nothing is lost: the entry of
     * a batch whose payload is already pruned stays.
     *
     * The entries of a rebuilt batch replace the entries of that batch, so
     * a partial batch becomes whole and no entry is ever doubled.
     *
     * The day file is written atomically (a temp file and a rename), so a
     * crash never leaves a half written index behind.
     */
    rebuild(batches: OutboxBatch[], options?: IndexRebuildOptions): IndexRebuildReport;
    /**
     * Query the index for one tenant.
     *
     * The result is bounded by the page limit and by the day budget, and the
     * caller is always a tenant: there is no way to query another tenant
     * because the tenant comes from the parameter, which the server fills
     * from the authenticated credential.
     */
    query(params: LogQueryParams): LogQueryResult;
    private matches;
    /** The machine limits of the query. */
    private matchesInstallation;
    /** The session limits of the query. */
    private matchesSession;
    /** The project limits of the query. */
    private matchesProject;
    /** Does the tenant hold a day that is older than the scanned window? */
    private holdsOlderDays;
    private dayRange;
}
//# sourceMappingURL=index-store.d.ts.map