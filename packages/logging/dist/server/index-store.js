/**
 * Metadata index for the log query service.
 *
 * R2 is an archive, not a search API, so the server keeps a small metadata
 * index next to it: tenant, machine, session, timestamp, severity,
 * source/event, batch id and the object key of the archived batch.
 *
 * The index deliberately holds NO message text. Prompts, responses and
 * command output never enter it, and an agent asking "which errors happened
 * in this session" gets metadata, not content.
 *
 * Storage is one NDJSON file per tenant and day:
 *
 *   <dir>/<tenant>/2026-10-24.ndjson
 *
 * The index is tenant scoped by construction: every query is filtered by the
 * tenant of the authenticated caller, and the tenant of the request body is
 * never used.
 */
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { indexEntries } from "./index-entries.js";
import { rebuildIndexFiles, } from "./index-rebuild.js";
import { safeSegment } from "./outbox.js";
import { pruneLogDirectoryThrottled, trimLogFile, } from "./retention.js";
function toIsoDay(value) {
    return value.toISOString().slice(0, 10);
}
function encodeCursor(value) {
    return Buffer.from(value, "utf8").toString("base64url");
}
function decodeCursor(value) {
    try {
        return Buffer.from(value, "base64url").toString("utf8");
    }
    catch {
        return undefined;
    }
}
/**
 * The code of a failure, never its message.
 *
 * The message of a file system error carries the path of the store, and
 * the health route answers to every valid credential.
 */
