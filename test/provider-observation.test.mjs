/**
 * The capture of the layers of an answer of a provider.
 *
 * The leak of the marker was a question with an imprecise answer: did the
 * provider send the malformed invocation in the body of the response or in a
 * delta of the stream? A delta travels inside the body as well, so the two
 * are not two places but two moments of the same place.
 *
 * The capture therefore keeps the layers apart, marks a layer that the
 * harness cannot reach as not available with the reason why, and never fills
 * a layer with the text of another one.
 *
 * The fixtures are synthetic and sanitized: a stream of events and the
 * blocks that the adapter produced from it. They prove the shape of the
 * layers without a network and without a credential.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync } from "node:fs";
import { fileURLToPath } from "node:url";

import {
	appendProviderObservation,
	compareLayers,
	HARNESS_DELTA_NOT_OBSERVED,
	layersWith,
	observeHarnessTurn,
	observeProviderLayers,
	PROVIDER_EVENT_NOT_OBSERVED,
	PROVIDER_OBSERVATION_FILE,
	PROVIDER_OBSERVATION_LAYERS,
	PROVIDER_OBSERVATION_MAX_TEXT,
	PROVIDER_OBSERVATION_UNKNOWN_LAYER,
	providerObservationFile,
	RENDERED_OUTPUT_NOT_OBSERVED,
	sanitizeObservationText,
} from "../harness/provider-observation.ts";

const FIXTURE_DIR = fileURLToPath(
	new URL("./fixtures/provider-observation/", import.meta.url),
);

/** The text of the synthetic invocation of the fixtures. */
const MARKER = "[[invoke:bash]]";

/**
 * Read the stream of the fixture the way a reader of events reads it: the
 * `data:` lines carry the JSON of the events.
 */
function readStreamEvents() {
	const raw = readFileSync(`${FIXTURE_DIR}malformed-invocation.sse`, "utf8");
	const events = [];
	for (const block of raw.split("\n\n")) {
		for (const line of block.split("\n")) {
			if (!line.startsWith("data:")) continue;
			events.push(JSON.parse(line.slice("data:".length).trim()));
		}
	}
	return events;
}

/** The text of the deltas of the stream: the layer of the provider. */
function providerTextOf(events) {
	let text = "";
	for (const event of events) {
		if (event.type !== "content_block_delta") continue;
		const delta = event.delta;
		if (delta?.type !== "text_delta") continue;
		text += typeof delta.text === "string" ? delta.text : "";
	}
	return text;
}

/** The text of the blocks of the adapter: the layer of the adapter. */
function adapterTextOf() {
	const fixture = JSON.parse(
		readFileSync(`${FIXTURE_DIR}adapter-blocks.json`, "utf8"),
	);
	return fixture.message.content
		.filter((block) => block.type === "text" && typeof block.text === "string")
		.map((block) => block.text)
		.join("");
}

test("the layers of an answer are recorded apart", () => {
	const events = readStreamEvents();
	const providerText = providerTextOf(events);
	const adapterText = adapterTextOf();

	assert.ok(providerText.includes(MARKER));
	assert.ok(adapterText.includes(MARKER));

	const observations = observeProviderLayers({
		providerEvent: providerText,
		adapterBlock: adapterText,
		harnessDelta: adapterText,
		unavailable: {
			rendered_output:
				"pi renders the answer of the provider and the harness does not see the rendering",
		},
	});

	assert.equal(observations.length, PROVIDER_OBSERVATION_LAYERS.length);
	assert.deepEqual(
		observations.map((observation) => observation.layer),
		[...PROVIDER_OBSERVATION_LAYERS],
	);

	const rendered = observations.find(
		(observation) => observation.layer === "rendered_output",
	);
	assert.equal(rendered?.available, false);
	assert.equal(rendered?.text, "");
	assert.match(rendered?.reason ?? "", /does not see the rendering/);
});

test("a layer that carries the text is never filled with the text of another one", () => {
	const observations = observeProviderLayers({
		adapterBlock: MARKER,
		harnessDelta: MARKER,
	});

	const provider = observations.find(
		(observation) => observation.layer === "provider_event",
	);
	assert.equal(provider?.available, false);
	assert.equal(provider?.text, "");
	assert.equal(provider?.reason, PROVIDER_OBSERVATION_UNKNOWN_LAYER);
});

test("the delta of the stream and the block of the adapter carry the same text", () => {
	const events = readStreamEvents();
	const providerText = providerTextOf(events);
	const adapterText = adapterTextOf();

	// The fact that makes the binary of the body and the delta imprecise:
	// the delta of the stream arrives inside the body of the response.
	assert.equal(providerText, adapterText);

	const observations = observeProviderLayers({
		providerEvent: providerText,
		adapterBlock: adapterText,
	});
	const carrying = layersWith(observations, MARKER);
	assert.deepEqual(carrying, ["provider_event", "adapter_block"]);
});

