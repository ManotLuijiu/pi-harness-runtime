/**
 * Durable server-side outbox.
 *
 * The ingest endpoint must not tell a client "accepted" before the batch
 * survived a crash. The outbox is the durable hand-off point between the
 * HTTP request and the R2 upload:
 *
 *   request -> validate -> enqueue (durable) -> 202
 *                                         |
 *                                         v
 *                               worker -> upload -> done
 *
 * The queue is a directory of JSON files, one per accepted batch:
 *
 *   <dir>/pending/<key>.json        the batch payload
 *   <dir>/pending/<key>.meta.json   attempts, next attempt, last error
 *   <dir>/done/<key>.json           uploaded batches (pruned after a while)
 *
 * A plain file queue is used on purpose: the server runs under Bun, which
 * has no `node:sqlite`, and the queue stays inspectable with `ls`/`jq`.
 *
 * The key is derived from (tenant, installation, batch), so the same batch
 * is enqueued only once - the ingest endpoint is idempotent.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, } from "node:fs";
import { basename, join } from "node:path";
import { DEFAULT_SERVER_RETENTION } from "./retention.js";
/** Make a value safe to use inside a file name. */
export function safeSegment(value, maxLength = 48) {
    const cleaned = value
        .replace(/\.\./g, "_")
        .replace(/[^A-Za-z0-9._-]/g, "_")
        .slice(0, maxLength)
        .replace(/^\.+/, "_");
    return cleaned.length > 0 ? cleaned : "unknown";
}
/**
 * Build the queue key of a batch.
 *
 * The key is unique per (tenant, installation, batch) and contains no
 * user controlled path segment.
 */
