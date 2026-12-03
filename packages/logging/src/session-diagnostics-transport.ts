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

import { createHash } from "node:crypto";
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
 * The maximum number of records in one request.
 *
 * The number is the limit of the receiver: the ingest contract refuses
 * a batch with more records, so a request that exceeds it is refused and
 * the queue would never drain.
 */
export const SESSION_DIAGNOSTICS_MAX_RECORDS = 1000;

/**
 * The maximum size of the body of one request in bytes.
 *
 * The budget stays well below the size of the body that the receiver
 * reads, so a batch of the record limit still fits.
 */
export const SESSION_DIAGNOSTICS_MAX_BATCH_BYTES = 512 * 1024;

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
	/**
	 * The maximum number of records in one request.
	 *
	 * The number is the limit of the receiver, so a request that exceeds
	 * it is refused and the queue would never drain.
	 */
	maxRecordsPerBatch?: number;
	/**
	 * The maximum size of the body of one request in bytes.
	 *
	 * The budget stays well below the size of the body that the receiver
	 * reads, so a batch of the record limit still fits.
	 */
	maxBatchBytes?: number;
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
	 * the server has answered with its acknowledgement. This is the
	 * HISTORICAL fact: it stays true after a later failure.
	 */
	verified: boolean;
	/**
	 * True when the last delivery attempt succeeded.
	 *
	 * The historical fact (`verified`) and the current health are two
	 * facts: a leg that was delivered once and that fails now has to
	 * report the failure and not the old success.
	 */
	healthy: boolean;
	/** The time of the last delivery attempt. */
	lastAttemptAt?: string;
	/** The number of the attempts that failed in a row. */
	consecutiveFailures: number;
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
	/** The bound of the durable queue. */
	private readonly maxSpoolEvents: number;
	private readonly state: SessionDiagnosticsDeliveryState = {
		acknowledged: 0,
		failed: 0,
		verified: false,
		healthy: false,
		consecutiveFailures: 0,
		spoolDepth: 0,
		spoolDropped: 0,
		spoolOldestAgeMs: 0,
	};
	/**
	 * The events that wait for the delivery when there is no durable
	 * queue.
	 *
	 * A transport without a spool has no durable queue, so the events
	 * wait in the memory. The queue of a transport WITH a spool is the
	 * spool itself.
	 */
	private readonly memoryQueue: SessionDiagnosticEvent[] = [];
	/** True while a delivery is running. */
	private draining = false;
	/** The promise of the running delivery. */
	private drainPromise: Promise<boolean> | undefined;

	constructor(options: SessionDiagnosticsTransportOptions) {
		this.options = options;
		this.spoolDir = options.spoolDir;
		this.maxSpoolEvents = options.maxSpoolEvents ?? 2000;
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
		this.queue(events);
		if (this.draining) {
			// A delivery is running: it reads the queue again, so it picks
			// the events up. A second delivery would only add a promise
			// that nobody waits for.
			return this.drainPromise ?? true;
		}
		return this.startDrain();
	}

	/**
	 * Put the events into the durable queue.
	 *
	 * The queue is written BEFORE the delivery, so an event that was in
	 * flight when the process exited survives the exit. The queue is the
	 * source of truth of an unacknowledged event; the archive is not.
	 */
	private queue(events: SessionDiagnosticEvent[]): void {
		if (events.length === 0) return;
		if (this.spoolDir) {
			appendToSpool(this.spoolDir, events, this.maxSpoolEvents);
			// The count of the dropped events is kept by the spool itself,
			// so it survives a restart of the process.
			this.refreshSpoolCounters();
			return;
		}
		this.memoryQueue.push(...events);
	}

	/**
	 * Run one delivery and return its result.
	 *
	 * The loop reads the queue again after every accepted batch, so the
	 * queue drains completely. It stops at the first refused batch: the
	 * events behind it stay queued and the next attempt continues.
	 */
	private startDrain(): Promise<boolean> {
		this.draining = true;
		const promise = (async () => {
			let delivered = false;
			try {
				delivered = await this.drainQueue();
			} finally {
				this.draining = false;
			}
			// An event that arrived while the delivery was closing must not
			// wait for the next event of the session. A FAILED delivery is
			// not retried in a loop: the queue waits for the next attempt,
			// so a server that stays down does not spin.
			if (delivered && this.pendingCount() > 0) {
				void this.startDrain().catch(() => false);
			}
			return delivered;
		})();
		this.drainPromise = promise;
		return promise;
	}

	/**
	 * Deliver the queue, batch after batch.
	 */
	private async drainQueue(): Promise<boolean> {
		let delivered = true;
		for (;;) {
			const pending = this.pendingEvents();
			if (pending.length === 0) break;
			const batch = this.chunk(pending);
			const ok = await this.post(batch);
			if (!ok) {
				delivered = false;
				break;
			}
			// Only the events that the server acknowledged leave the queue:
			// the removal is by identity, so an event leaves the queue once
			// and only a confirmed event leaves it at all.
			this.removeDelivered(batch);
			this.refreshSpoolCounters();
		}
		return delivered;
	}

	/** The events that wait for the delivery, oldest first. */
	private pendingEvents(): SessionDiagnosticEvent[] {
		if (this.spoolDir) return readSpool(this.spoolDir);
		return [...this.memoryQueue];
	}

	/** The number of the events that wait for the delivery. */
	private pendingCount(): number {
		return this.pendingEvents().length;
	}

	/**
	 * Remove the events that the server acknowledged.
	 */
	private removeDelivered(events: SessionDiagnosticEvent[]): void {
		if (this.spoolDir) {
			acknowledgeSpool(this.spoolDir, events);
			return;
		}
		const ids = new Set(events.map((event) => event.eventId));
		for (let index = this.memoryQueue.length - 1; index >= 0; index--) {
			const event = this.memoryQueue[index];
			if (event && ids.has(event.eventId)) this.memoryQueue.splice(index, 1);
		}
	}

	/**
	 * Take the next batch of the queue.
	 *
	 * The batch is bounded twice: by the number of records that the
	 * receiver accepts and by the size of the body that it reads. A batch
	 * that exceeds either limit is refused, so the queue would never
	 * drain.
	 */
	private chunk(events: SessionDiagnosticEvent[]): SessionDiagnosticEvent[] {
		const maxRecords =
			this.options.maxRecordsPerBatch ?? SESSION_DIAGNOSTICS_MAX_RECORDS;
		const maxBytes =
			this.options.maxBatchBytes ?? SESSION_DIAGNOSTICS_MAX_BATCH_BYTES;
		const batch: SessionDiagnosticEvent[] = [];
		let bytes = 0;
		for (const event of events) {
			const size = this.encodedSize(event);
			if (
				batch.length > 0 &&
				(batch.length >= maxRecords || bytes + size > maxBytes)
			) {
				break;
			}
			batch.push(event);
			bytes += size;
		}
		return batch;
	}

	/**
	 * The size of one event in the body of a batch.
	 *
	 * The size is an estimate: the record of the event plus the small
	 * overhead of the envelope of the batch. The budget of the batch is
	 * far below the limit of the receiver, so the estimate does not have
	 * to be exact to stay inside the limit.
	 */
	private encodedSize(event: SessionDiagnosticEvent): number {
		try {
			return (
				Buffer.byteLength(JSON.stringify(diagnosticRecord(event)), "utf8") +
				256
			);
		} catch {
			return 512;
		}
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

			if (response.status !== 202) {
				this.noteFailure(`HTTP ${response.status}`);
				return false;
			}

			// The status alone is not a proof: the durable acknowledgement
			// of the server names the batch that it queued. An endpoint that
			// answers 202 without that body has stored nothing.
			const acknowledgement = await this.readAcknowledgement(response);
			if (!acknowledgement) {
				this.noteFailure("the server did not acknowledge the batch");
				return false;
			}
			if (acknowledgement.batchId !== batch.batchId) {
				this.noteFailure("the server acknowledged another batch");
				return false;
			}
			if (acknowledgement.queued !== true) {
				this.noteFailure("the server did not queue the batch");
				return false;
			}

			this.noteSuccess();
			return true;
		} catch (error) {
			this.noteFailure(error instanceof Error ? error.message : String(error));
			return false;
		}
	}

	/**
	 * Read the acknowledgement of the ingest.
	 *
	 * The answer of the server carries the batch that it queued. An answer
	 * without that body is not an acknowledgement.
	 */
	private async readAcknowledgement(
		response: Response,
	): Promise<{ batchId?: string; queued?: boolean } | undefined> {
		try {
			const body = (await response.json()) as unknown;
			if (typeof body !== "object" || body === null) return undefined;
			const record = body as { batchId?: unknown; queued?: unknown };
			return {
				batchId:
					typeof record.batchId === "string" ? record.batchId : undefined,
				queued: record.queued === true,
			};
		} catch {
			return undefined;
		}
	}

	/**
	 * Build the batch of the events.
	 *
	 * The batch id is derived from the events of the batch, so a retry of
	 * the same slice carries the same id. The server can therefore
	 * recognize the retry of a batch whose acknowledgement was lost.
	 */
	private buildBatch(events: SessionDiagnosticEvent[]): LogBatch {
		const batch: LogBatch = {
			schemaVersion: 2,
			batchId: this.batchIdFor(events),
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

	/**
	 * The stable id of a batch of events.
	 *
	 * The id is a digest of the ids of the events, so the same slice of
	 * the queue always carries the same id - also after a restart of the
	 * process. A retry is therefore recognizable as a retry.
	 */
	private batchIdFor(events: SessionDiagnosticEvent[]): string {
		const ids = events.map((event) => event.eventId).join(",");
		let digest: string;
		try {
			digest = createHash("sha256").update(ids).digest("hex").slice(0, 32);
		} catch {
			digest = Buffer.from(ids).toString("hex").slice(0, 32);
		}
		return `sd-${digest}`;
	}

	/** Record a delivered batch. */
	private noteSuccess(): void {
		const now = new Date().toISOString();
		this.state.acknowledged++;
		this.state.lastAcknowledgedAt = now;
		this.state.lastAttemptAt = now;
		this.state.verified = true;
		this.state.healthy = true;
		this.state.consecutiveFailures = 0;
		this.state.lastError = undefined;
	}

	/**
	 * Record a failed delivery.
	 *
	 * The failure does not erase the historical acknowledgement: the leg
	 * WAS delivered once. It does change the current health, so a reader
	 * of the status sees the failure and not the old success.
	 */
	private noteFailure(reason: string): void {
		this.state.failed++;
		this.state.consecutiveFailures++;
		this.state.lastError = reason;
		this.state.healthy = false;
		this.state.lastAttemptAt = new Date().toISOString();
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
