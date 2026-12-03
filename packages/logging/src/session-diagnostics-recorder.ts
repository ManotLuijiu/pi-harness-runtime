/**
 * The recorder of the session diagnostics.
 *
 * The recorder is the only writer of the trace. It has two destinations and
 * one rule about the order of the work:
 *
 *   producer -> redact -> local archive -> ship
 *
 * The redaction happens BEFORE the local write and before the
 * transmission, because a credential that reaches the disk is a
 * credential that has to be deleted from the disk.
 *
 * The local archive is written first, and it is written synchronously. A
 * critical event is durable before the recorder returns, so a crash of the
 * process cannot lose the link of the chain. The remote delivery is
 * asynchronous: the work of the agent never waits for the network.
 *
 * Two failure rules:
 *
 *   1. A failure of the archive is counted, never logged through the
 *      pipeline that failed. A logging failure that logs itself is an
 *      infinite loop.
 *   2. A drop is visible. When a limit of the archive is reached, the
 *      number of dropped events is counted and exposed, so nobody has to
 *      guess whether a chain is complete.
 */

import {
	appendFileSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
} from "node:fs";
import { join } from "node:path";

import { redactValue, type RedactionOptions } from "./redact.js";
import {
	isCriticalSessionDiagnostic,
	SESSION_DIAGNOSTICS_SCHEMA_VERSION,
	type SessionDiagnosticEvent,
	type SessionDiagnosticInput,
} from "./session-diagnostics.js";
import type { SessionDiagnosticsConfig } from "./session-diagnostics-config.js";

/** The prefix of the files of the local archive. */
const FILE_PREFIX = "session-";
/** The suffix of the files of the local archive. */
const FILE_SUFFIX = ".ndjson";

/**
 * The redaction limits of the trace.
 *
 * The limits are tighter than the limits of the log pipeline: a trace is
 * read by a human and by a review agent, and a fact that is long enough
 * to be a sentence is a fact that carries content.
 */
export const SESSION_REDACTION_OPTIONS: RedactionOptions = {
	maxStringLength: 500,
	maxDepth: 4,
	maxKeys: 40,
	maxArrayItems: 20,
};

export interface SessionDiagnosticsRecorderOptions {
	/** The resolved policy. */
	config: SessionDiagnosticsConfig;
	/** The clock. The tests drive it. */
	now?: () => number;
	/** The id factory of the events. The tests drive it. */
	createEventId?: () => string;
	/** The id factory of the installation. */
	installationId?: string;
	/** The version of the application. */
	appVersion?: string;
	/** The version of the host. */
	hostVersion?: string;
	/** The remote delivery. The recorder does not know how it works. */
	ship?: (event: SessionDiagnosticEvent) => void;
}

/** The counters of the recorder. */
export interface SessionDiagnosticsCounters {
	/** The events that were recorded. */
	recorded: number;
	/** The events that were written to the local archive. */
	archived: number;
	/** The events that were handed to the remote delivery. */
	shipped: number;
	/** The events that were dropped because a limit was reached. */
	dropped: number;
	/** The events whose write failed. */
	failed: number;
}

function defaultEventId(): string {
	const stamp = Date.now().toString(36);
	const noise = Math.random().toString(36).slice(2, 10);
	return `evt-${stamp}-${noise}`;
}

/**
 * The recorder of the trace.
 */
export class SessionDiagnosticsRecorder {
	private readonly config: SessionDiagnosticsConfig;
	private readonly now: () => number;
	private readonly createEventId: () => string;
	private readonly installationId: string | undefined;
	private readonly appVersion: string | undefined;
	private readonly hostVersion: string | undefined;
	private readonly ship: ((event: SessionDiagnosticEvent) => void) | undefined;
	private readonly counters: SessionDiagnosticsCounters = {
		recorded: 0,
		archived: 0,
		shipped: 0,
		dropped: 0,
		failed: 0,
	};
	/** The position of the last event of a session. */
	private readonly sequence = new Map<string, number>();

	constructor(options: SessionDiagnosticsRecorderOptions) {
		this.config = options.config;
		this.now = options.now ?? (() => Date.now());
		this.createEventId = options.createEventId ?? defaultEventId;
		this.installationId = options.installationId;
		this.appVersion = options.appVersion;
		this.hostVersion = options.hostVersion;
		this.ship = options.ship;
	}

	/** The counters of the recorder. */
	getCounters(): SessionDiagnosticsCounters {
		return { ...this.counters };
	}

	/** The resolved policy. */
	getConfig(): SessionDiagnosticsConfig {
		return { ...this.config };
	}

