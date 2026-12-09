/**
 * The intent of the owner, and the control directives of the owner.
 *
 * The harness decorates the text that it receives. It appends the
 * instruction that asks the agent to record the work of the request, it
 * names the request that is worked on and it reminds the agent of the
 * task list. The decoration belongs to the harness, and the work of the
 * request is read from the intent of the owner.
 *
 * Three rules keep the split honest.
 *
 * - A block of the harness is recognized by its own wording, never by a
 *   sentence that merely mentions the words of the harness. An owner that
 *   asks for the task list in its own words keeps that work.
 * - The owner that writes around a block of the harness keeps the text
 *   that is around it. A message that carries both is not thrown away,
 *   and the block is consumed where it stands.
 * - A control directive is a directive about the work that runs, not work
 *   of its own. A resume that carries a real edit still carries that
 *   edit, and a resume that carries nothing else is no new request.
 */

/**
 * The marker that names a block of the harness.
 *
 * The block that the harness produces carries the marker, so the reader
 * can tell the block from the text of the owner without guessing.
 */
export const HARNESS_BLOCK_MARKER = "[harness:task-coverage]";

/**
 * The openings of a block of the harness.
 *
 * Every block of the harness carries the tool line of the task list, so a
 * text that carries an opening but no tool line is the text of the owner
 * that quotes the harness, and it is kept whole.
 */
const HARNESS_BLOCK_OPENINGS = [
	HARNESS_BLOCK_MARKER,
	"The task list of this session does not hold the work of this request.",
	"Please record the work of this request in the task list",
];

/**
 * The line of the harness that names the tool of the task list.
 *
 * The phrase is the harness's own, and the words of the owner that merely
 * mention the tool of the list do not carry it.
 */
const HARNESS_TOOL_LINE = /\bUse\s+\S+\s+\(the local Todos list, not bd\)/;

/**
 * The instruction of the harness that follows its tool line.
 *
 * The tool line alone is not enough: an owner may write it. The harness
 * writes the whole sentence, and an owner that quotes a part of it keeps
 * its own words.
 */
const HARNESS_TOOL_INSTRUCTION =
	"Read the pending and the in_progress items first; reuse the existing items and avoid duplicates.";

/**
 * The intent of the owner, and the blocks of the harness in the text.
 */
export interface OwnerIntent {
	/** The text of the owner, without the blocks of the harness. */
	text: string;
	/** The blocks of the harness that the text carried, in order. */
	blocks: string[];
	/** Is the whole text a block of the harness? */
	harnessOnly: boolean;
}

/**
 * Where does a block of the harness start in the text?
 *
 * The null is returned when the text carries no block of the harness.
 *
 * The harness appends its block to the text of the owner, so a block
 * runs to the end of the text. A block in the middle of the text of the
 * owner is a quote of the owner, and it is kept whole.
 */
function harnessBlockOpening(value: string): number {
	// The marker is the shape that the harness itself writes.
	const marked = value.indexOf(HARNESS_BLOCK_MARKER);
	if (marked >= 0) return marked;
	// The opening of the block of the harness.
	for (const opening of HARNESS_BLOCK_OPENINGS) {
		const at = value.indexOf(opening);
		if (at >= 0) return at;
	}
	// The block without an opening: the tool line of the harness and the
	// instruction that follows it. That is the shape of the footer that
	// the harness appends to the text of the owner.
	const tool = HARNESS_TOOL_LINE.exec(value);
	if (tool && value.slice(tool.index).includes(HARNESS_TOOL_INSTRUCTION)) {
		return tool.index;
	}
	return -1;
}

/**
 * The intent of the owner in a text.
 *
 * The blocks of the harness are consumed and reported, and the text that
 * is around them is the intent of the owner.
 */
export function ownerIntentOf(text: string | undefined): OwnerIntent {
	const value = text ?? "";
	const opening = harnessBlockOpening(value);
	if (opening < 0) {
		const trimmed = value.trim();
		return { text: trimmed, blocks: [], harnessOnly: false };
	}
	// The harness appends its block, so the block runs to the end of the
	// text and the text that is before it is the intent of the owner.
	const block = value.slice(opening);
	const intent = value.slice(0, opening).trim();
	return { text: intent, blocks: [block], harnessOnly: intent.length === 0 };
}

/**
 * The kind of a control directive of the owner.
 */
export type ControlDirectiveKind = "resume" | "none";

/**
 * A control directive of the owner.
 */
export interface ControlDirective {
	/** The kind of the directive. */
	kind: ControlDirectiveKind;
	/** The intent of the owner without the words of the directive. */
	intent: string;
}

/**
 * The patterns of a directive that continues the work that runs.
 *
 * The patterns are the ones that the session used before: only an
 * explicit directive clears a pause, and an acknowledgment never does.
 * A directive that carries something else beside it still continues the
 * work, and the work that it carries is work of its own.
 */
const RESUME_PATTERNS = [
	/^(resume|continue|go\s+ahead|carry\s+on|proceed)$/i,
	/^(please\s+)?(resume|continue)$/i,
	/^(please\s+)?(resume|continue)\s+(the\s+)?(work|agent|task)$/i,
	/^(please\s+)?go\s+ahead/i,
	/^(please\s+)?carry\s+on/i,
];

/**
 * The patterns of a directive that carries nothing else.
 *
 * A directive with these words and nothing else is no new work: it
 * continues the request that runs. A directive with more words beside it
 * carries that work, and the work is captured as the work of the owner.
 */
const PURE_RESUME_PATTERNS = [
	/^(resume|continue|proceed)$/i,
	/^(please\s+)?(resume|continue)$/i,
	/^(please\s+)?(resume|continue)\s+(the\s+)?(work|agent|task)$/i,
	/^(please\s+)?(go\s+ahead|carry\s+on)$/i,
];

/**
 * The directive of a text of the owner.
 *
 * The text is the intent of the owner: the blocks of the harness are
 * consumed before the directive is read, so a decorated resume is still a
 * resume.
 */
export function classifyControlDirective(
	text: string | undefined,
): ControlDirective {
	const value = (text ?? "").trim().replace(/[.!?,;]+$/, "");
	for (const pattern of RESUME_PATTERNS) {
		if (pattern.test(value)) return { kind: "resume", intent: "" };
	}
	return { kind: "none", intent: value };
}

/**
 * Does the text of the owner carry a directive that continues the work?
 */
export function isResumeDirective(text: string | undefined): boolean {
	return classifyControlDirective(text).kind === "resume";
}

/**
 * Does the text of the owner carry nothing but a directive?
 *
 * A directive that carries nothing else is no new work: it continues the
 * request that runs. A directive with something else beside it carries
 * that work, and the work is captured as the work of the owner.
 */
export function isPureControlDirective(text: string | undefined): boolean {
	const value = (text ?? "").trim().replace(/[.!?,;]+$/, "");
	if (value.length === 0) return false;
	return PURE_RESUME_PATTERNS.some((pattern) => pattern.test(value));
}
