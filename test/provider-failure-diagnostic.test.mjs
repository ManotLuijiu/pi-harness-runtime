/**
 * The failure of a provider, described and recorded.
 *
 * A run that fails at the provider boundary leaves two questions behind:
 * what failed, and what had the harness observed just before it? Both
 * answers have to be in the durable record, and both have to be small
 * enough to be safe: the record travels to an owner-controlled server.
 *
 * The boundary decides what is knowable. The core of Pi catches a failed
 * turn and hands the extension the MESSAGE of the error, never its stack:
 *
 *   errorMessage: error instanceof Error ? error.message : String(error)
 *
 * So the provider boundary yields a TEXT and never a stack, and a harness
 * boundary that owns its own error yields a real STACK. The record says
 * which one it has, so nobody reads a text as if it were a stack.
 *
 * This file proves:
 *
 *   - the provider text is described as text and claims no frame,
 *   - a real stack is sanitized into bounded frames without the directory
 *     of the machine and without the body of the message,
 *   - the last link of the chain before the failure is recorded,
 *   - a failure never becomes the context of a failure,
 *   - the facts survive the classification and the projection of the
 *     transport, and the body of the message never does,
 *   - the provider boundary never reads the body of the message.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	FAILURE_CAPTURE_MAX_FRAMES,
	FAILURE_CAPTURE_MAX_FRAME_LENGTH,
	captureFailure,
	captureFailureText,
	classifyFailureText,
} from "../harness/provider-failure-capture.ts";
import {
	DIAGNOSTIC_EVENT_TRACKER_MAX_SESSIONS,
	PROVIDER_FAILURE_EVENT,
	clearDiagnosticEventTracker,
	lastDiagnosticEventType,
	noteDiagnosticEvent,
} from "../harness/session-diagnostic-event-tracker.ts";
import { buildProviderFailureDiagnostic } from "../harness/provider-failure-diagnostic.ts";
import { recordHarnessFailureDiagnostic } from "../harness/session-diagnostics.ts";
import {
	CRITICAL_SESSION_DIAGNOSTIC_EVENTS,
	LOCAL_ONLY_FIELD_KEYS,
	SESSION_DIAGNOSTIC_EVENTS,
	SessionDiagnosticsRecorder,
	classifyRecord,
	diagnosticRecord,
	projectDiagnosticFields,
	readSessionArchive,
	resolveSessionDiagnosticsConfig,
	sanitizeRecord,
} from "../packages/logging/dist/index.js";

const indexSource = readFileSync(new URL("../index.ts", import.meta.url), "utf8");
const harnessSource = readFileSync(
	new URL("../harness/session-diagnostics.ts", import.meta.url),
	"utf8",
);
const captureSource = readFileSync(
	new URL("../harness/provider-failure-capture.ts", import.meta.url),
	"utf8",
);
const diagnosticSource = readFileSync(
	new URL("../harness/provider-failure-diagnostic.ts", import.meta.url),
	"utf8",
);
const trackerSource = readFileSync(
	new URL("../harness/session-diagnostic-event-tracker.ts", import.meta.url),
	"utf8",
);
const contractSource = readFileSync(
	new URL("../packages/logging/src/session-diagnostics.ts", import.meta.url),
	"utf8",
);

/**
 * The source around a place, with a window before and after it.
 */
function around(source, needle, before = 0, after = 1600) {
	const at = source.indexOf(needle);
	if (at === -1) return "";
	return source.slice(Math.max(0, at - before), at + after);
}

/**
 * The exact call that records a failure of a boundary the harness owns.
 *
 * The exact text is used on purpose: a loose check such as "error," is
 * satisfied by the comment of the seam, and a proof that a comment can
 * satisfy proves nothing.
 */
function harnessFailureCall() {
	return [
		"\t\t\t\trecordHarnessFailureDiagnostic({",
		"\t\t\t\t\tsessionId: activeSessionId || `pi-${process.pid}`,",
		"\t\t\t\t\terror,",
		"\t\t\t\t});",
	].join("\n");
}

/** The text of the mnq failure of the affected host. */
const MNQ_ERROR = "Cannot read properties of undefined (reading 'length')";

/** A temporary directory for the proof of the archive. */
function tempDir(prefix) {
	return mkdtempSync(join(tmpdir(), `${prefix}-`));
}

// --- the evidence of the provider boundary ----------------------------------

