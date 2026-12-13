/**
 * The admission of the queue of the receiver.
 *
 * The queue of a receiver holds the batches it accepted. An accepted batch
 * is evidence: the client was told that the batch is durable, so the
 * receiver may not drop it to make room. The rules are therefore:
 *
 *   - a batch that the receiver accepted stays in the queue until the
 *     destination acknowledges it, even when the upload fails;
 *   - a queue that is full refuses the new batch with a retryable answer
 *     instead of evicting an accepted batch;
 *   - a batch that can never be uploaded is refused for good, so the client
 *     does not retry it forever.
 *
 * The regressions below pin those rules. They fail against the code that
 * dropped the accepted batches, so they prove the repair and not only the
 * new path.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	LogCredentialStore,
	LogIndexStore,
	LogIngestService,
	LogOutbox,
	LogOutboxWorker,
	ReceiverRetentionWorker,
	createReceiverStores,
	hashToken,
} from "../src/server/index.js";
import { DEFAULT_SERVER_RETENTION } from "../src/server/retention.js";
import { LOG_SCHEMA_VERSION } from "../src/types.js";
import type { OutboxBatch } from "../src/server/outbox.js";

const created: string[] = [];

function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "log-queue-refusal-"));
	created.push(dir);
	return dir;
}

afterEach(() => {
	while (created.length > 0) {
		rmSync(created.pop() as string, { recursive: true, force: true });
	}
});

const TOKEN = "install-token-1";

function limits(overrides: Partial<typeof DEFAULT_SERVER_RETENTION> = {}) {
	return { ...DEFAULT_SERVER_RETENTION, ...overrides };
}

function payload(batchId: string, records = 1): OutboxBatch {
	return {
		tenantId: "acme",
		installationId: "11111111-2222-3333-4444-555555555555",
		batchId,
		app: "pi-harness",
		appVersion: "1.2.3",
		hostLabel: "localhost",
		sentAt: "2026-10-24T09:00:00.000Z",
		records: Array.from({ length: records }, (_unused, index) => ({
			ts: "2026-10-24T09:00:00.000Z",
			level: "info" as const,
			source: "harness.test",
			event: `event-${index}`,
		})),
	};
}

/** The body of an ingest request. */
function body(batchId: string, records = 1): Record<string, unknown> {
	return {
		schemaVersion: LOG_SCHEMA_VERSION,
		batchId,
		app: "pi-harness",
		appVersion: "1.2.3",
		installationId: "11111111-2222-3333-4444-555555555555",
		sentAt: "2026-10-24T09:00:00.000Z",
		records: Array.from({ length: records }, (_unused, index) => ({
			ts: "2026-10-24T09:00:00.000Z",
			level: "info",
			source: "harness.test",
			event: `event-${index}`,
		})),
	};
}

/** A credential store with one credential that may write. */
function credentials(dir: string): LogCredentialStore {
	const path = join(dir, "log-ingest-credentials.json");
	writeFileSync(
		path,
		JSON.stringify({
			credentials: [
				{
					id: "laptop",
					tenantId: "acme",
					label: "laptop",
					scopes: ["logs:write", "logs:read"],
					tokenHash: hashToken(TOKEN),
					createdAt: "2026-01-01T00:00:00.000Z",
				},
			],
		}),
	);
	return LogCredentialStore.load({
		path,
		env: {},
		keysDir: join(dir, "keys"),
	});
}

