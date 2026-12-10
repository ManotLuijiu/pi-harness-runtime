/**
 * The capture of a failure of a provider.
 *
 * The module answers one question: when a run fails, what does the
 * harness know about the failure, and how much of it may be written down?
 *
 * The reason the module exists is a fact about the boundary. The core of
 * Pi catches a failed turn and hands the extension the MESSAGE of the
 * error, never its stack:
 *
 *   errorMessage: error instanceof Error ? error.message : String(error)
 *
 * That is the whole of what crosses at the provider boundary, and it is
 * why the persisted sessions of the affected host name no function. The
 * module therefore has two paths, and the capture says which one it took:
 *
 *   - `captureFailure(error)`     a real Error, so a real stack. The site
 *                                 and the frames name the function that
 *                                 threw. This path exists where the
 *                                 harness owns the boundary: its own
 *                                 asynchronous work, which fails with an
 *                                 Error and not with a string.
 *   - `captureFailureText(text)`  only the text of the error. The kind is
 *                                 recovered from the shape of the message
 *                                 of the runtime, and the site stays empty:
 *                                 a text carries no function.
 *
 * The capture is bounded and sanitized by construction:
 *
 *   1. The body of the message is never kept. The kind is a code, and
 *      the frames carry no argument, no value and no sentence.
 *   2. A frame keeps the NAME of the function and the BASENAME of its
 *      file. The directory is dropped: the layout of the machine is the
 *      shape of the private workspace, and the basename is what names the
 *      function.
 *   3. Everything is bounded: a fixed number of frames, a fixed length
 *      per frame, a fixed length for every name.
 *
 * The redaction of the logging package is the safety net, not the
 * licence: nothing that reaches this module may be user content.
 */

/** The evidence a capture has. */
export type FailureEvidence = "stack" | "text";

/**
 * The bounded capture of a failure.
 *
 * The names avoid every needle of the local-only field keys, so the
 * facts travel to an owner-controlled server when the trace is shipped:
 * `failureKind`, `failureSite`, `failureFrames`, `failureEvidence` and
 * `lastEventType` carry none of them.
 */
export interface ProviderFailureCapture {
	/** The kind of the failure, as a code and not as a sentence. */
	kind: string;
	/** The function that threw, when a stack names it. */
	site?: string;
	/** The frames of the stack, sanitized and bounded. */
	frames?: string[];
	/** Which evidence the capture has. */
	evidence: FailureEvidence;
}

/** The number of frames a capture keeps. */
export const FAILURE_CAPTURE_MAX_FRAMES = 8;

/** The longest frame a capture keeps. */
export const FAILURE_CAPTURE_MAX_FRAME_LENGTH = 120;

/** The longest name a capture keeps. */
export const FAILURE_CAPTURE_MAX_NAME_LENGTH = 80;

/**
 * The shapes of the messages of the runtime that name the class of the
 * error without naming its content.
 *
 * The runtime emits these exact forms, so a match is evidence about the
 * CLASS of the error and not about the data that caused it. The captured
 * value is the code of the class; the message itself is dropped.
 */
const ERROR_KIND_BY_MESSAGE_FORM: ReadonlyArray<readonly [RegExp, string]> = [
	[/^Cannot read properties of (undefined|null)\b/, "TypeError"],
	[/^Cannot set properties of (undefined|null)\b/, "TypeError"],
	[/^Cannot convert undefined or null to object\b/, "TypeError"],
	[/\bis not a function\b/, "TypeError"],
	[/\bis not iterable\b/, "TypeError"],
	[/^Cannot destructure\b/, "TypeError"],
	[/\bis not defined\b/, "ReferenceError"],
	[/^Maximum call stack size exceeded\b/, "RangeError"],
	[/^Invalid array length\b/, "RangeError"],
	[/^Cannot access .* before initialization\b/, "ReferenceError"],
];

/**
 * The kind of a failure, recovered from the text of its message.
 *
 * The text is read and dropped: only the code of the class of the error
 * leaves this function. A text that names no known shape is a failure of
 * an unknown kind, and an unknown kind is said plainly.
 */
export function classifyFailureText(text: string | undefined): string {
	if (!text) return "unknown";
	const trimmed = text.trim();
	if (trimmed.length === 0) return "unknown";
	for (const [form, kind] of ERROR_KIND_BY_MESSAGE_FORM) {
		if (form.test(trimmed)) return kind;
	}
	// A message that names its own class names it in the first token.
	const named = /^([A-Z][A-Za-z]*(?:Error|Exception))\b/.exec(trimmed);
	if (named) return sanitizeName(named[1]) ?? "unknown";
	return "unknown";
}

