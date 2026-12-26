/**
 * The wiring of the capture of the layers of an answer.
 *
 * The behaviour of the capture is tested in its own suite: the layers, the
 * absence of a layer, the sanitizer and the writer.
 *
 * This suite checks that the harness wires the capture the way the contract
 * asks:
 *
 * - the delta of the stream is remembered while the answer arrives,
 * - the layers of the turn are recorded when the turn ends and before the
 *   failure of the turn is classified, so a turn that fails is captured
 *   like a turn that succeeds,
 * - the capture is armed by the operator and it is off by default, so the
 *   harness pays nothing when nobody is looking,
 * - the capture is local: it writes a file that the operator named and it
 *   never reaches the server.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const indexSource = readFileSync(new URL("../index.ts", import.meta.url), "utf8");
const observationSource = readFileSync(
	new URL("../harness/provider-observation.ts", import.meta.url),
	"utf8",
);

test("the harness wires the capture of the layers", () => {
	assert.match(
		indexSource,
		/import \{\s*appendProviderObservation,\s*observeHarnessTurn,\s*providerObservationFile,?\s*\} from "\.\/harness\/provider-observation\.ts";/,
		"the harness imports the capture of the layers",
	);
});

test("the delta of the stream is remembered while the answer arrives", () => {
	assert.match(
		indexSource,
		/pi\.on\("message_update",[\s\S]{0,400}?textDeltaOf\(event\.assistantMessageEvent\)[\s\S]{0,400}?if \(providerObservationFile\(\)\) \{\s*rememberProviderObservationDelta\(delta\);\s*\}/,
		"the message update seam remembers the delta of the stream when the capture is armed",
	);
});

test("the layers of the turn are recorded when the turn ends", () => {
	// The call must live in the handler of the message end seam. A fixed
	// window of characters is not the shape of the handler: a handler that
	// grows by a line moves the call out of the window without changing
	// the wiring, and the window then fails on a change that is not a
	// defect of the wiring.
	const call = indexSource.indexOf("recordProviderObservationOfTurn(event.message)");
	assert.ok(call > 0, "the message end seam records the layers of the turn");

	// The handler that holds the call is the last registration of the
	// message end seam before it.
	const handler = indexSource.lastIndexOf('pi.on("message_end"', call);
	assert.ok(handler > 0, "the call is inside the handler of the message end seam");

	// And the call comes before the next registration, so it belongs to
	// that handler and to no other.
	const next = indexSource.indexOf('pi.on("', handler + 1);
	assert.ok(
		next > call,
		"the call belongs to the handler of the message end seam",
	);
});

test("the layers are recorded before the failure of the turn is classified", () => {
	const record = indexSource.indexOf("recordProviderObservationOfTurn(event.message)");
	const classify = indexSource.indexOf("classifyProviderFailure(providerErrorText)");
	assert.ok(record > 0, "the seam records the layers of the turn");
	assert.ok(classify > 0, "the seam classifies the failure of the turn");
	assert.ok(
		record < classify,
		"the layers of the turn are recorded before its failure is classified",
	);
});

test("the capture is armed by the operator and it is off by default", () => {
	assert.match(
		observationSource,
		/export const PROVIDER_OBSERVATION_FILE = "PI_PROVIDER_OBSERVATION";/,
		"the capture is armed by the environment variable of the operator",
	);
	assert.match(
		indexSource,
		/const file = providerObservationFile\(\);\s*const deltas = providerObservationDeltas;\s*providerObservationDeltas = \[\];\s*if \(!file\) return;/,
		"the capture writes nothing when no file was named",
	);
});

test("the deltas of the turn are bounded", () => {
	assert.match(
		indexSource,
		/const PROVIDER_OBSERVATION_MAX_DELTAS = \d+;/,
		"the number of the deltas of a turn is bounded",
	);
	assert.match(
		indexSource,
		/if \(providerObservationDeltas\.length >= PROVIDER_OBSERVATION_MAX_DELTAS\) return;/,
		"the buffer of the deltas stops at its bound",
	);
});

test("the capture stays local", () => {
	assert.match(
		observationSource,
		/appendFileSync\(path, `\$\{JSON\.stringify\(record\)\}\\n`, "utf8"\);/,
		"the capture writes into the file that the operator named",
	);
	// The capture never reaches the server: the module writes a file and it
	// calls no transport.
	assert.ok(
		!/centralInfo|centralWarn|centralError|fetch\(|http/.test(observationSource),
		"the capture never ships anything",
	);
});
