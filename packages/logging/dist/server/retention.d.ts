/** The bounds that apply to the stores of the receiver. */
export interface ServerRetentionLimits {
    /** The age in days after which a file expires. */
    retentionDays: number;
    /** The number of files that are kept per directory. */
    maxFiles: number;
    /** The size in bytes a file may reach before it is trimmed. */
    maxFileBytes: number;
    /** The number of events that are kept per directory. */
    maxEntries: number;
}
/** The approved defaults: 14 days, 20 files, 5 MiB per file, 2000 events. */
export declare const DEFAULT_SERVER_RETENTION: ServerRetentionLimits;
/** What a prune did. */
export interface RetentionResult {
    /** The files that were removed (expired, oversized or beyond the cap). */
    removedFiles: number;
    /** The files that were trimmed to the size bound. */
    trimmedFiles: number;
    /** The lines that were removed because the directory held too many events. */
    removedEntries: number;
    /** The bytes that were freed. */
    freedBytes: number;
}
/**
 * Read the bounds from the environment.
 *
 * A value that is not a number falls back to the approved default, so a
 * typo in the configuration cannot turn a bound off.
 */
export declare function resolveServerRetention(env?: NodeJS.ProcessEnv): ServerRetentionLimits;
/**
 * Trim a file to the size bound and keep the newest lines.
 *
 * The newest evidence is the one that matters, so the lines are taken from
 * the end of the file. The write is atomic: a crash leaves the old file.
 *
 * @returns true when the file was rewritten.
 */
export declare function trimLogFile(path: string, maxFileBytes: number): boolean;
/**
 * Remove the oldest lines of a file until the directory holds at most
 * `maxEntries` events.
 *
 * The events of a directory are counted per file, the oldest file first, so
 * the newest events survive. The file is rewritten atomically.
 *
 * @returns the number of removed lines.
 */
export declare function trimLogFileToEntries(path: string, maxEntries: number): number;
/**
 * Prune one directory of the receiver.
 *
 * The rules, in this order:
 *   1. a file older than the retention expires,
 *   2. a file bigger than the size bound is trimmed to its newest lines,
 *   3. a directory keeps at most `maxFiles` files (the newest),
 *   4. a directory keeps at most `maxEntries` events (the newest).
 *
 * Subdirectories are pruned as well, so the per tenant layout of the index
 * and of the incidents is covered.
 */
export declare function pruneLogDirectory(dir: string, limits: ServerRetentionLimits, now?: number): RetentionResult;
/**
 * Prune a directory at most once per interval.
 *
 * The receiver writes a batch per request, and the prune walks the whole
 * directory. The throttle keeps the hot path cheap while the bounds still
 * hold within the interval.
 */
export declare function pruneLogDirectoryThrottled(dir: string, limits: ServerRetentionLimits, now?: number, intervalMs?: number): RetentionResult;
/** The number of lines of a file. */
export declare function countLines(path: string): number;
/**
 * Append a line to a file and keep the file inside the size bound.
 *
 * The append is the hot path of the receiver, so the trim runs only when the
 * file really grew over the bound.
 */
export declare function appendBoundedLine(path: string, line: string, limits: ServerRetentionLimits): void;
//# sourceMappingURL=retention.d.ts.map