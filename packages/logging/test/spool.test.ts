import { afterEach, describe, expect, test } from "bun:test";
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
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

/**
 * A batch whose records are big enough to fill a file, so that the next
 * append rotates the file - even after the retention shrank the file to a
 * single record.
 */
function bigBatch(count: number, tag: string): LogBatch {
	return batch(
		Array.from({ length: count }, (_, index) => `${tag}-${index}-${"x".repeat(600)}`),
	);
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

	test("the event cap keeps the newest event after a same-day rotation", () => {
		const dir = tempDir();
		const spool = new LogSpool({ dir, maxFileBytes: 1024, maxEvents: 1 });
		spool.append(bigBatch(10, "old"));
		spool.append(bigBatch(1, "new"));

		const records = spool.list().flatMap((file) => spool.read(file));
		expect(records).toHaveLength(1);
		expect(records[0].event.startsWith("new")).toBe(true);
	});

	test("the event cap keeps the newest events across several rotations", () => {
		const dir = tempDir();
		const spool = new LogSpool({ dir, maxFileBytes: 1024, maxEvents: 3 });
		for (let round = 0; round < 4; round++) {
			spool.append(bigBatch(4, `round-${round}`));
		}

		const records = spool.list().flatMap((file) => spool.read(file));
		expect(records).toHaveLength(3);
		expect(records[records.length - 1].event.startsWith("round-3")).toBe(true);
	});

	test("the rotation suffixes above nine keep their order", () => {
		const dir = tempDir();
		const spool = new LogSpool({ dir });
		const day = "2026-12-12";
		for (let index = 0; index <= 12; index++) {
			const name =
				index === 0
					? `logs-spool-${day}.ndjson`
					: `logs-spool-${day}.ndjson.${index}`;
			writeFileSync(join(dir, name), `${JSON.stringify(record(`e-${index}`))}\n`, "utf8");
		}

		const names = spool.list().map((file) => basename(file));
		expect(names[0]).toBe(`logs-spool-${day}.ndjson.12`);
		expect(names[1]).toBe(`logs-spool-${day}.ndjson.11`);
		expect(names[names.length - 1]).toBe(`logs-spool-${day}.ndjson`);
	});

	test("a rewrite that fails leaves the file as it was", () => {
		const dir = tempDir();
		const spool = new LogSpool({ dir, maxEvents: 2 });
		const file = spool.append(batch(["one", "two", "three"]));
		// The temporary file of the rewrite cannot be written: the rewrite
		// fails, and the events of the file stay as they were. The rewrite
		// is atomic, so a failing write never truncates the file.
		mkdirSync(`${file}.trim.tmp`);
		try {
			spool.append(batch(["four"]));
			expect(spool.read(file).length).toBe(3);
		} finally {
			rmSync(`${file}.trim.tmp`, { recursive: true, force: true });
		}
	});

	test("a trimmed file leaves no temporary file behind", () => {
		const dir = tempDir();
		const spool = new LogSpool({ dir, maxEvents: 2 });
		spool.append(batch(["one", "two", "three"]));

		spool.append(batch(["four"]));

		const files = readdirSync(dir);
		expect(files.filter((name) => name.endsWith(".tmp"))).toEqual([]);
		expect(files.length).toBe(1);
	});

	test("the file cap keeps the newest files", () => {
		const dir = tempDir();
		const spool = new LogSpool({ dir, maxFiles: 2 });
		for (const day of ["2026-12-09", "2026-12-10", "2026-12-11"]) {
			writeFileSync(
				join(dir, `logs-spool-${day}.ndjson`),
				`${JSON.stringify(record(day))}\n`,
				"utf8",
			);
		}

		spool.append(batch(["fresh"]));

		const names = spool.list().map((file) => basename(file));
		expect(names).toHaveLength(2);
		expect(names.some((name) => name.includes("2026-12-09"))).toBe(false);
		expect(names[names.length - 1]).toContain(new Date().toISOString().slice(0, 10));
	});
});
