import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LogShipper } from "../src/shipper.js";
import { LogSpool } from "../src/spool.js";
import { LogTransportRefusal } from "../src/transports/refusal.js";
import { createWebhookTransport } from "../src/transports/webhook.js";
import type { LogBatch, LogRecord, LogTransport } from "../src/types.js";
import { LOG_SCHEMA_VERSION } from "../src/types.js";

const created: string[] = [];

function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "log-shipper-"));
	created.push(dir);
	return dir;
}

function recorder(): { transport: LogTransport; batches: LogBatch[]; fail: boolean } {
	const batches: LogBatch[] = [];
	const state = {
		batches,
		fail: false,
		transport: {
			name: "recorder",
			async send(batch: LogBatch): Promise<void> {
				if (state.fail) throw new Error("transport down");
				batches.push(batch);
			},
		} as LogTransport,
	};
	return state;
}

/**
 * A record as the spool holds it: one JSON object per line.
 */
function record(event: string): LogRecord {
	return {
		ts: new Date().toISOString(),
		level: "info",
		source: "test",
		event,
		schemaVersion: LOG_SCHEMA_VERSION,
	};
}

afterEach(() => {
	while (created.length > 0) {
		rmSync(created.pop() as string, { recursive: true, force: true });
	}
});

describe("LogShipper", () => {
	test("ships buffered records through the transport", async () => {
		const transport = recorder();
		const shipper = new LogShipper({ transports: [transport.transport], flushIntervalMs: 0 });

		shipper.info("unit", "service.started", "hello");
		await shipper.flush();

		expect(transport.batches).toHaveLength(1);
		expect(transport.batches[0].records[0].event).toBe("service.started");
		expect(shipper.getStats().shipped).toBe(1);
	});

	test("falls back to the next transport when the first one fails", async () => {
		const failing = recorder();
		failing.fail = true;
		const working = recorder();
		const shipper = new LogShipper({
			transports: [failing.transport, working.transport],
			flushIntervalMs: 0,
		});

		shipper.info("unit", "service.started");
		await shipper.flush();

		expect(working.batches).toHaveLength(1);
		expect(shipper.getStats().errors.recorder).toBe("transport down");
	});

	test("spools the batch when every transport fails", async () => {
		const failing = recorder();
		failing.fail = true;
		const dir = tempDir();
		const spool = new LogSpool({ dir });
		const shipper = new LogShipper({
			transports: [failing.transport],
			spool,
			flushIntervalMs: 0,
		});

		shipper.info("unit", "service.started");
		await shipper.flush();

		expect(spool.list()).toHaveLength(1);
		expect(shipper.getStats().spooled).toBe(1);
	});

	test("drains the spool on the next successful flush", async () => {
		const failing = recorder();
		failing.fail = true;
		const dir = tempDir();
		const spool = new LogSpool({ dir });
		const shipper = new LogShipper({
			transports: [failing.transport],
			spool,
			flushIntervalMs: 0,
		});

		shipper.info("unit", "service.first");
		await shipper.flush();
		expect(spool.list()).toHaveLength(1);

		failing.fail = false;
		await shipper.flush();

		expect(spool.list()).toHaveLength(0);
		expect(failing.batches).toHaveLength(1);
		expect(failing.batches[0].records[0].event).toBe("service.first");
	});

	test("keeps a batch the receiver refused for a moment in the spool", async () => {
		const dir = tempDir();
		const spool = new LogSpool({ dir });
		const busy: LogTransport = {
			name: "busy",
			async send(): Promise<void> {
				// The queue of the receiver is full: the batch may be sent
				// again later.
				throw new LogTransportRefusal(503, "the queue is full");
			},
		};
		const shipper = new LogShipper({ transports: [busy], spool, flushIntervalMs: 0 });

		shipper.info("unit", "service.started");
		await shipper.flush();

		expect(spool.list()).toHaveLength(1);
		expect(shipper.getStats().spooled).toBe(1);
		expect(shipper.getStats().dropped).toBe(0);
	});

	test("drops a batch the receiver refused for good", async () => {
		const dir = tempDir();
		const spool = new LogSpool({ dir });
		const tooLarge: LogTransport = {
			name: "too-large",
			async send(): Promise<void> {
				// The batch can never be uploaded: retrying it would block
				// the spool for ever.
				throw new LogTransportRefusal(413, "the batch is too big");
			},
		};
		const shipper = new LogShipper({ transports: [tooLarge], spool, flushIntervalMs: 0 });

		shipper.info("unit", "service.started");
		await shipper.flush();

		expect(spool.list()).toHaveLength(0);
		expect(shipper.getStats().spooled).toBe(0);
		expect(shipper.getStats().dropped).toBe(1);
	});

	test("the answer of the receiver that refuses for good drops the batch", async () => {
		const dir = tempDir();
		const spool = new LogSpool({ dir });
		// The receiver answers 413: the batch can never be uploaded.
		const receiver = createWebhookTransport({
			url: "http://127.0.0.1:1/api/logs",
			fetchImpl: (async () =>
				new Response(JSON.stringify({ error: "too large", code: "batch_too_large" }), {
					status: 413,
					headers: { "Content-Type": "application/json" },
				})) as unknown as typeof fetch,
		});
		const shipper = new LogShipper({ transports: [receiver], spool, flushIntervalMs: 0 });

		shipper.info("unit", "service.started");
		await shipper.flush();

		expect(spool.list()).toHaveLength(0);
		expect(shipper.getStats().dropped).toBe(1);
	});

	test("the drain continues after a batch that was refused for good", async () => {
		const dir = tempDir();
		const spool = new LogSpool({ dir });
		const refused = join(dir, "logs-spool-2026-12-01.ndjson");
		writeFileSync(refused, `${JSON.stringify(record("refused"))}\n`, "utf8");
		const accepted = join(dir, "logs-spool-2026-12-02.ndjson");
		writeFileSync(accepted, `${JSON.stringify(record("accepted"))}\n`, "utf8");

		const transport = recorder();
		const picky: LogTransport = {
			name: "picky",
			async send(batch: LogBatch): Promise<void> {
				if (batch.records.some((entry) => entry.event === "refused")) {
					throw new LogTransportRefusal(413, "the batch is too big");
				}
				await transport.transport.send(batch);
			},
		};
		const shipper = new LogShipper({ transports: [picky], spool, flushIntervalMs: 0 });

		await shipper.flush();

		// The refused file is gone and the later file was uploaded.
		expect(spool.list()).not.toContain(refused);
		const events = transport.batches.flatMap((batch) =>
			batch.records.map((entry) => entry.event),
		);
		expect(events).toContain("accepted");
	});

	test("does not upload a file that expired during the outage", async () => {
		const transport = recorder();
		const dir = tempDir();
		const spool = new LogSpool({ dir, retentionDays: 14 });

		const expired = join(dir, "logs-spool-2026-12-07.ndjson");
		writeFileSync(expired, `${JSON.stringify(record("expired"))}\n`, "utf8");
		const old = new Date(Date.now() - 20 * 24 * 60 * 60 * 1000);
		utimesSync(expired, old, old);

		const fresh = join(dir, "logs-spool-2026-12-11.ndjson");
		writeFileSync(fresh, `${JSON.stringify(record("fresh"))}\n`, "utf8");

		const shipper = new LogShipper({
			transports: [transport.transport],
			spool,
			flushIntervalMs: 0,
		});

		// The reconnect: the transport works again, and nothing was written
		// to the spool in between.
		await shipper.flush();

		const events = transport.batches.flatMap((batch) =>
			batch.records.map((entry) => entry.event),
		);
		expect(events).not.toContain("expired");
		expect(events).toContain("fresh");
		expect(spool.list()).not.toContain(expired);
	});

	test("redacts secrets before shipping", async () => {
		const transport = recorder();
		const shipper = new LogShipper({ transports: [transport.transport], flushIntervalMs: 0 });

		shipper.info("unit", "service.login", "token=super-secret-value", { apiKey: "sk-should-not-ship" });
		await shipper.flush();

		const serialized = JSON.stringify(transport.batches[0]);
		expect(serialized).not.toContain("super-secret-value");
		expect(serialized).not.toContain("sk-should-not-ship");
	});

	test("never throws when a producer passes junk", () => {
		const shipper = new LogShipper({ transports: [], flushIntervalMs: 0 });
		expect(() => shipper.log({ level: "info", source: "unit", event: "x", error: "boom" })).not.toThrow();
	});

	test("flushSync spools the remaining records", () => {
		const dir = tempDir();
		const spool = new LogSpool({ dir });
		const shipper = new LogShipper({ transports: [], spool, flushIntervalMs: 0 });

		shipper.info("unit", "service.exit");
		shipper.flushSync();

		expect(spool.list()).toHaveLength(1);
	});

	test("sampling drops debug records below the level", async () => {
		const transport = recorder();
		const shipper = new LogShipper({
			transports: [transport.transport],
			flushIntervalMs: 0,
			sampling: { minLevel: "info", sampleRate: 0 },
		});

		shipper.debug("unit", "service.noisy");
		shipper.info("unit", "service.important");
		await shipper.flush();

		expect(transport.batches[0].records).toHaveLength(1);
		expect(transport.batches[0].records[0].event).toBe("service.important");
	});
});
