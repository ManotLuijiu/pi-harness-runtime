/**
 * Disk availability of the workspace.
 *
 * Low free disk space can prevent builds, log writes, checkpoints and
 * session saves even when the RAM is healthy, so the status row of the
 * workspace names the space of the filesystem that holds the workspace.
 *
 * The measurement is observational. It reads the statistics of one
 * filesystem and nothing else: it never deletes a file, never stops a
 * service, never blocks a tool, never asks a judge what free disk space
 * means, and it never runs du, sudo or a recursive scan of the workspace.
 *
 * The measurement is asynchronous. The synchronous paint path of the
 * footer renders a cached snapshot and performs no filesystem call.
 */
/**
 * The availability of the measurement.
 *
 * "unavailable" is a value of its own and never a healthy one: a
 * measurement that failed says so.
 */
export type DiskStatus = "available" | "unavailable";
/**
 * The level of the free space.
 *
 * "unknown" belongs to a measurement that is not available, so a level is
 * never invented for a missing fact.
 */
export type DiskLevel = "normal" | "warn" | "crit" | "unknown";
/**
 * The category of a failure.
 *
 * The category is a closed set: the raw payload of an error can name a
 * path, a mount or a credential, so it never reaches the footer.
 */
export type DiskErrorCategory = "missing-workspace" | "permission" | "unsupported" | "invalid-stats" | "unknown";
/**
 * The facts of one measurement.
 *
 * The byte counts are exact (BigInt), so a large volume is never rounded
 * into a wrong number. The percentage is a number because it is a ratio.
 */
export interface DiskSnapshot {
    /** Whether the measurement succeeded. */
    status: DiskStatus;
    /** The level of the free space in the thresholds in force. */
    level: DiskLevel;
    /** The path the measurement was taken on (the resolved target). */
    path: string;
    /** The identity of the filesystem, when the runtime reports one. */
    device: string | null;
    /** The size of the filesystem. */
    totalBytes: bigint;
    /** The space that is available to the current user (bavail). */
    availableBytes: bigint;
    /** The free blocks of the filesystem (bfree, including the reserved). */
    freeBytes: bigint;
    /** The used space (total - free). */
    usedBytes: bigint;
    /** The percentage of the usable capacity that is used, or null. */
    usedPercent: number | null;
    /** The moment of the measurement (epoch milliseconds). */
    measuredAt: number;
    /** Whether the value is the last known one after a failed refresh. */
    stale: boolean;
    /** The category of the failure, or null when the measurement worked. */
    error: DiskErrorCategory | null;
}
/**
 * The thresholds of the levels.
 *
 * The thresholds are absolute amounts of space that are available to the
 * user, in bytes. A small volume can configure lower thresholds.
 */
export interface DiskThresholds {
    /** Below this amount of available space the level is "warn". */
    warnFreeBytes: bigint;
    /** Below this amount of available space the level is "crit". */
    critFreeBytes: bigint;
}
/** One gibibyte in bytes. */
export declare const GIB: bigint;
/** The default warning threshold: 15 GiB of space available to the user. */
export declare const DEFAULT_DISK_WARN_FREE_GIB = 15;
/** The default critical threshold: 5 GiB of space available to the user. */
export declare const DEFAULT_DISK_CRIT_FREE_GIB = 5;
/** The thresholds that are used when nothing is configured. */
export declare const DEFAULT_DISK_THRESHOLDS: DiskThresholds;
/**
 * The statistics of a filesystem, as the runtime reports them.
 *
 * The counts are normalised into BigInt, because the runtime returns
 * numbers without the option and BigInt with it.
 */
export interface DiskStats {
    bsize: bigint;
    blocks: bigint;
    bfree: bigint;
    bavail: bigint;
}
/**
 * The reader of the statistics of one path.
 */
export type StatfsReader = (path: string) => Promise<DiskStats>;
/**
 * The options of the measurement.
 */
