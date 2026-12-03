/**
 * The inspect and the export of the trace of the session.
 *
 * The owner and the diagnostic review agents read the chain through the
 * report. Three promises of that report are checked here:
 *
 *   - the order of the chain survives the read,
 *   - a missing interval is named, never hidden,
 *   - the limits that shaped the archive travel with the export, so a
 *     reader knows what the export does not hold.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import {
	orderedChainEvents,
	SESSION_DIAGNOSTICS_LIMITS,
	sessionDiagnosticsChainLines,
	sessionDiagnosticsExportDocument,
	sessionDiagnosticsStatusLines,
} from "../harness/session-diagnostics-report.ts";

const here = dirname(fileURLToPath(import.meta.url));
const indexSource = readFileSync(join(here, "..", "index.ts"), "utf8");

/** One event of the chain. */
function event(seq, ts, extra = {}) {
	return {
		schemaVersion: 1,
		eventId: `evt-${seq}`,
		seq,
		ts,
		event: "session.diagnostics.question.detected",
		producer: "harness",
		sessionId: "session-1",
		critical: true,
		fields: {},
		...extra,
	};
}

// --- the order ---------------------------------------------------------------

test("the order of the chain survives the read", () => {
	const ordered = orderedChainEvents([
		event(3, "2026-01-01T00:00:03.000Z"),
		event(1, "2026-01-01T00:00:01.000Z"),
		event(2, "2026-01-01T00:00:02.000Z"),
	]);
	assert.deepEqual(
		ordered.map((item) => item.seq),
		[1, 2, 3],
	);
});

test("the timestamp is the tie breaker of the order", () => {
	const ordered = orderedChainEvents([
		event(2, "2026-01-01T00:00:02.000Z"),
		event(1, "2026-01-01T00:00:01.000Z"),
	]);
	assert.deepEqual(
		ordered.map((item) => item.seq),
		[1, 2],
	);
});

test("the read does not change the archive", () => {
	const events = [event(2, "2026-01-01T00:00:02.000Z"), event(1, "2026-01-01T00:00:01.000Z")];
	orderedChainEvents(events);
	assert.deepEqual(
		events.map((item) => item.seq),
		[2, 1],
		"the report must not reorder the archive itself",
	);
});

// --- the gaps ----------------------------------------------------------------

test("a missing interval is named, never hidden", () => {
	const lines = sessionDiagnosticsChainLines(
		[event(1, "2026-01-01T00:00:01.000Z"), event(4, "2026-01-01T00:00:04.000Z")],
		[{ sessionId: "session-1", from: 2, to: 3 }],
	);
	assert.ok(lines.some((line) => line.includes("missing")));
	assert.ok(lines.some((line) => line.includes("2..3")));
});

test("the chain without a gap names no gap", () => {
	const lines = sessionDiagnosticsChainLines([
		event(1, "2026-01-01T00:00:01.000Z"),
		event(2, "2026-01-01T00:00:02.000Z"),
	]);
	assert.equal(lines.some((line) => line.includes("missing")), false);
});

test("a line of the chain names the moment, the link and the request", () => {
	const lines = sessionDiagnosticsChainLines([
		event(1, "2026-01-01T00:00:01.000Z", { requestId: "request-1" }),
	]);
	assert.match(lines[0], /2026-01-01T00:00:01\.000Z/);
	assert.match(lines[0], /session\.diagnostics\.question\.detected/);
	assert.match(lines[0], /req=request-1/);
});

// --- the export --------------------------------------------------------------

test("the export carries the limits that shaped the archive", () => {
	const document = sessionDiagnosticsExportDocument(
		[event(1, "2026-01-01T00:00:01.000Z")],
		[{ sessionId: "session-1", from: 2, to: 3 }],
		{ sessionId: "session-1" },
	);
	assert.equal(document.schemaVersion, 1);
	assert.equal(document.eventCount, 1);
	assert.deepEqual(document.scope, { sessionId: "session-1" });
	assert.deepEqual(document.gaps, [{ sessionId: "session-1", from: 2, to: 3 }]);
	// The limits are part of the document: a reader of the export knows
	// what it does not hold.
	assert.ok(document.limits.redaction);
	assert.ok(document.limits.sampling);
	assert.ok(document.limits.delivery);
	assert.match(document.limits.delivery, /acknowledg/i);
});

