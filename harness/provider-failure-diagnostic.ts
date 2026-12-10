/**
 * The description of a failure of a provider.
 *
 * The module turns the text of a failed turn into the facts of one link
 * of the chain of the session. It is deliberately small and it depends on
 * nothing but the capture and the tracker:
 *
 *   captureFailureText(text)   the evidence, reduced to a code
 *   lastDiagnosticEventType()  the link of the chain that came before
 *
 * Two rules are the reason the module exists:
 *
 *   1. The evidence of the provider boundary is a TEXT. The core of Pi
 *      hands over the message of the error and never its stack, so the
 *      description says `text` and never claims a frame. The site and
 *      the frames stay absent: an absent field is a fact, and it is
 *      different from an empty stack.
 *   2. The context is read BEFORE the failure is written. The link that
 *      came before the failure is the context of the failure, and a
 *      failure never becomes the context of a failure.
 *
 * The module has no dependency on the recorder, so the write stays in
 * the single write path of the harness.
 */

import {
	captureFailureText,
	type ProviderFailureCapture,
} from "./provider-failure-capture.ts";
import {
	lastDiagnosticEventType,
	PROVIDER_FAILURE_EVENT,
} from "./session-diagnostic-event-tracker.ts";

/** The event of the contract that describes a failure of a provider. */
export { PROVIDER_FAILURE_EVENT };

/**
 * The facts of a failure of a provider.
 *
 * The names avoid every needle of the local-only field keys, so the
 * facts travel to an owner-controlled server when the trace is shipped.
 */
export interface ProviderFailureDiagnosticFields {
	/** The class of the error, as a code. */
	failureKind: string;
	/** The kind of the evidence: the provider boundary has a text. */
	failureEvidence: string;
	/** The function that threw, when a stack named it. */
	failureSite?: string;
	/** The frames of the stack, sanitized and bounded. */
	failureFrames?: string[];
	/** The last link of the chain before the failure. */
	lastEventType?: string;
}

/**
 * The description of a failure of a provider.
 *
 * The event and the fields are returned apart, because the write belongs
 * to the write path of the harness and this module only describes.
 */
export interface ProviderFailureDiagnostic {
	/** The event of the contract. */
	event: typeof PROVIDER_FAILURE_EVENT;
	/** The facts of the failure. */
	fields: ProviderFailureDiagnosticFields;
}

/**
 * Describe a failure of a provider from the text of its message.
 *
 * The text is the only thing the provider boundary hands over, so the
 * description never claims a stack. The context is the last link of the
 * chain of the session, read before the failure is written.
 *
 * The result is `undefined` when there is no text: a failure without a
 * message carries no evidence, and an invented one would be a lie.
 */
export function buildProviderFailureDiagnostic(options: {
	sessionId: string;
	text?: string;
	capture?: ProviderFailureCapture;
}): ProviderFailureDiagnostic | undefined {
	const capture =
		options.capture ?? captureFailureText(options.text);
	if (!capture) return undefined;
	const fields: ProviderFailureDiagnosticFields = {
		failureKind: capture.kind,
		failureEvidence: capture.evidence,
	};
	// The site and the frames belong to a boundary the harness owns: the
	// provider boundary hands over a text and never a stack, so the two
	// evidence kinds never mix.
	if (capture.site) fields.failureSite = capture.site;
	if (capture.frames && capture.frames.length > 0) {
		fields.failureFrames = capture.frames;
	}
	// The context is read here, before the write of the failure: the link
	// that came before the failure is the context of the failure.
	const lastEventType = lastDiagnosticEventType(options.sessionId);
	if (lastEventType) fields.lastEventType = lastEventType;
	return { event: PROVIDER_FAILURE_EVENT, fields };
}