export function outboxKey(batch) {
    const digest = createHash("sha256")
        .update(`${batch.tenantId}|${batch.installationId}|${batch.batchId}`, "utf8")
        .digest("hex")
        .slice(0, 12);
    return `${safeSegment(batch.tenantId)}--${safeSegment(batch.batchId)}--${digest}`;
}
export class LogOutbox {
    dir;
    pendingDir;
    doneDir;
    retentionMs;
    maxFiles;
    maxFileBytes;
    maxEntries;
    /** The order of the batches that entered the queue. */
    nextSequence;
    constructor(options) {
        this.dir = options.dir;
        this.pendingDir = join(options.dir, "pending");
        this.doneDir = join(options.dir, "done");
        const limits = options.limits ?? DEFAULT_SERVER_RETENTION;
        this.retentionMs = options.retentionMs ?? limits.retentionDays * 24 * 60 * 60 * 1000;
        this.maxFiles = limits.maxFiles;
        this.maxFileBytes = limits.maxFileBytes;
        this.maxEntries = limits.maxEntries;
        try {
            mkdirSync(this.pendingDir, { recursive: true });
            mkdirSync(this.doneDir, { recursive: true });
        }
        catch {
            // The enqueue call reports the failure with a retryable error.
        }
        this.nextSequence = this.highestSequence();
    }
    /**
     * The highest sequence of the batches that are already queued.
     *
     * The sequence decides the order of the batches that entered the queue in
     * the same millisecond, so the queue stays deterministic after a restart.
     */
    highestSequence() {
        let highest = 0;
        try {
            for (const name of readdirSync(this.pendingDir)) {
                if (!name.endsWith(".meta.json"))
                    continue;
                const meta = JSON.parse(readFileSync(join(this.pendingDir, name), "utf8"));
                if (typeof meta.sequence === "number" && meta.sequence > highest) {
                    highest = meta.sequence;
                }
            }
        }
        catch {
            // The sequence starts at zero when the metas cannot be read.
        }
        return highest;
    }
    /** Directory of the queue. */
    get directory() {
        return this.dir;
    }
    /**
     * Store a batch durably.
     *
     * The write is atomic (write to a temp file, then rename), so a crash
     * can never leave a half written batch behind.
     */
    enqueue(batch) {
        const key = outboxKey(batch);
        const payloadPath = join(this.pendingDir, `${key}.json`);
        if (existsSync(payloadPath) || existsSync(join(this.doneDir, `${key}.json`))) {
            return { accepted: true, duplicate: true };
        }
        const tempPath = `${payloadPath}.tmp`;
        try {
            writeFileSync(tempPath, `${JSON.stringify(batch)}\n`, { mode: 0o600 });
            renameSync(tempPath, payloadPath);
        }
        catch (error) {
            try {
                rmSync(tempPath, { force: true });
            }
            catch {
                // Nothing else to do.
            }
            throw error;
        }
        this.writeMeta(key, {
            attempts: 0,
            nextAttemptAt: Date.now(),
            createdAt: Date.now(),
            sequence: ++this.nextSequence,
        });
        return { accepted: true, duplicate: false };
    }
    /** The batches waiting for an upload, oldest first. */
    listPending(limit = 100) {
        const entries = [];
        let names;
        try {
            names = readdirSync(this.pendingDir);
        }
        catch {
            return entries;
        }
        for (const name of names) {
            if (!name.endsWith(".json") || name.endsWith(".meta.json"))
                continue;
            const entry = this.readEntry(join(this.pendingDir, name));
            if (entry)
                entries.push(entry);
        }
        entries.sort((a, b) => a.createdAt - b.createdAt || (a.sequence ?? 0) - (b.sequence ?? 0));
        return entries.slice(0, limit);
    }
    /**
     * The payloads of the queue: every batch that was accepted.
     *
     * The pending directory holds the batches that wait for the upload and
     * the done directory the batches that were uploaded and are still
     * inside the retention. The queue is the truth of what was accepted,
     * so a rebuild of the metadata index reads both directories.
     */
    listPayloads(limit = Number.MAX_SAFE_INTEGER) {
        const batches = [];
        for (const dir of [this.pendingDir, this.doneDir]) {
            let names;
            try {
                names = readdirSync(dir);
            }
            catch {
                continue;
            }
            for (const name of names) {
                if (!name.endsWith(".json") || name.endsWith(".meta.json"))
                    continue;
                try {
                    const batch = JSON.parse(readFileSync(join(dir, name), "utf8"));
                    if (batch && typeof batch.batchId === "string" && batch.batchId.length > 0) {
                        batches.push(batch);
                    }
                }
                catch {
                    // A payload that cannot be read is skipped: the rebuild
                    // repairs what it can read and never guesses.
                }
            }
        }
        return batches.slice(0, limit);
    }
    /** Mark a batch as uploaded and move it out of the pending directory. */
    markUploaded(entry) {
        try {
            renameSync(entry.path, join(this.doneDir, `${entry.key}.json`));
        }
        catch {
            // The file may have been moved already; nothing to do.
        }
        try {
            rmSync(join(this.pendingDir, `${entry.key}.meta.json`), { force: true });
        }
        catch {
            // Ignore.
        }
    }
    /**
     * Record a failed upload and schedule the next attempt.
     */
    markFailed(entry, error, nextAttemptAt) {
        this.writeMeta(entry.key, {
            attempts: entry.attempts + 1,
            nextAttemptAt,
            lastError: error,
            createdAt: entry.createdAt,
        });
    }
    /** Queue depth, oldest pending age and failure information. */
    stats(now = Date.now()) {
        const entries = this.listPending(Number.MAX_SAFE_INTEGER);
        let oldestPendingAgeMs = 0;
        let failures = 0;
        let lastError;
        for (const entry of entries) {
            const age = now - entry.createdAt;
            if (oldestPendingAgeMs === 0 || age > oldestPendingAgeMs)
                oldestPendingAgeMs = age;
            if (entry.attempts > 0)
                failures++;
            if (entry.lastError)
                lastError = entry.lastError;
        }
        return { pending: entries.length, oldestPendingAgeMs, failures, lastError };
    }
    /**
     * Delete the batches that the receiver must not keep.
     *
     * The rules are the approved ones: a batch that is older than the
     * retention expires, the queue keeps at most `maxFiles` batches, a
     * payload bigger than `maxFileBytes` can never be uploaded and goes, and
     * the queue keeps at most `maxEntries` events.
     *
     * The pending batches are the ones that were not uploaded yet. Dropping
     * the oldest of them is the same trade-off the client spool makes, and it
     * only happens when the upload does not drain the queue.
     */
    prune(now = Date.now()) {
        let removed = this.removeExpired(this.doneDir, now);
        removed += this.removeExpired(this.pendingDir, now);
        removed += this.enforceLimits();
        return removed;
    }
    /** Remove the files of a directory that are older than the retention. */
    removeExpired(dir, now) {
        let removed = 0;
        let names;
        try {
            names = readdirSync(dir);
        }
        catch {
            return 0;
        }
        for (const name of names) {
            const path = join(dir, name);
            try {
                const age = now - statSync(path).mtimeMs;
                if (age > this.retentionMs) {
                    rmSync(path, { force: true });
                    removed++;
                }
            }
            catch {
                // Ignore a file that vanished.
            }
        }
        return removed;
    }
    /** The cap on the number of files and on the number of events. */
    enforceLimits() {
        let removed = 0;
        // A payload bigger than the bound can never be uploaded.
        for (const file of this.queueFiles()) {
            if (file.size <= this.maxFileBytes)
                continue;
            this.removeBatch(file.path);
            removed++;
        }
        // The cap on the number of files: the newest survive.
        const kept = this.queueFiles();
        if (this.maxFiles > 0 && kept.length > this.maxFiles) {
            const ordered = [...kept].sort((a, b) => a.createdAt - b.createdAt || a.sequence - b.sequence);
            for (const file of ordered.slice(0, ordered.length - this.maxFiles)) {
                this.removeBatch(file.path);
                removed++;
            }
        }
        // The cap on the number of events: the oldest pending batch goes.
        if (this.maxEntries > 0) {
            const pending = this.queueFiles().filter((file) => file.pending);
            let total = pending.reduce((sum, file) => sum + this.countEvents(file.path), 0);
            const ordered = [...pending].sort((a, b) => a.createdAt - b.createdAt || a.sequence - b.sequence);
            for (const file of ordered) {
                if (total <= this.maxEntries)
                    break;
                const events = this.countEvents(file.path);
                this.removeBatch(file.path);
                removed++;
                total -= events;
            }
        }
        return removed;
    }
    /** The batches of the queue with their age and their size. */
    queueFiles() {
        const files = [];
        const dirs = [
            [this.pendingDir, true],
            [this.doneDir, false],
        ];
        for (const [dir, pending] of dirs) {
            let names;
            try {
                names = readdirSync(dir);
            }
            catch {
                continue;
            }
            for (const name of names) {
                if (!name.endsWith(".json") || name.endsWith(".meta.json"))
                    continue;
                const path = join(dir, name);
                try {
                    const stat = statSync(path);
                    // The creation time of the batch decides the order: the
                    // files of the same millisecond would be unordered.
                    const entry = this.readEntry(path);
                    files.push({
                        path,
                        pending,
                        createdAt: entry?.createdAt ?? stat.mtimeMs,
                        sequence: this.sequenceOf(path),
                        mtimeMs: stat.mtimeMs,
                        size: stat.size,
                    });
                }
                catch {
                    // Ignore a file that vanished.
                }
            }
        }
        return files;
    }
    /** The order of a batch in the queue. */
    sequenceOf(path) {
        try {
            const key = path.slice(path.lastIndexOf("/") + 1).replace(/\.json$/, "");
            const metaPath = join(this.pendingDir, `${key}.meta.json`);
            if (!existsSync(metaPath))
                return 0;
            const meta = JSON.parse(readFileSync(metaPath, "utf8"));
            return typeof meta.sequence === "number" ? meta.sequence : 0;
        }
        catch {
            return 0;
        }
    }
    /** Remove a batch and its metadata. */
    removeBatch(path) {
        try {
            rmSync(path, { force: true });
        }
        catch {
            // Ignore a file that vanished.
        }
        try {
            rmSync(join(this.pendingDir, `${basename(path, ".json")}.meta.json`), { force: true });
        }
        catch {
            // The metadata is gone already.
        }
    }
    /** The number of events of a batch payload. */
    countEvents(path) {
        try {
            const batch = JSON.parse(readFileSync(path, "utf8"));
            return Array.isArray(batch.records) ? batch.records.length : 0;
        }
        catch {
            return 0;
        }
    }
    writeMeta(key, meta) {
        const path = join(this.pendingDir, `${key}.meta.json`);
        const tempPath = `${path}.tmp`;
        try {
            writeFileSync(tempPath, `${JSON.stringify(meta)}\n`, { mode: 0o600 });
            renameSync(tempPath, path);
        }
        catch {
            // The meta file is an optimisation: without it the batch is still
            // retried, only without the backoff hint.
        }
    }
    readEntry(path) {
        const key = path.slice(path.lastIndexOf("/") + 1).replace(/\.json$/, "");
        try {
            const batch = JSON.parse(readFileSync(path, "utf8"));
            let meta = {
                attempts: 0,
                nextAttemptAt: 0,
                createdAt: 0,
            };
            try {
                const metaPath = join(this.pendingDir, `${key}.meta.json`);
                if (existsSync(metaPath)) {
                    meta = { ...meta, ...JSON.parse(readFileSync(metaPath, "utf8")) };
                }
            }
            catch {
                // Fall back to the defaults.
            }
            let createdAt = meta.createdAt;
            if (!createdAt) {
                try {
                    createdAt = statSync(path).mtimeMs;
                }
                catch {
                    createdAt = Date.now();
                }
            }
            return {
                key,
                path,
                batch,
                attempts: meta.attempts ?? 0,
                nextAttemptAt: meta.nextAttemptAt ?? 0,
                sequence: meta.sequence ?? 0,
                lastError: meta.lastError,
                createdAt,
            };
        }
        catch {
            return null;
        }
    }
}
//# sourceMappingURL=outbox.js.map