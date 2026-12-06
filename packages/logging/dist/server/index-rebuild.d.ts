/**
 * The rebuild of the metadata index.
 *
 * The metadata index is a view of the accepted batches, and the durable
 * queue holds the payload of every accepted batch until the retention
 * ends. The queue is therefore the truth of what was accepted, and the
 * rebuild repairs the view from it: a write that failed is repaired, a
 * partially written batch becomes whole, and no entry is ever doubled.
 *
 * The rebuild is a repair and not a part of the request path: the store
 * answers the query and writes the index, the rebuild only repairs what
 * was written.
 */
import { type OutboxBatch } from "./outbox.js";
export interface IndexRebuildOptions {
    /** Maximum number of days the rebuild touches. Default 31, hard maximum 366. */
    maxDays?: number;
    /** Maximum number of batches the rebuild reads. Default 10000, hard maximum 100000. */
    maxBatches?: number;
}
export interface IndexRebuildReport {
    /** The days that were rebuilt. */
    days: string[];
    /** The number of batches that were read from the queue. */
    batches: number;
    /** The number of entries that were written. */
    entriesWritten: number;
    /** The number of entries that were rebuilt from the queue. */
    entriesRebuilt: number;
    /** The number of entries that were kept (their batch is not in the queue). */
    entriesKept: number;
    /** The number of batches that were missing from the index. */
    repairedBatches: number;
    /** The number of batches that were only partly in the index. */
    repairedPartials: number;
    /** The number of broken lines that were dropped. */
    brokenLines: number;
    /** The days that could not be written. */
    failedDays: string[];
    /** True when a limit stopped the rebuild before it read everything. */
    truncated: boolean;
}
export interface IndexRebuildInput {
    /** The directory of the index. */
    dir: string;
    /** The accepted batches, the truth of what the queue holds. */
    batches: OutboxBatch[];
    /** Maximum number of days the rebuild touches. */
    maxDays?: number;
    /** Maximum number of batches the rebuild reads. */
    maxBatches?: number;
    /** Called when a day could not be written. */
    onFailure?: (error: unknown) => void;
}
/**
 * Rebuild the metadata index from the accepted batches.
 *
 * The entries of a rebuilt batch replace the entries of that batch, so a
 * partial batch becomes whole and nothing is doubled. The entries whose
 * batch is not in the queue are kept: the queue prunes the payloads after
 * the retention, and the entry of an older batch is still a true record.
 *
 * The day file is written atomically (a temp file and a rename), so a
 * crash never leaves a half written index behind.
 */
export declare function rebuildIndexFiles(input: IndexRebuildInput): IndexRebuildReport;
//# sourceMappingURL=index-rebuild.d.ts.map