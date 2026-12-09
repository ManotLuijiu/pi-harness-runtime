/**
 * The component that stopped a run.
 *
 * A run that ends in an abort says only that the run was aborted. The
 * component that stopped it is a different fact, and the record of the
 * session has to keep it: a stop of the guard of a repetition, a stop of
 * the harness itself and the Escape of the human are three different
 * things, and only the last one is a decision of the human.
 *
 * Two seams observe the stop of a run: the boundary of the run and the
 * settlement of the run. Both see the same stop, so the record of the
 * stop belongs to the run and is written once.
 *
 * This file proves:
 *
 *   - the arbitration of the cause: the strongest fact wins,
 *   - the claim of the record: one record per run,
 *   - the life of the attribution: the next run does not inherit it,
 *   - the mapping of the facts to a cause,
 *   - the wiring in index.ts: the boundary names the cause, the
 *     settlement writes the record, and the start of a run forgets it.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
	attributeRunStop,
	attributeRunStopFromFacts,
	claimRunStopRecord,
	clearRunStopAttribution,
	readRunStopAttribution,
	settleRunStop,
} from "../harness/run-stop-attribution.ts";
import { classifyRunStop } from "../harness/repetition-guard.ts";
import {
	clearInternalControlTurnStop,
	markInternalControlTurnStop,
	readInternalControlTurnStop,
} from "../harness/run-stop.ts";
import {
	isCriticalSessionDiagnostic,
	projectDiagnosticFields,
	SESSION_DIAGNOSTIC_EVENTS,
} from "../packages/logging/dist/index.js";

const indexSource = readFileSync(new URL("../index.ts", import.meta.url), "utf8");

/**
 * The source around a place, with a window before and after it.
 */
function around(source, needle, before = 0, after = 1600) {
	const at = source.indexOf(needle);
	if (at === -1) return "";
	return source.slice(Math.max(0, at - before), at + after);
}

// --- the arbitration of the cause -------------------------------------------

test("the strongest cause of the run wins", () => {
	clearRunStopAttribution();
	// The human aborts the run, and later a seam learns that the guard
	// was the component that stopped it: the guard is the better name.
	assert.equal(attributeRunStop("human"), "human");
	assert.equal(attributeRunStop("guard"), "guard");
	// A weaker cause does not downgrade a stronger one.
	assert.equal(attributeRunStop("human"), "guard");
	assert.equal(readRunStopAttribution(), "guard");
	clearRunStopAttribution();
});

test("the harness stop is stronger than the abort of the human", () => {
	clearRunStopAttribution();
	assert.equal(attributeRunStop("human"), "human");
	assert.equal(attributeRunStop("internal"), "internal");
	assert.equal(attributeRunStop("human"), "internal");
	clearRunStopAttribution();
});

test("a run that was not stopped has no cause", () => {
	clearRunStopAttribution();
	assert.equal(readRunStopAttribution(), undefined);
	assert.equal(attributeRunStopFromFacts({ aborted: false, stoppedByGuard: false, stoppedInternally: false }), undefined);
	assert.equal(readRunStopAttribution(), undefined);
	clearRunStopAttribution();
});

// --- the mapping of the facts -----------------------------------------------

test("the facts of a seam name the component that stopped the run", () => {
	clearRunStopAttribution();
	// The guard of a repetition stopped the run.
	assert.equal(
		attributeRunStopFromFacts({
			aborted: true,
			stoppedByGuard: true,
			stoppedInternally: false,
		}),
		"guard",
	);
	clearRunStopAttribution();
	// The harness stopped the run itself.
	assert.equal(
		attributeRunStopFromFacts({
			aborted: true,
			stoppedByGuard: false,
			stoppedInternally: true,
		}),
		"internal",
	);
	clearRunStopAttribution();
	// The Escape of the human: nothing else is known.
	assert.equal(
		attributeRunStopFromFacts({
			aborted: true,
			stoppedByGuard: false,
			stoppedInternally: false,
		}),
		"human",
	);
	clearRunStopAttribution();
});

