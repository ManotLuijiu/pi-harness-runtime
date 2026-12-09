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
import { realpath } from "node:fs/promises";
/** One gibibyte in bytes. */
export const GIB = 1024n * 1024n * 1024n;
/** The default warning threshold: 15 GiB of space available to the user. */
export const DEFAULT_DISK_WARN_FREE_GIB = 15;
/** The default critical threshold: 5 GiB of space available to the user. */
export const DEFAULT_DISK_CRIT_FREE_GIB = 5;
/** The thresholds that are used when nothing is configured. */
export const DEFAULT_DISK_THRESHOLDS = {
    warnFreeBytes: BigInt(DEFAULT_DISK_WARN_FREE_GIB) * GIB,
    critFreeBytes: BigInt(DEFAULT_DISK_CRIT_FREE_GIB) * GIB,
};
/**
 * Read the statistics of a filesystem with the runtime.
 *
 * The reader is resolved lazily: a runtime without the statistics API must
 * not break the module, it must report "unsupported" instead.
 */
async function runtimeStatfs(path) {
    const fs = (await import("node:fs/promises"));
    if (fs.statfs === undefined) {
        throw new DiskUnsupportedError();
    }
    const raw = await fs.statfs(path, { bigint: true });
    return {
        bsize: toBigInt(raw.bsize),
        blocks: toBigInt(raw.blocks),
        bfree: toBigInt(raw.bfree),
        bavail: toBigInt(raw.bavail),
    };
}
/**
 * The error of a runtime without the statistics of a filesystem.
 */
class DiskUnsupportedError extends Error {
    constructor() {
        super("the runtime does not support the statistics of a filesystem");
        this.name = "DiskUnsupportedError";
    }
}
/**
 * A count of blocks as an exact integer.
 */
function toBigInt(value) {
    if (value === undefined)
        return 0n;
    try {
        return BigInt(value);
    }
    catch {
        return 0n;
    }
}
/**
 * The category of a failure of the measurement.
 *
 * The failure is decoded at the boundary of the call, so the branch works
 * on a known shape and never on an arbitrary value.
 */
function categorise(error) {
    if (error instanceof DiskUnsupportedError)
        return "unsupported";
    const code = errorCode(error);
    if (code === "ENOENT" || code === "ENOTDIR")
        return "missing-workspace";
    if (code === "EACCES" || code === "EPERM")
        return "permission";
    return "unknown";
}
/**
 * The code of a failure of the runtime, when it has one.
 */
function errorCode(error) {
    if (error === null)
        return null;
    const coded = error;
    return coded.code === undefined ? null : coded.code;
}
/**
 * A snapshot of a measurement that failed.
 *
 * The factory is public, so a caller that measures the disk itself (a
 * sampler that catches a failure of its own reader) reports the failure
 * in the same shape as the measurement of the runtime.
 */
export function unavailableDiskSnapshot(path, category = "unknown", measuredAt = Date.now()) {
    return {
        status: "unavailable",
        level: "unknown",
        path,
        device: null,
        totalBytes: 0n,
        availableBytes: 0n,
        freeBytes: 0n,
        usedBytes: 0n,
        usedPercent: null,
        measuredAt,
        stale: false,
        error: category,
    };
}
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
export async function measureDiskUsage(workspacePath, options = {}) {
    const now = options.now ?? Date.now;
    const resolvePath = options.resolvePath ?? realpath;
    const readStats = options.statfs ?? runtimeStatfs;
    const measuredAt = now();
    let target = workspacePath;
    try {
        target = await resolvePath(workspacePath);
    }
    catch (error) {
        const failure = error instanceof Error ? error : null;
        return unavailableDiskSnapshot(workspacePath, categorise(failure), measuredAt);
    }
    let stats;
    try {
        stats = await readStats(target);
    }
    catch (error) {
        const failure = error instanceof Error ? error : null;
        return unavailableDiskSnapshot(target, categorise(failure), measuredAt);
    }
    if (stats.bsize <= 0n || stats.blocks <= 0n || stats.bavail < 0n || stats.bfree < 0n) {
        return unavailableDiskSnapshot(target, "invalid-stats", measuredAt);
    }
    const total = stats.bsize * stats.blocks;
    const free = stats.bsize * stats.bfree;
    const available = stats.bsize * stats.bavail;
    // The used space cannot be negative: a filesystem that reports more
    // free space than it has is a fact the measurement refuses.
    const used = total > free ? total - free : 0n;
    return {
        status: "available",
        level: "unknown",
        path: target,
        device: null,
        totalBytes: total,
        availableBytes: available,
        freeBytes: free,
        usedBytes: used,
        usedPercent: usedPercent(used, available),
        measuredAt,
        stale: false,
        error: null,
    };
}
/**
 * The percentage of the usable capacity that is used.
 *
 * The definition is the one of df: the used space is the space that is
 * not free (the reserved blocks count as used), and the capacity is the
 * used space plus the space that is available to the user. A capacity of
 * zero has no percentage, so the answer is null and never a NaN.
 */