	/**
	 * Record one event of the trace.
	 *
	 * Never throws: a failure of the diagnostics must never break the
	 * work of the agent.
	 */
	record(input: SessionDiagnosticInput): SessionDiagnosticEvent | undefined {
		try {
			if (this.config.storage === "off") return undefined;
			const event = this.buildEvent(input);
			this.counters.recorded++;

			// The archive is written first and synchronously: the link of
			// the chain is durable before the recorder returns.
			if (this.config.archiveDir) {
				if (this.appendToArchive(event)) {
					this.counters.archived++;
				} else {
					this.counters.failed++;
				}
			}

			// The remote delivery is asynchronous and never blocks the
			// work of the agent.
			if (this.config.remoteEnabled && this.ship) {
				try {
					this.ship(event);
					this.counters.shipped++;
				} catch {
					// A failure of the delivery is not a failure of the
					// trace: the archive holds the event.
					this.counters.failed++;
				}
			}
			return event;
		} catch {
			this.counters.failed++;
			return undefined;
		}
	}

	/**
	 * Build the event of an input.
	 *
	 * Exposed for the tests: the shape of an event is a fact of the
	 * contract, not a side effect of the write.
	 */
	buildEvent(input: SessionDiagnosticInput): SessionDiagnosticEvent {
		const ts = new Date(this.now()).toISOString();
		const seq = (this.sequence.get(input.sessionId) ?? 0) + 1;
		this.sequence.set(input.sessionId, seq);

		const critical = isCriticalSessionDiagnostic(input.event);
		const event: SessionDiagnosticEvent = {
			schemaVersion: SESSION_DIAGNOSTICS_SCHEMA_VERSION,
			eventId: this.createEventId(),
			seq,
			ts,
			event: input.event,
			producer: input.producer,
			sessionId: input.sessionId,
			critical,
			fields: {},
		};
		if (input.requestId) event.requestId = input.requestId;
		if (input.questionId) event.questionId = input.questionId;
		if (input.actionId) event.actionId = input.actionId;
		if (this.installationId) event.installationId = this.installationId;
		if (this.appVersion) event.appVersion = this.appVersion;
		if (this.hostVersion) event.hostVersion = this.hostVersion;

		// The redaction happens before the write and before the
		// transmission: a credential must not reach the disk.
		const fields = redactValue(
			input.fields ?? {},
			SESSION_REDACTION_OPTIONS,
		) as SessionDiagnosticEvent["fields"];
		event.fields = fields;
		return event;
	}

	/** Write the event to the local archive. */
	private appendToArchive(event: SessionDiagnosticEvent): boolean {
		const dir = this.config.archiveDir;
		if (!dir) return false;
		try {
			if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
			const file = this.archiveFile(dir, event.ts);
			const payload = `${JSON.stringify(event)}\n`;
			this.rotateIfNeeded(file, payload.length);
			appendFileSync(file, payload, "utf8");
			this.enforceRetention(dir);
			return true;
		} catch {
			// The failure is counted by the caller. It is NOT logged
			// through the pipeline that just failed.
			return false;
		}
	}

	/** The file of the day of the event. */
	private archiveFile(dir: string, ts: string): string {
		const day = ts.slice(0, 10);
		return join(dir, `${FILE_PREFIX}${day}${FILE_SUFFIX}`);
	}

	/**
	 * Rotate the file when the write would exceed the limit.
	 *
	 * When every rotation slot is taken, the oldest file is removed and
	 * its events are counted as dropped: a chain that lost a link must
	 * never look complete.
	 */
	private rotateIfNeeded(file: string, incomingBytes: number): void {
		if (!existsSync(file)) return;
		try {
			if (statSync(file).size + incomingBytes <= this.config.maxFileBytes) return;
		} catch {
			return;
		}
		for (let index = 1; index <= this.config.maxFiles; index++) {
			const candidate = `${file}.${index}`;
			if (!existsSync(candidate)) {
				try {
					renameSync(file, candidate);
				} catch {
					// The rotation is a nicety: the write continues.
				}
				return;
			}
		}
		// Every slot is taken: the oldest file goes, and the events it
		// held are counted as dropped.
		this.dropFile(`${file}.${this.config.maxFiles}`);
	}

