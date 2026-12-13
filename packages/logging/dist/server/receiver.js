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
import { pruneLogDirectory, resolveServerRetention, } from "./retention.js";
/**
 * Build the stores of a receiver with the bounds of the receiver.
 *
 * @param paths the directories of the receiver
 * @param limits the bounds. Without them the approved defaults apply.
 */
export function createReceiverStores(paths, limits = resolveServerRetention()) {
    return {
        limits,
        outbox: new LogOutbox({ dir: paths.outboxDir, limits }),
        index: new LogIndexStore({ dir: paths.indexDir, limits }),
        incidents: new IncidentStore({ dir: paths.incidentDir, limits }),
    };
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
    outbox;
    dirs;
    limits;
    intervalMs;
    now;
    timer;
    running = false;
    constructor(options) {
        this.outbox = options.outbox;
        this.dirs = options.dirs ?? [];
        this.limits = options.limits;
        this.intervalMs = options.intervalMs ?? 60_000;
        this.now = options.now ?? (() => Date.now());
    }
    /** Start the periodic prune. */
    start() {
        if (this.timer)
            return;
        this.timer = setInterval(() => {
            this.runOnce();
        }, this.intervalMs);
        this.timer.unref?.();
    }
    /** Stop the periodic prune. */
    stop() {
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
    runOnce() {
        const result = {
            removedFiles: 0,
            trimmedFiles: 0,
            removedEntries: 0,
            freedBytes: 0,
        };
        try {
            if (this.running)
                return result;
            this.running = true;
            this.outbox.prune(this.now());
            for (const dir of this.dirs) {
                const pruned = pruneLogDirectory(dir, this.limits, this.now());
                result.removedFiles += pruned.removedFiles;
                result.trimmedFiles += pruned.trimmedFiles;
                result.removedEntries += pruned.removedEntries;
                result.freedBytes += pruned.freedBytes;
            }
        }
        catch {
            // A failing prune must not kill the worker.
        }
        finally {
            this.running = false;
        }
        return result;
    }
}
//# sourceMappingURL=receiver.js.map