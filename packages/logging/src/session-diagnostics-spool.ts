/**
 * The bounded retry spool of the session diagnostics.
 *
 * The spool is NOT an archive. It is the temporary home of the events
 * that the server has not acknowledged yet, and it exists so that a
 * delivery that fails during an outage is not a lost link of the chain.
 *
 * The rules of the spool:
 *
 *   1. It is bounded. The number of events is limited, and the events
 *      that do not fit are dropped from the OLDEST end. The number of
 *      dropped events is counted, so nobody has to guess whether a chain
 *      is complete.
 *   2. It is durable. The events are written synchronously, so a crash
 *      of the process between the failed delivery and the next attempt
 *      does not lose them.
 *   3. It is not a secret store. The events in the spool are the REDACTED
 *      events: the redaction happened before the transport saw them.
 *   4. It never leaks one session into another. A drained event is
 *      delivered with its own session id, and the spool keeps the events
 *      of every session that has not been acknowledged.
 */

import {
	appendFileSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";

import type { SessionDiagnosticEvent } from "./session-diagnostics.js";

/** The name of the file of the spool. */
const SPOOL_FILE = "spool.ndjson";

/**
 * The name of the file of the in-flight slice.
 *
 * The file holds the ids of the slice that was selected for the next
 * request and that waits for its acknowledgement. It survives a restart
 * of the process, so the retry of a slice whose acknowledgement was lost
 * carries the SAME identity and the receiver can recognize it.
 */
const SPOOL_INFLIGHT_FILE = "inflight.json";

/**
 * The name of the file of the counters of the spool.
 *
 * The counters live next to the spool and survive a restart of the
 * process: a chain that lost links during an earlier outage must not look
 * complete to a new process.
 */
const SPOOL_COUNTERS_FILE = "spool-counters.json";

/** The counters of the spool. */
export interface SessionSpoolCounters {
	/** The number of events in the spool. */
	depth: number;
	/** The number of events that were dropped by the bound. */
	dropped: number;
	/** The age of the oldest event in milliseconds. */
	oldestAgeMs: number;
}

/**
 * The number of events that the spool dropped since it was created.
 *
 * The count is read from the file of the counters, so it survives a
 * restart of the process.
 */
export function readSpoolDropped(dir: string | undefined): number {
	if (!dir || !existsSync(dir)) return 0;
	try {
		const parsed = JSON.parse(
			readFileSync(join(dir, SPOOL_COUNTERS_FILE), "utf8"),
		) as { dropped?: unknown };
		const dropped = parsed.dropped;
		return typeof dropped === "number" && Number.isFinite(dropped) && dropped > 0
			? dropped
			: 0;
	} catch {
		return 0;
	}
}

/**
 * Remember the number of events that the spool dropped.
 *
 * The write is best effort: the counters are a report, and a spool that
 * cannot report is still a spool.
 */
function persistSpoolDropped(dir: string, dropped: number): void {
	try {
		if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(dir, SPOOL_COUNTERS_FILE),
			`${JSON.stringify({ dropped })}\n`,
			"utf8",
		);
	} catch {
		// The counters cannot be written: the drop stays uncounted.
	}
}

/**
 * Append the events to the spool.
 *
 * The write is synchronous and the bound is applied after it, so the
 * events of the chain are never lost by a crash of the process. The
 * events that do not fit are removed from the oldest end.
 */
export function appendToSpool(
	dir: string,
	events: SessionDiagnosticEvent[],
	maxEvents: number,
): { depth: number; dropped: number } {
	if (!dir || events.length === 0) return { depth: 0, dropped: 0 };
	try {
		if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
		const file = join(dir, SPOOL_FILE);
		const payload = events
			.map((event) => JSON.stringify(event))
			.join("\n");
		appendFileSync(file, `${payload}\n`, "utf8");
		const pruned = pruneToBound(dir, maxEvents);
		// The drop of this call belongs to the same count as the drops of
		// the earlier calls, and the count has to survive a restart.
		if (pruned.dropped > 0) {
			persistSpoolDropped(dir, readSpoolDropped(dir) + pruned.dropped);
		}
		return { depth: pruned.depth, dropped: pruned.dropped };
	} catch {
		// A spool that cannot be written is a spool that keeps nothing.
		// The delivery failure itself is reported by the transport.
		return { depth: 0, dropped: events.length };
	}
}

/**
 * The ids of the slice that waits for its acknowledgement.
 *
 * The boundary is the identity of the in-flight slice: the events that
 * arrive while it waits stay BEHIND it, so a new event never changes
 * the identity of the retry.
 */
export function readInflightSlice(dir: string | undefined): string[] {
	if (!dir || !existsSync(dir)) return [];
	try {
		const parsed = JSON.parse(
			readFileSync(join(dir, SPOOL_INFLIGHT_FILE), "utf8"),
		) as { ids?: unknown };
		const ids = parsed.ids;
		if (!Array.isArray(ids)) return [];
		return ids.filter((id): id is string => typeof id === "string");
	} catch {
		return [];
	}
}

/**
 * Remember the slice that waits for its acknowledgement.
 *
 * The write is best effort: a boundary that cannot be written still
 * holds for the process that selected the slice.
 */
