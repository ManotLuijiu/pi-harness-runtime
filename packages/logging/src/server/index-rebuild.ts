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

import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { batchKey, indexEntries, type LogIndexEntry } from "./index-entries.js";
import { serverObjectKey } from "./keys.js";
import { safeSegment, type OutboxBatch } from "./outbox.js";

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

/** The batches of one tenant and one day. */
interface BatchGroup {
	tenantId: string;
	day: string;
	batches: OutboxBatch[];
}

/** The result of the rebuild of one day. */
interface DayRebuildResult {
	day: string;
	entriesWritten: number;
	entriesRebuilt: number;
	entriesKept: number;
	repairedBatches: number;
	repairedPartials: number;
	brokenLines: number;
	failed: boolean;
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
export function rebuildIndexFiles(input: IndexRebuildInput): IndexRebuildReport {
	const maxDays = Math.min(input.maxDays ?? 31, 366);
	const maxBatches = Math.min(input.maxBatches ?? 10_000, 100_000);
	const grouped = groupBatches(input.batches, maxDays, maxBatches);

	const report: IndexRebuildReport = {
		days: [],
		batches: grouped.read,
		entriesWritten: 0,
		entriesRebuilt: 0,
		entriesKept: 0,
		repairedBatches: 0,
		repairedPartials: 0,
		brokenLines: 0,
		failedDays: [],
		truncated: grouped.truncated,
	};

	for (const group of grouped.groups) {
		const result = rebuildDay(input, group);
		if (result.failed) {
			report.failedDays.push(result.day);
			continue;
		}
		report.days.push(result.day);
		report.entriesWritten += result.entriesWritten;
		report.entriesRebuilt += result.entriesRebuilt;
		report.entriesKept += result.entriesKept;
		report.repairedBatches += result.repairedBatches;
		report.repairedPartials += result.repairedPartials;
		report.brokenLines += result.brokenLines;
	}

	return report;
}

/**
 * Rebuild one day of the index.
 */
function rebuildDay(input: IndexRebuildInput, group: BatchGroup): DayRebuildResult {
	const dayDir = join(input.dir, safeSegment(group.tenantId));
	const path = join(dayDir, `${group.day}.ndjson`);
	const existing = readDayEntries(path);

	// The truth: the entries of the accepted batches.
	const rebuiltKeys = new Set<string>();
	const rebuilt: LogIndexEntry[] = [];
	const rebuiltCounts = new Map<string, number>();
	for (const batch of group.batches) {
		const key = batchKey(batch.installationId, batch.batchId);
		rebuiltKeys.add(key);
		const entries = indexEntries(batch, serverObjectKey(batch));
		rebuiltCounts.set(key, entries.length);
		rebuilt.push(...entries);
	}

	// The entries of the batches that are not in the queue stay.
	const kept = existing.entries.filter(
		(entry) => !rebuiltKeys.has(batchKey(entry.installationId, entry.batchId)),
	);

	// The drift that the rebuild repairs.
	const oldCounts = new Map<string, number>();
	for (const entry of existing.entries) {
		const key = batchKey(entry.installationId, entry.batchId);
		oldCounts.set(key, (oldCounts.get(key) ?? 0) + 1);
	}
	let repairedBatches = 0;
	let repairedPartials = 0;
	for (const [key, count] of rebuiltCounts) {
		const old = oldCounts.get(key) ?? 0;
		if (old === 0) repairedBatches++;
		else if (old !== count) repairedPartials++;
	}

	// The write: a temp file and a rename, so the index is never half
	// written.
	const lines = [...kept, ...rebuilt].map((entry) => JSON.stringify(entry));
	try {
		mkdirSync(dayDir, { recursive: true });
		const temp = `${path}.tmp`;
		writeFileSync(temp, `${lines.join("\n")}\n`, { mode: 0o600 });
		renameSync(temp, path);
	} catch (error) {
		try {
			rmSync(`${path}.tmp`, { force: true });
		} catch {
			// Nothing else to do.
		}
		input.onFailure?.(error);
		return {
			day: group.day,
			entriesWritten: 0,
			entriesRebuilt: 0,
			entriesKept: 0,
			repairedBatches: 0,
			repairedPartials: 0,
			brokenLines: existing.broken,
			failed: true,
		};
	}

	return {
		day: group.day,
		entriesWritten: lines.length,
		entriesRebuilt: rebuilt.length,
		entriesKept: kept.length,
		repairedBatches,
		repairedPartials,
		brokenLines: existing.broken,
		failed: false,
	};
}

/**
 * Group the batches by tenant and day.
 *
 * The limits are the bounds of the repair: a rebuild reads at most the
 * given number of batches and touches at most the given number of days,
 * and it says so when a limit stopped it.
 */
function groupBatches(
	batches: OutboxBatch[],
	maxDays: number,
	maxBatches: number,
): { groups: BatchGroup[]; read: number; truncated: boolean } {
	const groups = new Map<string, BatchGroup>();
	let read = 0;
	let truncated = false;

	for (const batch of batches) {
		if (read >= maxBatches) {
			truncated = true;
			break;
		}
		if (!batch || typeof batch.batchId !== "string" || batch.batchId.length === 0) continue;
		const day = dayOf(batch.sentAt);
		if (!day) continue;
		const key = `${safeSegment(batch.tenantId)}|${day}`;
		const group = groups.get(key);
		if (group) {
			group.batches.push(batch);
		} else {
			if (groups.size >= maxDays) {
				truncated = true;
				continue;
			}
			groups.set(key, { tenantId: batch.tenantId, day, batches: [batch] });
		}
		read++;
	}

	return { groups: [...groups.values()], read, truncated };
}

/**
 * The entries of a day file, and the number of the lines that could not
 * be read.
 *
 * A broken line is a line that a partial write left behind. The query
 * skips it too, and the rebuild drops it.
 */
function readDayEntries(path: string): { entries: LogIndexEntry[]; broken: number } {
	const entries: LogIndexEntry[] = [];
	let broken = 0;
	let content: string;
	try {
		content = readFileSync(path, "utf8");
	} catch {
		return { entries, broken };
	}
	for (const line of content.split("\n")) {
		if (!line.trim()) continue;
		try {
			entries.push(JSON.parse(line) as LogIndexEntry);
		} catch {
			broken++;
		}
	}
	return { entries, broken };
}

/** The day of a batch, or undefined when the timestamp cannot be read. */
function dayOf(sentAt: string): string | undefined {
	const parsed = new Date(sentAt);
	if (Number.isNaN(parsed.getTime())) return undefined;
	return parsed.toISOString().slice(0, 10);
}