export interface DiskMeasurementOptions {
    /** The reader of the statistics. The default is the runtime statfs. */
    statfs?: StatfsReader;
    /** The clock of the measurement. The default is the wall clock. */
    now?: () => number;
    /** The resolver of the workspace. The default is the runtime realpath. */
    resolvePath?: (path: string) => Promise<string>;
}
/**
 * A count of blocks as the runtime reports it.
 *
 * The runtime returns a number without the option and a BigInt with it, so
 * the count is decoded into an exact integer at this boundary.
 */
export type RawBlockCount = bigint | number;
/**
 * A snapshot of a measurement that failed.
 *
 * The factory is public, so a caller that measures the disk itself (a
 * sampler that catches a failure of its own reader) reports the failure
 * in the same shape as the measurement of the runtime.
 */
export declare function unavailableDiskSnapshot(path: string, category?: DiskErrorCategory, measuredAt?: number): DiskSnapshot;
/**
 * Measure the space of the filesystem that holds the workspace.
 *
 * The filesystem is the one of the workspace and not the one of the root:
 * a workspace on a mounted volume is measured on that volume. The
 * workspace is resolved first, so a symlinked workspace names the target
 * that really holds the files.
 *
 * The measurement never throws: a failure is an unavailable snapshot with
 * the category of the failure.
 */
export declare function measureDiskUsage(workspacePath: string, options?: DiskMeasurementOptions): Promise<DiskSnapshot>;
/**
 * The percentage of the usable capacity that is used.
 *
 * The definition is the one of df: the used space is the space that is
 * not free (the reserved blocks count as used), and the capacity is the
 * used space plus the space that is available to the user. A capacity of
 * zero has no percentage, so the answer is null and never a NaN.
 */
export declare function usedPercent(usedBytes: bigint, availableBytes: bigint): number | null;
/**
 * The level of the free space.
 *
 * The thresholds are absolute: at least the warning threshold is normal,
 * below the warning threshold and at least the critical threshold is a
 * warning, and below the critical threshold is critical.
 */
export declare function diskLevel(availableBytes: bigint, thresholds: DiskThresholds): DiskLevel;
/**
 * Give the snapshot its level.
 *
 * A snapshot that is not available has the level "unknown": the level of
 * a missing measurement is never invented.
 */
export declare function withDiskLevel(snapshot: DiskSnapshot, thresholds?: DiskThresholds): DiskSnapshot;
/**
 * The configured value of a threshold.
 *
 * The value comes from a settings file, so it is decoded at the boundary
 * of the reader and validated here.
 */
export type DiskThresholdSetting = number | string | boolean | null | undefined;
/**
 * The thresholds of the levels and the problems of the configuration.
 */
export interface DiskThresholdResolution {
    thresholds: DiskThresholds;
    problems: string[];
}
/**
 * Validate the configured thresholds.
 *
 * A value has to be a finite number that is not negative, and the
 * critical threshold has to be smaller than the warning threshold. A
 * value that does not hold falls back to the default, and the problem is
 * reported, so a broken setting never hides a low disk.
 */
export declare function resolveDiskThresholds(input: {
    warnFreeGib?: DiskThresholdSetting;
    critFreeGib?: DiskThresholdSetting;
}): DiskThresholdResolution;
/**
 * The amount of gibibytes of a number of bytes.
 *
 * The value keeps one decimal and drops a decimal that is zero, so the
 * text reads "55 GiB" and not "55.0 GiB".
 */
export declare function formatGibibytes(bytes: bigint): string;
/**
 * The Disk segment of the status row.
 *
 * The segment carries the space that is available to the user, the share
 * of the usable capacity that is used and the level of the space. A
 * warning carries text, so it never depends on a colour.
 *
 * The shape is `55 GiB free (45% used)`, with the level in front
 * (`[WARN] 12 GiB free (88% used)`) and a stale value marked at the end
 * (`55 GiB free (45% used) [stale]`).
 */
export declare function formatDisk(snapshot: DiskSnapshot | null | undefined): string;
