import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LogSpool } from "../src/spool.js";
import type { LogBatch, LogRecord } from "../src/types.js";
import { LOG_SCHEMA_VERSION } from "../src/types.js";

const created: string[] = [];

function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "log-spool-"));
	created.push(dir);
	return dir;
}

function record(event: string): LogRecord {
	return {
		ts: "2026-10-24T00:00:00.000Z",
		level: "info",
		source: "test",
		event,
	};
}

function batch(events: string[]): LogBatch {
	return {
		schemaVersion: LOG_SCHEMA_VERSION,
		batchId: "batch-1",
		app: "test",
		installationId: "11111111-2222-3333-4444-555555555555",
		hostLabel: "localhost",
		sentAt: new Date().toISOString(),
		records: events.map(record),
	};
}

afterEach(() => {
	while (created.length > 0) {
		rmSync(created.pop() as string, { recursive: true, force: true });
	}
});

describe("LogSpool", () => {
	test("writes and reads NDJSON", () => {
		const dir = tempDir();
		const spool = new LogSpool({ dir });
		const file = spool.append(batch(["a", "b"]));

		const records = spool.read(file);
		expect(records).toHaveLength(2);
		expect(records[0].event).toBe("a");
	});

	test("lists spool files", () => {
		const dir = tempDir();
		const spool = new LogSpool({ dir });
		spool.append(batch(["a"]));
		expect(spool.list()).toHaveLength(1);
	});

	test("removes a spool file", () => {
		const dir = tempDir();
		const spool = new LogSpool({ dir });
		const file = spool.append(batch(["a"]));
		spool.remove(file);
		expect(spool.list()).toHaveLength(0);
	});

	test("rotates when the file would exceed the size limit", () => {
		const dir = tempDir();
		const spool = new LogSpool({ dir, maxFileBytes: 1024 });
		const payload = batch(Array.from({ length: 40 }, (_, i) => `event-${i}`));
		spool.append(payload);
		spool.append(payload);

		const files = spool.list();
		expect(files.length).toBeGreaterThan(1);
	});

	test("enforces the retention limit", () => {
		const dir = tempDir();
		const spool = new LogSpool({ dir, maxFileBytes: 1024, maxFiles: 2 });
		const payload = batch(Array.from({ length: 40 }, (_, i) => `event-${i}`));
		for (let i = 0; i < 6; i++) spool.append(payload);

		expect(spool.list().length).toBeLessThanOrEqual(3);
	});

	test("keeps the file readable as plain NDJSON", () => {
		const dir = tempDir();
		const spool = new LogSpool({ dir });
		const file = spool.append(batch(["a"]));
		expect(statSync(file).size).toBeGreaterThan(0);
	});

	test("drops a file that waited longer than the retention", () => {
		const dir = tempDir();
		const spool = new LogSpool({ dir, retentionDays: 14 });
		const old = join(dir, "logs-spool-2026-01-01.ndjson");
		writeFileSync(old, `${JSON.stringify(record("old"))}\n`, "utf8");
		const oldTime = new Date(Date.now() - 20 * 24 * 60 * 60 * 1000);
		utimesSync(old, oldTime, oldTime);

		spool.append(batch(["fresh"]));

		expect(spool.list()).not.toContain(old);
	});

	test("keeps a file that is inside the retention", () => {
		const dir = tempDir();
		const spool = new LogSpool({ dir, retentionDays: 14 });
		const recent = join(dir, "logs-spool-2026-12-10.ndjson");
		writeFileSync(recent, `${JSON.stringify(record("recent"))}\n`, "utf8");
		const recentTime = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
		utimesSync(recent, recentTime, recentTime);

		spool.append(batch(["fresh"]));

		expect(spool.list()).toContain(recent);
	});

	test("the default retention is 14 days", () => {
		const dir = tempDir();
		const spool = new LogSpool({ dir });
		const old = join(dir, "logs-spool-2026-01-01.ndjson");
		writeFileSync(old, `${JSON.stringify(record("old"))}\n`, "utf8");
		const oldTime = new Date(Date.now() - 15 * 24 * 60 * 60 * 1000);
		utimesSync(old, oldTime, oldTime);

		spool.append(batch(["fresh"]));

		expect(spool.list()).not.toContain(old);
	});

	test("drops the oldest events when the bound of the events is reached", () => {
		const dir = tempDir();
		const spool = new LogSpool({ dir, maxEvents: 3 });
		spool.append(batch(["a", "b"]));
		spool.append(batch(["c", "d"]));

		const records = spool.list().flatMap((file) => spool.read(file));
		expect(records).toHaveLength(3);
		expect(records.map((record) => record.event)).toEqual(["b", "c", "d"]);
	});

	test("keeps every event when the bound is not reached", () => {
		const dir = tempDir();
		const spool = new LogSpool({ dir, maxEvents: 10 });
		spool.append(batch(["a", "b"]));
		spool.append(batch(["c", "d"]));

		const records = spool.list().flatMap((file) => spool.read(file));
		expect(records.map((record) => record.event)).toEqual(["a", "b", "c", "d"]);
	});
});
