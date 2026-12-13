import { afterEach, describe, expect, test } from "bun:test";
import {
	mkdtempSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LogOutbox } from "../src/server/outbox.js";
import { LogIndexStore } from "../src/server/index-store.js";
import { IncidentStore } from "../src/server/incident-store.js";
import {
	DEFAULT_SERVER_RETENTION,
	pruneLogDirectory,
	resolveServerRetention,
	trimLogFile,
} from "../src/server/retention.js";
import type { OutboxBatch } from "../src/server/outbox.js";
import type { LogIncident } from "../src/server/incident-store.js";

const created: string[] = [];

function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "log-server-retention-"));
	created.push(dir);
	return dir;
}

const DAY_MS = 24 * 60 * 60 * 1000;

function limits(overrides: Partial<typeof DEFAULT_SERVER_RETENTION> = {}) {
	return { ...DEFAULT_SERVER_RETENTION, ...overrides };
}

/** A file with a given age in days. */
function writeAged(path: string, content: string, ageDays: number): void {
	writeFileSync(path, content);
	const when = new Date(Date.now() - ageDays * DAY_MS);
	utimesSync(path, when, when);
}

function payload(batchId: string, records: number): OutboxBatch {
	return {
		tenantId: "tenant-a",
		installationId: "11111111-2222-3333-4444-555555555555",
		batchId,
		app: "test",
		hostLabel: "localhost",
		sentAt: new Date().toISOString(),
		records: Array.from({ length: records }, (_unused, index) => ({
			ts: new Date().toISOString(),
			level: "info" as const,
			source: "test",
			event: `event-${index}`,
		})),
	};
}

