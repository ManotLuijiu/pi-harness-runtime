/**
 * The disk of the workspace.
 *
 * The suite covers the measurement contract of the plan: the filesystem of
 * the workspace and not the root, the space that is available to the user
 * and not the free blocks, the thresholds and their validation, the units
 * of the display and the handling of a failure.
 *
 * Every case injects the statistics of the filesystem, so the suite never
 * depends on the machine it runs on and never fills a disk.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	DEFAULT_DISK_CRIT_FREE_GIB,
	DEFAULT_DISK_THRESHOLDS,
	DEFAULT_DISK_WARN_FREE_GIB,
	diskLevel,
	formatDisk,
	formatGibibytes,
	GIB,
	measureDiskUsage,
	resolveDiskThresholds,
	usedPercent,
	withDiskLevel,
} from "../src/workspace-disk.ts";
import type { DiskSnapshot, DiskStats } from "../src/workspace-disk.ts";
import { formatEnvStatusLine } from "../src/workspace-env-format.ts";
import type { WorkspaceEnvResult } from "../src/workspace-env-format.ts";

/**
 * The statistics of a filesystem of a known size.
 */
function stats(options: {
	totalBytes: bigint;
	availableBytes: bigint;
	freeBytes?: bigint;
	blockSize?: bigint;
}): DiskStats {
	const blockSize = options.blockSize ?? 4096n;
	const blocks = options.totalBytes / blockSize;
	const bavail = options.availableBytes / blockSize;
	const bfree = (options.freeBytes ?? options.availableBytes) / blockSize;
	return { bsize: blockSize, blocks, bfree, bavail };
}

/**
 * A snapshot of a known filesystem.
 */
function snapshot(options: {
	totalBytes: bigint;
	availableBytes: bigint;
	freeBytes?: bigint;
}): DiskSnapshot {
	const total = options.totalBytes;
	const free = options.freeBytes ?? options.availableBytes;
	const available = options.availableBytes;
	return {
		status: "available",
		level: "normal",
		path: "/workspace",
		device: null,
		totalBytes: total,
		availableBytes: available,
		freeBytes: free,
		usedBytes: total - free,
		usedPercent: usedPercent(total - free, available),
		measuredAt: 1000,
		stale: false,
		error: null,
	};
}

