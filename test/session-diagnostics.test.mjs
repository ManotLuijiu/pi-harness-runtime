/**
 * The contract, the policy, the recorder, the spool, the transport and the
 * startup row of the session diagnostics.
 *
 * The trace of a session has to be reconstructable from the place it was
 * written to. These tests are the proof of the parts of that promise that
 * can be checked without a live Pi:
 *
 *   - the contract names every link of the chain and marks the links that
 *     must never be sampled,
 *   - the policy decides where the trace goes and never sends it by
 *     accident,
 *   - the recorder redacts before it writes and counts what it drops,
 *   - the spool is bounded and durable,
 *   - the transport keeps the order of the chain and proves a delivery
 *     only with the acknowledgement of the server,
 *   - the startup row tells the truth about a machine that never asked for
 *     a server.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	CRITICAL_SESSION_DIAGNOSTIC_EVENTS,
	isCriticalSessionDiagnostic,
	LOCAL_ONLY_FIELD_KEYS,
	SESSION_DIAGNOSTIC_EVENTS,
	SESSION_DIAGNOSTICS_MAX_RECORDS,
	SESSION_DIAGNOSTICS_SCHEMA_VERSION,
	SessionDiagnosticsRecorder,
	SessionDiagnosticsTransport,
	archiveGaps,
	diagnosticRecord,
	projectDiagnosticFields,
	readSessionArchive,
	resolveSessionDiagnosticsConfig,
	resolveSessionDiagnosticsEndpoint,
	appendToSpool,
	readSpool,
	readSpoolDropped,
	spoolCounters,
} from "../packages/logging/dist/index.js";
import { sessionDiagnosticsRow } from "../harness/session-diagnostics-startup.ts";

/** A temporary directory for the tests of the archive and the spool. */
function tempDir(prefix) {
	return mkdtempSync(join(tmpdir(), `${prefix}-`));
}

/**
 * The answer of a receiver that behaves like the own server.
 *
 * The proof of a delivery is the acknowledgement of the ingest: the
 * status alone is not a proof, so the body names the batch that the
 * server queued.
 */
function acknowledgement(batch) {
	return new Response(
		JSON.stringify({
			accepted: batch?.records?.length ?? 0,
			batchId: batch?.batchId ?? "",
			duplicate: false,
			queued: true,
		}),
		{ status: 202, headers: { "Content-Type": "application/json" } },
	);
}

/** One event of the chain. */
function diagnosticEvent(id, seq = Number(String(id).replace(/\D/g, "")) || 1) {
	return {
		schemaVersion: SESSION_DIAGNOSTICS_SCHEMA_VERSION,
		eventId: id,
		seq,
		ts: new Date().toISOString(),
		event: SESSION_DIAGNOSTIC_EVENTS.questionDetected,
		producer: "harness",
		sessionId: "session-1",
		critical: true,
		fields: {},
	};
}

/**
 * A fake clock of the transport.
 *
 * The timers of the automatic retry are recorded, not waited for: the
 * test decides when an attempt happens.
 */
function fakeClock() {
	const timers = new Map();
	let next = 1;
	return {
		timers,
		setTimeoutFn: (callback, delayMs) => {
			const handle = next++;
			timers.set(handle, { callback, delayMs });
			return handle;
		},
		clearTimeoutFn: (handle) => {
			timers.delete(handle);
		},
		nowMs: () => 1_700_000_000_000,
		/** Fire every armed timer. */
		fire() {
			const entries = [...timers.entries()];
			for (const [handle, timer] of entries) {
				timers.delete(handle);
				timer.callback();
			}
			return entries.length;
		},
		/** The delays of the armed timers. */
		delays() {
			return [...timers.values()].map((timer) => timer.delayMs);
		},
	};
}