test("the comparison names the layers that carry the text and the layers that do not exist", () => {
	const observations = observeProviderLayers({
		providerEvent: "nothing of the marker here",
		adapterBlock: MARKER,
	});
	const comparison = compareLayers(observations, MARKER);

	assert.equal(comparison.length, PROVIDER_OBSERVATION_LAYERS.length);
	assert.deepEqual(
		comparison.map((entry) => entry.carries),
		[false, true, false, false],
	);
	assert.deepEqual(
		comparison.map((entry) => entry.available),
		[true, true, false, false],
	);
});

test("the text of an observation is bounded", () => {
	const long = "x".repeat(PROVIDER_OBSERVATION_MAX_TEXT + 500);
	const clean = sanitizeObservationText(long);
	assert.equal(clean.length, PROVIDER_OBSERVATION_MAX_TEXT + "...(the text was cut)".length);
	assert.ok(clean.endsWith("...(the text was cut)"));
});

test("a credential and a path of the private machine never reach an observation", () => {
	const observations = observeProviderLayers({
		adapterBlock:
			"the token sk-abcdef123456 was read from /home/someone/keys/token.txt",
	});
	const text = observations[1]?.text ?? "";
	assert.ok(!text.includes("sk-abcdef123456"));
	assert.ok(text.includes("<redacted>"));
	assert.ok(!text.includes("/home/someone"));
	assert.ok(text.includes("token.txt"));
});

test("the capture never throws when the text is empty", () => {
	const observations = observeProviderLayers({});
	for (const observation of observations) {
		assert.equal(observation.available, false);
		assert.equal(observation.text, "");
		assert.ok((observation.reason ?? "").length > 0);
	}
});

test("the turn of the harness names the layers that it cannot reach", () => {
	const observations = observeHarnessTurn({
		adapterBlock: MARKER,
		harnessDelta: MARKER,
	});
	const reasonOf = (layer) =>
		observations.find((observation) => observation.layer === layer)?.reason;

	assert.equal(reasonOf("provider_event"), PROVIDER_EVENT_NOT_OBSERVED);
	assert.equal(reasonOf("rendered_output"), RENDERED_OUTPUT_NOT_OBSERVED);
	assert.equal(reasonOf("harness_delta"), undefined);
	assert.deepEqual(layersWith(observations, MARKER), [
		"adapter_block",
		"harness_delta",
	]);
});

test("a turn without a delta names the reason of the delta layer", () => {
	const observations = observeHarnessTurn({ adapterBlock: MARKER });
	const delta = observations.find(
		(observation) => observation.layer === "harness_delta",
	);
	assert.equal(delta?.available, false);
	assert.equal(delta?.reason, HARNESS_DELTA_NOT_OBSERVED);
});

test("the capture is armed only when the operator names a file", () => {
	assert.equal(providerObservationFile({}), undefined);
	assert.equal(providerObservationFile({ [PROVIDER_OBSERVATION_FILE]: "  " }), undefined);
	assert.equal(
		providerObservationFile({ [PROVIDER_OBSERVATION_FILE]: "/tmp/mnq/capture.ndjson" }),
		"/tmp/mnq/capture.ndjson",
	);
});

test("the capture writes one record per turn and it never throws", () => {
	const file = `${mkdtempSync("/tmp/mnq-observation-")}/capture.ndjson`;
	appendProviderObservation(
		file,
		observeHarnessTurn({ adapterBlock: MARKER, harnessDelta: MARKER }),
		new Date("2026-12-10T00:00:00.000Z"),
	);
	const lines = readFileSync(file, "utf8").trim().split("\n");
	assert.equal(lines.length, 1);
	const record = JSON.parse(lines[0]);
	assert.equal(record.ts, "2026-12-10T00:00:00.000Z");
	assert.equal(record.layers.length, PROVIDER_OBSERVATION_LAYERS.length);
	const provider = record.layers.find((layer) => layer.layer === "provider_event");
	assert.equal(provider.available, false);
	assert.equal(provider.reason, PROVIDER_EVENT_NOT_OBSERVED);

	// A file that cannot be written is a lost observation and never a broken
	// turn: the writer never throws.
	assert.doesNotThrow(() =>
		appendProviderObservation(
			"/proc/self/definitely-not-writable/capture.ndjson",
			observeHarnessTurn({ adapterBlock: MARKER }),
		),
	);
});