test("the provider boundary yields a text and never a stack", () => {
	const capture = captureFailureText(MNQ_ERROR);
	assert.ok(capture);
	assert.equal(capture.evidence, "text");
	assert.equal(capture.kind, "TypeError");
	// A text carries no function: the site and the frames stay absent.
	// An absent field is a fact, and it is not an empty stack.
	assert.equal(capture.site, undefined);
	assert.equal(capture.frames, undefined);
	assert.equal(JSON.stringify(capture).includes("length"), false);
});

test("a text that names no known shape is an unknown kind", () => {
	assert.equal(classifyFailureText("the provider said no"), "unknown");
	assert.equal(classifyFailureText(undefined), "unknown");
	assert.equal(classifyFailureText("   "), "unknown");
	// The class of the error is recovered from the shape of the message.
	assert.equal(classifyFailureText("x is not a function"), "TypeError");
	assert.equal(classifyFailureText("y is not defined"), "ReferenceError");
	assert.equal(
		classifyFailureText("Maximum call stack size exceeded"),
		"RangeError",
	);
	assert.equal(classifyFailureText("MyProviderError: gone"), "MyProviderError");
});

test("no text is no evidence", () => {
	assert.equal(captureFailureText(undefined), undefined);
	assert.equal(captureFailureText(""), undefined);
});

// --- the evidence of a harness boundary -------------------------------------

test("a real stack is sanitized into bounded frames", () => {
	const error = new TypeError(MNQ_ERROR);
	error.stack = [
		"TypeError: Cannot read properties of undefined (reading 'length')",
		"    at estimateMessageTokens (/home/frappe/.pi/agent/install/releases/1.6.1/node_modules/@earendil-works/pi-ai/dist/utils/estimate.js:48:33)",
		"    at estimateTokens (/home/frappe/.pi/agent/install/releases/1.6.1/node_modules/@earendil-works/pi-ai/dist/utils/estimate.js:30:9)",
	].join("\n");
	const capture = captureFailure(error);
	assert.ok(capture);
	assert.equal(capture.evidence, "stack");
	assert.equal(capture.kind, "TypeError");
	assert.equal(capture.site, "estimateMessageTokens@estimate.js:48");
	assert.equal(capture.frames?.length, 2);
	// The directory of the machine is the shape of the private workspace:
	// the basename is what names the function.
	const rendered = JSON.stringify(capture);
	assert.equal(rendered.includes("/home/frappe"), false);
	assert.equal(rendered.includes(".pi/agent"), false);
	// The body of the message is never kept.
	assert.equal(rendered.includes("reading"), false);
});

test("the capture is bounded in frames, in length and in names", () => {
	const lines = [];
	for (let index = 0; index < 40; index += 1) {
		lines.push(`    at fn${index} (/srv/app/deep/dir/file.ts:${index + 1}:1)`);
	}
	const error = new RangeError("Maximum call stack size exceeded");
	error.stack = ["RangeError: Maximum call stack size exceeded", ...lines].join("\n");
	const capture = captureFailure(error);
	assert.ok(capture);
	assert.equal(capture.frames?.length, FAILURE_CAPTURE_MAX_FRAMES);
	for (const frame of capture.frames ?? []) {
		assert.ok(frame.length <= FAILURE_CAPTURE_MAX_FRAME_LENGTH, frame);
		assert.equal(frame.includes("/srv/app"), false);
	}
});

test("a credential and a path never reach the capture", () => {
	const error = new Error("failed with sk-abcdefghijklmnopqrstuvwxyz1234567890");
	error.stack = [
		"Error: failed with sk-abcdefghijklmnopqrstuvwxyz1234567890",
		"    at charge (/home/frappe/.pi/keys/secret.ts:9:2)",
	].join("\n");
	const rendered = JSON.stringify(captureFailure(error));
	assert.equal(rendered.includes("sk-abcdefghijklmnopqrstuvwxyz1234567890"), false);
	assert.equal(rendered.includes("/home/frappe/.pi/keys"), false);
	assert.equal(rendered.includes("secret.ts"), true);
});

// --- the context of the failure ----------------------------------------------

