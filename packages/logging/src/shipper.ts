/**
 * The shipper owns the delivery decision.
 *
 * Producers call `log()`. The shipper redacts, samples, buffers, and then
 * delivers a batch through the configured transports.
 *
 * Two delivery modes exist:
 *
 *   fallback (the default) - the transports form a chain. The first
 *     transport that accepts the batch wins and the later ones are not
 *     called:
 *
 *       R2 (durable archive) -> webhook (live) -> local spool
 *
 *   fanout (explicit opt-in) - the transports are independent. Every
 *     transport receives the batch, each one tracks its own success, and
 *     the batch is spooled only when EVERY transport failed:
 *
 *       R2 (durable archive) + webhook (live) -> local spool
 *
 * Fallback is the default because it avoids duplicate records in the
 * archive. Fanout is opt-in because it deliberately creates a second copy
 * of every batch.
 *
 * If every transport fails the batch is spooled to disk and retried on the
 * next flush, so a temporary outage costs latency, not data.
 */

import { hostname } from "node:os";
import { LogBuffer, type LogBufferOptions } from "./buffer.js";
import {
	DEFAULT_CLASSIFICATION_POLICY,
	prepareRemoteRecord,
	type ClassificationPolicy,
} from "./classification.js";
import { redactFields, redactText, type RedactionOptions } from "./redact.js";
import { LogSampler, type SamplingPolicy } from "./sampler.js";
import { LogSpool } from "./spool.js";
import { isPermanentRefusal } from "./transports/refusal.js";
import {
	LOG_SCHEMA_VERSION,
	type FlushStats,
	type LogBatch,
	type LogErrorInfo,
	type LogInput,
	type LogLevel,
	type LogRecord,
	type LogTransport,
} from "./types.js";

/**
 * How the batch is handed to the transports.
 *
 * - `fallback`: the first transport that accepts the batch wins.
 * - `fanout`: every transport receives the batch independently.
 */
export type DeliveryMode = "fallback" | "fanout";

/** The delivery state of one transport. */
export interface TransportStatus {
	/** The name of the transport. */
	name: string;
	/** How many batches this transport accepted. */
	delivered: number;
	/** How many batches this transport rejected. */
	failed: number;
	/** The message of the last failure. */
	lastError?: string;
	/** ISO timestamp of the last successful delivery. */
	lastSuccessAt?: string;
}

/**
 * The outcome of a delivery.
 *
 * `permanent` means that every transport refused the batch for good: the
 * batch can never be delivered, so it is dropped with a visible counter
 * instead of being spooled and retried forever.
 */
interface DeliveryOutcome {
	delivered: boolean;
	permanent: boolean;
}

export interface LogShipperOptions {
	/** Application name reported with every batch. */
	app?: string;
	/** Version of the emitting application. */
	appVersion?: string;
	/** Stable id of this installation. */
	installationId?: string;
	/**
	 * Optional display label for the machine (never an identity).
	 * Defaults to the hostname, which is display metadata only.
	 */
	hostLabel?: string;
	/** Opaque session id attached to the batch when the records agree. */
	sessionId?: string;
	/** Transports in priority order. */
	transports?: LogTransport[];
	/**
	 * How the transports are used. `fallback` (the default) lets the first
	 * transport that accepts the batch win; `fanout` delivers the batch to
	 * every transport independently.
	 */
	delivery?: DeliveryMode;
	/** Local spool used when every transport fails. */
	spool?: LogSpool;
	/** Buffer bounds. */
	buffer?: LogBufferOptions;
	/** Sampling policy. */
	sampling?: Partial<SamplingPolicy>;
	/** Redaction limits. */
	redaction?: RedactionOptions;
	/** What may leave the machine. */
	classification?: ClassificationPolicy;
	/** Interval for the automatic flush timer. Default 15000 ms. */
	flushIntervalMs?: number;
	/** Clock injection (tests). */
	now?: () => number;
	/** Batch id factory (tests). */
	createBatchId?: () => string;
}

function defaultBatchId(): string {
	const stamp = new Date().toISOString().replace(/[-:.]/g, "").slice(0, 15);
	return `${stamp}-${Math.random().toString(36).slice(2, 8)}`;
}

function toErrorInfo(error: unknown): LogErrorInfo {
	if (error instanceof Error) {
		const info: LogErrorInfo = { name: error.name, message: error.message };
		if (error.stack) info.stack = error.stack;
		return info;
	}
	return { name: "Error", message: String(error) };
}

export class LogShipper {
	private readonly app: string;
	private readonly appVersion: string | undefined;
	private readonly installationId: string;
	private readonly hostLabel: string | undefined;
	private readonly sessionId: string | undefined;
	private readonly transports: LogTransport[];
	private readonly delivery: DeliveryMode;
	private readonly transportStatus = new Map<string, TransportStatus>();
	private readonly spool: LogSpool | undefined;
	private readonly buffer: LogBuffer;
	private readonly sampler: LogSampler;
	private readonly redaction: RedactionOptions;
	private readonly classification: ClassificationPolicy;
	private readonly flushIntervalMs: number;
	private readonly now: () => number;
	private readonly createBatchId: () => string;
	private timer: ReturnType<typeof setInterval> | undefined;
	private flushing: Promise<void> | undefined;
	private stats: FlushStats = {
		shipped: 0,
		spooled: 0,
		dropped: 0,
		sampled: 0,
		localOnly: 0,
		errors: {},
	};

