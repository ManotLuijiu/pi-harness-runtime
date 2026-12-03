/**
 * The pilot of the trace of the session.
 *
 * The pilot runs the WHOLE path of the trace against a loopback receiver
 * that behaves like the own server of the owner:
 *
 *   producer -> redact -> local archive -> ship -> authenticate -> accept
 *
 * Nothing leaves the machine: the receiver is a server of the test on
 * 127.0.0.1, it demands a bearer token, and it answers 202 only after it
 * wrote the batch.
 *
 * The pilot proves the promises that the unit tests cannot:
 *
 *   1. The chain reaches the archive AND the receiver, in the order of
 *      the chain.
 *   2. The receiver without the credential is refused, and the events
 *      wait in the spool instead of being lost.
 *   3. A receiver that comes back receives the waiting events EXACTLY
 *      ONCE: an outage does not duplicate a visible event.
 *   4. The delivery is only verified after the acknowledgement, and the
 *      listener of the startup row hears about it.
 *   5. A QUIET session delivers its queue by itself: the retry of the
 *      transport does not need a new event of the agent.
 *   6. A LOST acknowledgement does not duplicate a visible event: the
 *      retry carries the same identity, so the receiver stores the
 *      events once.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const TOKEN = "pilot-token";

/**
 * A loopback receiver that behaves like the own server of the owner.
 *
 * The receiver demands the credential, it answers 202 only after it
 * wrote the batch, and it can be told to refuse for a while.
 */
function startReceiver() {
	const state = {
		received: [],
		visible: new Map(),
		seen: new Set(),
		authenticated: 0,
		refused: 0,
		refuse: false,
		lose: false,
	};
	const server = createServer((req, res) => {
		if (req.method !== "POST") {
			res.writeHead(405).end();
			return;
		}
		if (req.headers.authorization !== `Bearer ${TOKEN}`) {
			res.writeHead(401).end();
			return;
		}
		const chunks = [];
		req.on("data", (chunk) => chunks.push(chunk));
		req.on("end", () => {
			if (state.refuse) {
				state.refused++;
				res.writeHead(503).end();
				return;
			}
			let accepted = 0;
			let batchId = "";
			let duplicate = false;
			try {
				const batch = JSON.parse(Buffer.concat(chunks).toString("utf8"));
				state.received.push(batch);
				state.authenticated++;
				accepted = batch.records.length;
				batchId = batch.batchId;
				// The own server is idempotent: a batch with a known
				// identity is stored once, so the retry of a slice whose
				// answer was lost does not duplicate a visible event.
				if (state.seen.has(batchId)) {
					duplicate = true;
				} else {
					state.seen.add(batchId);
					for (const record of batch.records) {
						const id = record.fields.eventId;
						state.visible.set(id, (state.visible.get(id) ?? 0) + 1);
					}
				}
			} catch {
				res.writeHead(400).end();
				return;
			}
			if (state.lose) {
				// The batch is stored, but the answer never arrives: the
				// client has to retry with the SAME identity.
				state.lose = false;
				req.socket.destroy();
				return;
			}
			// The acknowledgement comes AFTER the durable write, and it
			// names the batch that the server queued: the status alone is
			// not the proof of a durable delivery.
			res.writeHead(202, { "Content-Type": "application/json" });
			res.end(
				JSON.stringify({
					accepted,
					batchId,
					duplicate,
					queued: true,
				}),
			);
		});
	});
	return new Promise((resolve) => {
		server.listen(0, "127.0.0.1", () => {
			const address = server.address();
			resolve({
				state,
				url: `http://127.0.0.1:${address.port}/api/logs`,
				close: () => new Promise((done) => server.close(() => done())),
			});
		});
	});
}

/** The events of the chain, in the order of the chain. */
function chainEvents(count) {
	return Array.from({ length: count }, (_, index) => ({
		schemaVersion: 1,
		eventId: `pilot-${index + 1}`,
		seq: index + 1,
		ts: new Date(Date.now() + index).toISOString(),
		event: "session.diagnostics.question.detected",
		producer: "harness",
		sessionId: "pilot-session",
		requestId: "pilot-request",
		critical: true,
		fields: { askType: "choice", optionCount: 2 },
	}));
}

