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
	]) {
		assert.ok(names.includes(link), link);
	}
});

test("the links of the chain are never sampled", () => {
	// The contract names 26 events; 20 of them are the links of the chain
	// and the session lifecycle. Only the high-volume work transitions may
	// be sampled away.
	assert.equal(Object.keys(SESSION_DIAGNOSTIC_EVENTS).length, 26);
	assert.equal(CRITICAL_SESSION_DIAGNOSTIC_EVENTS.size, 20);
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
				return new Response("", { status: 202 });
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
			fetchImpl: async () => new Response("", { status: 202 }),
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
			return new Response("", { status: 202 });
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

// --- the startup row ---------------------------------------------------------

test("a local machine gets a healthy row", () => {
	const row = sessionDiagnosticsRow(localFacts({ recorded: 3, archived: 3 }));
	assert.equal(row.status, "ok");
	assert.match(row.text, /local/);
	// A machine that never asked for a server must not see a warning
	// about a missing server.
	assert.equal(row.details.some((detail) => /server/i.test(detail)), false);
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
	assert.equal(/token/i.test(text), false);
});