test("the export keeps the structured fields of the events", () => {
	const document = sessionDiagnosticsExportDocument([
		event(1, "2026-01-01T00:00:01.000Z", {
			fields: { askType: "choice", optionCount: 2, recommendationKind: "explicit" },
		}),
	]);
	assert.equal(document.events[0]?.fields.askType, "choice");
	assert.equal(document.events[0]?.fields.recommendationKind, "explicit");
});

test("the export of an empty chain is still a document", () => {
	const document = sessionDiagnosticsExportDocument([], [], {});
	assert.equal(document.eventCount, 0);
	assert.deepEqual(document.events, []);
	assert.ok(document.generatedAt);
});

// --- the status --------------------------------------------------------------

test("the status names the facts apart", () => {
	const lines = sessionDiagnosticsStatusLines({
		storage: "both",
		archiveWritable: true,
		recorded: 10,
		archived: 8,
		shipped: 4,
		failed: 1,
		dropped: 2,
		deliveryVerified: true,
	});
	const text = lines.join("\n");
	assert.match(text, /Diagnostics: both/);
	assert.match(text, /archive: writable/);
	assert.match(text, /dropped: 2/);
	assert.match(text, /acknowledged a batch/);
});

test("the status never claims a delivery that was not acknowledged", () => {
	const lines = sessionDiagnosticsStatusLines({
		storage: "server",
		archiveWritable: false,
		recorded: 1,
		archived: 0,
		shipped: 0,
		failed: 0,
		dropped: 0,
		deliveryVerified: false,
	});
	const text = lines.join("\n");
	assert.match(text, /not verified/);
});

test("the status discloses the spool of the waiting events", () => {
	const lines = sessionDiagnosticsStatusLines({
		storage: "server",
		archiveWritable: false,
		recorded: 0,
		archived: 0,
		shipped: 0,
		failed: 0,
		dropped: 0,
		deliveryVerified: false,
		spoolDepth: 12,
		spoolDropped: 3,
	});
	const text = lines.join("\n");
	assert.match(text, /spool: 12 event\(s\)/);
	assert.match(text, /3 dropped/);
});

test("the status never shows a credential or a private path", () => {
	const lines = sessionDiagnosticsStatusLines({
		storage: "server",
		archiveWritable: true,
		recorded: 1,
		archived: 1,
		shipped: 1,
		failed: 0,
		dropped: 0,
		deliveryVerified: true,
	});
	const text = lines.join("\n");
	assert.equal(/https?:\/\//.test(text), false);
	assert.equal(/token/i.test(text), false);
});

// --- the command -------------------------------------------------------------

test("the command of the trace is registered", () => {
	assert.match(indexSource, /pi\.registerCommand\("harness-diagnostics", \{/);
});

test("the command shows the status and the chain", () => {
	const region = indexSource.slice(
		indexSource.indexOf('pi.registerCommand("harness-diagnostics", {'),
		indexSource.indexOf('pi.registerCommand("harness-diagnostics", {') + 4000,
	);
	assert.match(region, /sessionDiagnosticsStatusLines\(status\)/);
	assert.match(region, /inspectSessionDiagnostics\(filters\)/);
	assert.match(region, /sessionDiagnosticsChainLines\(read\.events, read\.gaps\)/);
});

test("the command filters by session and by request", () => {
	const region = indexSource.slice(
		indexSource.indexOf('pi.registerCommand("harness-diagnostics", {'),
		indexSource.indexOf('pi.registerCommand("harness-diagnostics", {') + 4000,
	);
	assert.match(region, /part === "session"/);
	assert.match(region, /part === "request"/);
	assert.match(region, /filters\.sessionId = activeSessionId/);
});

test("the command writes a sanitized export, not the raw archive", () => {
	const region = indexSource.slice(
		indexSource.indexOf('pi.registerCommand("harness-diagnostics", {'),
		indexSource.indexOf('pi.registerCommand("harness-diagnostics", {') + 4000,
	);
	assert.match(region, /exportSessionDiagnostics\(/);
	assert.match(region, /JSON\.stringify\(document, null, 2\)/);
	assert.equal(/readSessionArchive/.test(region), false);
});

test("the limits of the archive are named in the export", () => {
	assert.match(SESSION_DIAGNOSTICS_LIMITS.redaction, /redacted/);
	assert.match(SESSION_DIAGNOSTICS_LIMITS.sampling, /never sampled/);
});
