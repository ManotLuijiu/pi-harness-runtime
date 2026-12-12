/**
 * Local NDJSON spool - the last-resort destination for log batches.
 *
 * When every transport fails (no network, R2 down, webhook server down) the
 * batch is written to disk instead of being lost. The spool is drained on
 * the next successful flush, so a temporary outage does not cost data.
 *
 * Files are plain NDJSON, one record per line, so an operator can inspect
 * them with `tail`, `jq` or `less` without any tooling.
 */
import type { LogBatch, LogRecord } from "./types.js";
export interface LogSpoolOptions {
    /** Directory that holds the spool files. */
    dir: string;
    /** Rotate a file when it would exceed this size. Default 5 MB. */
    maxFileBytes?: number;
    /** Maximum number of spool files kept. Default 20. */
    maxFiles?: number;
    /**
     * The number of days a spool file is kept. Default 14.
     *
     * The spool is the last resort of a machine that cannot reach its
     * server: a file that waited longer than this has no value anymore,
     * and the disk of the machine is worth more than the batch.
     */
    retentionDays?: number;
    /**
     * The bound of the events of the spool. Default 2000.
     *
     * An unreachable server must not fill the disk of the machine: the
     * oldest events of the spool are dropped when the bound is reached.
     */
    maxEvents?: number;
}
export declare class LogSpool {
    private readonly dir;
    private readonly maxFileBytes;
    private readonly maxFiles;
    private readonly retentionDays;
    private readonly maxEvents;
    constructor(options: LogSpoolOptions);
    /** Append a batch to the spool. Returns the file that was written. */
    append(batch: LogBatch, now?: Date): string;
    /** Spool files, oldest first. */
    list(): string[];
    /** Read the records of a spool file. */
    read(file: string): LogRecord[];
    /** Delete a spool file after it was shipped. */
    remove(file: string): void;
    private ensureDir;
    private currentFile;
    private shouldRotate;
    private rotate;
    private enforceRetention;
    /**
     * Drop the files of the spool that waited longer than the retention.
     */
    private dropExpiredFiles;
    /**
     * Drop the oldest events of the spool when the bound is reached.
     *
     * The files hold one record per line and the oldest file holds the
     * oldest records: the records are dropped from the oldest file first,
     * so the newest events are the ones that survive.
     */
    private dropExpiredEvents;
    /**
     * The number of records of a spool file.
     */
    private countRecords;
}
//# sourceMappingURL=spool.d.ts.map