/**
 * The retention of the receiver side of the central pipeline.
 *
 * The client side (packages/logging/src/spool.ts) bounds the spool that waits
 * for an upload. The receiver keeps its own stores and they were unbounded:
 * the inbound archive (the local copy of every accepted batch), the outbox
 * (the durable hand-off to R2, with its pending and its done directory), the
 * metadata index and the derived incidents. Without a bound the disk of the
 * receiver grows for ever, and the growth of the pending outbox is silent
 * when the upload cannot happen.
 *
 * The same four approved variables drive the bounds on both sides, so a
 * deployment that sets them once bounds the client and the receiver:
 *
 *   PI_LOG_ARCHIVE_RETENTION_DAYS   the age of a file before it expires
 *   PI_LOG_ARCHIVE_MAX_FILES        the number of files that are kept
 *   PI_LOG_ARCHIVE_MAX_FILE_BYTES   the size of a file before it is trimmed
 *   PI_LOG_SPOOL_MAX_EVENTS         the number of events that are kept
 */
import {
	appendFileSync,
	existsSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";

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
export const DEFAULT_SERVER_RETENTION: ServerRetentionLimits = {
	retentionDays: 14,
	maxFiles: 20,
	maxFileBytes: 5 * 1024 * 1024,
	maxEntries: 2000,
};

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

function emptyResult(): RetentionResult {
	return { removedFiles: 0, trimmedFiles: 0, removedEntries: 0, freedBytes: 0 };
}

function readNumber(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
	const raw = env[name];
	if (raw === undefined || raw === null || String(raw).trim() === "") return fallback;
	const value = Number(String(raw).trim());
	if (!Number.isFinite(value) || value < 0) return fallback;
	return value;
}

/**
 * Read the bounds from the environment.
 *
 * A value that is not a number falls back to the approved default, so a
 * typo in the configuration cannot turn a bound off.
 */
export function resolveServerRetention(
	env: NodeJS.ProcessEnv = process.env,
): ServerRetentionLimits {
	return {
		retentionDays: readNumber(env, "PI_LOG_ARCHIVE_RETENTION_DAYS", DEFAULT_SERVER_RETENTION.retentionDays),
		maxFiles: readNumber(env, "PI_LOG_ARCHIVE_MAX_FILES", DEFAULT_SERVER_RETENTION.maxFiles),
		maxFileBytes: readNumber(env, "PI_LOG_ARCHIVE_MAX_FILE_BYTES", DEFAULT_SERVER_RETENTION.maxFileBytes),
		maxEntries: readNumber(env, "PI_LOG_SPOOL_MAX_EVENTS", DEFAULT_SERVER_RETENTION.maxEntries),
	};
}

/**
 * Trim a file to the size bound and keep the newest lines.
 *
 * The newest evidence is the one that matters, so the lines are taken from
 * the end of the file. The write is atomic: a crash leaves the old file.
 *
 * @returns true when the file was rewritten.
 */
export function trimLogFile(path: string, maxFileBytes: number): boolean {
	if (maxFileBytes <= 0) return false;
	let size = 0;
	try {
		size = statSync(path).size;
	} catch {
		return false;
	}
	if (size <= maxFileBytes) return false;

	let content: string;
	try {
		content = readFileSync(path, "utf8");
	} catch {
		return false;
	}
	const lines = content.split("\n").filter((line) => line.length > 0);
	const kept: string[] = [];
	let used = 0;
	for (let index = lines.length - 1; index >= 0; index--) {
		const line = lines[index];
		const cost = Buffer.byteLength(line, "utf8") + 1;
		if (used + cost > maxFileBytes) break;
		kept.unshift(line);
		used += cost;
	}
	if (kept.length === lines.length) return false;

	const tempPath = `${path}.trim.tmp`;
	try {
		writeFileSync(tempPath, kept.length ? `${kept.join("\n")}\n` : "", { mode: 0o600 });
		renameSync(tempPath, path);
		return true;
	} catch {
		try {
			rmSync(tempPath, { force: true });
		} catch {
			// Nothing else to do.
		}
		return false;
	}
}

/**
 * Remove the oldest lines of a file until the directory holds at most
 * `maxEntries` events.
 *
 * The events of a directory are counted per file, the oldest file first, so
 * the newest events survive. The file is rewritten atomically.
 *
 * @returns the number of removed lines.
 */
export function trimLogFileToEntries(path: string, maxEntries: number): number {
	if (maxEntries < 0) return 0;
	let content: string;
	try {
		content = readFileSync(path, "utf8");
	} catch {
		return 0;
	}
	const lines = content.split("\n").filter((line) => line.length > 0);
	if (lines.length <= maxEntries) return 0;
	const kept = lines.slice(lines.length - maxEntries);
	try {
		const tempPath = `${path}.entries.tmp`;
		writeFileSync(tempPath, kept.length ? `${kept.join("\n")}\n` : "", { mode: 0o600 });
		renameSync(tempPath, path);
		return lines.length - kept.length;
	} catch {
		return 0;
	}
}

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
export function pruneLogDirectory(
	dir: string,
	limits: ServerRetentionLimits,
	now: number = Date.now(),
): RetentionResult {
	const result = emptyResult();
	if (!existsSync(dir)) return result;

	const maxAgeMs = limits.retentionDays * 24 * 60 * 60 * 1000;
	const files: { path: string; mtimeMs: number; size: number }[] = [];

	let names: string[];
	try {
		names = readdirSync(dir);
	} catch {
		return result;
	}

	for (const name of names) {
		const path = join(dir, name);
		let stat: ReturnType<typeof statSync>;
		try {
			stat = statSync(path);
		} catch {
			continue;
		}
		if (stat.isDirectory()) {
			const nested = pruneLogDirectory(path, limits, now);
			result.removedFiles += nested.removedFiles;
			result.trimmedFiles += nested.trimmedFiles;
			result.removedEntries += nested.removedEntries;
			result.freedBytes += nested.freedBytes;
			continue;
		}
		if (!stat.isFile()) continue;

		if (maxAgeMs > 0 && now - stat.mtimeMs > maxAgeMs) {
			try {
				rmSync(path, { force: true });
				result.removedFiles++;
				result.freedBytes += stat.size;
			} catch {
				// Ignore a file that cannot be removed.
			}
			continue;
		}

		if (trimLogFile(path, limits.maxFileBytes)) {
			result.trimmedFiles++;
		}
		try {
			const current = statSync(path);
			files.push({ path, mtimeMs: current.mtimeMs, size: current.size });
		} catch {
			// The file vanished while it was trimmed.
		}
	}

	enforceFileCap(files, limits, result);
	enforceEntryCap(files, limits, result);
	return result;
}

/** The cap on the number of files: the newest survive. */
function enforceFileCap(
	files: { path: string; mtimeMs: number; size: number }[],
	limits: ServerRetentionLimits,
	result: RetentionResult,
): void {
	if (limits.maxFiles <= 0 || files.length <= limits.maxFiles) return;
	const ordered = [...files].sort((a, b) => a.mtimeMs - b.mtimeMs);
	for (const file of ordered.slice(0, ordered.length - limits.maxFiles)) {
		try {
			rmSync(file.path, { force: true });
			result.removedFiles++;
			result.freedBytes += file.size;
		} catch {
			// Ignore a file that cannot be removed.
		}
	}
}

/** The cap on the number of events: the newest survive. */
function enforceEntryCap(
	files: { path: string; mtimeMs: number; size: number }[],
	limits: ServerRetentionLimits,
	result: RetentionResult,
): void {
	if (limits.maxEntries <= 0 || files.length === 0) return;
	const ordered = [...files].sort((a, b) => a.mtimeMs - b.mtimeMs);
	let total = 0;
	const counts = new Map<string, number>();
	for (const file of ordered) {
		const count = countLines(file.path);
		counts.set(file.path, count);
		total += count;
	}
	for (const file of ordered) {
		if (total <= limits.maxEntries) break;
		const count = counts.get(file.path) ?? 0;
		if (count === 0) continue;
		const room = Math.max(0, limits.maxEntries - (total - count));
		const removed = trimLogFileToEntries(file.path, room);
		if (removed > 0) {
			result.removedEntries += removed;
			total -= removed;
		}
	}
}

/** The last prune of a directory, so a hot path does not pay for it every time. */
const lastPruneAt = new Map<string, number>();

/**
 * Prune a directory at most once per interval.
 *
 * The receiver writes a batch per request, and the prune walks the whole
 * directory. The throttle keeps the hot path cheap while the bounds still
 * hold within the interval.
 */
export function pruneLogDirectoryThrottled(
	dir: string,
	limits: ServerRetentionLimits,
	now: number = Date.now(),
	intervalMs: number = 60_000,
): RetentionResult {
	const last = lastPruneAt.get(dir) ?? 0;
	if (now - last < intervalMs) return emptyResult();
	lastPruneAt.set(dir, now);
	return pruneLogDirectory(dir, limits, now);
}

/** The number of lines of a file. */
export function countLines(path: string): number {
	try {
		const content = readFileSync(path, "utf8");
		if (content.length === 0) return 0;
		return content.split("\n").filter((line) => line.length > 0).length;
	} catch {
		return 0;
	}
}

/**
 * Append a line to a file and keep the file inside the size bound.
 *
 * The append is the hot path of the receiver, so the trim runs only when the
 * file really grew over the bound.
 */
export function appendBoundedLine(
	path: string,
	line: string,
	limits: ServerRetentionLimits,
): void {
	if (!existsSync(path)) {
		try {
			mkdirSync(join(path, ".."), { recursive: true });
		} catch {
			// The directory exists or the append reports the failure.
		}
	}
	appendFileSync(path, `${line}\n`, { mode: 0o600 });
	if (limits.maxFileBytes > 0) {
		trimLogFile(path, limits.maxFileBytes);
	}
}