describe("the measurement of the disk", () => {
	test("the statistics of the workspace are read from the resolved path", async () => {
		const seen: string[] = [];
		const measured = await measureDiskUsage("/workspace/link", {
			resolvePath: async (path) => {
				seen.push(path);
				return "/workspace/target";
			},
			statfs: async (path) => {
				seen.push(path);
				return stats({ totalBytes: 100n * GIB, availableBytes: 40n * GIB });
			},
			now: () => 4242,
		});

		expect(seen).toEqual(["/workspace/link", "/workspace/target"]);
		expect(measured.status).toBe("available");
		expect(measured.path).toBe("/workspace/target");
		expect(measured.measuredAt).toBe(4242);
		expect(measured.totalBytes).toBe(100n * GIB);
		expect(measured.availableBytes).toBe(40n * GIB);
	});

	test("the space of the user is the space that is available and not the free blocks", async () => {
		const measured = await measureDiskUsage("/workspace", {
			resolvePath: async (path) => path,
			statfs: async () =>
				stats({
					totalBytes: 100n * GIB,
					availableBytes: 40n * GIB,
					freeBytes: 50n * GIB,
				}),
		});

		expect(measured.availableBytes).toBe(40n * GIB);
		expect(measured.freeBytes).toBe(50n * GIB);
		// The used space counts the reserved blocks as used.
		expect(measured.usedBytes).toBe(50n * GIB);
		// used / (used + available) = 50 / 90
		expect(measured.usedPercent).toBeCloseTo((50 / 90) * 100, 6);
	});

	test("a volume that is larger than the safe integer keeps its exact counts", async () => {
		const measured = await measureDiskUsage("/workspace", {
			resolvePath: async (path) => path,
			statfs: async () =>
				stats({ totalBytes: 9_007_199_254_740_993n * GIB, availableBytes: 4n * GIB }),
		});

		expect(measured.totalBytes).toBe(9_007_199_254_740_993n * GIB);
		expect(measured.availableBytes).toBe(4n * GIB);
	});

	test("a workspace that does not exist is unavailable and not the root", async () => {
		const measured = await measureDiskUsage("/workspace/gone", {
			resolvePath: async () => {
				const error = new Error("no such file") as Error & { code: string };
				error.code = "ENOENT";
				throw error;
			},
			statfs: async () => {
				throw new Error("the statistics must not be read");
			},
		});

		expect(measured.status).toBe("unavailable");
		expect(measured.error).toBe("missing-workspace");
		expect(measured.usedPercent).toBeNull();
		expect(measured.availableBytes).toBe(0n);
	});

	test("a permission failure is unavailable and carries its category", async () => {
		const measured = await measureDiskUsage("/workspace", {
			resolvePath: async (path) => path,
			statfs: async () => {
				const error = new Error("denied") as Error & { code: string };
				error.code = "EACCES";
				throw error;
			},
		});

		expect(measured.status).toBe("unavailable");
		expect(measured.error).toBe("permission");
	});

	test("a filesystem that reports impossible counts is unavailable", async () => {
		const measured = await measureDiskUsage("/workspace", {
			resolvePath: async (path) => path,
			statfs: async () => ({
				bsize: 0n,
				blocks: 0n,
				bfree: 0n,
				bavail: 0n,
			}),
		});

		expect(measured.status).toBe("unavailable");
		expect(measured.error).toBe("invalid-stats");
	});

	test("the real measurement of a real directory succeeds", async () => {
		const dir = mkdtempSync(join(tmpdir(), "disk-measure-"));
		try {
			const measured = await measureDiskUsage(dir);
			expect(measured.status).toBe("available");
			expect(measured.totalBytes).toBeGreaterThan(0n);
			expect(measured.availableBytes).toBeGreaterThan(0n);
			expect(measured.usedPercent).not.toBeNull();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a symlinked workspace is measured on its target", async () => {
		const root = mkdtempSync(join(tmpdir(), "disk-link-"));
		const target = join(root, "target");
		const link = join(root, "link");
		try {
			mkdirSync(target);
			symlinkSync(target, link);
			const measured = await measureDiskUsage(link);
			expect(measured.status).toBe("available");
			// The resolved path names the target, never the link.
			expect(measured.path).toBe(target);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("the percentage of the used space", () => {
	test("a capacity of zero has no percentage", () => {
		expect(usedPercent(0n, 0n)).toBeNull();
	});

	test("the percentage follows the definition of the plan", () => {
		expect(usedPercent(50n * GIB, 50n * GIB)).toBe(50);
		expect(usedPercent(0n, 100n * GIB)).toBe(0);
		expect(usedPercent(100n * GIB, 0n)).toBe(100);
	});
});

describe("the thresholds of the levels", () => {
	test("the defaults are 15 GiB and 5 GiB", () => {
		expect(DEFAULT_DISK_WARN_FREE_GIB).toBe(15);
		expect(DEFAULT_DISK_CRIT_FREE_GIB).toBe(5);
		expect(DEFAULT_DISK_THRESHOLDS.warnFreeBytes).toBe(15n * GIB);
		expect(DEFAULT_DISK_THRESHOLDS.critFreeBytes).toBe(5n * GIB);
	});

	test("exactly the warning threshold is normal and one byte below is a warning", () => {
		expect(diskLevel(15n * GIB, DEFAULT_DISK_THRESHOLDS)).toBe("normal");
		expect(diskLevel(15n * GIB - 1n, DEFAULT_DISK_THRESHOLDS)).toBe("warn");
	});

	test("exactly the critical threshold is a warning and one byte below is critical", () => {
		expect(diskLevel(5n * GIB, DEFAULT_DISK_THRESHOLDS)).toBe("warn");
		expect(diskLevel(5n * GIB - 1n, DEFAULT_DISK_THRESHOLDS)).toBe("crit");
	});

	test("a configured threshold is honoured", () => {
		const resolved = resolveDiskThresholds({ warnFreeGib: 100, critFreeGib: 10 });
		expect(resolved.problems).toEqual([]);
		expect(resolved.thresholds.warnFreeBytes).toBe(100n * GIB);
		expect(resolved.thresholds.critFreeBytes).toBe(10n * GIB);
		expect(diskLevel(50n * GIB, resolved.thresholds)).toBe("warn");
		expect(diskLevel(50n * GIB, DEFAULT_DISK_THRESHOLDS)).toBe("normal");
	});

	test("a threshold that is not a finite number falls back to the default", () => {
		for (const value of [Number.NaN, Number.POSITIVE_INFINITY, -1, "many", true, ""]) {
			const resolved = resolveDiskThresholds({ warnFreeGib: value });
			expect(resolved.thresholds).toEqual(DEFAULT_DISK_THRESHOLDS);
			expect(resolved.problems.length).toBe(1);
		}
	});

	test("a critical threshold that is not smaller than the warning falls back", () => {
		const resolved = resolveDiskThresholds({ warnFreeGib: 5, critFreeGib: 5 });
		expect(resolved.thresholds).toEqual(DEFAULT_DISK_THRESHOLDS);
		expect(resolved.problems.length).toBe(1);
	});

	test("a threshold that is not configured is the default and no problem", () => {
		const resolved = resolveDiskThresholds({});
		expect(resolved.thresholds).toEqual(DEFAULT_DISK_THRESHOLDS);
		expect(resolved.problems).toEqual([]);
	});
});

describe("the display of the disk", () => {
	test("the amount of gibibytes keeps one decimal and drops a zero", () => {
		expect(formatGibibytes(55n * GIB)).toBe("55 GiB");
		expect(formatGibibytes(55n * GIB + GIB / 2n)).toBe("55.5 GiB");
		expect(formatGibibytes(0n)).toBe("0 GiB");
	});

	test("a normal disk names the free space and the used share", () => {
		const measured = withDiskLevel(
			snapshot({ totalBytes: 100n * GIB, availableBytes: 55n * GIB }),
			DEFAULT_DISK_THRESHOLDS,
		);
		expect(formatDisk(measured)).toBe("55 GiB free (45% used)");
	});

	test("a warning and a critical disk carry text", () => {
		const warned = withDiskLevel(
			snapshot({ totalBytes: 100n * GIB, availableBytes: 12n * GIB }),
			DEFAULT_DISK_THRESHOLDS,
		);
		expect(formatDisk(warned)).toBe("[WARN] 12 GiB free (88% used)");

		const critical = withDiskLevel(
			snapshot({ totalBytes: 100n * GIB, availableBytes: 3n * GIB }),
			DEFAULT_DISK_THRESHOLDS,
		);
		expect(formatDisk(critical)).toBe("[CRIT] 3 GiB free (97% used)");
	});

	test("a stale value says that it is stale", () => {
		const stale: DiskSnapshot = {
			...withDiskLevel(
				snapshot({ totalBytes: 100n * GIB, availableBytes: 55n * GIB }),
				DEFAULT_DISK_THRESHOLDS,
			),
			stale: true,
		};
		expect(formatDisk(stale)).toBe("55 GiB free (45% used) [stale]");
	});

	test("an unavailable disk is never healthy", () => {
		const measured = withDiskLevel(
			{
				status: "unavailable",
				level: "normal",
				path: "/workspace",
				device: null,
				totalBytes: 0n,
				availableBytes: 0n,
				freeBytes: 0n,
				usedBytes: 0n,
				usedPercent: null,
				measuredAt: 1,
				stale: false,
				error: "permission",
			},
			DEFAULT_DISK_THRESHOLDS,
		);
		expect(measured.level).toBe("unknown");
		expect(formatDisk(measured)).toBe("unavailable");
	});
});

describe("the row of the workspace", () => {
	function env(overrides: Partial<WorkspaceEnvResult> = {}): WorkspaceEnvResult {
		return {
			workspacePath: "/home/tester/pi-harness-runtime",
			mode: "unknown",
			evidence: [],
			hasDevScript: false,
			hasBuildScript: false,
			packageManager: "bun",
			devServerRunning: false,
			buildServerRunning: false,
			ramTotalGb: 15,
			ramAvailableGb: 9.9,
			ramEffectiveLimitGb: null,
			lowRamWarning: false,
			buildAllowed: true,
			detectedAt: 0,
			...overrides,
		};
	}

	test("the disk stands beside the RAM", () => {
		const row = formatEnvStatusLine(
			env({
				disk: withDiskLevel(
					snapshot({ totalBytes: 100n * GIB, availableBytes: 55n * GIB }),
					DEFAULT_DISK_THRESHOLDS,
				),
			}),
		);
		expect(row).toContain("| RAM: 9.9/15 | Disk: 55 GiB free (45% used)");
	});

	test("a row without a measurement names no disk", () => {
		const row = formatEnvStatusLine(env());
		expect(row).not.toContain("Disk");
	});

	test("a failed measurement names an unavailable disk", () => {
		const row = formatEnvStatusLine(
			env({
				disk: {
					status: "unavailable",
					level: "unknown",
					path: "/home/tester",
					device: null,
					totalBytes: 0n,
					availableBytes: 0n,
					freeBytes: 0n,
					usedBytes: 0n,
					usedPercent: null,
					measuredAt: 1,
					stale: false,
					error: "missing-workspace",
				},
			}),
		);
		expect(row).toContain("| Disk: unavailable");
	});
});
