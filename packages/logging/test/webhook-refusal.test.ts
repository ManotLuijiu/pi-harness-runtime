/**
 * The refusal of the webhook transport.
 *
 * The receiver answers with a status. A status that names a moment of the
 * receiver (the queue is full, the service is down) is retryable, so the
 * batch stays in the spool of the client. A status that names the batch
 * itself (the batch is too big for the receiver) is permanent, so the
 * client drops it instead of retrying it for ever.
 *
 * The transport keeps the status in the error, so the shipper can tell the
 * two apart.
 */

import { describe, expect, test } from "bun:test";
import { createWebhookTransport } from "../src/transports/webhook.js";
import { isPermanentRefusal, LogTransportRefusal } from "../src/transports/refusal.js";
import { LOG_SCHEMA_VERSION, type LogBatch } from "../src/types.js";

const BATCH: LogBatch = {
	schemaVersion: LOG_SCHEMA_VERSION,
	batchId: "batch-1",
	app: "test",
	installationId: "11111111-2222-3333-4444-555555555555",
	hostLabel: "localhost",
	sentAt: new Date().toISOString(),
	records: [
		{
			ts: new Date().toISOString(),
			level: "info",
			source: "test",
			event: "test.event",
		},
	],
};

/** A transport whose receiver answers with a status. */
function transportWithStatus(status: number) {
	return createWebhookTransport({
		url: "http://127.0.0.1:1/api/logs",
		fetchImpl: (async () =>
			new Response(JSON.stringify({ error: "no" }), {
				status,
				headers: { "Content-Type": "application/json" },
			})) as unknown as typeof fetch,
	});
}

describe("the refusal of the webhook transport", () => {
	test("a full queue is a retryable refusal", async () => {
		const transport = transportWithStatus(503);
		try {
			await transport.send(BATCH);
			throw new Error("the transport should have refused the batch");
		} catch (error) {
			expect(error).toBeInstanceOf(LogTransportRefusal);
			expect((error as LogTransportRefusal).status).toBe(503);
			expect((error as LogTransportRefusal).retryable).toBe(true);
			expect(isPermanentRefusal(error)).toBe(false);
		}
	});

	test("a batch that is too big is a permanent refusal", async () => {
		const transport = transportWithStatus(413);
		try {
			await transport.send(BATCH);
			throw new Error("the transport should have refused the batch");
		} catch (error) {
			expect(error).toBeInstanceOf(LogTransportRefusal);
			expect((error as LogTransportRefusal).status).toBe(413);
			expect((error as LogTransportRefusal).retryable).toBe(false);
			expect(isPermanentRefusal(error)).toBe(true);
		}
	});

	test("a refused credential keeps the evidence in the spool", async () => {
		const transport = transportWithStatus(401);
		try {
			await transport.send(BATCH);
			throw new Error("the transport should have refused the batch");
		} catch (error) {
			expect((error as LogTransportRefusal).retryable).toBe(true);
			expect(isPermanentRefusal(error)).toBe(false);
		}
	});

	test("a refused schema keeps the evidence in the spool", async () => {
		// The schema of a receiver is a moment of that receiver, not a
		// verdict about the batch: the batch may be accepted later, so it
		// is kept. The status that is a verdict about the batch itself is
		// the one of a batch that is too big.
		for (const status of [400, 422]) {
			const transport = transportWithStatus(status);
			try {
				await transport.send(BATCH);
				throw new Error("the transport should have refused the batch");
			} catch (error) {
				expect(error).toBeInstanceOf(LogTransportRefusal);
				expect((error as LogTransportRefusal).status).toBe(status);
				expect((error as LogTransportRefusal).retryable).toBe(true);
				expect(isPermanentRefusal(error)).toBe(false);
			}
		}
	});

	test("a network error is not a refusal", () => {
		expect(isPermanentRefusal(new Error("the network is down"))).toBe(false);
	});
});