describe("the batch the receiver already accepted", () => {
	test("it survives a failed upload cycle", async () => {
		const dir = tempDir();
		const outbox = new LogOutbox({ dir, limits: limits() });
		outbox.enqueue(payload("batch-1", 2));

		// The destination is down: every upload fails.
		const worker = new LogOutboxWorker({
			outbox,
			upload: async () => {
				throw new Error("the destination is unreachable");
			},
		});
		const result = await worker.runOnce();
		expect(result.failed).toBe(1);
		expect(result.uploaded).toBe(0);

		// The batch was accepted, so it is still there.
		expect(outbox.listPending().length).toBe(1);
		expect(outbox.listPending()[0].batch.batchId).toBe("batch-1");

		// The outage lasted longer than the retention: the prune of the
		// queue still keeps the accepted batch, because the client was told
		// that it is durable.
		outbox.prune(Date.now() + 90 * 24 * 60 * 60 * 1000);
		expect(outbox.listPending().length).toBe(1);
		expect(outbox.listPending()[0].batch.batchId).toBe("batch-1");

		// The recovery: the destination answers, and the batch leaves the
		// queue only then. The clock is moved past the backoff of the
		// failed attempt, so the batch is due.
		const recovered = new LogOutboxWorker({
			outbox,
			upload: async () => {},
			now: () => Date.now() + 10 * 60_000,
		});
		const after = await recovered.runOnce();
		expect(after.uploaded).toBe(1);
		expect(outbox.listPending().length).toBe(0);
		expect(readdirSync(join(dir, "done")).length).toBe(1);
	});

	test("it survives the prune of the queue", () => {
		const dir = tempDir();
		const outbox = new LogOutbox({ dir, limits: limits({ retentionDays: 1 }) });
		outbox.enqueue(payload("batch-1", 1));
		outbox.enqueue(payload("batch-2", 1));

		// The prune runs with a clock far in the future: the age of the
		// batches is far beyond the retention.
		outbox.prune(Date.now() + 90 * 24 * 60 * 60 * 1000);

		const pending = outbox.listPending();
		expect(pending.length).toBe(2);
		expect(pending.map((entry) => entry.batch.batchId).sort()).toEqual([
			"batch-1",
			"batch-2",
		]);
	});

	test("it survives the cap on the number of files", () => {
		const dir = tempDir();
		const outbox = new LogOutbox({ dir, limits: limits({ maxFiles: 2 }) });
		for (let index = 0; index < 4; index++) {
			outbox.enqueue(payload(`batch-${index}`, 1));
		}
		outbox.prune(Date.now());

		// The cap does not remove an accepted batch: the queue refuses the
		// new batch instead, so the first two are the ones that stay.
		const pending = outbox.listPending();
		expect(pending.length).toBe(2);
		expect(pending.map((entry) => entry.batch.batchId)).toEqual(["batch-0", "batch-1"]);
	});

	test("the uploaded copies are removed when the receiver holds too many", () => {
		const dir = tempDir();
		const outbox = new LogOutbox({ dir, limits: limits({ maxFiles: 2 }) });
		outbox.enqueue(payload("batch-1", 1));
		outbox.enqueue(payload("batch-2", 1));
		for (const entry of outbox.listPending()) {
			outbox.markUploaded(entry);
		}
		// The queue is free again, so two more batches enter it.
		outbox.enqueue(payload("batch-3", 1));
		outbox.enqueue(payload("batch-4", 1));
		for (const entry of outbox.listPending()) {
			outbox.markUploaded(entry);
		}
		expect(readdirSync(join(dir, "done")).length).toBe(4);

		// Four uploaded copies and a bound of two: the oldest copies go, so
		// the receiver stays inside the bound.
		outbox.prune(Date.now());
		expect(readdirSync(join(dir, "done")).length).toBe(2);
	});
});