/**
 * Keep a name that is safe to write down.
 *
 * The name of a function or of a class is code, not content, but it
 * comes from a runtime that a user can influence, so it is reduced to
 * the characters of an identifier and bounded.
 */
function sanitizeName(name: string | undefined): string | undefined {
	if (!name) return undefined;
	const cleaned = name.replace(/[^A-Za-z0-9_$.<>]/g, "").slice(
		0,
		FAILURE_CAPTURE_MAX_NAME_LENGTH,
	);
	return cleaned.length > 0 ? cleaned : undefined;
}

/**
 * The basename of a file, without its directory.
 *
 * The directory is the shape of the private machine, so it is dropped.
 * The basename is what names the function that threw.
 */
function basenameOf(location: string): string {
	const parts = location.split(/[\\/]/);
	const last = parts.at(-1) ?? "";
	return last.slice(0, FAILURE_CAPTURE_MAX_NAME_LENGTH);
}

/**
 * Turn one frame of a stack into a bounded line.
 *
 * A frame of Node reads
 *
 *   at estimateMessageTokens (/home/.../pi-ai/dist/utils/estimate.js:48:33)
 *
 * and becomes
 *
 *   estimateMessageTokens@estimate.js:48
 *
 * The message of the failure is a separate line and is not a frame, so
 * it never reaches this function.
 */
function sanitizeFrame(frame: string): string | undefined {
	const trimmed = frame.trim();
	if (!trimmed.startsWith("at ")) return undefined;
	const body = trimmed.slice(3).trim();
	if (body.length === 0) return undefined;

	let name: string | undefined;
	let location = body;
	const open = body.indexOf("(");
	if (open >= 0 && body.endsWith(")")) {
		name = body.slice(0, open).trim();
		location = body.slice(open + 1, body.length - 1).trim();
	}

	// The location ends with :line and, maybe, :column.
	const match = /^(.*?):(\d+)(?::(\d+))?$/.exec(location);
	if (!match) return undefined;
	const file = basenameOf(match[1]);
	const line = match[2];
	if (file.length === 0) return undefined;

	const cleanName = sanitizeName(name);
	const rendered = cleanName ? `${cleanName}@${file}:${line}` : `${file}:${line}`;
	return rendered.slice(0, FAILURE_CAPTURE_MAX_FRAME_LENGTH);
}

/**
 * The frames of a stack, sanitized and bounded.
 *
 * Only the lines that are frames are read, so the message of the error
 * is never part of the result.
 */
export function sanitizeFailureFrames(stack: string | undefined): string[] {
	if (!stack) return [];
	const frames: string[] = [];
	for (const line of stack.split("\n")) {
		if (frames.length >= FAILURE_CAPTURE_MAX_FRAMES) break;
		const frame = sanitizeFrame(line);
		if (frame) frames.push(frame);
	}
	return frames;
}

/**
 * Capture a failure from a real Error.
 *
 * This is the path of a boundary the harness owns: the error arrives as
 * an object, so the stack exists and the function that threw can be
 * named. The body of the message is not kept.
 */
export function captureFailure(error: unknown): ProviderFailureCapture | undefined {
	if (!error) return undefined;
	const asError = error instanceof Error ? error : undefined;
	const stack = asError?.stack ?? readStack(error);
	const frames = sanitizeFailureFrames(stack);
	const kind =
		asError?.name ??
		(asError ? classifyFailureText(asError.message) : classifyFailureText(readMessage(error)));
	const capture: ProviderFailureCapture = {
		kind: sanitizeName(kind) ?? "unknown",
		evidence: frames.length > 0 ? "stack" : "text",
	};
	if (frames.length > 0) {
		capture.frames = frames;
		capture.site = frames[0];
	}
	return capture;
}

/**
 * Capture a failure from the text of its message.
 *
 * This is the path of the provider boundary, where the core of Pi hands
 * over the message and nothing else. The kind is recovered from the
 * shape of the message, the site stays empty, and the capture says that
 * it has text and no stack.
 */
export function captureFailureText(
	text: string | undefined,
): ProviderFailureCapture | undefined {
	if (!text || text.trim().length === 0) return undefined;
	return {
		kind: classifyFailureText(text),
		evidence: "text",
	};
}

/** The stack of an unknown value, when it carries one. */
function readStack(error: unknown): string | undefined {
	if (!error || typeof error !== "object") return undefined;
	const stack = (error as { stack?: unknown }).stack;
	return typeof stack === "string" ? stack : undefined;
}

/** The message of an unknown value, when it carries one. */
function readMessage(error: unknown): string | undefined {
	if (!error || typeof error !== "object") return undefined;
	const message = (error as { message?: unknown }).message;
	return typeof message === "string" ? message : undefined;
}