test("the last link of the chain is the context of the failure", () => {
	clearDiagnosticEventTracker();
	noteDiagnosticEvent("session-1", SESSION_DIAGNOSTIC_EVENTS.questionDetected);
	const diagnostic = buildProviderFailureDiagnostic({
		sessionId: "session-1",
		text: MNQ_ERROR,
	});
	assert.ok(diagnostic);
	assert.equal(diagnostic.event, PROVIDER_FAILURE_EVENT);
	assert.equal(diagnostic.fields.failureKind, "TypeError");
	assert.equal(diagnostic.fields.failureEvidence, "text");
	assert.equal(
		diagnostic.fields.lastEventType,
		SESSION_DIAGNOSTIC_EVENTS.questionDetected,
	);
	clearDiagnosticEventTracker();
});

test("a failure never becomes the context of a failure", () => {
	clearDiagnosticEventTracker();
	noteDiagnosticEvent("session-1", SESSION_DIAGNOSTIC_EVENTS.evaluationResult);
	// The event of the failure is not remembered as a link of the chain.
	noteDiagnosticEvent("session-1", PROVIDER_FAILURE_EVENT);
	assert.equal(
		lastDiagnosticEventType("session-1"),
		SESSION_DIAGNOSTIC_EVENTS.evaluationResult,
	);
	// The description of a failure does not change the context either: it
	// only reads it.
	const diagnostic = buildProviderFailureDiagnostic({
		sessionId: "session-1",
		text: MNQ_ERROR,
	});
	assert.ok(diagnostic);
	assert.equal(
		diagnostic.fields.lastEventType,
		SESSION_DIAGNOSTIC_EVENTS.evaluationResult,
	);
	assert.equal(
		lastDiagnosticEventType("session-1"),
		SESSION_DIAGNOSTIC_EVENTS.evaluationResult,
	);
	clearDiagnosticEventTracker();
});

test("a session has its own link of the chain", () => {
	clearDiagnosticEventTracker();
	noteDiagnosticEvent("session-1", SESSION_DIAGNOSTIC_EVENTS.questionDetected);
	noteDiagnosticEvent("session-2", SESSION_DIAGNOSTIC_EVENTS.countdownExpired);
	assert.equal(
		lastDiagnosticEventType("session-1"),
		SESSION_DIAGNOSTIC_EVENTS.questionDetected,
	);
	assert.equal(
		lastDiagnosticEventType("session-2"),
		SESSION_DIAGNOSTIC_EVENTS.countdownExpired,
	);
	assert.equal(lastDiagnosticEventType("session-3"), undefined);
	clearDiagnosticEventTracker();
});

test("the tracker keeps a name and nothing else", () => {
	clearDiagnosticEventTracker();
	// A name that is not a dotted identifier is refused: the form is what
	// keeps a body out of the tracker.
	noteDiagnosticEvent("session-1", "the provider failed with a long sentence");
	assert.equal(lastDiagnosticEventType("session-1"), undefined);
	noteDiagnosticEvent("session-1", "session.diagnostics.question.detected");
	assert.equal(
		lastDiagnosticEventType("session-1"),
		"session.diagnostics.question.detected",
	);
	clearDiagnosticEventTracker();
});

test("the tracker is bounded", () => {
	clearDiagnosticEventTracker();
	for (let index = 0; index < DIAGNOSTIC_EVENT_TRACKER_MAX_SESSIONS + 4; index += 1) {
		noteDiagnosticEvent(`session-${index}`, SESSION_DIAGNOSTIC_EVENTS.questionDetected);
	}
	// The least recent session is forgotten first.
	assert.equal(lastDiagnosticEventType("session-0"), undefined);
	assert.equal(
		lastDiagnosticEventType(`session-${DIAGNOSTIC_EVENT_TRACKER_MAX_SESSIONS + 3}`),
		SESSION_DIAGNOSTIC_EVENTS.questionDetected,
	);
	clearDiagnosticEventTracker();
});

// --- the record of the failure -----------------------------------------------