	constructor(options: LogShipperOptions = {}) {
		this.app = options.app ?? "pi-harness";
		this.appVersion = options.appVersion;
		this.installationId = options.installationId ?? "unknown";
		this.hostLabel = options.hostLabel ?? hostname();
		this.sessionId = options.sessionId;
		this.transports = options.transports ?? [];
		this.delivery = options.delivery ?? "fallback";
		this.spool = options.spool;
		this.buffer = new LogBuffer(options.buffer);
		this.sampler = new LogSampler(options.sampling);
		this.redaction = options.redaction ?? {};
		this.classification = options.classification ?? DEFAULT_CLASSIFICATION_POLICY;
		this.flushIntervalMs = options.flushIntervalMs ?? 15_000;
		this.now = options.now ?? (() => Date.now());
		this.createBatchId = options.createBatchId ?? defaultBatchId;
	}

	/** Record a log event. Never throws. */
	log(input: LogInput): void {
		try {
			const record = this.buildRecord(input);
			if (!this.sampler.shouldLog(record, this.now())) {
				this.stats.sampled++;
				return;
			}
			// What must stay on the machine never enters the shipping path.
			const remote = prepareRemoteRecord(record, this.classification);
			if (!remote) {
				this.stats.localOnly++;
				return;
			}
			this.buffer.push(remote);
			if (this.buffer.size >= this.buffer.batchSize) {
				void this.flush();
			}
		} catch {
			// A logging failure must never break the caller.
		}
	}

	/** Convenience wrappers around `log()`. */
	debug(source: string, event: string, message?: string, fields?: Record<string, unknown>): void {
		this.log({ level: "debug", source, event, message, fields });
	}

	info(source: string, event: string, message?: string, fields?: Record<string, unknown>): void {
		this.log({ level: "info", source, event, message, fields });
	}

	warn(source: string, event: string, message?: string, fields?: Record<string, unknown>): void {
		this.log({ level: "warn", source, event, message, fields });
	}

	error(
		source: string,
		event: string,
		message?: string,
		fields?: Record<string, unknown>,
		error?: unknown,
	): void {
		this.log({ level: "error", source, event, message, fields, error });
	}

	/** Deliver buffered records (and drain the spool). Never throws. */
	async flush(): Promise<void> {
		if (this.flushing) return this.flushing;
		this.flushing = this.doFlush().finally(() => {
			this.flushing = undefined;
		});
		return this.flushing;
	}

	/**
	 * Synchronous last resort used on process exit: whatever is still in
	 * memory is written to the local spool so it is not lost.
	 */
	flushSync(): void {
		try {
			const records = this.buffer.peekAll();
			if (records.length === 0) return;
			this.buffer.clear();
			if (!this.spool) return;
			this.spool.append(this.buildBatch(records));
			this.stats.spooled += records.length;
		} catch {
			// Nothing else we can do at exit time.
		}
	}

	/** Start the periodic flush timer. */
	start(): void {
		if (this.timer) return;
		this.timer = setInterval(() => {
			void this.flush();
		}, this.flushIntervalMs);
		// Never keep the process alive just for log delivery.
		this.timer.unref?.();
	}

	/** Stop the timer and flush once more. */
	async stop(): Promise<void> {
		if (this.timer) {
			clearInterval(this.timer);
			this.timer = undefined;
		}
		await this.flush();
	}

	getStats(): FlushStats {
		return {
			...this.stats,
			dropped: this.stats.dropped + this.buffer.dropped,
			errors: { ...this.stats.errors },
		};
	}

	/**
	 * The delivery state of every transport.
	 *
	 * In fanout mode this is the only way to see that one transport is
	 * broken while the others still deliver.
	 */
	getTransportStatus(): TransportStatus[] {
		return [...this.transportStatus.values()].map((status) => ({ ...status }));
	}

	/** The delivery mode of the shipper. */
	get deliveryMode(): DeliveryMode {
		return this.delivery;
	}

	private buildRecord(input: LogInput): LogRecord {
		const record: LogRecord = {
			ts: new Date(this.now()).toISOString(),
			level: input.level,
			source: input.source,
			event: input.event,
		};

		if (input.message !== undefined) {
			record.message = redactText(input.message, this.redaction.placeholder);
		}
		if (input.sessionId) record.sessionId = input.sessionId;
		if (typeof input.durationMs === "number") record.durationMs = input.durationMs;

		const fields = redactFields(input.fields, this.redaction);
		if (fields && Object.keys(fields).length > 0) record.fields = fields;

		if (input.error !== undefined) {
			const info = toErrorInfo(input.error);
			record.error = {
				name: info.name,
				message: redactText(info.message, this.redaction.placeholder),
				...(info.stack ? { stack: redactText(info.stack, this.redaction.placeholder) } : {}),
			};
		}

		return record;
	}

