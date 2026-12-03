/**
 * The report of the trace of the session.
 *
 * The owner and the diagnostic review agents need to read the chain of a
 * session without reading the raw archive. The report is a sanitized
 * view of the chain: the facts of the events, the intervals that are
 * missing, and the limits that shaped the archive.
 *
 * The module is a set of pure functions, so the report can be checked
 * without a running harness and without an archive on the disk.
 *
 * Three rules keep the report honest:
 *
 *   1. The order and the timestamp of the events are preserved. A chain
 *      that is read out of order is not a chain.
 *   2. The missing intervals are named. A report that hides a gap makes a
 *      broken chain look complete.
 *   3. The limits are named. A reader has to know that the archive was
 *      bounded, that the redaction removed something, and that the
 *      delivery to a server is not proven by its configuration.
 */

import type { SessionDiagnosticEvent } from "../packages/logging/dist/index.js";

/** The filters of a read of the chain. */
export interface SessionDiagnosticsFilters {
	/** The session of the chain. */
	sessionId?: string;
	/** The request of the chain. */
	requestId?: string;
	/** The question of the chain. */
	questionId?: string;
	/** The event of the chain. */
	eventId?: string;
	/** The start of the time range. */
	since?: string;
	/** The end of the time range. */
	until?: string;
	/** The number of events. */
	limit?: number;
}

/** A missing interval of the chain. */
export interface SessionDiagnosticsGap {
	/** The session of the gap. */
	sessionId: string;
	/** The first missing sequence number. */
	from: number;
	/** The last missing sequence number. */
	to: number;
}

/** The limits that shaped the archive. */
export interface SessionDiagnosticsLimits {
	/** What the redaction removed. */
	redaction: string;
	/** What the sampling may leave out. */
	sampling: string;
	/** What the delivery to a server proves. */
	delivery: string;
}

/** The sanitized export of a chain. */
export interface SessionDiagnosticsExport {
	/** The version of the shape of the export. */
	schemaVersion: number;
	/** The moment of the export. */
	generatedAt: string;
	/** The filters of the read. */
	scope: SessionDiagnosticsFilters;
	/** The limits that shaped the archive. */
	limits: SessionDiagnosticsLimits;
	/** The intervals that are missing. */
	gaps: SessionDiagnosticsGap[];
	/** The number of the events of the export. */
	eventCount: number;
	/** The events of the chain, in the order of the chain. */
	events: SessionDiagnosticEvent[];
}

/** The limits that shaped the archive, in the words of the report. */
export const SESSION_DIAGNOSTICS_LIMITS: SessionDiagnosticsLimits = {
	redaction:
		"The fields of the events are redacted before they are written: a credential, a long text and a private value never reach the archive.",
	sampling:
		"The links of the chain are never sampled. Only the high-volume work transitions may be left out, and their count is reported.",
	delivery:
		"A configured endpoint is not a delivery: the server acknowledges a batch, and only that acknowledgement proves the delivery.",
};

/**
 * The events of a chain, in the order of the chain.
 *
 * The sort is stable on the sequence number and on the timestamp, so the
 * order of the archive is the order of the report.
 */
export function orderedChainEvents(
	events: SessionDiagnosticEvent[],
): SessionDiagnosticEvent[] {
	return [...events].sort((left, right) => {
		if (left.seq !== right.seq) return left.seq - right.seq;
		const leftTime = Date.parse(left.ts);
		const rightTime = Date.parse(right.ts);
		if (leftTime !== rightTime) {
			if (Number.isNaN(leftTime)) return 1;
			if (Number.isNaN(rightTime)) return -1;
			return leftTime - rightTime;
		}
		return left.eventId.localeCompare(right.eventId);
	});
}

/**
 * One line per event of the chain.
 *
 * The line names the moment, the link and the identifier, and nothing
 * else: the facts of an event stay structured and travel with the
 * export.
 */
export function sessionDiagnosticsChainLines(
	events: SessionDiagnosticEvent[],
	gaps: SessionDiagnosticsGap[] = [],
): string[] {
	const ordered = orderedChainEvents(events);
	const lines: string[] = [];
	for (const event of ordered) {
		const time = Date.parse(event.ts);
		const stamp = Number.isNaN(time) ? event.ts : new Date(time).toISOString();
		const request = event.requestId ? ` req=${event.requestId}` : "";
		lines.push(`${stamp} ${event.event}${request}`);
	}
	for (const gap of gaps) {
		lines.push(
			`--- missing: ${gap.sessionId} seq ${gap.from}..${gap.to} (the archive was bounded or the file was lost)`,
		);
	}
	return lines;
}

/**
 * The lines of the status of the trace.
 *
 * The status names the facts apart: the mode, the writability of the
 * archive, the delivery and the limits. It never names a credential, an
 * endpoint address or a private path.
 */
export function sessionDiagnosticsStatusLines(
	status: {
		storage: string;
		archiveWritable: boolean;
		recorded: number;
		archived: number;
		shipped: number;
		failed: number;
		dropped: number;
		deliveryVerified: boolean;
		spoolDepth?: number;
		spoolDropped?: number;
		notes?: string[];
	},
): string[] {
	const lines: string[] = [];
	lines.push(`Diagnostics: ${status.storage}`);
	lines.push(
		status.archiveWritable
			? `  archive: writable (${status.archived} event(s) kept of ${status.recorded} recorded)`
			: "  archive: not writable",
	);
	if (status.dropped > 0) {
		lines.push(`  dropped: ${status.dropped} event(s) were dropped by the retention`);
	}
	if (status.shipped > 0 || status.failed > 0) {
		lines.push(
			`  delivery: ${status.shipped} event(s) handed to the server, ${status.failed} failed`,
		);
	}
	lines.push(
		status.deliveryVerified
			? "  delivery: the server acknowledged a batch"
			: "  delivery: not verified (a configured endpoint is not a delivery)",
	);
	if (status.spoolDepth !== undefined && status.spoolDepth > 0) {
		lines.push(
			`  spool: ${status.spoolDepth} event(s) wait for the server${
				status.spoolDropped ? `, ${status.spoolDropped} dropped` : ""
			}`,
		);
	}
	for (const note of status.notes ?? []) {
		lines.push(`  note: ${note}`);
	}
	return lines;
}

/**
 * Build the sanitized export of a chain.
 *
 * The export is structured: the events keep their fields, the gaps are
 * named, and the limits are part of the document. A reader of the export
 * knows what it does not hold.
 */
export function sessionDiagnosticsExportDocument(
	events: SessionDiagnosticEvent[],
	gaps: SessionDiagnosticsGap[] = [],
	scope: SessionDiagnosticsFilters = {},
	limits: SessionDiagnosticsLimits = SESSION_DIAGNOSTICS_LIMITS,
): SessionDiagnosticsExport {
	const ordered = orderedChainEvents(events);
	return {
		schemaVersion: 1,
		generatedAt: new Date().toISOString(),
		scope,
		limits,
		gaps,
		eventCount: ordered.length,
		events: ordered,
	};
}