test("the facts of the failure travel and the body does not", () => {
	const dir = tempDir("provider-failure");
	try {
		const recorder = new SessionDiagnosticsRecorder({
			config: resolveSessionDiagnosticsConfig({
				env: { PI_SESSION_DIAGNOSTICS: "local", PI_SESSION_DIAGNOSTICS_DIR: dir },
			}),
		});
		const diagnostic = buildProviderFailureDiagnostic({
			sessionId: "session-1",
			text: MNQ_ERROR,
		});
		assert.ok(diagnostic);
		const event = recorder.record({
			event: diagnostic.event,
			producer: "harness",
			sessionId: "session-1",
			fields: diagnostic.fields,
		});
		assert.ok(event);
		assert.equal(event.critical, true);

		// The projection of the transport keeps every fact: none of the
		// names carries a needle of the local-only keys.
		const wire = projectDiagnosticFields(event);
		assert.equal(wire.failureKind, "TypeError");
		assert.equal(wire.failureEvidence, "text");
		for (const key of Object.keys(diagnostic.fields)) {
			assert.equal(
				LOCAL_ONLY_FIELD_KEYS.some((needle) => key.toLowerCase().includes(needle)),
				false,
				key,
			);
			assert.ok(key in wire, key);
		}

		// The record of the failure is remote: the trace of a session is
		// read on the server of the owner.
		assert.equal(classifyRecord(diagnosticRecord(event)), "remote");
		assert.equal(
			CRITICAL_SESSION_DIAGNOSTIC_EVENTS.has(SESSION_DIAGNOSTIC_EVENTS.providerFailure),
			true,
		);

		// The archive holds the facts and no body.
		const archived = readSessionArchive(dir, { sessionId: "session-1" });
		assert.equal(archived.length, 1);
		const line = JSON.stringify(archived[0]);
		assert.equal(line.includes("failureKind"), true);
		assert.equal(line.includes("reading"), false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a failure without a text is not written", () => {
	clearDiagnosticEventTracker();
	assert.equal(
		buildProviderFailureDiagnostic({ sessionId: "session-1", text: "" }),
		undefined,
	);
	assert.equal(
		buildProviderFailureDiagnostic({ sessionId: "session-1" }),
		undefined,
	);
});

test("the contract names the failure of a provider as a link of the chain", () => {
	// The source of the contract is the truth of the build: the artifact
	// is built from it, so a change of the source has to be visible here.
	assert.ok(
		contractSource.includes('providerFailure: "session.diagnostics.provider.failure"'),
	);
	assert.ok(contractSource.includes("SESSION_DIAGNOSTIC_EVENTS.providerFailure,"));
	// The built artifact carries the same name, so the name of the contract
	// and the name of the tracker cannot drift apart.
	assert.equal(
		SESSION_DIAGNOSTIC_EVENTS.providerFailure,
		PROVIDER_FAILURE_EVENT,
	);
});

// --- the wiring --------------------------------------------------------------

test("the provider boundary is captured where the attempt fails", () => {
	const seam = around(indexSource, "const failedAttempt = m.stopReason ===");
	assert.ok(seam.includes("recordProviderFailureDiagnostic("));
	// The capture uses the text of the error of the turn and nothing else.
	// The text of the turn is the one the provider wrote: the compact
	// replacement of the harness is a decision about the retry of Pi and not
	// the evidence of the failure.
	assert.ok(seam.includes("providerErrorText"));
	// The body of the message is never read on the path of the failure.
	assert.equal(seam.includes("readMessageText"), false);
});

test("the provider path of the capture reads no body of a message", () => {
	for (const source of [captureSource, diagnosticSource, trackerSource]) {
		assert.equal(source.includes("readMessageText"), false);
	}
	assert.equal(captureSource.includes("readMessageText"), false);
});

test("the write path notifies the tracker of every link of the chain", () => {
	// The link is remembered only when the recorder really wrote it.
	assert.ok(harnessSource.includes("if (recorded) noteDiagnosticEvent(options.sessionId, event);"));
	// The description of a failure is built BEFORE the failure is written,
	// so the context of the failure is the link that came before it.
	const helper = around(harnessSource, "export function recordProviderFailureDiagnostic");
	const build = helper.indexOf("buildProviderFailureDiagnostic(options)");
	const write = helper.indexOf("recordSessionDiagnostic(diagnostic.event");
	assert.ok(build >= 0);
	assert.ok(write >= 0);
	assert.ok(build < write);
});

// --- the boundary the harness owns -------------------------------------------

test("a boundary that owns its error records a stack and not a text", () => {
	clearDiagnosticEventTracker();
	noteDiagnosticEvent("session-1", SESSION_DIAGNOSTIC_EVENTS.questionDetected);
	const error = new TypeError(MNQ_ERROR);
	error.stack = [
		"TypeError: Cannot read properties of undefined (reading 'length')",
		"    at estimateMessageTokens (/home/frappe/.pi/agent/install/releases/1.6.1/node_modules/@earendil-works/pi-ai/dist/utils/estimate.js:48:33)",
	].join("\n");
	const diagnostic = buildProviderFailureDiagnostic({
		sessionId: "session-1",
		capture: captureFailure(error),
	});
	assert.ok(diagnostic);
	// The evidence says what it is: a stack, and not a text that only
	// pretends to be one.
	assert.equal(diagnostic.fields.failureEvidence, "stack");
	assert.equal(diagnostic.fields.failureKind, "TypeError");
	// The frame that named the function is the site of the failure.
	assert.equal(diagnostic.fields.failureSite, "estimateMessageTokens@estimate.js:48");
	assert.equal(diagnostic.fields.failureFrames?.length, 1);
	// The link that came before the failure is the context of the failure.
	assert.equal(diagnostic.fields.lastEventType, SESSION_DIAGNOSTIC_EVENTS.questionDetected);
	// The body of the message never travels.
	assert.equal(JSON.stringify(diagnostic).includes("reading"), false);
});

test("the two evidence kinds never mix in one record", () => {
	clearDiagnosticEventTracker();
	// The provider boundary hands over a text: the record claims no frame.
	const fromText = buildProviderFailureDiagnostic({
		sessionId: "session-1",
		text: MNQ_ERROR,
	});
	assert.ok(fromText);
	assert.equal(fromText.fields.failureEvidence, "text");
	assert.equal(fromText.fields.failureSite, undefined);
	assert.equal(fromText.fields.failureFrames, undefined);
	// The harness boundary owns its error: the record claims a frame.
	const fromError = buildProviderFailureDiagnostic({
		sessionId: "session-1",
		capture: captureFailure(new TypeError(MNQ_ERROR)),
	});
	assert.ok(fromError);
	assert.equal(fromError.fields.failureEvidence, "stack");
	assert.ok(fromError.fields.failureSite);
});

test("the harness boundary that owns its error records the capture", () => {
	// The helper belongs to the write path, so the capture of a real
	// Error is reachable and the behaviour is provable.
	const helper = around(harnessSource, "export function recordHarnessFailureDiagnostic");
	assert.ok(helper.includes("captureFailure(options.error)"));
	assert.ok(helper.includes("capture,"));
	assert.ok(helper.includes("recordProviderFailureDiagnostic("));
	// Both harness-owned error seams record the failure, so the stack
	// path is not a code path that nothing reaches.
	assert.ok(
		indexSource.includes(
			"recordHarnessFailureDiagnostic,",
		),
	);
	const waitSeam = around(indexSource, '"The wait lifecycle failed:"');
	assert.ok(waitSeam.includes(harnessFailureCall()));
	const countdownSeam = around(indexSource, '"The countdown failed:"');
	assert.ok(countdownSeam.includes(harnessFailureCall()));
});

test("the compaction seam that owns its error records the capture", () => {
	// The compaction is a boundary of the harness: the core catches the
	// failure of the compaction and hands over a real Error, so the stack
	// of the failure exists here. The estimator of the compaction is one
	// of the places where a malformed answer of the provider throws, so
	// this seam is where the stack of that failure is reachable.
	const seam = around(indexSource, '"Proactive compact failed:"', 200, 900);
	assert.ok(seam, "the compaction seam exists");
	// The exact call: the error itself is recorded, never its message,
	// and the record belongs to the session of the run.
	assert.ok(seam.includes(harnessFailureCall()));
	assert.equal(seam.includes("error: error.message"), false);
	assert.equal(seam.includes('sessionId: ""'), false);
	// The local line stays: the record is added to the behaviour, it
	// does not replace it.
	assert.ok(seam.includes("logToFile("));
});

test("the compaction seam always owns an Error, so its evidence is a stack", () => {
	// The core wraps whatever the compaction threw into an Error before
	// it calls the seam, so the seam never receives a bare string and
	// the evidence of the compaction is always a stack.
	const wrapped = new Error(String("a failure of the compaction"));
	const capture = captureFailure(wrapped);
	assert.ok(capture);
	assert.equal(capture.evidence, "stack");
	assert.equal(capture.frames.length > 0, true);
});

test("the record of the harness boundary reaches the archive", () => {
	// The behaviour of the helper is proved, not only its shape: the
	// recorder of the runtime is built on its first use, so the archive
	// of this test is the archive of the runtime.
	const dir = tempDir("harness-failure");
	const previousLocal = process.env.PI_SESSION_DIAGNOSTICS;
	const previousDir = process.env.PI_SESSION_DIAGNOSTICS_DIR;
	try {
		process.env.PI_SESSION_DIAGNOSTICS = "local";
		process.env.PI_SESSION_DIAGNOSTICS_DIR = dir;
		const error = new TypeError(MNQ_ERROR);
		error.stack = [
			"TypeError: Cannot read properties of undefined (reading 'length')",
			"    at estimateMessageTokens (/home/frappe/.pi/agent/install/releases/1.6.1/node_modules/@earendil-works/pi-ai/dist/utils/estimate.js:48:33)",
		].join("\n");
		const recorded = recordHarnessFailureDiagnostic({
			sessionId: "session-stack",
			error,
		});
		assert.ok(recorded, "the failure of the harness boundary is recorded");
		assert.equal(recorded.critical, true);
		assert.equal(recorded.fields.failureEvidence, "stack");
		assert.equal(recorded.fields.failureSite, "estimateMessageTokens@estimate.js:48");
		// The archive holds the facts of the failure and no body.
		const archived = readSessionArchive(dir, { sessionId: "session-stack" });
		const row = archived.find((entry) => entry.event === SESSION_DIAGNOSTIC_EVENTS.providerFailure);
		assert.ok(row, "the archive holds the row of the failure");
		const line = JSON.stringify(row);
		assert.equal(line.includes("failureEvidence"), true);
		assert.equal(line.includes("reading"), false);
	} finally {
		if (previousLocal === undefined) delete process.env.PI_SESSION_DIAGNOSTICS;
		else process.env.PI_SESSION_DIAGNOSTICS = previousLocal;
		if (previousDir === undefined) delete process.env.PI_SESSION_DIAGNOSTICS_DIR;
		else process.env.PI_SESSION_DIAGNOSTICS_DIR = previousDir;
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a failure of the harness boundary that is not an error records nothing", () => {
	// An invented failure is a lie: without an error there is no stack
	// and no kind, so the runtime writes nothing.
	const recorded = recordHarnessFailureDiagnostic({
		sessionId: "session-stack",
		error: undefined,
	});
	assert.equal(recorded, undefined);
});

// --- the projection of the server --------------------------------------------

test("the facts of a failure survive the projection of the server ingest", () => {
	// The projection of the server is the last thing the facts of a
	// failure meet before they travel. The frames are an array of
	// strings, and the projection has to keep them an array of strings:
	// a dropped or a mangled frame is a failure without a site, and the
	// promise of the capture is that the site travels.
	clearDiagnosticEventTracker();
	noteDiagnosticEvent(
		"session-projection",
		SESSION_DIAGNOSTIC_EVENTS.questionDetected,
	);
	const error = new TypeError(MNQ_ERROR);
	error.stack = [
		"TypeError: Cannot read properties of undefined (reading 'length')",
		"    at estimateMessageTokens (/home/frappe/.pi/agent/install/releases/1.6.1/node_modules/@earendil-works/pi-ai/dist/utils/estimate.js:48:33)",
	].join("\n");
	const capture = captureFailure(error);
	assert.equal(capture.evidence, "stack");
	const diagnostic = buildProviderFailureDiagnostic({
		sessionId: "session-projection",
		capture,
	});
	assert.ok(diagnostic);
	const projected = sanitizeRecord({
		ts: new Date().toISOString(),
		level: "error",
		source: "harness.diagnostics",
		event: diagnostic.event,
		sessionId: "session-projection",
		fields: diagnostic.fields,
	});
	assert.equal(
		projected.ok,
		true,
		"the record of the failure is accepted by the ingest",
	);
	const fields = projected.record.fields;
	// The facts arrive as they were written.
	assert.equal(fields.failureKind, "TypeError");
	assert.equal(fields.failureEvidence, "stack");
	assert.equal(fields.failureSite, "estimateMessageTokens@estimate.js:48");
	assert.equal(
		Array.isArray(fields.failureFrames),
		true,
		"the frames stay an array of strings",
	);
	assert.deepEqual(fields.failureFrames, [
		"estimateMessageTokens@estimate.js:48",
	]);
	// The context of the failure travels with it.
	assert.equal(
		fields.lastEventType,
		SESSION_DIAGNOSTIC_EVENTS.questionDetected,
	);
	// The body of the message does not travel, and neither does the
	// layout of the machine.
	const line = JSON.stringify(projected.record);
	assert.equal(line.includes("reading"), false);
	assert.equal(line.includes("/home/frappe"), false);
	clearDiagnosticEventTracker();
});