	private buildBatch(records: LogRecord[]): LogBatch {
		const sessionId = this.sessionId ?? records.find((record) => record.sessionId)?.sessionId;
		const batch: LogBatch = {
			schemaVersion: LOG_SCHEMA_VERSION,
			batchId: this.createBatchId(),
			app: this.app,
			installationId: this.installationId,
			sentAt: new Date(this.now()).toISOString(),
			records,
		};
		if (this.appVersion) batch.appVersion = this.appVersion;
		if (this.hostLabel) batch.hostLabel = this.hostLabel;
		if (sessionId) batch.sessionId = sessionId;
		return batch;
	}

	private async doFlush(): Promise<void> {
		try {
			await this.drainSpool();

			const records = this.buffer.takeBatch();
			if (records.length === 0) return;

			const batch = this.buildBatch(records);
			const outcome = await this.deliver(batch);
			if (outcome.delivered) {
				this.stats.shipped += records.length;
				return;
			}

			if (outcome.permanent) {
				// Every transport refused the batch for good: spooling it
				// would retry it forever, so the loss is counted instead.
				this.stats.dropped += records.length;
				return;
			}

			if (this.spool) {
				this.spool.append(batch);
				this.stats.spooled += records.length;
			} else {
				this.stats.dropped += records.length;
			}
		} catch {
			// Never let a flush failure escape.
		}
	}

	/**
	 * Deliver the batch to the transports.
	 *
	 * In `fallback` mode the transports form a chain: the first one that
	 * accepts the batch wins and the later ones are not called.
	 *
	 * In `fanout` mode every transport receives the batch independently.
	 * Each transport tracks its own success, so a broken transport does not
	 * hide the success of the others. The batch is only lost when EVERY
	 * transport failed.
	 *
	 * A refusal that will not change does not stop the chain: another
	 * transport may take the batch. The refusal is permanent only when
	 * every transport refused the batch for good.
	 */
	private async deliver(batch: LogBatch): Promise<DeliveryOutcome> {
		if (this.delivery === "fanout") return this.deliverToAll(batch);
		let refused = 0;
		let permanent = 0;
		for (const transport of this.transports) {
			try {
				await transport.send(batch);
				this.noteSuccess(transport.name);
				return { delivered: true, permanent: false };
			} catch (error) {
				this.noteFailure(transport.name, error);
				refused++;
				if (isPermanentRefusal(error)) permanent++;
			}
		}
		return { delivered: false, permanent: refused > 0 && permanent === refused };
	}

	/** Deliver the batch to every transport. Returns true when one accepted it. */
	private async deliverToAll(batch: LogBatch): Promise<DeliveryOutcome> {
		let accepted = false;
		let refused = 0;
		let permanent = 0;
		for (const transport of this.transports) {
			try {
				await transport.send(batch);
				this.noteSuccess(transport.name);
				accepted = true;
			} catch (error) {
				this.noteFailure(transport.name, error);
				refused++;
				if (isPermanentRefusal(error)) permanent++;
			}
		}
		return {
			delivered: accepted,
			permanent: !accepted && refused > 0 && permanent === refused,
		};
	}

	/** Record a successful delivery. */
	private noteSuccess(name: string): void {
		const status = this.statusFor(name);
		status.delivered++;
		status.lastSuccessAt = new Date(this.now()).toISOString();
		delete status.lastError;
	}

	/** Record a failed delivery. */
	private noteFailure(name: string, error: unknown): void {
		const message = error instanceof Error ? error.message : String(error);
		this.stats.errors[name] = message;
		const status = this.statusFor(name);
		status.failed++;
		status.lastError = message;
	}

	/** The delivery state of one transport. */
	private statusFor(name: string): TransportStatus {
		let status = this.transportStatus.get(name);
		if (!status) {
			status = { name, delivered: 0, failed: 0 };
			this.transportStatus.set(name, status);
		}
		return status;
	}

	/**
	 * Re-send spooled files.
	 *
	 * The drain stops at the first failure that may pass: the batch is
	 * tried again later, so the order of the spool is kept. A file that
	 * every transport refused for good is removed instead: it can never be
	 * delivered, and keeping it would block every later file of the spool.
	 */
	private async drainSpool(): Promise<void> {
		if (!this.spool) return;
		/*
		 * The retention runs before the replay: a file that expired during
		 * an outage is dropped here, so it is not uploaded after the
		 * reconnect even when nothing was written to the spool in between.
		 */
		this.spool.prune();
		const files = this.spool.list();
		for (const file of files) {
			const records = this.spool.read(file);
			if (records.length === 0) {
				this.spool.remove(file);
				continue;
			}
			const batch = this.buildBatch(records);
			const outcome = await this.deliver(batch);
			if (!outcome.delivered) {
				if (outcome.permanent) {
					this.spool.remove(file);
					this.stats.dropped += records.length;
					continue;
				}
				return;
			}
			this.spool.remove(file);
			this.stats.shipped += records.length;
		}
	}
}

export type { LogLevel };
