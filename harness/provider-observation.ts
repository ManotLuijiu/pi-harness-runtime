import { appendFileSync } from "node:fs";

/**
 * The observations of one answer of a provider, kept apart.
 *
 * The question behind the leak of the marker was "did the provider send the
 * malformed invocation in the body of the response or in a delta of the
 * stream?". That binary is imprecise: a delta of a stream travels inside the
 * body of the response as well, so "the body" and "the delta" are not two
 * places but two moments of the same place. So a capture keeps the LAYERS
 * apart and never merges them into one answer:
 *
 *   provider_event   the event the provider delivered, as it arrived
 *   adapter_block    the block the adapter of the provider produced
 *   harness_delta    the text the harness observed while it arrived
 *   rendered_output  the text the harness rendered
 *
 * A layer that the harness cannot reach is reported as NOT AVAILABLE, with
 * the reason why. It is never guessed and never filled with the text of
 * another layer: an observation that does not exist is a fact, and it is
 * different from an empty text.
 *
 * Every text is bounded and sanitized, because an observation may carry the
 * content of the user. The capture stays on the machine: it is a local
 * artifact of an investigation and it never travels to the server.
 */

/** The layers of an answer, in the order of the path of the text. */
export const PROVIDER_OBSERVATION_LAYERS = [
	"provider_event",
	"adapter_block",
	"harness_delta",
	"rendered_output",
] as const;

/** One layer of an answer. */
export type ProviderObservationLayer = (typeof PROVIDER_OBSERVATION_LAYERS)[number];

/** The longest text of one observation that is kept. */
export const PROVIDER_OBSERVATION_MAX_TEXT = 2000;

/** The text that says that a text was cut. */
export const PROVIDER_OBSERVATION_TRUNCATION = "...(the text was cut)";

/** One observation of one layer. */
export interface ProviderObservation {
	/** The layer this observation describes. */
	layer: ProviderObservationLayer;
	/** The layer was reachable. */
	available: boolean;
	/** The bounded and sanitized text of the layer. */
	text: string;
	/** Why the layer was not reachable. */
	reason?: string;
}

/** The observations that the caller can offer. */
export interface ProviderObservationInput {
	/** The event the provider delivered, as it arrived. */
	providerEvent?: string | undefined;
	/** The block the adapter of the provider produced. */
	adapterBlock?: string | undefined;
	/** The text the harness observed while it arrived. */
	harnessDelta?: string | undefined;
	/** The text the harness rendered. */
	renderedOutput?: string | undefined;
	/**
	 * Why a layer was not reachable, per layer. A layer that is not named
	 * here and that carries no text is reported as not available with the
	 * general reason.
	 */
	unavailable?: Partial<Record<ProviderObservationLayer, string>>;
}

/** The reason a layer is not reachable when the caller names no other one. */
export const PROVIDER_OBSERVATION_UNKNOWN_LAYER =
	"the harness did not observe this layer";

/** The reason the raw event of the provider is not observed by the harness. */
export const PROVIDER_EVENT_NOT_OBSERVED =
	"pi hands over the completed message of the provider and not the raw event of the stream";

/** The reason the delta of the stream is not observed by the harness. */
export const HARNESS_DELTA_NOT_OBSERVED =
	"pi delivers the completed message and not the deltas of the stream";

/** The reason the rendered output is not observed by the harness. */
export const RENDERED_OUTPUT_NOT_OBSERVED =
	"pi renders the answer of the provider and the harness does not see the rendering";

/** The name of the environment variable that arms the capture. */
export const PROVIDER_OBSERVATION_FILE = "PI_PROVIDER_OBSERVATION";

const CREDENTIAL_PATTERNS: RegExp[] = [
	/\bBearer\s+[A-Za-z0-9._~+/=-]{6,}/gi,
	/\b(?:sk|pk|rk|ghp|gho|ghs|github_pat|xoxb|xoxp|glpat)[-_][A-Za-z0-9_-]{6,}/g,
	/\b[A-Fa-f0-9]{32,}\b/g,
];