export function usedPercent(usedBytes, availableBytes) {
    const capacity = usedBytes + availableBytes;
    if (capacity <= 0n)
        return null;
    const percent = (Number(usedBytes) / Number(capacity)) * 100;
    if (!Number.isFinite(percent))
        return null;
    return percent;
}
/**
 * The level of the free space.
 *
 * The thresholds are absolute: at least the warning threshold is normal,
 * below the warning threshold and at least the critical threshold is a
 * warning, and below the critical threshold is critical.
 */
export function diskLevel(availableBytes, thresholds) {
    if (availableBytes < thresholds.critFreeBytes)
        return "crit";
    if (availableBytes < thresholds.warnFreeBytes)
        return "warn";
    return "normal";
}
/**
 * Give the snapshot its level.
 *
 * A snapshot that is not available has the level "unknown": the level of
 * a missing measurement is never invented.
 */
export function withDiskLevel(snapshot, thresholds = DEFAULT_DISK_THRESHOLDS) {
    if (snapshot.status !== "available")
        return { ...snapshot, level: "unknown" };
    return { ...snapshot, level: diskLevel(snapshot.availableBytes, thresholds) };
}
/**
 * Validate the configured thresholds.
 *
 * A value has to be a finite number that is not negative, and the
 * critical threshold has to be smaller than the warning threshold. A
 * value that does not hold falls back to the default, and the problem is
 * reported, so a broken setting never hides a low disk.
 */
export function resolveDiskThresholds(input) {
    const problems = [];
    const warn = parseGib(input.warnFreeGib, DEFAULT_DISK_THRESHOLDS.warnFreeBytes);
    const crit = parseGib(input.critFreeGib, DEFAULT_DISK_THRESHOLDS.critFreeBytes);
    if (!warn.ok || !crit.ok) {
        problems.push(!warn.ok
            ? "the warning threshold is not a finite number of GiB, the default is used"
            : "the critical threshold is not a finite number of GiB, the default is used");
        return { thresholds: DEFAULT_DISK_THRESHOLDS, problems };
    }
    if (crit.bytes >= warn.bytes) {
        problems.push("the critical threshold is not smaller than the warning threshold, the defaults are used");
        return { thresholds: DEFAULT_DISK_THRESHOLDS, problems };
    }
    return {
        thresholds: {
            warnFreeBytes: warn.bytes,
            critFreeBytes: crit.bytes,
        },
        problems,
    };
}
/**
 * A configured amount of gibibytes.
 *
 * A value that is absent is the default and no problem. A value that is
 * not a finite number that is not negative is no value at all.
 */
function parseGib(value, fallback) {
    if (value === undefined || value === null)
        return { ok: true, bytes: fallback };
    if (value === true || value === false)
        return { ok: false };
    if (String(value).trim() === "")
        return { ok: false };
    const numeric = Number(value);
    if (!Number.isFinite(numeric) || numeric < 0)
        return { ok: false };
    return { ok: true, bytes: BigInt(Math.floor(numeric)) * GIB };
}
/**
 * The amount of gibibytes of a number of bytes.
 *
 * The value keeps one decimal and drops a decimal that is zero, so the
 * text reads "55 GiB" and not "55.0 GiB".
 */
export function formatGibibytes(bytes) {
    const whole = bytes / GIB;
    const rest = bytes % GIB;
    const tenth = (rest * 10n) / GIB;
    const text = tenth === 0n ? `${whole}` : `${whole}.${tenth}`;
    return `${text} GiB`;
}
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
export function formatDisk(snapshot) {
    if (!snapshot)
        return "";
    if (snapshot.status !== "available")
        return "unavailable";
    const percent = snapshot.usedPercent === null ? null : `${Math.round(snapshot.usedPercent)}% used`;
    const space = `${formatGibibytes(snapshot.availableBytes)} free`;
    const text = percent ? `${space} (${percent})` : space;
    const marked = snapshot.stale ? `${text} [stale]` : text;
    if (snapshot.level === "warn")
        return `[WARN] ${marked}`;
    if (snapshot.level === "crit")
        return `[CRIT] ${marked}`;
    return marked;
}