	/** Delete the archive files that are too old or too many. */
	private enforceRetention(dir: string): void {
		let files: string[];
		try {
			files = readdirSync(dir)
				.filter(
					(name) =>
						name.startsWith(FILE_PREFIX) &&
						(name.endsWith(FILE_SUFFIX) ||
							new RegExp(`\\${FILE_SUFFIX}\\.\\d+$`).test(name)),
				)
				.map((name) => join(dir, name))
				.sort((a, b) => a.localeCompare(b));
		} catch {
			return;
		}

		const cutoff = this.now() - this.config.retentionDays * 24 * 60 * 60 * 1000;
		for (const file of files) {
			try {
				if (statSync(file).mtimeMs < cutoff) this.dropFile(file);
			} catch {
				// A file that cannot be measured stays.
			}
		}

		const extra = files.length - this.config.maxFiles;
		for (let index = 0; index < extra; index++) {
			this.dropFile(files[index] as string);
		}
	}

	/**
	 * Remove a file of the archive and count the events it held.
	 *
	 * The count is what makes the drop visible: a reader of the status
	 * has to know that the archive does not hold the whole chain.
	 */
	private dropFile(file: string): void {
		try {
			const content = readFileSync(file, "utf8");
			const events = content.split("\n").filter((line) => line.trim()).length;
			this.counters.dropped += events;
		} catch {
			// A file that cannot be read may still be removed, but its
			// events cannot be counted.
		}
		try {
			rmSync(file, { force: true });
		} catch {
			// A file that cannot be removed stays.
		}
	}
}

/**
 * Read the events of the local archive.
 *
 * The reader is the query path of the trace: a review agent and the owner
 * read the archive the same way, so the same filters apply to both.
 */
export function readSessionArchive(
	dir: string,
	filters: {
		sessionId?: string;
		requestId?: string;
		questionId?: string;
		eventId?: string;
		since?: string;
		until?: string;
		limit?: number;
	} = {},
): SessionDiagnosticEvent[] {
	if (!dir || !existsSync(dir)) return [];
	let names: string[];
	try {
		names = readdirSync(dir)
			.filter(
				(name) =>
					name.startsWith(FILE_PREFIX) &&
					(name.endsWith(FILE_SUFFIX) ||
						new RegExp(`\\${FILE_SUFFIX}\\.\\d+$`).test(name)),
			)
			.sort((a, b) => a.localeCompare(b));
	} catch {
		return [];
	}

	const events: SessionDiagnosticEvent[] = [];
	for (const name of names) {
		const file = join(dir, name);
		let content: string;
		try {
			content = readFileSync(file, "utf8");
		} catch {
			continue;
		}
		for (const line of content.split("\n")) {
			const trimmed = line.trim();
			if (!trimmed) continue;
			try {
				const event = JSON.parse(trimmed) as SessionDiagnosticEvent;
				if (matchesFilters(event, filters)) events.push(event);
			} catch {
				// A truncated last line is expected after a crash.
			}
		}
	}
	events.sort((a, b) => a.ts.localeCompare(b.ts) || a.seq - b.seq);
	return filters.limit ? events.slice(0, filters.limit) : events;
}

function matchesFilters(
	event: SessionDiagnosticEvent,
	filters: {
		sessionId?: string;
		requestId?: string;
		questionId?: string;
		eventId?: string;
		since?: string;
		until?: string;
	},
): boolean {
	if (filters.sessionId && event.sessionId !== filters.sessionId) return false;
	if (filters.requestId && event.requestId !== filters.requestId) return false;
	if (filters.questionId && event.questionId !== filters.questionId) return false;
	if (filters.eventId && event.eventId !== filters.eventId) return false;
	if (filters.since && event.ts < filters.since) return false;
	if (filters.until && event.ts > filters.until) return false;
	return true;
}

/**
 * The gaps of a chain.
 *
 * A chain is a sequence: the events of a session carry their position. A
 * gap means that an event is missing, so a reader never has to assume
 * that a chain is complete because it looks complete.
 */
export function archiveGaps(
	events: SessionDiagnosticEvent[],
): { sessionId: string; from: number; to: number }[] {
	const bySession = new Map<string, number[]>();
	for (const event of events) {
		const list = bySession.get(event.sessionId) ?? [];
		list.push(event.seq);
		bySession.set(event.sessionId, list);
	}
	const gaps: { sessionId: string; from: number; to: number }[] = [];
	for (const [sessionId, positions] of bySession) {
		const sorted = [...positions].sort((a, b) => a - b);
		for (let index = 1; index < sorted.length; index++) {
			const previous = sorted[index - 1] as number;
			const current = sorted[index] as number;
			if (current > previous + 1) {
				gaps.push({ sessionId, from: previous + 1, to: current - 1 });
			}
		}
	}
	return gaps;
}