describe("the refusal of the queue", () => {
	test("a full queue refuses the new batch and keeps the accepted ones", () => {
		const dir = tempDir();
		const outbox = new LogOutbox({ dir, limits: limits({ maxFiles: 2 }) });
		expect(outbox.enqueue(payload("batch-1", 1)).accepted).toBe(true);
		expect(outbox.enqueue(payload("batch-2", 1)).accepted).toBe(true);

		const refused = outbox.enqueue(payload("batch-3", 1));
		expect(refused.accepted).toBe(false);
		expect(refused.reason).toBe("queue_full");

		// The accepted batches are untouched and the refused one was never
		// written.
		const pending = outbox.listPending();
		expect(pending.length).toBe(2);
		expect(pending.map((entry) => entry.batch.batchId)).toEqual([
			"batch-1",
			"batch-2",
		]);
	});

	test("a queue that holds too many events refuses the new batch", () => {
		const dir = tempDir();
		const outbox = new LogOutbox({ dir, limits: limits({ maxEntries: 5 }) });
		expect(outbox.enqueue(payload("batch-old", 4)).accepted).toBe(true);
		const refused = outbox.enqueue(payload("batch-new", 4));
		expect(refused.accepted).toBe(false);
		expect(refused.reason).toBe("queue_full");
		expect(outbox.listPending().length).toBe(1);
	});

	test("a payload that can never be uploaded is refused for good", () => {
		const dir = tempDir();
		const outbox = new LogOutbox({ dir, limits: limits({ maxFileBytes: 64 }) });
		const refused = outbox.enqueue(payload("batch-big", 50));
		expect(refused.accepted).toBe(false);
		expect(refused.reason).toBe("too_large");
		expect(outbox.listPending().length).toBe(0);
	});

	test("a batch that holds more events than the bound is refused for good", () => {
		const dir = tempDir();
		const outbox = new LogOutbox({ dir, limits: limits({ maxEntries: 5 }) });
		const refused = outbox.enqueue(payload("batch-many-events", 6));
		expect(refused.accepted).toBe(false);
		// The batch can never fit, not even when the queue is empty, so
		// the refusal is permanent and the client drops it.
		expect(refused.reason).toBe("too_large");
		expect(outbox.listPending().length).toBe(0);
	});

	test("the same batch again is accepted as a duplicate", () => {
		const dir = tempDir();
		const outbox = new LogOutbox({ dir, limits: limits() });
		expect(outbox.enqueue(payload("batch-1", 1)).accepted).toBe(true);
		const again = outbox.enqueue(payload("batch-1", 1));
		expect(again.accepted).toBe(true);
		expect(again.duplicate).toBe(true);
	});
});

describe("the answer of the receiver", () => {
	function buildService(limitsOfReceiver = limits()) {
		const dir = tempDir();
		const outbox = new LogOutbox({ dir: join(dir, "outbox"), limits: limitsOfReceiver });
		const index = new LogIndexStore({ dir: join(dir, "index"), limits: limitsOfReceiver });
		const service = new LogIngestService({
			credentials: credentials(dir),
			outbox,
			index,
		});
		return { service, outbox };
	}

	test("a full queue answers 503 with a retryable answer", () => {
		const { service, outbox } = buildService(limits({ maxFiles: 1 }));

		const first = service.ingest(body("batch-1"), TOKEN);
		expect(first.status).toBe(202);

		const second = service.ingest(body("batch-2"), TOKEN);
		expect(second.status).toBe(503);
		expect(second.body).toMatchObject({
			code: "queue_full",
			retryable: true,
		});
		// The refused batch was not written.
		expect(outbox.listPending().length).toBe(1);
	});

	test("a batch that can never be uploaded answers 413", () => {
		const { service, outbox } = buildService(limits({ maxFileBytes: 64 }));

		const result = service.ingest(body("batch-big", 50), TOKEN);
		expect(result.status).toBe(413);
		expect(result.body).toMatchObject({ code: "batch_too_large" });
		expect(outbox.listPending().length).toBe(0);
	});

	test("a batch that holds more events than the bound answers 413", () => {
		const { service, outbox } = buildService(limits({ maxEntries: 5 }));

		const result = service.ingest(body("batch-many-events", 6), TOKEN);
		expect(result.status).toBe(413);
		expect(result.body).toMatchObject({ code: "batch_too_large" });
		expect(outbox.listPending().length).toBe(0);
	});
});