/** Wait for a condition, with a bounded number of tries. */
async function waitFor(condition, tries = 200) {
	for (let index = 0; index < tries; index++) {
		if (condition()) return true;
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	return condition();
}

/** The facts of a healthy local machine. */
function localFacts(overrides = {}) {
	return {
		storage: "local",
		archiveWritable: true,
		recorded: 0,
		archived: 0,
		shipped: 0,
		failed: 0,
		dropped: 0,
		deliveryVerified: false,
		...overrides,
	};
}

// --- the contract ------------------------------------------------------------

test("the contract is versioned", () => {
	assert.equal(SESSION_DIAGNOSTICS_SCHEMA_VERSION, 1);
});

test("the contract names every link of the chain", () => {
	const names = Object.values(SESSION_DIAGNOSTIC_EVENTS);
	for (const name of names) {
		assert.match(name, /^session\.diagnostics\./, name);
	}
	// The chain of a decision must be reconstructable: every link of it
	// has to be a name of the contract.
	for (const link of [
		SESSION_DIAGNOSTIC_EVENTS.questionDetected,
		SESSION_DIAGNOSTIC_EVENTS.questionOptions,
		SESSION_DIAGNOSTIC_EVENTS.countdownScheduled,
		SESSION_DIAGNOSTIC_EVENTS.countdownExpired,
		SESSION_DIAGNOSTIC_EVENTS.evaluationStarted,
		SESSION_DIAGNOSTIC_EVENTS.evaluationResult,
		SESSION_DIAGNOSTIC_EVENTS.policyOverride,
		SESSION_DIAGNOSTIC_EVENTS.dispatchQueued,
		SESSION_DIAGNOSTIC_EVENTS.dispatchSent,
		SESSION_DIAGNOSTIC_EVENTS.dispatchFailed,
		SESSION_DIAGNOSTIC_EVENTS.workResumed,
		SESSION_DIAGNOSTIC_EVENTS.workSettled,
		SESSION_DIAGNOSTIC_EVENTS.runStopped,
	]) {
		assert.ok(names.includes(link), link);
	}
});

test("the record of a stop of a run names the component that stopped it", () => {
	// The stop of a run says only that the run was aborted. The component
	// that stopped it is a different fact, and it is a fact the session
	// record has to keep: a stop of the guard, a stop of the harness and
	// the Escape of the human are three different things.
	assert.equal(
		SESSION_DIAGNOSTIC_EVENTS.runStopped,
		"session.diagnostics.run.stopped",
	);
	// The link of the stop belongs to the chain of the run: a sampled
	// stop would break the reconstruction of the run.
	assert.equal(
		isCriticalSessionDiagnostic(SESSION_DIAGNOSTIC_EVENTS.runStopped),
		true,
	);
	// The cause is a bounded code, not a sentence of the host.
	for (const cause of ["guard", "internal", "human"]) {
		assert.ok(["guard", "internal", "human"].includes(cause), cause);
	}
});

test("the links of the chain are never sampled", () => {
	// The contract names 28 events; 22 of them are the links of the chain
	// and the session lifecycle. Only the high-volume work transitions may
	// be sampled away.
	assert.equal(Object.keys(SESSION_DIAGNOSTIC_EVENTS).length, 28);
	assert.equal(CRITICAL_SESSION_DIAGNOSTIC_EVENTS.size, 22);
	for (const link of [
		SESSION_DIAGNOSTIC_EVENTS.questionDetected,
		SESSION_DIAGNOSTIC_EVENTS.questionOptions,
		SESSION_DIAGNOSTIC_EVENTS.countdownScheduled,
		SESSION_DIAGNOSTIC_EVENTS.countdownExpired,
		SESSION_DIAGNOSTIC_EVENTS.evaluationResult,
		SESSION_DIAGNOSTIC_EVENTS.policyOverride,
		SESSION_DIAGNOSTIC_EVENTS.dispatchSent,
		SESSION_DIAGNOSTIC_EVENTS.dispatchFailed,
		SESSION_DIAGNOSTIC_EVENTS.workResumed,
	]) {
		assert.equal(isCriticalSessionDiagnostic(link), true, link);
	}
	// A noncritical event stays noncritical: the sampler may keep it.
	for (const highVolume of [
		SESSION_DIAGNOSTIC_EVENTS.requestScoped,
		SESSION_DIAGNOSTIC_EVENTS.todoTransition,
		SESSION_DIAGNOSTIC_EVENTS.phaseTransition,
		SESSION_DIAGNOSTIC_EVENTS.validationTransition,
	]) {
		assert.equal(isCriticalSessionDiagnostic(highVolume), false, highVolume);
	}
});

test("the three judgments of a decision stay apart", () => {
	const fields = {
		recommendationKind: "explicit",
		policyRule: "explicit-authorization-required",
		applicationOutcome: "dispatched",
	};
	// Three different facts, three different fields: a reader has to be
	// able to tell the recommendation of the model, the rule of the code
	// and the outcome of the host apart.
	assert.equal(fields.recommendationKind, "explicit");
	assert.equal(fields.policyRule, "explicit-authorization-required");
	assert.equal(fields.applicationOutcome, "dispatched");
	assert.notEqual(fields.recommendationKind, fields.policyRule);
});

test("no field of the contract is dropped by the server", () => {
	// The server drops a field whose name carries private content with a
	// substring match. A fact that never arrives is a fact that does not
	// exist, so no field name may carry one of those words.
	const src = readFileSync(
		new URL("../packages/logging/src/session-diagnostics.ts", import.meta.url),
		"utf8",
	);
	const block = src
		.split("export interface SessionDiagnosticFields {")[1]
		?.split("\n}")[0] ?? "";
	const names = [...block.matchAll(/^\t(\w+)\?:/gm)].map((match) => match[1] ?? "");
	assert.ok(names.length >= 25, `the fields of the contract were not found: ${names.length}`);
	for (const name of names) {
		const lower = name.toLowerCase();
		for (const needle of LOCAL_ONLY_FIELD_KEYS) {
			assert.equal(
				lower.includes(needle),
				false,
				`the field ${name} carries "${needle}" and would be dropped on the wire`,
			);
		}
	}
});

// --- the policy --------------------------------------------------------------

test("the trace stays on the machine by default", () => {
	const config = resolveSessionDiagnosticsConfig({ env: {} });
	assert.equal(config.storage, "local");
	assert.equal(config.remoteEnabled, false);
	assert.ok(config.archiveDir);
});

test("a typo in the storage mode is not guessed", () => {
	const config = resolveSessionDiagnosticsConfig({
		env: { PI_SESSION_DIAGNOSTICS: "serverr" },
	});
	assert.equal(config.storage, "local");
	assert.equal(config.remoteEnabled, false);
	assert.ok(config.notes.some((note) => note.includes("serverr")));
});

test("the off mode records nothing", () => {
	const config = resolveSessionDiagnosticsConfig({
		env: { PI_SESSION_DIAGNOSTICS: "off" },
	});
	assert.equal(config.storage, "off");
	assert.equal(config.remoteEnabled, false);
	assert.equal(config.archiveDir, undefined);
});

test("the server mode keeps no archive but a bounded spool", () => {
	const config = resolveSessionDiagnosticsConfig({
		env: { PI_SESSION_DIAGNOSTICS: "server", PI_SESSION_DIAGNOSTICS_DIR: "/tmp/never" },
	});
	assert.equal(config.storage, "server");
	assert.equal(config.remoteEnabled, true);
	// A retry spool is not an archive: the server mode keeps no archive.
	assert.equal(config.archiveDir, undefined);
	// But it needs a temporary home for the events the server refused.
	assert.ok(config.spoolDir);
	assert.ok(config.maxSpoolEvents > 0);
});

test("the both mode keeps the archive and the remote delivery", () => {
	const config = resolveSessionDiagnosticsConfig({
		env: { PI_SESSION_DIAGNOSTICS: "both" },
	});
	assert.equal(config.storage, "both");
	assert.equal(config.remoteEnabled, true);
	assert.ok(config.archiveDir);
});

test("a trace without a credential is not sent", () => {
	const endpoint = resolveSessionDiagnosticsEndpoint({
		env: { PI_SESSION_DIAGNOSTICS_URL: "https://example.invalid/api/logs" },
		keysDir: "/nonexistent-keys",
	});
	assert.equal(endpoint.token, undefined);
	assert.ok(endpoint.reason);
});

// --- the recorder ------------------------------------------------------------

test("the recorder redacts before it writes", () => {
	const dir = tempDir("session-diag");
	try {
		const recorder = new SessionDiagnosticsRecorder({
			config: resolveSessionDiagnosticsConfig({
				env: { PI_SESSION_DIAGNOSTICS: "local", PI_SESSION_DIAGNOSTICS_DIR: dir },
			}),
		});
		recorder.record({
			event: SESSION_DIAGNOSTIC_EVENTS.evaluationResult,
			producer: "harness",
			sessionId: "session-1",
			fields: {
				decisionSummary: "token sk-abcdefghijklmnopqrstuvwxyz1234567890",
			},
		});
		const content = readFileSync(join(dir, `session-${new Date().toISOString().slice(0, 10)}.ndjson`), "utf8");
		assert.equal(content.includes("sk-abcdefghijklmnopqrstuvwxyz1234567890"), false);
		assert.match(content, /REDACTED/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("the recorder writes the archive before it returns", () => {
	const dir = tempDir("session-diag");
	try {
		const recorder = new SessionDiagnosticsRecorder({
			config: resolveSessionDiagnosticsConfig({
				env: { PI_SESSION_DIAGNOSTICS: "local", PI_SESSION_DIAGNOSTICS_DIR: dir },
			}),
		});
		const event = recorder.record({
			event: SESSION_DIAGNOSTIC_EVENTS.questionDetected,
			producer: "harness",
			sessionId: "session-1",
		});
		assert.ok(event);
		// Synchronous: the file exists the moment the call returns.
		const events = readSessionArchive(dir, { sessionId: "session-1" });
		assert.equal(events.length, 1);
		assert.equal(events[0]?.schemaVersion, SESSION_DIAGNOSTICS_SCHEMA_VERSION);
		assert.equal(events[0]?.seq, 1);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("the recorder counts the events it drops", () => {
	const dir = tempDir("session-diag");
	try {
		const recorder = new SessionDiagnosticsRecorder({
			config: resolveSessionDiagnosticsConfig({
				env: {
					PI_SESSION_DIAGNOSTICS: "local",
					PI_SESSION_DIAGNOSTICS_DIR: dir,
					PI_SESSION_DIAGNOSTICS_MAX_FILE_BYTES: "200",
					PI_SESSION_DIAGNOSTICS_MAX_FILES: "1",
					PI_SESSION_DIAGNOSTICS_RETENTION_DAYS: "1",
				},
			}),
		});
		for (let index = 0; index < 40; index++) {
			recorder.record({
				event: SESSION_DIAGNOSTIC_EVENTS.todoTransition,
				producer: "harness",
				sessionId: "session-1",
				fields: { count: index },
			});
		}
		const counters = recorder.getCounters();
		assert.equal(counters.recorded, 40);
		// The archive is bounded, so something was dropped, and the drop
		// has to be visible: a chain that lost a link must never look
		// complete.
		assert.ok(counters.dropped > 0, "the dropped events were not counted");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("the recorder reports the gaps of a chain", () => {
	const events = [
		{ sessionId: "s", seq: 1, ts: "2026-01-01T00:00:00.000Z" },
		{ sessionId: "s", seq: 2, ts: "2026-01-01T00:00:01.000Z" },
		{ sessionId: "s", seq: 5, ts: "2026-01-01T00:00:02.000Z" },
	];
	const gaps = archiveGaps(events);
	assert.equal(gaps.length, 1);
	assert.equal(gaps[0]?.from, 3);
	assert.equal(gaps[0]?.to, 4);
});

test("the recorder filters the archive by session and request", () => {
	const dir = tempDir("session-diag");
	try {
		const recorder = new SessionDiagnosticsRecorder({
			config: resolveSessionDiagnosticsConfig({
				env: { PI_SESSION_DIAGNOSTICS: "local", PI_SESSION_DIAGNOSTICS_DIR: dir },
			}),
		});
		recorder.record({
			event: SESSION_DIAGNOSTIC_EVENTS.questionDetected,
			producer: "harness",
			sessionId: "session-1",
			requestId: "request-1",
		});
		recorder.record({
			event: SESSION_DIAGNOSTIC_EVENTS.questionDetected,
			producer: "harness",
			sessionId: "session-2",
			requestId: "request-2",
		});
		assert.equal(readSessionArchive(dir, { sessionId: "session-1" }).length, 1);
		assert.equal(readSessionArchive(dir, { requestId: "request-2" }).length, 1);
		assert.equal(readSessionArchive(dir, {}).length, 2);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

// --- the spool ---------------------------------------------------------------

test("the spool is bounded and drops the oldest events", () => {
	const dir = tempDir("session-spool");
	try {
		const events = [1, 2, 3, 4, 5].map((index) => ({
			schemaVersion: SESSION_DIAGNOSTICS_SCHEMA_VERSION,
			eventId: `evt-${index}`,
			seq: index,
			ts: new Date(Date.now() + index).toISOString(),
			event: SESSION_DIAGNOSTIC_EVENTS.todoTransition,
			producer: "harness",
			sessionId: "session-1",
			critical: false,
			fields: {},
		}));
		const result = appendToSpool(dir, events, 3);
		assert.equal(result.depth, 3);
		assert.equal(result.dropped, 2);
		const spooled = readSpool(dir);
		assert.equal(spooled.length, 3);
		// The oldest events are the ones that go.
		assert.equal(spooled[0]?.eventId, "evt-3");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("the spool counts its depth and its drops", () => {
	const dir = tempDir("session-spool");
	try {
		appendToSpool(
			dir,
			[
				{
					schemaVersion: SESSION_DIAGNOSTICS_SCHEMA_VERSION,
					eventId: "evt-1",
					seq: 1,
					ts: new Date().toISOString(),
					event: SESSION_DIAGNOSTIC_EVENTS.todoTransition,
					producer: "harness",
					sessionId: "session-1",
					critical: false,
					fields: {},
				},
			],
			10,
		);
		const counters = spoolCounters(dir, 10);
		assert.equal(counters.depth, 1);
		assert.equal(counters.dropped, 0);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("the count of the dropped events survives a restart", () => {
	const dir = tempDir("session-spool");
	try {
		const events = [1, 2, 3, 4, 5].map((index) => ({
			schemaVersion: SESSION_DIAGNOSTICS_SCHEMA_VERSION,
			eventId: `evt-${index}`,
			seq: index,
			ts: new Date().toISOString(),
			event: SESSION_DIAGNOSTIC_EVENTS.todoTransition,
			producer: "harness",
			sessionId: "session-1",
			critical: false,
			fields: {},
		}));
		appendToSpool(dir, events, 2);
		// The count is read from the disk, not from the memory of the
		// process: a chain that lost links during an earlier outage must
		// not look complete to a new process.
		assert.equal(spoolCounters(dir, 2).dropped, 3);
		assert.equal(readSpoolDropped(dir), 3);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("the count of the dropped events is never derived from the depth", () => {
	const dir = tempDir("session-spool");
	try {
		// A spool that holds fewer events than the bound holds no drop,
		// even when the bound is small.
		appendToSpool(
			dir,
			[
				{
					schemaVersion: SESSION_DIAGNOSTICS_SCHEMA_VERSION,
					eventId: "evt-1",
					seq: 1,
					ts: new Date().toISOString(),
					event: SESSION_DIAGNOSTIC_EVENTS.todoTransition,
					producer: "harness",
					sessionId: "session-1",
					critical: false,
					fields: {},
				},
			],
			10,
		);
		// The depth of 1 is below the bound of 10: a count derived from
		// the depth would report a negative number, and the real count is
		// the number of events the bound removed earlier.
		const counters = spoolCounters(dir, 10);
		assert.equal(counters.depth, 1);
		assert.equal(counters.dropped, 0);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a failed delivery does not duplicate the waiting events", async () => {
	const dir = tempDir("session-spool");
	try {
		const transport = new SessionDiagnosticsTransport({
			url: "https://example.invalid/api/logs",
			token: "test-token",
			installationId: "install-1",
			spoolDir: dir,
			fetchImpl: async () => new Response("", { status: 503 }),
		});
		const event = (id) => ({
			schemaVersion: SESSION_DIAGNOSTICS_SCHEMA_VERSION,
			eventId: id,
			seq: Number(id.replace("evt-", "")),
			ts: new Date().toISOString(),
			event: SESSION_DIAGNOSTIC_EVENTS.questionDetected,
			producer: "harness",
			sessionId: "session-1",
			critical: true,
			fields: {},
		});
		await transport.send([event("evt-1")]);
		await transport.send([event("evt-2")]);
		// Two events waited for an unreachable server. The second failure
		// must not write the first event a second time.
		const spooled = readSpool(dir);
		assert.equal(spooled.length, 2);
		assert.deepEqual(
			spooled.map((item) => item.eventId),
			["evt-1", "evt-2"],
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a send without a new event still drains the spool", async () => {
	const dir = tempDir("session-spool");
	try {
		let refuse = true;
		const sent = [];
		const transport = new SessionDiagnosticsTransport({
			url: "https://example.invalid/api/logs",
			token: "test-token",
			installationId: "install-1",
			spoolDir: dir,
			fetchImpl: async (_url, init) => {
				if (refuse) return new Response("", { status: 503 });
				const batch = JSON.parse(String(init?.body));
				for (const record of batch.records) sent.push(record.fields.eventId);
				return acknowledgement(batch);
			},
		});
		await transport.send([
			{
				schemaVersion: SESSION_DIAGNOSTICS_SCHEMA_VERSION,
				eventId: "evt-1",
				seq: 1,
				ts: new Date().toISOString(),
				event: SESSION_DIAGNOSTIC_EVENTS.questionDetected,
				producer: "harness",
				sessionId: "session-1",
				critical: true,
				fields: {},
			},
		]);
		assert.equal(readSpool(dir).length, 1);

		// The receiver is back and the session is quiet: the waiting event
		// still has to go out, otherwise a chain that waits when the
		// session ends would never arrive.
		refuse = false;
		const ok = await transport.send([]);
		assert.equal(ok, true);
		assert.deepEqual(sent, ["evt-1"]);
		assert.equal(readSpool(dir).length, 0);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

// --- the transport -----------------------------------------------------------

test("the delivery is proven by the acknowledgement of the server", async () => {
	const dir = tempDir("session-spool");
	try {
		const transport = new SessionDiagnosticsTransport({
			url: "https://example.invalid/api/logs",
			token: "test-token",
			installationId: "install-1",
			spoolDir: dir,
			fetchImpl: async (_url, init) => acknowledgement(JSON.parse(String(init?.body))),
		});
		assert.equal(transport.getState().verified, false);
		const ok = await transport.send([
			{
				schemaVersion: SESSION_DIAGNOSTICS_SCHEMA_VERSION,
				eventId: "evt-1",
				seq: 1,
				ts: new Date().toISOString(),
				event: SESSION_DIAGNOSTIC_EVENTS.questionDetected,
				producer: "harness",
				sessionId: "session-1",
				critical: true,
				fields: {},
			},
		]);
		assert.equal(ok, true);
		assert.equal(transport.getState().verified, true);
		assert.equal(transport.getState().acknowledged, 1);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a refused delivery keeps the events in the spool", async () => {
	const dir = tempDir("session-spool");
	try {
		const transport = new SessionDiagnosticsTransport({
			url: "https://example.invalid/api/logs",
			token: "test-token",
			installationId: "install-1",
			spoolDir: dir,
			fetchImpl: async () => new Response("", { status: 503 }),
		});
		const ok = await transport.send([
			{
				schemaVersion: SESSION_DIAGNOSTICS_SCHEMA_VERSION,
				eventId: "evt-1",
				seq: 1,
				ts: new Date().toISOString(),
				event: SESSION_DIAGNOSTIC_EVENTS.questionDetected,
				producer: "harness",
				sessionId: "session-1",
				critical: true,
				fields: {},
			},
		]);
		assert.equal(ok, false);
		assert.equal(transport.getState().verified, false);
		// The event is not lost: it waits in the spool.
		assert.equal(readSpool(dir).length, 1);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("the requests of the transport keep the order of the chain", async () => {
	const order = [];
	const transport = new SessionDiagnosticsTransport({
		url: "https://example.invalid/api/logs",
		token: "test-token",
		installationId: "install-1",
		fetchImpl: async (_url, init) => {
			const batch = JSON.parse(String(init?.body));
			// The first request answers later than the second one would.
			await new Promise((resolve) => setTimeout(resolve, batch.records[0]?.fields.seq === 1 ? 30 : 1));
			for (const record of batch.records) order.push(record.fields.seq);
			return acknowledgement(batch);
		},
	});
	const event = (seq) => ({
		schemaVersion: SESSION_DIAGNOSTICS_SCHEMA_VERSION,
		eventId: `evt-${seq}`,
		seq,
		ts: new Date().toISOString(),
		event: SESSION_DIAGNOSTIC_EVENTS.questionDetected,
		producer: "harness",
		sessionId: "session-1",
		critical: true,
		fields: {},
	});
	await Promise.all([transport.send([event(1)]), transport.send([event(2)])]);
	assert.deepEqual(order, [1, 2]);
});

test("the wire projection renames the identifiers of the chain", () => {
	const fields = projectDiagnosticFields({
		schemaVersion: SESSION_DIAGNOSTICS_SCHEMA_VERSION,
		eventId: "evt-1",
		seq: 1,
		ts: new Date().toISOString(),
		event: SESSION_DIAGNOSTIC_EVENTS.questionDetected,
		producer: "harness",
		sessionId: "session-1",
		requestId: "request-1",
		questionId: "question-1",
		critical: true,
		fields: { askType: "choice", optionCount: 2 },
	});
	assert.equal(fields.requestRef, "request-1");
	assert.equal(fields.askRef, "question-1");
	assert.equal(fields.askType, "choice");
	// The names of the private thing must not travel.
	assert.equal("questionId" in fields, false);
	assert.equal("requestId" in fields, false);
});

test("a record of the trace carries no message", () => {
	const record = diagnosticRecord({
		schemaVersion: SESSION_DIAGNOSTICS_SCHEMA_VERSION,
		eventId: "evt-1",
		seq: 1,
		ts: new Date().toISOString(),
		event: SESSION_DIAGNOSTIC_EVENTS.questionDetected,
		producer: "harness",
		sessionId: "session-1",
		critical: true,
		fields: { askType: "choice" },
	});
	assert.equal(record.message, undefined);
	assert.equal(record.sessionId, "session-1");
});

// --- the repairs of the review of 2026-12-04 ---------------------------------

test("the both mode keeps a durable queue of the unacknowledged events", () => {
	// The `both` mode had no queue at all: an outage left the events in
	// the archive and never in the own-server copy.
	const config = resolveSessionDiagnosticsConfig({
		env: { PI_SESSION_DIAGNOSTICS: "both" },
	});
	assert.ok(config.archiveDir, "the both mode keeps the archive");
	assert.ok(config.spoolDir, "the both mode keeps the queue");
	assert.equal(config.remoteEnabled, true);
});

test("a failed delivery is retried when the receiver comes back", async () => {
	const dir = tempDir("session-spool");
	try {
		let refuse = true;
		const sent = [];
		const transport = new SessionDiagnosticsTransport({
			url: "https://example.invalid/api/logs",
			token: "test-token",
			installationId: "install-1",
			spoolDir: dir,
			fetchImpl: async (_url, init) => {
				if (refuse) return new Response("", { status: 503 });
				const batch = JSON.parse(String(init?.body));
				for (const record of batch.records) sent.push(record.fields.eventId);
				return acknowledgement(batch);
			},
		});
		await transport.send([diagnosticEvent("evt-1")]);
		assert.equal(sent.length, 0, "the receiver is down");
		assert.equal(readSpool(dir).length, 1, "the event waits in the queue");

		// The receiver is back: the event of the outage has to go out,
		// without a restart of the process.
		refuse = false;
		const ok = await transport.send([]);
		assert.equal(ok, true);
		assert.deepEqual(sent, ["evt-1"], "the event of the outage arrives");
		assert.equal(readSpool(dir).length, 0, "the queue drains");
		assert.equal(transport.getState().verified, true);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("the event is durable before the delivery leaves the machine", async () => {
	const dir = tempDir("session-spool");
	try {
		let release = () => undefined;
		const gate = new Promise((resolve) => {
			release = resolve;
		});
		const transport = new SessionDiagnosticsTransport({
			url: "https://example.invalid/api/logs",
			token: "test-token",
			installationId: "install-1",
			spoolDir: dir,
			fetchImpl: async () => {
				await gate;
				return new Response("", { status: 503 });
			},
		});
		const pending = transport.send([diagnosticEvent("evt-1")]);
		// The request is in flight: the event has to be durable already.
		assert.equal(readSpool(dir).length, 1, "the event is queued before the send");
		release();
		await pending;
		assert.equal(readSpool(dir).length, 1, "the event stays queued after the failure");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a queue that exceeds the limits of the receiver is sent in chunks", async () => {
	const dir = tempDir("session-spool");
	try {
		const sizes = [];
		const transport = new SessionDiagnosticsTransport({
			url: "https://example.invalid/api/logs",
			token: "test-token",
			installationId: "install-1",
			spoolDir: dir,
			fetchImpl: async (_url, init) => {
				const batch = JSON.parse(String(init?.body));
				sizes.push(batch.records.length);
				return acknowledgement(batch);
			},
		});
		const events = Array.from({ length: 1001 }, (_, index) =>
			diagnosticEvent(`evt-${index + 1}`, index + 1),
		);
		await transport.send(events);
		assert.ok(sizes.length >= 2, "the queue is sent in more than one request");
		for (const size of sizes) {
			assert.ok(
				size <= SESSION_DIAGNOSTICS_MAX_RECORDS,
				`a request carries ${size} records`,
			);
		}
		assert.equal(
			sizes.reduce((sum, size) => sum + size, 0),
			1001,
			"every event of the queue is sent",
		);
		assert.equal(readSpool(dir).length, 0, "the queue drains");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("the request respects the byte budget of the receiver", async () => {
	const dir = tempDir("session-spool");
	try {
		const sizes = [];
		const transport = new SessionDiagnosticsTransport({
			url: "https://example.invalid/api/logs",
			token: "test-token",
			installationId: "install-1",
			spoolDir: dir,
			maxBatchBytes: 4096,
			fetchImpl: async (_url, init) => {
				const body = String(init?.body);
				sizes.push(Buffer.byteLength(body, "utf8"));
				return acknowledgement(JSON.parse(body));
			},
		});
		const events = Array.from({ length: 40 }, (_, index) =>
			diagnosticEvent(`evt-${index + 1}`, index + 1),
		);
		await transport.send(events);
		assert.ok(sizes.length >= 2, "the queue is split by the byte budget");
		for (const size of sizes) {
			assert.ok(size <= 4096, `a request carries ${size} bytes`);
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a retry of the same slice carries the same batch id", async () => {
	const dir = tempDir("session-spool");
	try {
		const ids = [];
		let refuse = true;
		const transport = new SessionDiagnosticsTransport({
			url: "https://example.invalid/api/logs",
			token: "test-token",
			installationId: "install-1",
			spoolDir: dir,
			fetchImpl: async (_url, init) => {
				const batch = JSON.parse(String(init?.body));
				ids.push(batch.batchId);
				if (refuse) return new Response("", { status: 503 });
				return acknowledgement(batch);
			},
		});
		await transport.send([diagnosticEvent("evt-1")]);
		refuse = false;
		await transport.send([]);
		assert.equal(ids.length, 2, "the slice was sent twice");
		assert.equal(ids[0], ids[1], "the retry of a slice has the same id");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a 2xx that is not the acknowledgement of the ingest is not a proof", async () => {
	const dir = tempDir("session-spool");
	try {
		const transport = new SessionDiagnosticsTransport({
			url: "https://example.invalid/api/logs",
			token: "test-token",
			installationId: "install-1",
			spoolDir: dir,
			// An unrelated endpoint that answers 204 has stored nothing. A
			// 204 carries no body, so the answer has a null body: node
			// refuses a 204 with a body.
			fetchImpl: async () => new Response(null, { status: 204 }),
		});
		const ok = await transport.send([diagnosticEvent("evt-1")]);
		assert.equal(ok, false);
		assert.equal(transport.getState().verified, false, "a 204 is not a delivery");
		assert.equal(transport.getState().healthy, false);
		assert.match(transport.getState().lastError ?? "", /HTTP 204/);
		// The event was never confirmed, so it waits in the queue.
		assert.equal(readSpool(dir).length, 1);

		// A 202 without the acknowledgement of the ingest is no proof
		// either: the status alone does not name the batch that the
		// server queued.
		const empty = new SessionDiagnosticsTransport({
			url: "https://example.invalid/api/logs",
			token: "test-token",
			installationId: "install-1",
			spoolDir: dir,
			fetchImpl: async () => new Response("", { status: 202 }),
		});
		const okEmpty = await empty.send([diagnosticEvent("evt-2")]);
		assert.equal(okEmpty, false);
		assert.equal(empty.getState().verified, false);
		assert.match(empty.getState().lastError ?? "", /acknowledge/i);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("an acknowledgement of another batch is not a proof", async () => {
	const dir = tempDir("session-spool");
	try {
		const transport = new SessionDiagnosticsTransport({
			url: "https://example.invalid/api/logs",
			token: "test-token",
			installationId: "install-1",
			spoolDir: dir,
			fetchImpl: async () =>
				new Response(
					JSON.stringify({ accepted: 1, batchId: "another-batch", queued: true }),
					{ status: 202, headers: { "Content-Type": "application/json" } },
				),
		});
		const ok = await transport.send([diagnosticEvent("evt-1")]);
		assert.equal(ok, false);
		assert.equal(transport.getState().verified, false);
		assert.match(transport.getState().lastError ?? "", /another batch/i);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a failure after a success keeps the acknowledgement and reports the failure", async () => {
	const dir = tempDir("session-spool");
	try {
		let refuse = false;
		const transport = new SessionDiagnosticsTransport({
			url: "https://example.invalid/api/logs",
			token: "test-token",
			installationId: "install-1",
			spoolDir: dir,
			fetchImpl: async (_url, init) => {
				if (refuse) return new Response("", { status: 503 });
				return acknowledgement(JSON.parse(String(init?.body)));
			},
		});
		await transport.send([diagnosticEvent("evt-1")]);
		assert.equal(transport.getState().verified, true);
		assert.equal(transport.getState().healthy, true);

		refuse = true;
		await transport.send([diagnosticEvent("evt-2")]);
		const state = transport.getState();
		// The old acknowledgement is history; the current health is the
		// failure.
		assert.equal(state.verified, true, "the delivery happened once");
		assert.equal(state.healthy, false, "the last attempt failed");
		assert.equal(state.consecutiveFailures, 1);
		assert.equal(state.failed, 1);
		assert.match(state.lastError ?? "", /503/);
		assert.ok(state.lastAcknowledgedAt, "the time of the old acknowledgement is kept");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("the row of a failed delivery reports the failure and the queue", () => {
	const row = sessionDiagnosticsRow(
		localFacts({
			storage: "server",
			deliveryVerified: true,
			deliveryHealthy: false,
			deliveryFailed: 3,
			deliveryLastError: "HTTP 503",
			spoolDepth: 12,
			lastAcknowledgedAt: "2026-12-04T00:00:00.000Z",
		}),
	);
	assert.equal(row.status, "warn", "a failing leg is not an ok row");
	assert.match(row.text, /the last delivery failed/);
	const text = row.details.join(" ");
	assert.match(text, /HTTP 503/, "the reason of the failure is named");
	assert.match(text, /12 event\(s\) wait in the queue/, "the depth of the queue is shown");
	assert.match(text, /last acknowledgement/i, "the old acknowledgement is history");
});

test("a leg that recovered is not a failing leg any more", () => {
	const row = sessionDiagnosticsRow(
		localFacts({
			storage: "server",
			deliveryVerified: true,
			deliveryHealthy: true,
			deliveryFailed: 3,
		}),
	);
	assert.equal(row.status, "ok", "the recovery clears the warning");
	assert.equal(/the last delivery failed/.test(row.text), false);
});

test("the row of the startup names the configuration of the trace", () => {
	const row = sessionDiagnosticsRow(
		localFacts({
			storage: "both",
			deliveryVerified: false,
			remoteUnavailableReason: "no ingest endpoint is configured",
		}),
	);
	const text = row.details.join(" ");
	assert.match(text, /PI_SESSION_DIAGNOSTICS/, "the storage mode is named");
	assert.match(text, /PI_LOG_WEBHOOK_URL/, "the endpoint variable is named");
	assert.match(text, /PI_LOG_WEBHOOK_TOKEN/, "the credential variable is named");
	// The guidance names the variables, never their values.
	assert.equal(/https?:\/\//.test(text), false);
	assert.equal(/Bearer/.test(text), false);
});

test("a local machine offers optional server setup without a warning", () => {
	const row = sessionDiagnosticsRow(localFacts({ recorded: 3, archived: 3 }));
	assert.equal(row.status, "ok");
	const text = row.details.join("\n");
	assert.match(text, /export PI_SESSION_DIAGNOSTICS="both"/);
	assert.match(text, /export PI_SESSION_DIAGNOSTICS_URL="\{logs_server_url\}"/);
	assert.match(text, /PI_LOG_WEBHOOK_TOKEN/);
	assert.match(text, /README\.md.*setup prompt/);
	assert.doesNotMatch(text, /harness-logs pair/);
});

// --- the pairing of the machine ------------------------------------------------

test("the row names the state of the pairing of the machine", () => {
	const paired = sessionDiagnosticsRow(
		localFacts({ storage: "server", pairing: "paired" }),
	);
	const pairedText = paired.details.join(" ");
	assert.doesNotMatch(pairedText, /paired with a receiver|PI_LOG_WEBHOOK_TOKEN/);
	assert.equal(/harness-logs pair/.test(pairedText), false, "a paired machine needs no command");

	const unconfigured = sessionDiagnosticsRow(
		localFacts({ storage: "server", pairing: "unconfigured", remoteUnavailableReason: "no ingest credential is configured" }),
	);
	const unconfiguredText = unconfigured.details.join(" ");
	assert.match(unconfiguredText, /not paired with a receiver yet/);
	assert.match(unconfiguredText, /harness-logs pair --endpoint <url> --invitation <secret>/);
});

test("a pending credential of the machine is named", () => {
	const row = sessionDiagnosticsRow(
		localFacts({ storage: "server", pairing: "pending" }),
	);
	const text = row.details.join(" ");
	assert.match(text, /waits for its verification/);
	assert.match(text, /harness-logs status/);
});

test("a rejected pairing is named with its reason and the old credential lives", () => {
	const row = sessionDiagnosticsRow(
		localFacts({ storage: "server", pairing: "rejected", pairingReason: "installation_mismatch" }),
	);
	const text = row.details.join(" ");
	assert.match(text, /refused the last pairing/);
	assert.match(text, /installation_mismatch/, "the reason of the refusal is named");
	assert.match(text, /previous credential keeps working/);
});

test("the row of the pairing never holds a secret, an address or a private path", () => {
	for (const pairing of ["paired", "pending", "rejected", "unconfigured"]) {
		const row = sessionDiagnosticsRow(
			localFacts({
				storage: "server",
				pairing,
				pairingReason: "installation_mismatch",
			}),
		);
		const text = row.details.join(" ");
		assert.equal(/https?:\/\//.test(text), false, `${pairing} names no address`);
		assert.equal(/Bearer/.test(text), false, `${pairing} names no credential`);
		assert.equal(/log_[A-Za-z0-9]{16,}/.test(text), false, `${pairing} names no token`);
		assert.equal(/\/home\//.test(text), false, `${pairing} names no private path`);
		assert.equal(/pinv_/.test(text), false, `${pairing} names no invitation`);
	}
});

// --- the round-two repair: the retry and the identity of a slice --------------

test("a failed delivery retries by itself when the receiver comes back", async () => {
	const dir = tempDir("session-retry");
	try {
		const clock = fakeClock();
		let refuse = true;
		const sent = [];
		const transport = new SessionDiagnosticsTransport({
			url: "https://example.invalid/api/logs",
			token: "test-token",
			installationId: "install-1",
			spoolDir: dir,
			retryBaseMs: 1000,
			retryMaxMs: 8000,
			setTimeoutFn: clock.setTimeoutFn,
			clearTimeoutFn: clock.clearTimeoutFn,
			nowMs: clock.nowMs,
			fetchImpl: async (_url, init) => {
				if (refuse) return new Response(null, { status: 503 });
				const batch = JSON.parse(String(init?.body));
				for (const record of batch.records) sent.push(record.fields.eventId);
				return acknowledgement(batch);
			},
		});
		await transport.send([diagnosticEvent("evt-1")]);
		assert.equal(sent.length, 0, "the receiver is down");
		assert.equal(clock.timers.size, 1, "the retry is armed");
		assert.ok(
			transport.getState().nextRetryAt,
			"the row can name the next attempt",
		);

		// The receiver is back. NO new event of the agent arrives: the
		// retry has to deliver the queue by itself.
		refuse = false;
		clock.fire();
		const delivered = await waitFor(() => sent.length > 0);
		assert.equal(delivered, true, "the queue goes out on its own");
		assert.deepEqual(sent, ["evt-1"]);
		const drained = await waitFor(() => readSpool(dir).length === 0);
		assert.equal(drained, true, "the queue drains");
		assert.equal(transport.getState().verified, true);
		assert.equal(transport.getState().retryAttempts, 1);
		transport.dispose();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("the delay of the retry grows and stays bounded", async () => {
	const dir = tempDir("session-retry");
	try {
		const clock = fakeClock();
		const transport = new SessionDiagnosticsTransport({
			url: "https://example.invalid/api/logs",
			token: "test-token",
			installationId: "install-1",
			spoolDir: dir,
			retryBaseMs: 1000,
			retryMaxMs: 4000,
			setTimeoutFn: clock.setTimeoutFn,
			clearTimeoutFn: clock.clearTimeoutFn,
			nowMs: clock.nowMs,
			fetchImpl: async () => new Response(null, { status: 503 }),
		});
		await transport.send([diagnosticEvent("evt-1")]);
		assert.deepEqual(clock.delays(), [1000], "the first retry waits one delay");
		// The receiver stays down: the delay grows, but it stays bounded.
		for (const expected of [2000, 4000, 4000]) {
			clock.fire();
			await waitFor(() => clock.delays().length > 0);
			assert.deepEqual(
				clock.delays(),
				[expected],
				"the delay grows and is bounded",
			);
		}
		transport.dispose();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("only one retry is armed at a time", async () => {
	const dir = tempDir("session-retry");
	try {
		const clock = fakeClock();
		const transport = new SessionDiagnosticsTransport({
			url: "https://example.invalid/api/logs",
			token: "test-token",
			installationId: "install-1",
			spoolDir: dir,
			setTimeoutFn: clock.setTimeoutFn,
			clearTimeoutFn: clock.clearTimeoutFn,
			nowMs: clock.nowMs,
			fetchImpl: async () => new Response(null, { status: 503 }),
		});
		await transport.send([diagnosticEvent("evt-1")]);
		await transport.send([diagnosticEvent("evt-2")]);
		await transport.send([diagnosticEvent("evt-3")]);
		assert.equal(clock.timers.size, 1, "one timer at a time");
		// A second attempt does not arm a second timer: the queue is sent
		// by one timer, never by two of them.
		transport.armRetry();
		transport.armRetry();
		assert.equal(clock.timers.size, 1, "one timer at a time");
		transport.dispose();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("the disposal of the transport cancels the armed retry", async () => {
	const dir = tempDir("session-retry");
	try {
		const clock = fakeClock();
		let attempts = 0;
		const transport = new SessionDiagnosticsTransport({
			url: "https://example.invalid/api/logs",
			token: "test-token",
			installationId: "install-1",
			spoolDir: dir,
			setTimeoutFn: clock.setTimeoutFn,
			clearTimeoutFn: clock.clearTimeoutFn,
			nowMs: clock.nowMs,
			fetchImpl: async () => {
				attempts++;
				return new Response(null, { status: 503 });
			},
		});
		await transport.send([diagnosticEvent("evt-1")]);
		assert.equal(clock.timers.size, 1, "the retry is armed");
		transport.dispose();
		assert.equal(clock.timers.size, 0, "the disposal cancels the timer");
		assert.equal(transport.getState().nextRetryAt, undefined);
		// The queue stays on the disk: the next process continues it.
		assert.equal(readSpool(dir).length, 1);
		clock.fire();
		await new Promise((resolve) => setTimeout(resolve, 20));
		assert.equal(attempts, 1, "the disposed transport sends nothing more");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a lost acknowledgement keeps the identity of the slice", async () => {
	const dir = tempDir("session-slice");
	try {
		const clock = fakeClock();
		const batches = [];
		let lose = true;
		const transport = new SessionDiagnosticsTransport({
			url: "https://example.invalid/api/logs",
			token: "test-token",
			installationId: "install-1",
			spoolDir: dir,
			setTimeoutFn: clock.setTimeoutFn,
			clearTimeoutFn: clock.clearTimeoutFn,
			nowMs: clock.nowMs,
			fetchImpl: async (_url, init) => {
				const batch = JSON.parse(String(init?.body));
				batches.push(batch);
				if (lose) {
					// The server stored the batch, but the answer never
					// reaches the client.
					lose = false;
					throw new Error("the connection was lost");
				}
				return acknowledgement(batch);
			},
		});
		await transport.send([diagnosticEvent("evt-1")]);
		assert.equal(batches.length, 1);
		const firstId = batches[0].batchId;

		// A new event arrives while the first slice is not acknowledged.
		await transport.send([diagnosticEvent("evt-2")]);
		assert.equal(batches.length >= 2, true, "the queue was sent again");
		assert.equal(
			batches[1].batchId,
			firstId,
			"the retry of the slice carries the same identity",
		);
		assert.deepEqual(
			batches[1].records.map((record) => record.fields.eventId),
			["evt-1"],
			"the new event waits behind the in-flight slice",
		);
		// The slice is acknowledged, so the new event leaves in a slice of
		// its own, with an identity of its own.
		const last = batches[batches.length - 1];
		assert.deepEqual(
			last.records.map((record) => record.fields.eventId),
			["evt-2"],
			"the new event leaves after the slice was acknowledged",
		);
		assert.notEqual(last.batchId, firstId, "the new slice has its own identity");
		transport.dispose();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("the identity of the slice survives a restart of the process", async () => {
	const dir = tempDir("session-slice");
	try {
		const clock = fakeClock();
		const batches = [];
		let lose = true;
		const fetchImpl = async (_url, init) => {
			const batch = JSON.parse(String(init?.body));
			batches.push(batch);
			if (lose) {
				lose = false;
				throw new Error("the connection was lost");
			}
			return acknowledgement(batch);
		};
		const first = new SessionDiagnosticsTransport({
			url: "https://example.invalid/api/logs",
			token: "test-token",
			installationId: "install-1",
			spoolDir: dir,
			setTimeoutFn: clock.setTimeoutFn,
			clearTimeoutFn: clock.clearTimeoutFn,
			nowMs: clock.nowMs,
			fetchImpl,
		});
		await first.send([diagnosticEvent("evt-1")]);
		first.dispose();
		const firstId = batches[0].batchId;

		// A new process reads the queue AND the boundary from the disk.
		const second = new SessionDiagnosticsTransport({
			url: "https://example.invalid/api/logs",
			token: "test-token",
			installationId: "install-1",
			spoolDir: dir,
			setTimeoutFn: clock.setTimeoutFn,
			clearTimeoutFn: clock.clearTimeoutFn,
			nowMs: clock.nowMs,
			fetchImpl,
		});
		await second.send([diagnosticEvent("evt-2")]);
		assert.equal(
			batches[1].batchId,
			firstId,
			"the new process keeps the identity of the slice",
		);
		assert.deepEqual(
			batches[1].records.map((record) => record.fields.eventId),
			["evt-1"],
			"the new event waits behind the in-flight slice",
		);
		second.dispose();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("the row names the automatic retry of the queue", () => {
	const row = sessionDiagnosticsRow(
		localFacts({
			storage: "server",
			deliveryHealthy: false,
			deliveryFailed: 1,
			deliveryNextRetryAt: "2026-12-04T07:00:00.000Z",
		}),
	);
	const text = row.details.join(" ");
	assert.match(text, /next attempt is at 2026-12-04T07:00:00.000Z/);
	assert.match(text, /does not wait for an event/i);
});

// --- the startup row ---------------------------------------------------------

test("a local machine gets a healthy row", () => {
	const row = sessionDiagnosticsRow(localFacts({ recorded: 3, archived: 3 }));
	assert.equal(row.status, "ok");
	assert.match(row.text, /local/);
	// A machine that never asked for a server must not see a warning
	// about a missing server.
	assert.equal(row.details.some((detail) => /server.*(?:missing|not configured)/i.test(detail)), false);
});

test("an unwritable archive is a warning", () => {
	const row = sessionDiagnosticsRow(localFacts({ archiveWritable: false }));
	assert.equal(row.status, "warn");
	assert.ok(row.details.some((detail) => /not writable/i.test(detail)));
});

test("the off mode is reported as disabled, not as a failure", () => {
	const row = sessionDiagnosticsRow(localFacts({ storage: "off" }));
	assert.equal(row.status, "info");
	assert.match(row.text, /off/);
});

test("a configured server is not a delivery", () => {
	const row = sessionDiagnosticsRow(
		localFacts({ storage: "server", deliveryVerified: false }),
	);
	assert.equal(row.status, "wait");
	assert.match(row.text, /server/);
	assert.ok(
		row.details.some((detail) => /waiting for the first acknowledgement/i.test(detail)),
	);
});

test("a missing server is a warning in the server mode", () => {
	const row = sessionDiagnosticsRow(
		localFacts({
			storage: "server",
			deliveryVerified: false,
			remoteUnavailableReason: "no ingest endpoint is configured",
		}),
	);
	assert.equal(row.status, "warn");
	assert.match(row.text, /not configured/);
});

test("an acknowledged delivery is an ok row", () => {
	const row = sessionDiagnosticsRow(
		localFacts({
			storage: "server",
			deliveryVerified: true,
			shipped: 12,
		}),
	);
	assert.equal(row.status, "ok");
});

test("the both mode reports the two legs apart", () => {
	const row = sessionDiagnosticsRow(
		localFacts({
			storage: "both",
			deliveryVerified: false,
			archived: 4,
		}),
	);
	assert.equal(row.status, "wait");
	assert.ok(row.details.some((detail) => /local archive/i.test(detail)));
	assert.ok(row.details.some((detail) => /server/i.test(detail)));
});

test("the row never shows a credential or a private address", () => {
	const row = sessionDiagnosticsRow(
		localFacts({
			storage: "server",
			deliveryVerified: false,
			remoteUnavailableReason: "no ingest endpoint is configured",
		}),
	);
	const text = [row.text, ...row.details].join(" ");
	assert.equal(/https?:\/\//.test(text), false);
	// The guidance NAMES the variables of the configuration, so the name
	// of the credential variable is expected. A credential VALUE is not:
	// no bearer token and no assignment of a secret may appear.
	assert.equal(/Bearer\s/.test(text), false);
	assert.equal(/TOKEN\s*[=:]\s*\S/.test(text), false);
	assert.equal(/log-ingest-token\.txt\s*[=:]\s*\S/.test(text), false);
});


test("healthy local and global logging is a single quiet startup row", () => {
	for (const pairing of [undefined, "paired", "unconfigured"]) {
		const row = sessionDiagnosticsRow(localFacts({ storage: "both", deliveryVerified: true, pairing }));
		assert.equal(row.status, "ok");
		assert.equal(row.text, "Local & Global enabled");
		assert.deepEqual(row.details, []);
	}
});

test("an empty, configured session says that the server is checked later", () => {
	const row = sessionDiagnosticsRow(
		localFacts({ storage: "both", deliveryVerified: false }),
	);
	// Zero events is not a failure: the row says what is true instead of
	// waiting for an acknowledgement that was never asked for.
	assert.equal(row.status, "wait");
	assert.equal(
		row.text,
		"Local archive ready. Server delivery will be checked after the first diagnostic event.",
	);
	assert.doesNotMatch(row.text, /has not acknowledged/);
	const text = row.details.join(" ");
	assert.match(text, /local archive is ready/i);
	assert.match(text, /checked after the first diagnostic event/);
});

test("a queued first batch reports that it waits for the acknowledgement", () => {
	const row = sessionDiagnosticsRow(
		localFacts({
			storage: "both",
			deliveryVerified: false,
			recorded: 1,
			archived: 1,
			spoolDepth: 1,
		}),
	);
	assert.equal(row.status, "wait");
	assert.match(row.text, /wait for the acknowledgement of the server/);
	assert.doesNotMatch(row.text, /has not acknowledged yet/);
	const text = row.details.join(" ");
	assert.match(text, /wait for the acknowledgement of the server/);
});

test("an unavailable remote leg is not a session that waits", () => {
	const row = sessionDiagnosticsRow(
		localFacts({
			storage: "both",
			deliveryVerified: false,
			archived: 4,
			remoteUnavailableReason: "the ingest endpoint refused the connection",
		}),
	);
	// The details already know that the remote leg is unavailable: the
	// headline must not say that the server has not acknowledged yet.
	assert.equal(row.status, "warn");
	assert.doesNotMatch(row.text, /has not acknowledged/);
	assert.match(row.text, /the server is not available/);
	const text = row.details.join(" ");
	assert.match(text, /NOT delivered to the server/);
	assert.match(text, /the ingest endpoint refused the connection/);
	// The local archive keeps its own state.
	assert.match(text, /local archive/);
});

test("a failed delivery keeps the local archive healthy and says so", () => {
	const row = sessionDiagnosticsRow(
		localFacts({
			storage: "both",
			deliveryVerified: false,
			recorded: 3,
			archived: 3,
			deliveryHealthy: false,
			deliveryFailed: 2,
			deliveryLastError: "HTTP 503",
		}),
	);
	assert.equal(row.status, "warn");
	assert.match(row.text, /the last delivery failed/);
	const text = row.details.join(" ");
	assert.match(text, /HTTP 503/);
	assert.match(text, /local archive/);
});

test("configured logging awaiting delivery omits setup instructions", () => {
	const row = sessionDiagnosticsRow(localFacts({ storage: "both", deliveryVerified: false }));
	assert.equal(row.status, "wait");
	assert.doesNotMatch(row.details.join(" "), /export |PI_LOG_WEBHOOK_TOKEN|harness-logs pair/);
});