export function writeInflightSlice(
	dir: string | undefined,
	ids: string[],
): void {
	if (!dir) return;
	try {
		if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(dir, SPOOL_INFLIGHT_FILE),
			`${JSON.stringify({ ids })}\n`,
			"utf8",
		);
	} catch {
		// The boundary cannot be written: the identity of the retry holds
		// in the memory of this process only.
	}
}

/**
 * Forget the slice that waits for its acknowledgement.
 */
export function clearInflightSlice(dir: string | undefined): void {
	if (!dir || !existsSync(dir)) return;
	try {
		rmSync(join(dir, SPOOL_INFLIGHT_FILE), { force: true });
	} catch {
		// A boundary that cannot be removed is resolved against the queue
		// on the next read: the events that it names are gone by then.
	}
}

/**
 * The events of the spool, oldest first.
 */
export function readSpool(dir: string): SessionDiagnosticEvent[] {
	if (!dir || !existsSync(dir)) return [];
	try {
		const content = readFileSync(join(dir, SPOOL_FILE), "utf8");
		const events: SessionDiagnosticEvent[] = [];
		for (const line of content.split("\n")) {
			const trimmed = line.trim();
			if (!trimmed) continue;
			try {
				events.push(JSON.parse(trimmed) as SessionDiagnosticEvent);
			} catch {
				// A truncated last line is expected after a crash.
			}
		}
		return events;
	} catch {
		return [];
	}
}

/**
 * Remove the events that the server acknowledged.
 *
 * The removal is by identity: the event id. An event that was never
 * spooled is not removed, and an event that was spooled twice is
 * removed once.
 */
export function acknowledgeSpool(
	dir: string,
	acknowledged: SessionDiagnosticEvent[],
): number {
	if (!dir || !existsSync(dir)) return 0;
	const ids = new Set(acknowledged.map((event) => event.eventId));
	if (ids.size === 0) return 0;
	try {
		const remaining = readSpool(dir).filter((event) => !ids.has(event.eventId));
		const file = join(dir, SPOOL_FILE);
		if (remaining.length === 0) {
			rmSync(file, { force: true });
			return ids.size;
		}
		writeFileSync(
			file,
			`${remaining.map((event) => JSON.stringify(event)).join("\n")}\n`,
			"utf8",
		);
		return ids.size;
	} catch {
		return 0;
	}
}

/**
 * The counters of the spool.
 */
export function spoolCounters(
	dir: string | undefined,
	_maxEvents: number,
): SessionSpoolCounters {
	if (!dir || !existsSync(dir)) {
		return { depth: 0, dropped: 0, oldestAgeMs: 0 };
	}
	const events = readSpool(dir);
	let oldestAgeMs = 0;
	if (events.length > 0) {
		const first = events[0];
		if (first) {
			const age = Date.now() - Date.parse(first.ts);
			oldestAgeMs = Number.isFinite(age) && age > 0 ? age : 0;
		}
	}
	return {
		depth: events.length,
		// The dropped events are the ones the bound removed since the
		// spool was created. Deriving the number from the current depth
		// would always report zero, because the bound keeps the depth at
		// or below the limit.
		dropped: readSpoolDropped(dir),
		oldestAgeMs,
	};
}

/**
 * Remove the events of the spool that do not fit into the bound.
 *
 * The helper does not count the drops: the caller decides how the count
 * is kept, so a drop is never counted twice.
 */
function pruneToBound(
	dir: string,
	maxEvents: number,
): { depth: number; dropped: number } {
	try {
		if (!existsSync(dir)) return { depth: 0, dropped: 0 };
		const events = readSpool(dir);
		if (events.length <= maxEvents) {
			return { depth: events.length, dropped: 0 };
		}
		const keep = events.slice(events.length - maxEvents);
		const dropped = events.length - keep.length;
		writeFileSync(
			join(dir, SPOOL_FILE),
			`${keep.map((event) => JSON.stringify(event)).join("\n")}\n`,
			"utf8",
		);
		return { depth: keep.length, dropped };
	} catch {
		return { depth: 0, dropped: 0 };
	}
}

/**
 * Remove the events of the spool that are too many.
 *
 * The spool is temporary storage: an event that has waited longer than
 * the retention of the archive has no value anymore.
 */
export function pruneSpool(
	dir: string,
	maxEvents: number,
): { depth: number; dropped: number } {
	const result = pruneToBound(dir, maxEvents);
	if (result.dropped > 0) {
		persistSpoolDropped(dir, readSpoolDropped(dir) + result.dropped);
	}
	return result;
}

/**
 * The files of the spool directory.
 *
 * Exposed for the status: the spool must be visible, not a hidden
 * directory that nobody knows about.
 */
export function spoolFiles(dir: string | undefined): string[] {
	if (!dir || !existsSync(dir)) return [];
	try {
		return readdirSync(dir)
			.map((name) => join(dir, name))
			.sort((a, b) => a.localeCompare(b));
	} catch {
		return [];
	}
}

/**
 * The size of the spool directory in bytes.
 */
export function spoolSizeBytes(dir: string | undefined): number {
	const files = spoolFiles(dir);
	let total = 0;
	for (const file of files) {
		try {
			total += statSync(file).size;
		} catch {
			// A file that vanished while it was measured does not count.
		}
	}
	return total;
}