/** Wait for a condition, with a bounded number of tries. */
async function waitFor(condition, tries = 100) {
	for (let index = 0; index < tries; index++) {
		if (condition()) return true;
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	return condition();
}

test("the chain reaches the archive and the receiver, in order", async () => {
	const receiver = await startReceiver();
	const dir = mkdtempSync(join(tmpdir(), "pilot-sessions-"));
	const previous = {
		storage: process.env.PI_SESSION_DIAGNOSTICS,
		dir: process.env.PI_SESSION_DIAGNOSTICS_DIR,
		url: process.env.PI_SESSION_DIAGNOSTICS_URL,
		token: process.env.PI_LOG_WEBHOOK_TOKEN,
	};
	process.env.PI_SESSION_DIAGNOSTICS = "both";
	process.env.PI_SESSION_DIAGNOSTICS_DIR = dir;
	process.env.PI_SESSION_DIAGNOSTICS_URL = receiver.url;
	process.env.PI_LOG_WEBHOOK_TOKEN = TOKEN;
	try {
		// The runtime is imported AFTER the environment is set: the
		// policy is read when the recorder is built.
		const runtime = await import("../harness/session-diagnostics.ts");
		const { SESSION_DIAGNOSTIC_EVENTS } = await import(
			"../packages/logging/src/index.ts"
		);

		let refreshed = 0;
		runtime.setSessionDiagnosticsDeliveryListener(() => {
			refreshed++;
		});

		runtime.recordSessionDiagnostic(SESSION_DIAGNOSTIC_EVENTS.questionDetected, {
			sessionId: "pilot-session",
			requestId: "pilot-request",
			fields: { askType: "choice", optionCount: 2 },
		});
		runtime.recordSessionDiagnostic(SESSION_DIAGNOSTIC_EVENTS.evaluationResult, {
			sessionId: "pilot-session",
			requestId: "pilot-request",
			fields: { outcome: "wait", selectedOption: "A" },
		});

		const delivered = await waitFor(() => receiver.state.received.length > 0);
		assert.equal(delivered, true, "the receiver did not receive the chain");

		// The order of the chain survives the transport.
		const records = receiver.state.received.flatMap((batch) => batch.records);
		const seqs = records.map((record) => record.fields.seq);
		assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b), "the chain was reordered");
		assert.ok(seqs.includes(1));
		assert.ok(seqs.includes(2));

		// The delivery is proven by the acknowledgement.
		const acknowledged = await waitFor(() => runtime.sessionDiagnosticsStatus().deliveryVerified);
		assert.equal(acknowledged, true, "the delivery was not verified");

		// The listener hears about the delivery: the startup row can
		// refresh itself.
		assert.ok(refreshed > 0, "the listener of the delivery was not called");

		// The archive holds the same chain.
		const read = runtime.inspectSessionDiagnostics({ sessionId: "pilot-session" });
		assert.ok(read.events.length >= 2, "the archive does not hold the chain");
		assert.equal(read.gaps.length, 0, "the archive reports a gap that it does not have");
	} finally {
		await receiver.close();
		rmSync(dir, { recursive: true, force: true });
		process.env.PI_SESSION_DIAGNOSTICS = previous.storage;
		process.env.PI_SESSION_DIAGNOSTICS_DIR = previous.dir;
		process.env.PI_SESSION_DIAGNOSTICS_URL = previous.url;
		process.env.PI_LOG_WEBHOOK_TOKEN = previous.token;
	}
});

test("an outage keeps the chain and a recovery sends it exactly once", async () => {
	const receiver = await startReceiver();
	const dir = mkdtempSync(join(tmpdir(), "pilot-spool-"));
	const previous = {
		storage: process.env.PI_SESSION_DIAGNOSTICS,
		dir: process.env.PI_SESSION_DIAGNOSTICS_DIR,
		url: process.env.PI_SESSION_DIAGNOSTICS_URL,
		token: process.env.PI_LOG_WEBHOOK_TOKEN,
	};
	process.env.PI_SESSION_DIAGNOSTICS = "server";
	process.env.PI_SESSION_DIAGNOSTICS_DIR = dir;
	process.env.PI_SESSION_DIAGNOSTICS_URL = receiver.url;
	process.env.PI_LOG_WEBHOOK_TOKEN = TOKEN;
	try {
		const { SessionDiagnosticsTransport } = await import(
			"../packages/logging/src/index.ts"
		);
		const spoolDir = join(dir, "spool");
		const transport = new SessionDiagnosticsTransport({
			url: receiver.url,
			token: TOKEN,
			installationId: "pilot-install",
			spoolDir,
			maxSpoolEvents: 100,
		});

		// The receiver is down: the events wait.
		receiver.state.refuse = true;
		const events = chainEvents(3);
		const failed = await transport.send(events);
		assert.equal(failed, false, "the delivery was reported as a success");
		assert.equal(transport.getState().verified, false);
		assert.ok(transport.getSpoolCounters().depth > 0, "the events were lost");

		// The receiver comes back: the waiting events are sent, and they
		// arrive exactly once.
		receiver.state.refuse = false;
		const recovered = await transport.send([]);
		assert.equal(recovered, true, "the recovery did not deliver the chain");

		const ids = [...receiver.state.visible.keys()].sort();
		assert.deepEqual(
			ids,
			events.map((event) => event.eventId).sort(),
			"the receiver did not get every event exactly once",
		);
		for (const count of receiver.state.visible.values()) {
			assert.equal(count, 1, "an event was delivered twice");
		}
		assert.equal(transport.getState().verified, true);
		// The spool is empty: the events are not waiting twice.
		assert.equal(transport.getSpoolCounters().depth, 0);
		// The transport is disposed: an armed retry must not keep the
		// process of the test alive.
		transport.dispose();
	} finally {
		await receiver.close();
		rmSync(dir, { recursive: true, force: true });
		process.env.PI_SESSION_DIAGNOSTICS = previous.storage;
		process.env.PI_SESSION_DIAGNOSTICS_DIR = previous.dir;
		process.env.PI_SESSION_DIAGNOSTICS_URL = previous.url;
		process.env.PI_LOG_WEBHOOK_TOKEN = previous.token;
	}
});