function failureCode(error) {
    if (error instanceof Error) {
        const code = error.code;
        if (typeof code === "string" && code.length > 0)
            return code.slice(0, 32);
    }
    return "unknown";
}
export class LogIndexStore {
    dir;
    maxScanDays;
    defaultLimit;
    maxLimit;
    now;
    /** The bounds of the index of the receiver. */
    limits;
    /** The interval between two prunes of the index. */
    pruneIntervalMs;
    /** Number of index writes that failed. */
    failures = 0;
    /** The last failure: the code and the time, never the message. */
    lastFailure;
    constructor(options) {
        this.dir = options.dir;
        this.maxScanDays = Math.min(options.maxScanDays ?? 7, 31);
        this.defaultLimit = options.defaultLimit ?? 100;
        this.maxLimit = options.maxLimit ?? 500;
        this.now = options.now ?? Date.now;
        this.limits = options.limits;
        this.pruneIntervalMs = options.pruneIntervalMs ?? 60_000;
    }
    /**
     * Index the metadata of a batch.
     *
     * Returns the number of entries that were written. The write is best
     * effort: a failing index must not lose the batch itself. The failure
     * is counted, so the drift between the queue and the index is visible
     * instead of silent.
     */
    append(batch, r2Key) {
        const entries = indexEntries(batch, r2Key);
        if (entries.length === 0)
            return 0;
        const lines = entries.map((entry) => JSON.stringify(entry));
        try {
            const day = toIsoDay(new Date(batch.sentAt));
            const dir = join(this.dir, safeSegment(batch.tenantId));
            mkdirSync(dir, { recursive: true });
            const file = join(dir, `${day}.ndjson`);
            appendFileSync(file, `${lines.join("\n")}\n`, { mode: 0o600 });
            // The index is a derived view, so it is bounded like the archive.
            if (this.limits) {
                trimLogFile(file, this.limits.maxFileBytes);
                pruneLogDirectoryThrottled(dir, this.limits, this.now(), this.pruneIntervalMs);
            }
            return lines.length;
        }
        catch (error) {
            this.recordFailure(error);
            return 0;
        }
    }
    /**
     * The state of the index: the failures of the writes.
     */
    stats() {
        const stats = { failures: this.failures };
        if (this.lastFailure) {
            stats.lastError = this.lastFailure.code;
            stats.lastFailureAt = this.lastFailure.at;
        }
        return stats;
    }
    recordFailure(error) {
        this.failures++;
        this.lastFailure = { at: Date.now(), code: failureCode(error) };
    }
    /**
     * Rebuild the metadata index from the accepted batches.
     *
     * The queue is the truth: it holds the payload of every accepted batch
     * until the retention ends. The rebuild re-derives the entries of those
     * batches, so a write that failed is repaired, and it merges them with
     * the entries that are already there, so nothing is lost: the entry of
     * a batch whose payload is already pruned stays.
     *
     * The entries of a rebuilt batch replace the entries of that batch, so
     * a partial batch becomes whole and no entry is ever doubled.
     *
     * The day file is written atomically (a temp file and a rename), so a
     * crash never leaves a half written index behind.
     */
    rebuild(batches, options = {}) {
        return rebuildIndexFiles({
            dir: this.dir,
            batches,
            maxDays: options.maxDays,
            maxBatches: options.maxBatches,
            // A day that could not be written is a failure of the index.
            onFailure: (error) => this.recordFailure(error),
        });
    }
    /**
     * Query the index for one tenant.
     *
     * The result is bounded by the page limit and by the day budget, and the
     * caller is always a tenant: there is no way to query another tenant
     * because the tenant comes from the parameter, which the server fills
     * from the authenticated credential.
     */
    query(params) {
        const limit = Math.min(params.limit ?? this.defaultLimit, this.maxLimit);
        const days = this.dayRange(params);
        const dir = join(this.dir, safeSegment(params.tenantId));
        const matches = [];
        let scannedFiles = 0;
        let truncated = days.truncated;
        if (!truncated && !params.since && !params.until && days.days.length > 0) {
            // The caller asked for everything the store has, and the store
            // holds days that the window of the query does not reach. The
            // result is complete for the window and incomplete for the
            // store, and the caller has to know that.
            truncated = this.holdsOlderDays(dir, days.days[0]);
        }
        for (const day of days.days) {
            const path = join(dir, `${day}.ndjson`);
            if (!existsSync(path))
                continue;
            scannedFiles++;
            let content;
            try {
                content = readFileSync(path, "utf8");
            }
            catch {
                continue;
            }
            for (const line of content.split("\n")) {
                if (!line.trim())
                    continue;
                let entry;
                try {
                    entry = JSON.parse(line);
                }
                catch {
                    continue;
                }
                if (!this.matches(entry, params))
                    continue;
                matches.push(entry);
            }
        }
        matches.sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0));
        const cursor = params.cursor ? decodeCursor(params.cursor) : undefined;
        let start = 0;
        if (cursor) {
            const index = matches.findIndex((entry) => `${entry.ts}|${entry.batchId}` === cursor);
            start = index >= 0 ? index + 1 : 0;
        }
        const page = matches.slice(start, start + limit);
        const hasMore = start + limit < matches.length;
        const result = {
            entries: page,
            hasMore,
            scannedFiles,
            truncated,
        };
        if (hasMore && page.length > 0) {
            const last = page[page.length - 1];
            result.nextCursor = encodeCursor(`${last.ts}|${last.batchId}`);
        }
        return result;
    }
    matches(entry, params) {
        if (entry.tenantId !== params.tenantId)
            return false;
        if (!this.matchesInstallation(entry, params))
            return false;
        if (!this.matchesSession(entry, params))
            return false;
        if (!this.matchesProject(entry, params))
            return false;
        if (params.levels && params.levels.length > 0 && !params.levels.includes(entry.level)) {
            return false;
        }
        if (params.source && entry.source !== params.source)
            return false;
        if (params.event && entry.event !== params.event)
            return false;
        if (params.since && entry.ts < params.since)
            return false;
        if (params.until && entry.ts >= params.until)
            return false;
        return true;
    }
    /** The machine limits of the query. */
    matchesInstallation(entry, params) {
        if (params.installationId !== undefined && entry.installationId !== params.installationId) {
            return false;
        }
        if (params.installationIds &&
            params.installationIds.length > 0 &&
            !params.installationIds.includes(entry.installationId)) {
            return false;
        }
        return true;
    }
    /** The session limits of the query. */
    matchesSession(entry, params) {
        if (params.sessionId !== undefined && entry.sessionId !== params.sessionId)
            return false;
        if (params.sessions &&
            params.sessions.length > 0 &&
            (entry.sessionId === undefined || !params.sessions.includes(entry.sessionId))) {
            return false;
        }
        return true;
    }
    /** The project limits of the query. */
    matchesProject(entry, params) {
        if (!params.projects || params.projects.length === 0)
            return true;
        return entry.project !== undefined && params.projects.includes(entry.project);
    }
    /** Does the tenant hold a day that is older than the scanned window? */
    holdsOlderDays(dir, oldestScannedDay) {
        let names;
        try {
            names = readdirSync(dir);
        }
        catch {
            return false;
        }
        return names.some((name) => {
            const day = name.replace(/\.ndjson$/, "");
            return /^\d{4}-\d{2}-\d{2}$/.test(day) && day < oldestScannedDay;
        });
    }
    dayRange(params) {
        const now = new Date(this.now());
        const until = params.until ? new Date(params.until) : now;
        // The budget counts the scanned days, so the default window covers
        // exactly `maxScanDays` days including the day of `until`.
        const since = params.since
            ? new Date(params.since)
            : new Date(until.getTime() - (this.maxScanDays - 1) * 86_400_000);
        const days = [];
        const cursor = new Date(since);
        let truncated = false;
        while (cursor <= until && days.length < this.maxScanDays) {
            days.push(toIsoDay(cursor));
            cursor.setUTCDate(cursor.getUTCDate() + 1);
        }
        if (cursor <= until)
            truncated = true;
        return { days, truncated };
    }
}
//# sourceMappingURL=index-store.js.map