test("the mapping of the facts is the mapping of the guard", () => {
	// The cause of a stop is named in one place, so both seams of the
	// harness and this module call the same stop the same name.
	for (const facts of [
		{ aborted: true, stoppedByGuard: true, stoppedInternally: false },
		{ aborted: true, stoppedByGuard: false, stoppedInternally: true },
		{ aborted: true, stoppedByGuard: false, stoppedInternally: false },
		{ aborted: false, stoppedByGuard: false, stoppedInternally: false },
	]) {
		const expected = classifyRunStop({
			stoppedByGuard: facts.stoppedByGuard,
			stoppedInternally: facts.stoppedInternally,
			stopReason: facts.aborted ? "aborted" : undefined,
		});
		clearRunStopAttribution();
		const observed = attributeRunStopFromFacts(facts);
		assert.equal(observed, expected === "none" ? undefined : expected);
		clearRunStopAttribution();
	}
});

// --- the claim of the record -------------------------------------------------

test("the record of the stop of a run is written once", () => {
	clearRunStopAttribution();
	attributeRunStop("guard");
	assert.equal(claimRunStopRecord(), "guard");
	// The second seam that sees the same stop gets nothing: the archive
	// does not carry the same stop twice.
	assert.equal(claimRunStopRecord(), undefined);
	clearRunStopAttribution();
});

test("a run without a stop has no record", () => {
	clearRunStopAttribution();
	assert.equal(claimRunStopRecord(), undefined);
	clearRunStopAttribution();
});

test("the settlement of a run writes the record of the stop", () => {
	clearRunStopAttribution();
	// The guard stopped the run.
	assert.equal(
		settleRunStop({
			aborted: true,
			stoppedByGuard: true,
			stoppedInternally: false,
		}),
		"guard",
	);
	// The second settlement of the same run writes nothing.
	assert.equal(
		settleRunStop({
			aborted: true,
			stoppedByGuard: true,
			stoppedInternally: false,
		}),
		undefined,
	);
	clearRunStopAttribution();
});

test("a run that never reached the boundary is named by the settlement alone", () => {
	// A run that the harness stopped on an obsolete continuation carries
	// no assistant message, so the boundary of the run never runs and
	// nothing named the stop before the settlement of the run. The
	// settlement has to name the stop of the harness on its own.
	clearRunStopAttribution();
	assert.equal(
		settleRunStop({
			aborted: true,
			stoppedByGuard: false,
			stoppedInternally: true,
		}),
		"internal",
		"the settlement names the stop of the harness on its own",
	);
	// The record of the stop of the run is written once.
	assert.equal(
		settleRunStop({
			aborted: true,
			stoppedByGuard: false,
			stoppedInternally: true,
		}),
		undefined,
	);
	clearRunStopAttribution();
});

test("an ordinary run writes no record of a stop", () => {
	clearRunStopAttribution();
	assert.equal(
		settleRunStop({
			aborted: false,
			stoppedByGuard: false,
			stoppedInternally: false,
		}),
		undefined,
	);
	clearRunStopAttribution();
});

test("a cause that the boundary named survives a settlement that sees no abort", () => {
	// A core without the flag of the event and without the signal of the
	// run does not tell the settlement that the run was aborted. The
	// boundary of the run knows it, and the record of the stop is still
	// written.
	clearRunStopAttribution();
	attributeRunStop("human");
	assert.equal(
		settleRunStop({
			aborted: false,
			stoppedByGuard: false,
			stoppedInternally: false,
		}),
		"human",
	);
	clearRunStopAttribution();
});

test("the next run does not inherit the stop of the run that was over", () => {
	clearRunStopAttribution();
	attributeRunStop("guard");
	claimRunStopRecord();
	// The start of the next run forgets the cause and the claim.
	clearRunStopAttribution();
	assert.equal(readRunStopAttribution(), undefined);
	assert.equal(claimRunStopRecord(), undefined);
	assert.equal(
		settleRunStop({
			aborted: true,
			stoppedByGuard: false,
			stoppedInternally: false,
		}),
		"human",
		"the next run writes its own record",
	);
	clearRunStopAttribution();
});