const ABSOLUTE_PATH = /(?:[A-Za-z]:)?(?:\/[^\s"'`]+)+/g;

/**
 * The name of a path, without its directories.
 *
 * The directories are the shape of the private machine, so they are dropped.
 * The name of the file is what names the place.
 */
function basenameOfPath(path: string): string {
	const parts = path.split("/").filter(Boolean);
	const name = parts.at(-1) ?? path;
	return name.length > 0 ? name : "path";
}

/**
 * Reduce the text of an observation to a bounded and safe form.
 *
 * The text may carry a credential and it may carry the path of the private
 * machine, so both are removed before the text is kept.
 */
export function sanitizeObservationText(text: string): string {
	let clean = text;
	for (const pattern of CREDENTIAL_PATTERNS) {
		clean = clean.replace(pattern, "<redacted>");
	}
	clean = clean.replace(ABSOLUTE_PATH, (path) => basenameOfPath(path));
	if (clean.length <= PROVIDER_OBSERVATION_MAX_TEXT) return clean;
	return (
		clean.slice(0, PROVIDER_OBSERVATION_MAX_TEXT) + PROVIDER_OBSERVATION_TRUNCATION
	);
}

/**
 * The observations of the layers, in the order of the layers.
 *
 * A layer without a text is not available, and the reason names why. The
 * caller may name the reason of a layer; the layers it does not name are
 * reported with the general reason.
 */
export function observeProviderLayers(
	input: ProviderObservationInput,
): ProviderObservation[] {
	const texts = {
		provider_event: input.providerEvent,
		adapter_block: input.adapterBlock,
		harness_delta: input.harnessDelta,
		rendered_output: input.renderedOutput,
	} satisfies Record<ProviderObservationLayer, string | undefined>;

	return PROVIDER_OBSERVATION_LAYERS.map((layer) => {
		const text = texts[layer];
		if (text !== undefined && text.length > 0) {
			return { layer, available: true, text: sanitizeObservationText(text) };
		}
		const reason = input.unavailable?.[layer] ?? PROVIDER_OBSERVATION_UNKNOWN_LAYER;
		return { layer, available: false, text: "", reason };
	});
}

/** One layer, compared with a needle. */
export interface ProviderLayerComparison {
	/** The layer this comparison describes. */
	layer: ProviderObservationLayer;
	/** The layer was reachable. */
	available: boolean;
	/** The text of the layer carries the needle. */
	carries: boolean;
}

/**
 * The observations of a turn of the harness.
 *
 * The harness sees the blocks that the adapter produced and nothing below
 * them, so the other layers are named as not available with the reason why.
 * A capture that fills them would guess, and a guess about the origin of a
 * text is worse than an honest absence.
 */
export function observeHarnessTurn(input: {
	/** The text of the blocks that the adapter produced. */
	adapterBlock?: string | undefined;
	/** The text of the deltas that the harness observed. */
	harnessDelta?: string | undefined;
}): ProviderObservation[] {
	const unavailable: Partial<Record<ProviderObservationLayer, string>> = {
		provider_event: PROVIDER_EVENT_NOT_OBSERVED,
		rendered_output: RENDERED_OUTPUT_NOT_OBSERVED,
	};
	if (input.harnessDelta === undefined) {
		unavailable.harness_delta = HARNESS_DELTA_NOT_OBSERVED;
	}
	return observeProviderLayers({
		adapterBlock: input.adapterBlock,
		harnessDelta: input.harnessDelta,
		unavailable,
	});
}

/**
 * The file the capture writes into, when the operator armed it.
 *
 * The capture is off unless a path is named, so the harness pays nothing
 * when nobody is looking.
 */
export function providerObservationFile(
	env: Record<string, string | undefined> = process.env,
): string | undefined {
	const raw = env[PROVIDER_OBSERVATION_FILE];
	if (raw === undefined) return undefined;
	const trimmed = raw.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Append the observations of a turn to the local file of the capture.
 *
 * The capture is best effort: a file that cannot be written is a lost
 * observation and never a broken turn. The record holds no credential and
 * it stays on the machine.
 */
export function appendProviderObservation(
	path: string,
	observations: ProviderObservation[],
	now: Date = new Date(),
): void {
	try {
		const record = {
			ts: now.toISOString(),
			layers: observations.map((observation) => {
				const layer: {
					layer: ProviderObservationLayer;
					available: boolean;
					text: string;
					reason?: string;
				} = {
					layer: observation.layer,
					available: observation.available,
					text: observation.text,
				};
				if (observation.reason) layer.reason = observation.reason;
				return layer;
			}),
		};
		appendFileSync(path, `${JSON.stringify(record)}\n`, "utf8");
	} catch {
		// The capture never breaks the work of the turn.
	}
}

/**
 * Compare the layers with a needle, one layer at a time.
 *
 * The result is the answer the review asked for: the layers that carry the
 * text are named, and the layers that do not exist are named as well. The
 * layers are never merged, so a caller cannot read "the body" out of the
 * result when only a delta was observed.
 */
export function compareLayers(
	observations: ProviderObservation[],
	needle: string,
): ProviderLayerComparison[] {
	return observations.map((observation) => ({
		layer: observation.layer,
		available: observation.available,
		carries:
			observation.available && needle.length > 0
				? observation.text.includes(needle)
				: false,
	}));
}

/**
 * The layers whose text carries the needle.
 *
 * The list is empty when no layer carries it, and it names the layers that
 * do not exist as well, so an empty answer is never mistaken for a layer
 * that was not observed.
 */
export function layersWith(
	observations: ProviderObservation[],
	needle: string,
): ProviderObservationLayer[] {
	return compareLayers(observations, needle)
		.filter((comparison) => comparison.carries)
		.map((comparison) => comparison.layer);
}
