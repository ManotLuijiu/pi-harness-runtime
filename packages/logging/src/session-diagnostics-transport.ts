/**
 * The transport of the session diagnostics.
 *
 * The trace leaves the machine over the same authenticated endpoint the
 * log pipeline uses, but on its own path:
 *
 *   recorder -> projection -> batch -> authenticated POST -> acknowledgement
 *
 * Why a path of its own and not the shared shipper:
 *
 *   1. The shared shipper samples BEFORE it buffers. A trace is a chain,
 *      and a missing link breaks the reconstruction, so the links of the
 *      chain must never be sampled.
 *   2. The shared classifier decides by an event allowlist that knows
 *      nothing about the trace. The trace has its own explicit opt-in
 *      (`PI_SESSION_DIAGNOSTICS=server|both`), so it must not inherit a
 *      decision from a different configuration.
 *
 * The delivery proof is the acknowledgement of the server. A configured
 * URL is not a delivery: the server answers 202 only after the durable
 * write, and a 401 or a 503 is a failed delivery that the status reports
 * as such.
 */

import {
	readFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { isLocalOnlyFieldKey } from "./sensitive-keys.js";
import {
	acknowledgeSpool,
	appendToSpool,
	readSpool,
	spoolCounters,
	type SessionSpoolCounters,
} from "./session-diagnostics-spool.js";
import type { LogBatch, LogRecord } from "./types.js";
import type { SessionDiagnosticEvent } from "./session-diagnostics.js";

/** The source of the trace records. */
export const SESSION_DIAGNOSTICS_SOURCE = "harness.session-diagnostics";

/**
 * The field names of the wire projection.
 *
 * The server drops a field whose name carries private content, and the
 * check is a substring match. The identifiers of the trace therefore
 * travel under names that say what they are without naming the private
 * thing they point at: the pending question is `askRef`, not `questionId`.
 */
export interface SessionDiagnosticWireFields {
	eventId: string;
	seq: number;
	critical: boolean;
	requestRef?: string;
	askRef?: string;
	actionRef?: string;
	[key: string]: unknown;
}

/**
 * Project a diagnostic event onto the fields of a log record.
 *
 * The projection is the last chance to drop a field that may not leave
 * the machine, so it applies the same rule the server applies. A fact
 * whose name carries private content is dropped here rather than there.
 */
export function projectDiagnosticFields(
	event: SessionDiagnosticEvent,
): SessionDiagnosticWireFields {
	const fields: SessionDiagnosticWireFields = {
		eventId: event.eventId,
		seq: event.seq,
		critical: event.critical,
	};
	if (event.requestId) fields.requestRef = event.requestId;
	if (event.questionId) fields.askRef = event.questionId;
	if (event.actionId) fields.actionRef = event.actionId;

	for (const [key, value] of Object.entries(event.fields ?? {})) {
		if (isLocalOnlyFieldKey(key)) continue;
		fields[key] = value;
	}
	return fields;
}

/**
 * Build the log record of a diagnostic event.
 *
 * The record carries no message: the facts travel in the fields, and a
 * message is a sentence that could carry content.
 */
export function diagnosticRecord(event: SessionDiagnosticEvent): LogRecord {
	return {
		ts: event.ts,
		level: event.critical ? "info" : "debug",
		source: SESSION_DIAGNOSTICS_SOURCE,
		event: event.event,
		sessionId: event.sessionId,
		fields: projectDiagnosticFields(event),
	};
}

export interface SessionDiagnosticsTransportOptions {
	/** The full URL of the ingest endpoint. */
	url: string;
	/** The bearer token of the ingest endpoint. */
	token?: string;
	/** The stable id of the installation. */
	installationId: string;
	/** The version of the application. */
	appVersion?: string;
	/** The timeout of the request in milliseconds. Default 10000. */
	timeoutMs?: number;
	/** The fetch implementation (tests). */
	fetchImpl?: typeof fetch;
	/**
	 * The directory of the bounded retry spool.
	 *
	 * The spool is the temporary home of the events that the server has
	 * not acknowledged yet. It is not an archive.
	 */
	spoolDir?: string;
	/** The maximum number of events in the spool. */
	maxSpoolEvents?: number;
}

/** The state of the delivery. */
export interface SessionDiagnosticsDeliveryState {
	/** The number of batches that were acknowledged. */
	acknowledged: number;
	/** The number of batches that were refused or that failed. */
	failed: number;
	/** The time of the last acknowledgement. */
	lastAcknowledgedAt?: string;
	/** The reason of the last failure. */
	lastError?: string | undefined;
	/**
	 * True when the server confirmed a delivery.
	 *
	 * A configured endpoint is not a delivery, so this stays false until
	 * the server has answered with its acknowledgement.
	 */
	verified: boolean;
	/**
	 * The number of events that are waiting in the retry spool.
	 */
	spoolDepth: number;
	/**
	 * The number of events that the spool had to drop.
	 */
	spoolDropped: number;
	/**
	 * The age of the oldest event in the spool.
	 */
	spoolOldestAgeMs: number;
}

/**
 * The transport of the trace.
 */
export class SessionDiagnosticsTransport {
	private readonly options: SessionDiagnosticsTransportOptions;
	/** The directory of the bounded retry spool, when there is one. */
	private readonly spoolDir: string | undefined;
	private readonly state: SessionDiagnosticsDeliveryState = {
		acknowledged: 0,
		failed: 0,
		verified: false,
		spoolDepth: 0,
		spoolDropped: 0,
		spoolOldestAgeMs: 0,
	};
	private batchCounter = 0;
	/**
	 * The chain of the deliveries.
	 *
	 * The events of a chain must arrive in the order of the chain. One
	 * unawaited request per event can reorder them, so the requests are
	 * serialized: the next request waits for the previous one.
	 */
	private deliveryChain: Promise<boolean> = Promise.resolve(true);

	constructor(options: SessionDiagnosticsTransportOptions) {
		this.options = options;
		this.spoolDir = options.spoolDir;
	}

	/** The state of the delivery. */
	getState(): SessionDiagnosticsDeliveryState {
		return { ...this.state };
	}

	/**
	 * Send the events to the server.
	 *
	 * The events travel as one batch, so a chain keeps its order. The
	 * server acknowledges only after the durable write, so a successful
	 * answer is the delivery proof.
	 *
	 * The requests are serialized: the next batch waits for the previous
	 * one, so the sequence numbers of a chain arrive in the order of the
	 * chain.
	 */
	async send(events: SessionDiagnosticEvent[]): Promise<boolean> {
		const previous = this.deliveryChain;
		let release: (ok: boolean) => void = () => undefined;
		this.deliveryChain = new Promise<boolean>((resolve) => {
			release = resolve;
		});
		await previous.catch(() => false);
		try {
			return await this.deliver(events);
		} finally {
			release(true);
		}
	}

	/**
	 * Deliver the events and keep the spool in step.
	 *
	 * The events of the spool go first: they are the oldest, and a chain
	 * is read in order. When the delivery fails, the events are written
	 * to the spool, so a server that is unreachable for a while does not
	 * lose the links of the chain.
	 */
	private async deliver(events: SessionDiagnosticEvent[]): Promise<boolean> {
		const spooled = this.spoolDir ? readSpool(this.spoolDir) : [];
		// A send without a new event still drains the spool: the events
		// that wait for a receiver that was down have to go out as soon
		// as the receiver is back, even when the session is quiet.
		if (spooled.length === 0 && events.length === 0) return true;
		const batch = [...spooled, ...events];
		const ok = await this.post(batch);
		if (!ok) {
			// Only the NEW events go to the spool: the events that were
			// already waiting are still there, and appending them again
			// would duplicate every one of them.
			this.spoolFailed(events);
			return false;
		}
		// The server accepted the batch: the spooled events are delivered.
		if (this.spoolDir && spooled.length > 0) {
			acknowledgeSpool(this.spoolDir, spooled);
		}
		this.refreshSpoolCounters();
		return true;
	}

	/**
	 * Write the events to the spool after a failed delivery.
	 *
	 * The events are the redacted ones, and the spool is bounded: the
	 * events that do not fit are dropped from the oldest end and counted.
	 */
	private spoolFailed(events: SessionDiagnosticEvent[]): void {
		if (!this.spoolDir || events.length === 0) return;
		appendToSpool(
			this.spoolDir,
			events,
			this.options.maxSpoolEvents ?? 2000,
		);
		// The count of the dropped events is kept by the spool itself,
		// so it survives a restart of the process.
		this.refreshSpoolCounters();
	}

	/** Read the counters of the spool. */
	private refreshSpoolCounters(): void {
		if (!this.spoolDir) return;
		const counters: SessionSpoolCounters = spoolCounters(
			this.spoolDir,
			this.options.maxSpoolEvents ?? 2000,
		);
		this.state.spoolDepth = counters.depth;
		this.state.spoolDropped = counters.dropped;
		this.state.spoolOldestAgeMs = counters.oldestAgeMs;
	}

	/**
	 * The counters of the spool, for the status.
	 */
	getSpoolCounters(): SessionSpoolCounters {
		return spoolCounters(
			this.spoolDir,
			this.options.maxSpoolEvents ?? 2000,
		);
	}

	/** The POST of one batch. */
	private async post(events: SessionDiagnosticEvent[]): Promise<boolean> {
		const fetchImpl = this.options.fetchImpl ?? globalThis.fetch;
		if (typeof fetchImpl !== "function") {
			this.noteFailure("no fetch implementation");
			return false;
		}

		const batch = this.buildBatch(events);
		try {
			const headers: Record<string, string> = { "Content-Type": "application/json" };
			if (this.options.token) headers.Authorization = `Bearer ${this.options.token}`;

			const response = await fetchImpl(this.options.url, {
				method: "POST",
				headers,
				body: JSON.stringify(batch),
				signal: AbortSignal.timeout(this.options.timeoutMs ?? 10_000),
			});

			if (!response.ok) {
				this.noteFailure(`HTTP ${response.status}`);
				return false;
			}

			this.state.acknowledged++;
			this.state.lastAcknowledgedAt = new Date().toISOString();
			this.state.verified = true;
			this.state.lastError = undefined;
			return true;
		} catch (error) {
			this.noteFailure(error instanceof Error ? error.message : String(error));
			return false;
		}
	}

	/** Build the batch of the events. */
	private buildBatch(events: SessionDiagnosticEvent[]): LogBatch {
		this.batchCounter++;
		const batch: LogBatch = {
			schemaVersion: 2,
			batchId: `sd-${Date.now().toString(36)}-${this.batchCounter}`,
			app: "pi-harness",
			installationId: this.options.installationId,
			sentAt: new Date().toISOString(),
			records: events.map(diagnosticRecord),
		};
		if (this.options.appVersion) batch.appVersion = this.options.appVersion;
		const sessionId = events[0]?.sessionId;
		if (sessionId) batch.sessionId = sessionId;
		return batch;
	}

	/** Record a failed delivery. */
	private noteFailure(reason: string): void {
		this.state.failed++;
		this.state.lastError = reason;
	}
}

/**
 * Resolve the endpoint and the credential of the trace.
 *
 * The endpoint is explicit: `PI_SESSION_DIAGNOSTICS_URL`, or the webhook
 * of the log pipeline when it is configured. The credential is the token
 * of the ingest endpoint, from the environment or from the key file. A
 * trace without a credential is not sent: the server refuses it anyway,
 * and a silent failure would hide the refusal.
 */
export function resolveSessionDiagnosticsEndpoint(options: {
	env?: Record<string, string | undefined>;
	keysDir?: string;
}): { url?: string; token?: string; reason?: string } {
	const env = options.env ?? process.env;
	const keysDir = options.keysDir ?? join(homedir(), ".pi-harness-runtime", "keys");

	const url = env.PI_SESSION_DIAGNOSTICS_URL ?? env.PI_LOG_WEBHOOK_URL;
	if (!url) {
		return { reason: "no ingest endpoint is configured" };
	}

	let token = env.PI_LOG_WEBHOOK_TOKEN;
	if (!token) {
		try {
			token = readFileSync(join(keysDir, "log-ingest-token.txt"), "utf8").trim();
		} catch {
			token = undefined;
		}
	}
	if (!token) {
		return { url, reason: "no ingest credential is configured" };
	}
	return { url, token };
}