afterEach(() => {
	while (created.length > 0) {
		const dir = created.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe("the resolution of the bounds of the receiver", () => {
	test("the approved values are the defaults", () => {
		expect(resolveServerRetention({})).toEqual({
			retentionDays: 14,
			maxFiles: 20,
			maxFileBytes: 5242880,
			maxEntries: 2000,
		});
	});

	test("the four approved variables are read", () => {
		const resolved = resolveServerRetention({
			PI_LOG_ARCHIVE_RETENTION_DAYS: "30",
			PI_LOG_ARCHIVE_MAX_FILES: "7",
			PI_LOG_ARCHIVE_MAX_FILE_BYTES: "1024",
			PI_LOG_SPOOL_MAX_EVENTS: "11",
		});
		expect(resolved).toEqual({
			retentionDays: 30,
			maxFiles: 7,
			maxFileBytes: 1024,
			maxEntries: 11,
		});
	});

	test("a value that is not a number falls back to the default", () => {
		const resolved = resolveServerRetention({ PI_LOG_ARCHIVE_MAX_FILES: "many" });
		expect(resolved.maxFiles).toBe(DEFAULT_SERVER_RETENTION.maxFiles);
	});
});

describe("the pruning of a directory of the receiver", () => {
	test("a file that is older than the retention expires", () => {
		const dir = tempDir();
		writeAged(join(dir, "old.ndjson"), "{\"a\":1}\n", 30);
		writeAged(join(dir, "new.ndjson"), "{\"b\":2}\n", 1);
		const result = pruneLogDirectory(dir, limits());
		expect(result.removedFiles).toBe(1);
		expect(readdirSync(dir)).toEqual(["new.ndjson"]);
	});

	test("the newest files survive the cap on the number of files", () => {
		const dir = tempDir();
		for (let index = 0; index < 5; index++) {
			writeAged(join(dir, `file-${index}.ndjson`), `{"i":${index}}\n`, 5 - index);
		}
		const result = pruneLogDirectory(dir, limits({ maxFiles: 2 }));
		expect(result.removedFiles).toBe(3);
		expect(readdirSync(dir).sort()).toEqual(["file-3.ndjson", "file-4.ndjson"]);
	});

	test("a file that is too big is trimmed and keeps its newest lines", () => {
		const dir = tempDir();
		const lines = Array.from({ length: 40 }, (_unused, index) => `{"i":${index},"pad":"xxxx"}`);
		writeFileSync(join(dir, "big.ndjson"), `${lines.join("\n")}\n`);
		const result = pruneLogDirectory(dir, limits({ maxFileBytes: 200 }));
		expect(result.trimmedFiles).toBe(1);
		const kept = readFileSync(join(dir, "big.ndjson"), "utf8").trim().split("\n");
		expect(kept.length).toBeLessThan(40);
		// The newest line survives the trim.
		expect(kept[kept.length - 1]).toContain('"i":39');
	});

	test("the newest events survive the cap on the number of events", () => {
		const dir = tempDir();
		const lines = Array.from({ length: 30 }, (_unused, index) => `{"i":${index}}`);
		writeFileSync(join(dir, "events.ndjson"), `${lines.join("\n")}\n`);
		const result = pruneLogDirectory(dir, limits({ maxEntries: 10 }));
		expect(result.removedEntries).toBe(20);
		const kept = readFileSync(join(dir, "events.ndjson"), "utf8").trim().split("\n");
		expect(kept.length).toBe(10);
		expect(kept[kept.length - 1]).toContain('"i":29');
	});

	test("a subdirectory is pruned as well", () => {
		const dir = tempDir();
		const nested = join(dir, "tenant-a");
		mkdirSync(nested, { recursive: true });
		writeAged(join(nested, "old.ndjson"), "{\"a\":1}\n", 30);
		const result = pruneLogDirectory(dir, limits());
		expect(result.removedFiles).toBe(1);
		expect(readdirSync(nested)).toEqual([]);
	});
});

describe("the outbox of the receiver", () => {
	test("an accepted batch never expires", () => {
		const dir = tempDir();
		const outbox = new LogOutbox({ dir, limits: limits({ retentionDays: 7 }) });
		outbox.enqueue(payload("batch-old", 1));
		const pending = join(dir, "pending");
		const name = readdirSync(pending).find(
			(candidate) => candidate.endsWith(".json") && !candidate.endsWith(".meta.json"),
		)!;
		const file = join(pending, name);
		const when = new Date(Date.now() - 30 * DAY_MS);
		utimesSync(file, when, when);
		// The batch was accepted, so the age of the file never removes it:
		// the client was told that the batch is durable.
		outbox.prune(Date.now());
		expect(outbox.listPending().length).toBe(1);
	});

	test("the accepted batches survive the cap on the number of files", () => {
		const dir = tempDir();
		const outbox = new LogOutbox({ dir, limits: limits({ maxFiles: 2 }) });
		for (let index = 0; index < 4; index++) {
			outbox.enqueue(payload(`batch-${index}`, 1));
		}
		outbox.prune(Date.now());
		// The queue refuses the new batch instead of dropping an accepted
		// one, so the first two are the ones that stay.
		const pending = outbox.listPending();
		expect(pending.length).toBe(2);
		expect(pending.map((entry) => entry.batch.batchId)).toEqual(["batch-0", "batch-1"]);
	});

	test("a queue that holds too many events refuses the new batch", () => {
		const dir = tempDir();
		const outbox = new LogOutbox({ dir, limits: limits({ maxEntries: 5 }) });
		expect(outbox.enqueue(payload("batch-old", 4)).accepted).toBe(true);
		const refused = outbox.enqueue(payload("batch-new", 4));
		expect(refused.accepted).toBe(false);
		expect(refused.reason).toBe("queue_full");
		const pending = outbox.listPending();
		expect(pending.length).toBe(1);
		expect(pending[0].batch.batchId).toBe("batch-old");
	});

	test("a payload that is too big is refused at the admission", () => {
		const dir = tempDir();
		const outbox = new LogOutbox({ dir, limits: limits({ maxFileBytes: 64 }) });
		const refused = outbox.enqueue(payload("batch-big", 50));
		expect(refused.accepted).toBe(false);
		expect(refused.reason).toBe("too_large");
		expect(outbox.listPending().length).toBe(0);
	});
});

describe("the index and the incidents of the receiver", () => {
	test("the index is bounded", () => {
		const dir = tempDir();
		const index = new LogIndexStore({ dir, limits: limits({ maxFiles: 1 }), pruneIntervalMs: 0 });
		index.append(payload("batch-1", 1));
		writeAged(join(dir, "tenant-a", "2000-01-01.ndjson"), '{"a":1}\n', 90);
		index.append(payload("batch-2", 1));
		const files = readdirSync(join(dir, "tenant-a"));
		expect(files.length).toBeLessThanOrEqual(1);
	});

	test("the incidents are bounded", () => {
		const dir = tempDir();
		const store = new IncidentStore({ dir, limits: limits({ maxFiles: 1 }), pruneIntervalMs: 0 });
		const incident = {
			fingerprint: "fingerprint-1",
			tenantId: "tenant-a",
			firstSeenAt: new Date().toISOString(),
			lastSeenAt: new Date().toISOString(),
			count: 1,
			severity: "warn",
			source: "test",
			event: "test.event",
		} as unknown as LogIncident;
		store.append([incident]);
		writeAged(join(dir, "tenant-a", "incidents-2000-01-01.ndjson"), '{"a":1}\n', 90);
		store.append([incident]);
		const files = readdirSync(join(dir, "tenant-a"));
		expect(files.length).toBeLessThanOrEqual(1);
	});
});

describe("the trimming of a file", () => {
	test("a file inside the bound is not rewritten", () => {
		const dir = tempDir();
		const file = join(dir, "small.ndjson");
		writeFileSync(file, '{"a":1}\n');
		const before = statSync(file).mtimeMs;
		expect(trimLogFile(file, 1024)).toBe(false);
		expect(statSync(file).mtimeMs).toBe(before);
	});
});