test("a quiet session delivers the queue by itself when the receiver comes back", async () => {
	const receiver = await startReceiver();
	const dir = mkdtempSync(join(tmpdir(), "pilot-quiet-"));
	try {
		const { SessionDiagnosticsTransport } = await import(
			"../packages/logging/src/index.ts"
		);
		const spoolDir = join(dir, "spool");
		const transport = new SessionDiagnosticsTransport({
			url: receiver.url,
			token: TOKEN,
			installationId: "pilot-install",
			spoolDir,
			maxSpoolEvents: 100,
			// A short delay: the pilot does not wait for minutes.
			retryBaseMs: 50,
			retryMaxMs: 200,
		});

		// The receiver is down: the events wait.
		receiver.state.refuse = true;
		const failed = await transport.send(chainEvents(2));
		assert.equal(failed, false, "the delivery was reported as a success");
		assert.ok(transport.getSpoolCounters().depth > 0, "the events were lost");

		// The receiver comes back. NO new event of the agent arrives: the
		// automatic retry has to deliver the queue by itself.
		receiver.state.refuse = false;
		const delivered = await waitFor(() => receiver.state.visible.size === 2);
		assert.equal(delivered, true, "the quiet session did not deliver the queue");
		assert.equal(transport.getSpoolCounters().depth, 0, "the queue did not drain");
		assert.equal(transport.getState().verified, true);
		transport.dispose();
	} finally {
		await receiver.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a lost acknowledgement does not duplicate a visible event", async () => {
	const receiver = await startReceiver();
	const dir = mkdtempSync(join(tmpdir(), "pilot-lost-"));
	try {
		const { SessionDiagnosticsTransport } = await import(
			"../packages/logging/src/index.ts"
		);
		const spoolDir = join(dir, "spool");
		const transport = new SessionDiagnosticsTransport({
			url: receiver.url,
			token: TOKEN,
			installationId: "pilot-install",
			spoolDir,
			maxSpoolEvents: 100,
			retryBaseMs: 50,
			retryMaxMs: 200,
		});

		// The receiver stores the batch, but the answer never arrives.
		receiver.state.lose = true;
		const failed = await transport.send(chainEvents(2));
		assert.equal(failed, false, "the lost answer was reported as a success");

		// The retry carries the same identity: the receiver recognizes it
		// and stores the events only once.
		const drained = await waitFor(() => transport.getSpoolCounters().depth === 0);
		assert.equal(drained, true, "the queue did not drain after the retry");
		const ids = [...receiver.state.visible.keys()].sort();
		assert.deepEqual(
			ids,
			["pilot-1", "pilot-2"],
			"the receiver does not hold every event",
		);
		for (const count of receiver.state.visible.values()) {
			assert.equal(count, 1, "an event is visible twice");
		}
		assert.equal(transport.getState().verified, true);
		transport.dispose();
	} finally {
		await receiver.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a receiver without the credential is refused and the events wait", async () => {
	const receiver = await startReceiver();
	const dir = mkdtempSync(join(tmpdir(), "pilot-auth-"));
	try {
		const { SessionDiagnosticsTransport } = await import(
			"../packages/logging/src/index.ts"
		);
		const spoolDir = join(dir, "spool");
		const transport = new SessionDiagnosticsTransport({
			url: receiver.url,
			// The wrong credential: the receiver refuses the batch.
			token: "wrong-token",
			installationId: "pilot-install",
			spoolDir,
			maxSpoolEvents: 100,
		});
		const ok = await transport.send(chainEvents(1));
		assert.equal(ok, false, "a refused batch was reported as a success");
		assert.equal(transport.getState().verified, false);
		assert.equal(receiver.state.received.length, 0, "the receiver took the batch");
		assert.ok(transport.getSpoolCounters().depth > 0, "the events were lost");
		transport.dispose();
	} finally {
		await receiver.close();
		rmSync(dir, { recursive: true, force: true });
	}
});