describe("the shared configuration of a receiver", () => {
	test("the stores of the receiver are built with the bounds", () => {
		const dir = tempDir();
		const stores = createReceiverStores({
			outboxDir: join(dir, "outbox"),
			localCopyDir: join(dir, "inbound"),
			indexDir: join(dir, "index"),
			incidentDir: join(dir, "incidents"),
		});
		expect(stores.limits).toEqual(DEFAULT_SERVER_RETENTION);
		expect(stores.outbox).toBeDefined();
		expect(stores.index).toBeDefined();
		expect(stores.incidents).toBeDefined();
	});

	test("the worker of the receiver prunes the queue and the directories", () => {
		const dir = tempDir();
		const stores = createReceiverStores(
			{
				outboxDir: join(dir, "outbox"),
				localCopyDir: join(dir, "inbound"),
				indexDir: join(dir, "index"),
				incidentDir: join(dir, "incidents"),
			},
			limits({ retentionDays: 1, maxFiles: 2 }),
		);
		stores.outbox.enqueue(payload("batch-1", 1));

		// An old file of the inbound copy and a second batch of the queue.
		const inbound = join(dir, "inbound");
		mkdirSync(inbound, { recursive: true });
		const old = join(inbound, "old.ndjson");
		writeFileSync(old, '{"a":1}\n');
		const oldWhen = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
		utimesSync(old, oldWhen, oldWhen);

		const worker = new ReceiverRetentionWorker({
			outbox: stores.outbox,
			dirs: [inbound],
			limits: stores.limits,
		});
		const result = worker.runOnce();

		expect(result.removedFiles).toBe(1);
		expect(readdirSync(inbound)).toEqual([]);
		// The accepted batch of the queue is still there.
		expect(stores.outbox.listPending().length).toBe(1);
	});

	test("the four bounds apply to the receiver of the shared configuration", () => {
		const dir = tempDir();
		// One directory per bound, so the bounds do not hide each other.
		const aged = join(dir, "aged");
		const counted = join(dir, "counted");
		const sized = join(dir, "sized");
		const events = join(dir, "events");
		for (const path of [aged, counted, sized, events]) {
			mkdirSync(path, { recursive: true });
		}
		const stores = createReceiverStores(
			{
				outboxDir: join(dir, "outbox"),
				localCopyDir: aged,
				indexDir: join(dir, "index"),
				incidentDir: join(dir, "incidents"),
			},
			limits({
				retentionDays: 1,
				maxFiles: 2,
				maxFileBytes: 200,
				maxEntries: 10,
			}),
		);

		// The age: a file that is older than the retention.
		writeFileSync(join(aged, "old.ndjson"), '{"a":1}\n');
		const oldWhen = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
		utimesSync(join(aged, "old.ndjson"), oldWhen, oldWhen);
		writeFileSync(join(aged, "new.ndjson"), '{"b":2}\n');

		// The number of files: four files and a bound of two.
		for (let index = 0; index < 4; index++) {
			const file = join(counted, `file-${index}.ndjson`);
			writeFileSync(file, `{"i":${index}}\n`);
			const when = new Date(Date.now() - (5 - index) * 60_000);
			utimesSync(file, when, when);
		}

		// The size of a file: a file that is too big is trimmed.
		const big = join(sized, "big.ndjson");
		const lines = Array.from({ length: 40 }, (_unused, index) => `{"i":${index},"pad":"xxxx"}`);
		writeFileSync(big, `${lines.join("\n")}\n`);

		// The number of events: thirty lines and a bound of ten.
		const manyEvents = join(events, "events.ndjson");
		writeFileSync(
			manyEvents,
			`${Array.from({ length: 30 }, (_unused, index) => `{"i":${index}}`).join("\n")}\n`,
		);

		const worker = new ReceiverRetentionWorker({
			outbox: stores.outbox,
			dirs: [aged, counted, sized, events],
			limits: stores.limits,
		});
		const result = worker.runOnce();

		// The age took the old file.
		expect(result.removedFiles).toBeGreaterThanOrEqual(3);
		expect(readdirSync(aged).sort()).toEqual(["new.ndjson"]);

		// The cap on the number of files keeps the two newest.
		expect(readdirSync(counted).sort()).toEqual(["file-2.ndjson", "file-3.ndjson"]);

		// The file that is too big is trimmed and keeps its newest lines.
		expect(result.trimmedFiles).toBeGreaterThanOrEqual(1);
		expect(statSync(big).size).toBeLessThanOrEqual(200);
		expect(readFileSync(big, "utf8")).toContain('"i":39');

		// The number of events: the newest ten lines survive.
		const kept = readFileSync(manyEvents, "utf8").trim().split("\n");
		expect(kept.length).toBe(10);
		expect(kept[kept.length - 1]).toContain('"i":29');
	});
});
