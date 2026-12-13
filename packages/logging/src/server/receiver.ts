/**
 * The shared configuration of a receiver of the centralized logs.
 *
 * Every entry point of a receiver resolves the bounds of the receiver here:
 * the unified webhook server and the standalone diagnostics receiver. A
 * deployment that builds its stores by hand can still miss the bounds, so
 * the stores and the pruning worker come from one place.
 *
 * The bounds are the four approved values. Without a variable the approved
 * default applies, so a receiver that sets nothing is still bounded.
 */

import { LogIndexStore } from "./index-store.js";
import { IncidentStore } from "./incident-store.js";
import { LogOutbox } from "./outbox.js";
import {
	pruneLogDirectory,
	resolveServerRetention,
	type RetentionResult,
	type ServerRetentionLimits,
} from "./retention.js";

/** The directories a receiver writes to. */
export interface ReceiverPaths {
	/** The durable queue of the accepted batches. */
	outboxDir: string;
	/** The human readable copy of the accepted batches. */
	localCopyDir: string;
	/** The metadata index of the query endpoint. */
	indexDir: string;
	/** The derived incidents, one file per tenant and day. */
	incidentDir: string;
}

/** The stores of a receiver, built with the bounds of the receiver. */
export interface ReceiverStores {
	/** The bounds that apply to the receiver. */
	limits: ServerRetentionLimits;
	outbox: LogOutbox;
	index: LogIndexStore;
	incidents: IncidentStore;
}

/**
 * Build the stores of a receiver with the bounds of the receiver.
 *
 * @param paths the directories of the receiver
 * @param limits the bounds. Without them the approved defaults apply.
 */
export function createReceiverStores(
	paths: ReceiverPaths,
	limits: ServerRetentionLimits = resolveServerRetention(),
): ReceiverStores {
	return {
		limits,
		outbox: new LogOutbox({ dir: paths.outboxDir, limits }),
		index: new LogIndexStore({ dir: paths.indexDir, limits }),
		incidents: new IncidentStore({ dir: paths.incidentDir, limits }),
	};
}

export interface ReceiverRetentionWorkerOptions {
	/** The durable queue of the accepted batches. */
	outbox: LogOutbox;
	/** The directories of the receiver that hold files. */
	dirs?: string[];
	/** The bounds of the receiver. */
	limits: ServerRetentionLimits;
	/** Interval between two prunes. Default 60000 ms. */
	intervalMs?: number;
	/** Clock injection (tests). */
	now?: () => number;
}

/**
 * The worker that keeps the receiver inside its bounds.
 *
 * The stores prune themselves when they write, but the queue of the
 * accepted batches needs a worker: a batch that waits for the destination
 * is only expired or freed when the worker runs. An entry point without an
 * upload (the standalone diagnostics receiver) has no outbox worker, so it
 * runs this one.
 */
export class ReceiverRetentionWorker {
	private readonly outbox: LogOutbox;
	private readonly dirs: string[];
	private readonly limits: ServerRetentionLimits;
	private readonly intervalMs: number;
	private readonly now: () => number;
	private timer: ReturnType<typeof setInterval> | undefined;
	private running = false;

	constructor(options: ReceiverRetentionWorkerOptions) {
		this.outbox = options.outbox;
		this.dirs = options.dirs ?? [];
		this.limits = options.limits;
		this.intervalMs = options.intervalMs ?? 60_000;
		this.now = options.now ?? (() => Date.now());
	}

	/** Start the periodic prune. */
	start(): void {
		if (this.timer) return;
		this.timer = setInterval(() => {
			this.runOnce();
		}, this.intervalMs);
		this.timer.unref?.();
	}

	/** Stop the periodic prune. */
	stop(): void {
		if (this.timer) {
			clearInterval(this.timer);
			this.timer = undefined;
		}
	}

	/**
	 * Prune the receiver once.
	 *
	 * The queue comes first: its prune frees the room of the uploaded
	 * batches, and the directories follow.
	 */
	runOnce(): RetentionResult {
		const result: RetentionResult = {
			removedFiles: 0,
			trimmedFiles: 0,
			removedEntries: 0,
			freedBytes: 0,
		};
		try {
			if (this.running) return result;
			this.running = true;
			this.outbox.prune(this.now());
			for (const dir of this.dirs) {
				const pruned = pruneLogDirectory(dir, this.limits, this.now());
				result.removedFiles += pruned.removedFiles;
				result.trimmedFiles += pruned.trimmedFiles;
				result.removedEntries += pruned.removedEntries;
				result.freedBytes += pruned.freedBytes;
			}
		} catch {
			// A failing prune must not kill the worker.
		} finally {
			this.running = false;
		}
		return result;
	}
}