// --- the contract of the record ----------------------------------------------

test("the record of the stop is a link of the chain and never sampled", () => {
	assert.equal(
		SESSION_DIAGNOSTIC_EVENTS.runStopped,
		"session.diagnostics.run.stopped",
	);
	assert.equal(
		isCriticalSessionDiagnostic(SESSION_DIAGNOSTIC_EVENTS.runStopped),
		true,
		"the link of the stop may never be sampled away",
	);
});

test("the cause of the stop survives the way to the server", () => {
	const fields = projectDiagnosticFields({
		eventId: "e-1",
		seq: 1,
		ts: "2026-12-09T00:00:00.000Z",
		event: SESSION_DIAGNOSTIC_EVENTS.runStopped,
		producer: "harness",
		sessionId: "session-1",
		critical: true,
		fields: { stopCause: "guard" },
	});
	assert.equal(fields.stopCause, "guard");
});

// --- the wiring in index.ts --------------------------------------------------

test("the start of a run forgets the stop of the run that was over", () => {
	const start = around(indexSource, 'pi.on("agent_start"');
	assert.match(start, /clearRunStopAttribution\(\)/);
});

test("the boundary of a run names the cause and writes no record", () => {
	const boundary = around(indexSource, "const stop = classifyRunStop({");
	assert.match(boundary, /attributeRunStop\(stop\)/);
	// The boundary does not write the record: the run is over only at its
	// settlement.
	assert.doesNotMatch(boundary, /recordRunStop\(/);
});

test("the settlement of a run writes the record of the stop", () => {
	const settled = around(indexSource, "const abortedRun =");
	// The settlement reads the facts of the harness and writes the record
	// of the stop through the helper that owns the write.
	assert.match(settled, /recordSettledRunStop\(abortedRun\)/);
	// The abort of the run is read from the event of the core and from
	// the signal of the run, so a core without the flag still works.
	assert.match(settled, /"aborted" in event && event\.aborted === true/);
	assert.match(settled, /activeRunAbortSignal\?\.aborted === true/);
	// The helper settles the stop and writes the record.
	const helper = around(indexSource, "function recordSettledRunStop(");
	assert.match(helper, /settleRunStop\(\{/);
	assert.match(helper, /stoppedByGuard: repetitionGuard\.stoppedByGuard\(\)/);
	assert.match(helper, /stoppedInternally: readInternalControlTurnStop\(\)/);
	assert.match(helper, /if \(cause\) recordRunStop\(cause\)/);
});

test("the fact of the stop of the harness survives being read", () => {
	// Both seams read the fact of the stop of the harness, the boundary of
	// the run first. A reader that emptied the fact would leave the
	// settlement of a run without a boundary without the stop it had.
	clearInternalControlTurnStop();
	markInternalControlTurnStop();
	assert.equal(readInternalControlTurnStop(), true);
	// The fact is still there after it was read.
	assert.equal(readInternalControlTurnStop(), true);
	// The start of the next run forgets it.
	clearInternalControlTurnStop();
	assert.equal(readInternalControlTurnStop(), false);
});

test("the fact of the stop of the harness is read and never taken", () => {
	// The fact of the stop of the harness belongs to the run that is
	// going, and both seams read it. A reader that took the fact would
	// empty it before the settlement of the run, and a run without a
	// boundary would lose the stop it had.
	assert.doesNotMatch(indexSource, /takeInternalControlTurnStop\(/);
	// The signal of the run is learned at the boundary of the run, so a
	// run without an assistant message learns of the abort from the event
	// of the core instead.
	const signal = around(
		indexSource,
		"activeRunAbortSignal = ctx.signal",
		800,
		200,
	);
	assert.match(signal, /pi\.on\("message_end"/);
});

test("the record of the stop names the cause as a field of the session", () => {
	const record = around(indexSource, "function recordRunStop(");
	assert.match(record, /SESSION_DIAGNOSTIC_EVENTS\.runStopped/);
	assert.match(record, /stopCause: cause/);
});
