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
export type DiskErrorCategory =
	| "missing-workspace"
	| "permission"
	| "unsupported"
	| "invalid-stats"
	| "unknown";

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
export const GIB = 1024n * 1024n * 1024n;

/** The default warning threshold: 15 GiB of space available to the user. */
export const DEFAULT_DISK_WARN_FREE_GIB = 15;

/** The default critical threshold: 5 GiB of space available to the user. */
export const DEFAULT_DISK_CRIT_FREE_GIB = 5;

/** The thresholds that are used when nothing is configured. */
export const DEFAULT_DISK_THRESHOLDS: DiskThresholds = {
	warnFreeBytes: BigInt(DEFAULT_DISK_WARN_FREE_GIB) * GIB,
	critFreeBytes: BigInt(DEFAULT_DISK_CRIT_FREE_GIB) * GIB,
};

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
 * Read the statistics of a filesystem with the runtime.
 *
 * The reader is resolved lazily: a runtime without the statistics API must
 * not break the module, it must report "unsupported" instead.
 */
async function runtimeStatfs(path: string): Promise<DiskStats> {
	const fs = (await import("node:fs/promises")) as Partial<StatfsRuntime>;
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
 * The statistics of a filesystem as the runtime reports them.
 *
 * The runtime returns a number without the option and a BigInt with it,
 * so the counts are decoded into exact integers at this boundary.
 */
interface StatsFsFields {
	bsize: RawBlockCount;
	blocks: RawBlockCount;
	bfree: RawBlockCount;
	bavail: RawBlockCount;
}

/**
 * The reader of the statistics of a filesystem.
 */
interface StatfsRuntime {
	statfs?: (path: string, options: { bigint: true }) => Promise<StatsFsFields>;
}

/**
 * A count of blocks as the runtime reports it.
 *
 * The runtime returns a number without the option and a BigInt with it, so
 * the count is decoded into an exact integer at this boundary.
 */
export type RawBlockCount = bigint | number;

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
function toBigInt(value: RawBlockCount | undefined): bigint {
	if (value === undefined) return 0n;
	try {
		return BigInt(value);
	} catch {
		return 0n;
	}
}

/**
 * The category of a failure of the measurement.
 *
 * The failure is decoded at the boundary of the call, so the branch works
 * on a known shape and never on an arbitrary value.
 */
function categorise(error: Error | null): DiskErrorCategory {
	if (error instanceof DiskUnsupportedError) return "unsupported";
	const code = errorCode(error);
	if (code === "ENOENT" || code === "ENOTDIR") return "missing-workspace";
	if (code === "EACCES" || code === "EPERM") return "permission";
	return "unknown";
}

/**
 * The code of a failure of the runtime, when it has one.
 */
function errorCode(error: Error | null): string | null {
	if (error === null) return null;
	const coded = error as Error & { code?: string };
	return coded.code === undefined ? null : coded.code;
}

/**
 * A snapshot of a measurement that failed.
 *
 * The factory is public, so a caller that measures the disk itself (a
 * sampler that catches a failure of its own reader) reports the failure
 * in the same shape as the measurement of the runtime.
 */
export function unavailableDiskSnapshot(
	path: string,
	category: DiskErrorCategory = "unknown",
	measuredAt: number = Date.now(),
): DiskSnapshot {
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
export async function measureDiskUsage(
	workspacePath: string,
	options: DiskMeasurementOptions = {},
): Promise<DiskSnapshot> {
	const now = options.now ?? Date.now;
	const resolvePath = options.resolvePath ?? realpath;
	const readStats = options.statfs ?? runtimeStatfs;
	const measuredAt = now();
	let target = workspacePath;
	try {
		target = await resolvePath(workspacePath);
	} catch (error) {
		const failure = error instanceof Error ? error : null;
		return unavailableDiskSnapshot(workspacePath, categorise(failure), measuredAt);
	}
	let stats: DiskStats;
	try {
		stats = await readStats(target);
	} catch (error) {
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
export function usedPercent(usedBytes: bigint, availableBytes: bigint): number | null {
	const capacity = usedBytes + availableBytes;
	if (capacity <= 0n) return null;
	const percent = (Number(usedBytes) / Number(capacity)) * 100;
	if (!Number.isFinite(percent)) return null;
	return percent;
}

/**
 * The level of the free space.
 *
 * The thresholds are absolute: at least the warning threshold is normal,
 * below the warning threshold and at least the critical threshold is a
 * warning, and below the critical threshold is critical.
 */
export function diskLevel(availableBytes: bigint, thresholds: DiskThresholds): DiskLevel {
	if (availableBytes < thresholds.critFreeBytes) return "crit";
	if (availableBytes < thresholds.warnFreeBytes) return "warn";
	return "normal";
}

/**
 * Give the snapshot its level.
 *
 * A snapshot that is not available has the level "unknown": the level of
 * a missing measurement is never invented.
 */
export function withDiskLevel(
	snapshot: DiskSnapshot,
	thresholds: DiskThresholds = DEFAULT_DISK_THRESHOLDS,
): DiskSnapshot {
	if (snapshot.status !== "available") return { ...snapshot, level: "unknown" };
	return { ...snapshot, level: diskLevel(snapshot.availableBytes, thresholds) };
}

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
export function resolveDiskThresholds(input: {
	warnFreeGib?: DiskThresholdSetting;
	critFreeGib?: DiskThresholdSetting;
}): DiskThresholdResolution {
	const problems: string[] = [];
	const warn = parseGib(input.warnFreeGib, DEFAULT_DISK_THRESHOLDS.warnFreeBytes);
	const crit = parseGib(input.critFreeGib, DEFAULT_DISK_THRESHOLDS.critFreeBytes);
	if (!warn.ok || !crit.ok) {
		problems.push(
			!warn.ok
				? "the warning threshold is not a finite number of GiB, the default is used"
				: "the critical threshold is not a finite number of GiB, the default is used",
		);
		return { thresholds: DEFAULT_DISK_THRESHOLDS, problems };
	}
	if (crit.bytes >= warn.bytes) {
		problems.push(
			"the critical threshold is not smaller than the warning threshold, the defaults are used",
		);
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
function parseGib(
	value: DiskThresholdSetting,
	fallback: bigint,
): { ok: true; bytes: bigint } | { ok: false } {
	if (value === undefined || value === null) return { ok: true, bytes: fallback };
	if (value === true || value === false) return { ok: false };
	if (String(value).trim() === "") return { ok: false };
	const numeric = Number(value);
	if (!Number.isFinite(numeric) || numeric < 0) return { ok: false };
	return { ok: true, bytes: BigInt(Math.floor(numeric)) * GIB };
}

/**
 * The amount of gibibytes of a number of bytes.
 *
 * The value keeps one decimal and drops a decimal that is zero, so the
 * text reads "55 GiB" and not "55.0 GiB".
 */
export function formatGibibytes(bytes: bigint): string {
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
export function formatDisk(snapshot: DiskSnapshot | null | undefined): string {
	if (!snapshot) return "";
	if (snapshot.status !== "available") return "unavailable";
	const percent =
		snapshot.usedPercent === null ? null : `${Math.round(snapshot.usedPercent)}% used`;
	const space = `${formatGibibytes(snapshot.availableBytes)} free`;
	const text = percent ? `${space} (${percent})` : space;
	const marked = snapshot.stale ? `${text} [stale]` : text;
	if (snapshot.level === "warn") return `[WARN] ${marked}`;
	if (snapshot.level === "crit") return `[CRIT] ${marked}`;
	return marked;
}
