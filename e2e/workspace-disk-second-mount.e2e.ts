/**
 * The live second-mount check of the disk status.
 *
 * The plan (wiki/minimax-workspace-disk-status-plan-2026-12-09.md) asks the
 * final tier to test a disposable second mount where the host has one, and
 * to label the cases that the host cannot run honestly.
 *
 * This check is read-only: it reads the statistics of the filesystems of the
 * host and creates one empty directory in a mount and one symlink next to it.
 * It never writes data into a mount, it never fills a disk, it never calls a
 * provider and it never asks Jev.
 *
 * The check is skipped, and says so, when the host has no second
 * filesystem to measure: the absence of a case is reported, never hidden.
 */
import { mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { statfs } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	formatDisk,
	formatGibibytes,
	GIB,
	measureDiskUsage,
} from "../packages/contracts/dist/workspace-disk.js";

/**
 * The mounts that a host usually has and that are never a second block
 * filesystem of the workspace.
 */
const CANDIDATE_MOUNTS = ["/dev/shm", "/run/shm"];

const failures: string[] = [];
const notes: string[] = [];

function check(name: string, ok: boolean, detail?: string): void {
	if (!ok) failures.push(name);
	console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? ` (${detail})` : ""}`);
}

function note(text: string): void {
	notes.push(text);
	console.log(`note ${text}`);
}

/**
 * The statistics of the operating system, in the same units and with the
 * same definition of the percentage as the implementation.
 */
async function osFacts(path: string): Promise<{
	totalBytes: bigint;
	availableBytes: bigint;
	freeBytes: bigint;
	usedBytes: bigint;
	usedPercent: number | null;
}> {
	const stats = await statfs(path, { bigint: true });
	const total = stats.bsize * stats.blocks;
	const free = stats.bsize * stats.bfree;
	const available = stats.bsize * stats.bavail;
	const used = total > free ? total - free : 0n;
	const capacity = used + available;
	return {
		totalBytes: total,
		availableBytes: available,
		freeBytes: free,
		usedBytes: used,
		usedPercent: capacity > 0n ? (Number(used) / Number(capacity)) * 100 : null,
	};
}

const rootFacts = await osFacts("/");
console.log(
	`the root filesystem: ${formatGibibytes(rootFacts.availableBytes)} available, ` +
		`${rootFacts.usedPercent === null ? "no percentage" : `${rootFacts.usedPercent.toFixed(0)}% used`}`,
);

/**
 * The mount that carries a second filesystem, when the host has one.
 */
let mountPath: string | null = null;
let mountFacts: Awaited<ReturnType<typeof osFacts>> | null = null;
for (const candidate of CANDIDATE_MOUNTS) {
	let facts: Awaited<ReturnType<typeof osFacts>> | null = null;
	try {
		facts = await osFacts(candidate);
	} catch {
		continue;
	}
	// A mount that shares the statistics of the root is not a second
	// filesystem: it is another directory of the same one.
	if (facts.totalBytes === rootFacts.totalBytes && facts.availableBytes === rootFacts.availableBytes) {
		continue;
	}
	mountPath = candidate;
	mountFacts = facts;
	break;
}

if (!mountPath || !mountFacts) {
	note(
		"this host has no second filesystem to measure: the case of the plan that asks for a disposable second mount is NOT RUN on this host",
	);
	console.log("live acceptance: the second mount case is not available on this host");
	process.exit(0);
}

console.log(
	`the mount ${mountPath}: ${formatGibibytes(mountFacts.availableBytes)} available, ` +
		`${mountFacts.usedPercent === null ? "no percentage" : `${mountFacts.usedPercent.toFixed(0)}% used`}`,
);
check(
	"the host has a second filesystem to measure",
	mountFacts.totalBytes !== rootFacts.totalBytes ||
		mountFacts.availableBytes !== rootFacts.availableBytes,
	`total ${formatGibibytes(mountFacts.totalBytes)} vs ${formatGibibytes(rootFacts.totalBytes)}`,
);

const workspace = mkdtempSync(join(mountPath, "pi-disk-check-"));
let link: string | null = null;
let rootWorkspace: string | null = null;
try {
	// The statistics of the exact directory, because the available space of
	// a filesystem moves with every file that is written to it.
	const workspaceFacts = await osFacts(workspace);
	const snapshot = await measureDiskUsage(workspace);
	console.log(`the measurement of the workspace: ${formatDisk(snapshot)}`);

	check(
		"the measurement of a workspace on the mount is available",
		snapshot.status === "available",
		snapshot.error ?? "",
	);
	check(
		"the available space of the workspace matches the operating system",
		snapshot.availableBytes === workspaceFacts.availableBytes,
		`${formatGibibytes(snapshot.availableBytes)} vs ${formatGibibytes(workspaceFacts.availableBytes)}`,
	);
	check(
		"the total space of the workspace matches the operating system",
		snapshot.totalBytes === workspaceFacts.totalBytes,
		`${formatGibibytes(snapshot.totalBytes)} vs ${formatGibibytes(workspaceFacts.totalBytes)}`,
	);
	check(
		"the percentage of the workspace matches the operating system",
		snapshot.usedPercent !== null &&
			Math.abs(snapshot.usedPercent - (workspaceFacts.usedPercent ?? 0)) < 0.5,
		`${snapshot.usedPercent === null ? "none" : snapshot.usedPercent.toFixed(0)}% vs ${
			workspaceFacts.usedPercent === null ? "none" : workspaceFacts.usedPercent.toFixed(0)
		}%`,
	);
	check(
		"the workspace on the mount is not the root filesystem",
		snapshot.totalBytes !== rootFacts.totalBytes,
		`${formatGibibytes(snapshot.totalBytes)} vs ${formatGibibytes(rootFacts.totalBytes)}`,
	);
	check(
		"the measured path is the resolved workspace",
		snapshot.path === realpathSync(workspace),
		snapshot.path,
	);
	check(
		"the available space of the user is never more than the free space",
		snapshot.availableBytes <= snapshot.freeBytes,
		`available ${formatGibibytes(snapshot.availableBytes)}, free ${formatGibibytes(snapshot.freeBytes)}`,
	);

	// A symlink that points at the workspace of the mount: the measurement
	// follows the target, so it stays on the mount.
	link = `${workspace}-link`;
	symlinkSync(workspace, link);
	const linked = await measureDiskUsage(link);
	console.log(`the measurement of the symlink: ${formatDisk(linked)}`);
	check(
		"a symlinked workspace is measured on its target",
		linked.path === realpathSync(workspace) && linked.path !== link,
		linked.path,
	);
	check(
		"the symlinked workspace keeps the statistics of the mount",
		linked.availableBytes === workspaceFacts.availableBytes &&
			linked.totalBytes === workspaceFacts.totalBytes,
		`${formatGibibytes(linked.availableBytes)}`,
	);

	// The root filesystem for contrast: the same implementation on the root
	// reports the root and not the mount.
	rootWorkspace = mkdtempSync(join(tmpdir(), "pi-disk-root-"));
	const rootDirectoryFacts = await osFacts(rootWorkspace);
	const rootSnapshot = await measureDiskUsage(rootWorkspace);
	check(
		"the root workspace reports the root filesystem",
		rootSnapshot.totalBytes === rootDirectoryFacts.totalBytes &&
			rootSnapshot.availableBytes === rootDirectoryFacts.availableBytes,
		`${formatGibibytes(rootSnapshot.availableBytes)} vs ${formatGibibytes(rootDirectoryFacts.availableBytes)}`,
	);
	check(
		"the root workspace is not the mount",
		rootSnapshot.totalBytes !== workspaceFacts.totalBytes,
		`${formatGibibytes(rootSnapshot.totalBytes)} vs ${formatGibibytes(workspaceFacts.totalBytes)}`,
	);

	// The byte arithmetic of the implementation against the operating
	// system, in the same unit.
	const gib = (bytes: bigint): number => Number(bytes) / Number(GIB);
	check(
		"the gibibytes of the implementation match the operating system",
		Math.abs(gib(snapshot.availableBytes) - gib(workspaceFacts.availableBytes)) < 1e-9,
		`${gib(snapshot.availableBytes).toFixed(4)}`,
	);
} finally {
	if (link) rmSync(link, { force: true });
	if (rootWorkspace) rmSync(rootWorkspace, { recursive: true, force: true });
	rmSync(workspace, { recursive: true, force: true });
}

if (failures.length > 0) {
	console.log(`live acceptance: FAILED - ${failures.join(", ")}`);
	process.exit(1);
}
console.log("live acceptance: every check passed");
