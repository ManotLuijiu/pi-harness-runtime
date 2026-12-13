/**
 * Local NDJSON spool - the last-resort destination for log batches.
 *
 * When every transport fails (no network, R2 down, webhook server down) the
 * batch is written to disk instead of being lost. The spool is drained on
 * the next successful flush, so a temporary outage does not cost data.
 *
 * Files are plain NDJSON, one record per line, so an operator can inspect
 * them with `tail`, `jq` or `less` without any tooling.
 */
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, } from "node:fs";
import { basename, join } from "node:path";
const FILE_PREFIX = "logs-spool-";
const FILE_SUFFIX = ".ndjson";
export class LogSpool {
    dir;
    maxFileBytes;
    maxFiles;
    retentionDays;
    maxEvents;
    constructor(options) {
        this.dir = options.dir;
        this.maxFileBytes = Math.max(1024, options.maxFileBytes ?? 5 * 1024 * 1024);
        this.maxFiles = Math.max(1, options.maxFiles ?? 20);
        this.retentionDays = Math.max(0, options.retentionDays ?? 14);
        this.maxEvents = Math.max(1, options.maxEvents ?? 2000);
    }
    /** Append a batch to the spool. Returns the file that was written. */
    append(batch, now = new Date()) {
        this.ensureDir();
        const file = this.currentFile(now);
        const payload = batch.records.map((record) => JSON.stringify(record)).join("\n") + "\n";
        if (this.shouldRotate(file, payload.length)) {
            this.rotate(file);
        }
        appendFileSync(file, payload, "utf8");
        this.enforceRetention();
        return file;
    }
    /**
     * The spool files, oldest first.
     *
     * The order is the write order, not the name order: the active file of
     * a day holds the newest records, so it comes last inside its day and
     * the eviction of the retention acts on the oldest end of the list.
     */
    list() {
        if (!existsSync(this.dir))
            return [];
        return readdirSync(this.dir)
            .filter((name) => this.generationOf(name) !== null)
            .map((name) => join(this.dir, name))
            .sort((a, b) => this.compareGenerations(a, b));
    }
    /**
     * The generation of a spool file, or null when the name belongs to no
     * spool file.
     */
    generationOf(name) {
        if (!name.startsWith(FILE_PREFIX))
            return null;
        const rest = name.slice(FILE_PREFIX.length);
        const marker = rest.indexOf(FILE_SUFFIX);
        if (marker < 0)
            return null;
        const day = rest.slice(0, marker);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(day))
            return null;
        const suffix = rest.slice(marker + FILE_SUFFIX.length);
        if (suffix === "")
            return { day, rotation: 0 };
        if (!/^\.\d+$/.test(suffix))
            return null;
        return { day, rotation: Number(suffix.slice(1)) };
    }
    /**
     * Compare two spool files by their generation: the older one first.
     *
     * The index is compared as a number, so a suffix above nine keeps its
     * order (`.10` is newer than `.9`).
     */
    compareGenerations(a, b) {
        const left = this.generationOf(basename(a));
        const right = this.generationOf(basename(b));
        if (!left || !right)
            return 0;
        if (left.day !== right.day)
            return left.day < right.day ? -1 : 1;
        return right.rotation - left.rotation;
    }
    /** Read the records of a spool file. */
    read(file) {
        if (!existsSync(file))
            return [];
        const content = readFileSync(file, "utf8");
        const records = [];
        for (const line of content.split("\n")) {
            const trimmed = line.trim();
            if (!trimmed)
                continue;
            try {
                records.push(JSON.parse(trimmed));
            }
            catch {
                // A truncated last line is expected after a crash; skip it.
            }
        }
        return records;
    }
    /** Delete a spool file after it was shipped. */
    remove(file) {
        try {
            rmSync(file, { force: true });
        }
        catch {
            // Nothing to do - the file stays and is retried later.
        }
    }
    ensureDir() {
        if (!existsSync(this.dir)) {
            mkdirSync(this.dir, { recursive: true });
        }
    }
    currentFile(now) {
        const day = now.toISOString().slice(0, 10);
        return join(this.dir, `${FILE_PREFIX}${day}${FILE_SUFFIX}`);
    }
    shouldRotate(file, incomingBytes) {
        if (!existsSync(file))
            return false;
        try {
            return statSync(file).size + incomingBytes > this.maxFileBytes;
        }
        catch {
            return false;
        }
    }
    rotate(file) {
        for (let index = 1; index <= this.maxFiles; index++) {
            const candidate = `${file}.${index}`;
            if (!existsSync(candidate)) {
                renameSync(file, candidate);
                return;
            }
        }
    }
    /**
     * Apply the retention of the spool.
     *
     * The retention runs before the replay as well: a file that expired
     * during an outage must not be uploaded after the reconnect, even when
     * nothing was written to the spool in between.
     *
     * The two limits mean one thing each: the retention days govern the
     * age of a file (the moment it was written last), and the bound of the
     * events governs the number of events of the spool.
     */
    prune(now = new Date()) {
        this.enforceRetention(now);
    }
    enforceRetention(now = new Date()) {
        this.dropExpiredFiles(now);
        this.dropExpiredEvents();
        const files = this.list();
        const extra = files.length - this.maxFiles;
        for (let i = 0; i < extra; i++) {
            this.remove(files[i]);
        }
    }
    /**
     * Drop the files of the spool that waited longer than the retention.
     */
    dropExpiredFiles(now = new Date()) {
        if (this.retentionDays <= 0)
            return;
        const cutoff = now.getTime() - this.retentionDays * 24 * 60 * 60 * 1000;
        for (const file of this.list()) {
            try {
                if (statSync(file).mtimeMs <= cutoff)
                    this.remove(file);
            }
            catch {
                // The file is gone or unreadable: nothing to keep.
            }
        }
    }
    /**
     * Drop the oldest events of the spool when the bound is reached.
     *
     * The files hold one record per line and the oldest file holds the
     * oldest records: the records are dropped from the oldest file first,
     * so the newest events are the ones that survive.
     */
    dropExpiredEvents() {
        const files = this.list();
        let events = 0;
        for (const file of files) {
            events += this.countRecords(file);
        }
        let excess = events - this.maxEvents;
        if (excess <= 0)
            return;
        for (const file of files) {
            if (excess <= 0)
                break;
            const records = this.read(file);
            if (records.length === 0)
                continue;
            const dropped = Math.min(excess, records.length);
            const kept = records.slice(dropped);
            excess -= dropped;
            if (kept.length === 0) {
                this.remove(file);
                continue;
            }
            // The rewrite is atomic: a crash leaves the old file, so the
            // events of the spool are never lost by a trim. The receiver
            // trims its files the same way.
            const temp = `${file}.trim.tmp`;
            try {
                writeFileSync(temp, `${kept.map((record) => JSON.stringify(record)).join("\n")}\n`, "utf8");
                renameSync(temp, file);
            }
            catch {
                try {
                    rmSync(temp, { force: true });
                }
                catch {
                    // The temporary file is gone already.
                }
                // The file cannot be rewritten: it stays as it is.
            }
        }
    }
    /**
     * The number of records of a spool file.
     */
    countRecords(file) {
        try {
            const content = readFileSync(file, "utf8");
            let count = 0;
            for (const line of content.split("\n")) {
                if (line.trim())
                    count += 1;
            }
            return count;
        }
        catch {
            return 0;
        }
    }
}
//# sourceMappingURL=spool.js.map