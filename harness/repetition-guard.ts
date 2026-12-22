/**
 * The guard of a repeated output.
 *
 * A model that repeats one symbol over and over is not working: it fills
 * the context of the session with noise and stops. The guard sees the
 * output while it streams, stops the run before the budget of the
 * response is spent, keeps the tail of the noise out of the next context
 * of the model, and gives the request one bounded recovery.
 *
 * The rules of the guard:
 *
 * - the tail of the stream is examined, not the whole transcript,
 * - only a motif of characters that carry no letter repeats: a refrain of
 *   words is not a repetition, and a long run of marks or digits is,
 * - the repetition is marked before the run is stopped, so the state of
 *   the session knows that the stop was the guard and not the human,
 * - the tail of the noise is kept out of the next context, and the
 *   transcript of the session keeps it,
 * - one recovery is tried. A second repetition is not retried: the work
 *   stays open and the reason is shown.
 */

/**
 * How many times a motif has to repeat before the guard fires.
 */
export const REPETITION_MIN_REPEATS = 128;

/**
 * The longest tail the guard looks at.
 */
export const REPETITION_MAX_TAIL = 8_192;

/**
 * The longest motif the guard accepts.
 */
export const REPETITION_MAX_MOTIF = 4;

/**
 * The longest motif of the framed rule.
 *
 * The generic rule accepts a motif of at most four characters. A control
 * token of a provider is longer than that, so the framed rule has its own
 * bound and stays bounded.
 */
export const REPETITION_FRAMED_MAX_MOTIF = 64;

/**
 * The longest word of a framed motif.
 */
export const REPETITION_FRAMED_MAX_WORD = 32;

/**
 * How many times a framed motif has to repeat inside the window.
 *
 * The number is a deliberate bound: a framed unit that repeats over and
 * over inside a small window is a degeneration of the model, while a file
 * tree that repeats a directory name is a normal answer.
 */
export const REPETITION_FRAMED_MIN_REPEATS = 32;

/**
 * The window in which the repeats of a framed motif are counted.
 */
export const REPETITION_FRAMED_WINDOW = 2_048;

/**
 * What the guard found.
 */
export interface RepetitionFinding {
	/** The motif that repeats. */
	motif: string;
	/** How many times the motif repeats in the tail. */
	repeats: number;
	/** The text of the repetition. */
	tail: string;
}

/**
 * Is the character a letter?
 */
function isLetter(character: string): boolean {
	return /\p{L}/u.test(character);
}

/**
 * The motif that repeats at the end of the text.
 *
 * A motif of the repetition carries no letter: a word that repeats is a
 * refrain of a text, and a refrain is not a failure of the model.
 *
 * The marks and the digits of the ASCII are not a refrain: a long run of
 * them is the degeneration of the model. The table, the list and the
 * fence of an ordinary answer are short, and a run of a hundred
 * characters of the same kind is not a table.
 */
function motifAtEnd(text: string): { motif: string; repeats: number } | undefined {
	for (let length = 1; length <= REPETITION_MAX_MOTIF; length += 1) {
		if (text.length < length * REPETITION_MIN_REPEATS) continue;
		const motif = text.slice(-length);
		if ([...motif].some((character) => isLetter(character))) continue;
		if ([...motif].some((character) => /\s/u.test(character))) continue;
		let repeats = 0;
		let index = text.length;
		while (index >= length && text.slice(index - length, index) === motif) {
			repeats += 1;
			index -= length;
		}
		if (repeats >= REPETITION_MIN_REPEATS) return { motif, repeats };
	}
	return undefined;
}

/**
 * Is the character a framing character?
 *
 * A framing character carries no letter, no digit and no space: it is the
 * punctuation of a control token, and it is what separates a word from
 * the text around it.
 */
function isFraming(character: string): boolean {
	return !isLetter(character) && !/\p{N}/u.test(character) && !/\s/u.test(character);
}

/**
 * How many times the motif repeats at the end of the text.
 */
function countRun(text: string, motif: string): number {
	let repeats = 0;
	let index = text.length;
	while (index >= motif.length && text.slice(index - motif.length, index) === motif) {
		repeats += 1;
		index -= motif.length;
	}
	return repeats;
}

/**
 * The framed motif that repeats at the end of the text.
 *
 * A motif of more than four characters is not a refrain of words: an
 * answer does not repeat a long string of characters in a row. The motif
 * has to carry a letter (otherwise the generic rule has it already) and a
 * framing character (otherwise a repeated word would be a failure of the
 * model).
 */
function framedMotifAtEnd(text: string): { motif: string; repeats: number } | undefined {
	for (let length = REPETITION_MAX_MOTIF + 1; length <= REPETITION_FRAMED_MAX_MOTIF; length += 1) {
		if (text.length < length * REPETITION_MIN_REPEATS) continue;
		const motif = text.slice(-length);
		const characters = [...motif];
		if (characters.some((character) => /\s/u.test(character))) continue;
		if (!characters.some((character) => isLetter(character))) continue;
		if (!characters.some((character) => isFraming(character))) continue;
		const repeats = countRun(text, motif);
		if (repeats >= REPETITION_MIN_REPEATS) return { motif, repeats };
	}
	return undefined;
}

/**
 * The pattern of a framed word: framing characters and the word itself.
 *
 * The framing is reluctant, so the unit of the first occurrence of a
 * marker and the unit of the hundredth are the same string.
 */
const FRAMED_WORD_PATTERN = String.raw`[^\p{L}\p{N}\s]{1,4}?[\p{L}]{2,${REPETITION_FRAMED_MAX_WORD}}`;

/**
 * The pattern of a word without its framing.
 */
const WORD_PATTERN = String.raw`[\p{L}]{2,${REPETITION_FRAMED_MAX_WORD}}`;

/**
 * Is the character a bracket?
 *
 * A control token of a provider is framed on both sides: the frame that
 * opens the unit and the frame that closes it. The punctuation of a
 * normal answer opens a word but does not close it (`;const`, `/module`),
 * so a word that a bracket opens and a bracket closes is a token.
 */
function isBracket(character: string): boolean {
	return /[\[\]{}()<>]/u.test(character);
}

/**
 * Is the character an invisible control character?
 *
 * A control token of a provider carries one: a zero width space between
 * the framing and the word. An ordinary answer carries none, so a repeated
 * token that carries one is not a table, not a file tree and not a refrain.
 */
function isInvisibleControl(character: string): boolean {
	return /[\p{Cf}\p{Cc}]/u.test(character);
}

/**
 * Does the text carry an invisible control character?
 */
function hasInvisibleControl(text: string): boolean {
	return [...text].some((character) => isInvisibleControl(character));
}

/**
 * The most occurrences of the unit inside one window.
 */
function densestWindow(starts: number[]): number {
	let best = 0;
	let left = 0;
	for (let right = 0; right < starts.length; right += 1) {
		while (starts[right] - starts[left] >= REPETITION_FRAMED_WINDOW) left += 1;
		best = Math.max(best, right - left + 1);
	}
	return best;
}

/**
 * The framed word that repeats densely inside the tail.
 *
 * A control token of a provider arrives in pieces, with prose between the
 * pieces, so the run of the framed rule never completes. The dense rule
 * counts the same framed unit inside a window: the same unit, over and
 * over, inside a small window is a degeneration of the model.
 */
function denseFramedMotif(text: string): { motif: string; repeats: number } | undefined {
	const groups = new Map<string, number[]>();
	for (const match of text.matchAll(new RegExp(FRAMED_WORD_PATTERN, "gu"))) {
		const unit = match[0];
		const starts = groups.get(unit) ?? [];
		starts.push(match.index ?? 0);
		groups.set(unit, starts);
	}
	for (const [motif, starts] of groups) {
		// A visible unit may repeat in a normal answer: a file tree that
		// repeats a directory name, a table that repeats a cell. A unit
		// that carries an invisible control character is the token of a
		// provider, and the model does not repeat it on purpose.
		if (!hasInvisibleControl(motif)) continue;
		const repeats = densestWindow(starts);
		if (repeats >= REPETITION_FRAMED_MIN_REPEATS) return { motif, repeats };
	}
	return denseDoubleFramedMotif(text);
}

/**
 * The double framed word that repeats densely inside the tail.
 *
 * The token of a provider carries an invisible character in the unit that
 * was recorded first. The unit of the transcripts carries none, and it is
 * framed on both sides instead: the frame that opens the unit and the
 * frame that closes it. The word between the frames is the stable part of
 * the unit, so the count uses the word: the frames of two adjacent units
 * are ambiguous, the word is not.
 */
function denseDoubleFramedMotif(text: string): { motif: string; repeats: number } | undefined {
	const groups = new Map<string, number[]>();
	for (const match of text.matchAll(new RegExp(WORD_PATTERN, "gu"))) {
		const word = match[0];
		const at = match.index ?? 0;
		const before = at > 0 ? text[at - 1] : "";
		const after = text[at + word.length] ?? "";
		if (!isBracket(before) || !isBracket(after)) continue;
		const starts = groups.get(word) ?? [];
		starts.push(at);
		groups.set(word, starts);
	}
	for (const [motif, starts] of groups) {
		const repeats = densestWindow(starts);
		if (repeats >= REPETITION_FRAMED_MIN_REPEATS) return { motif, repeats };
	}
	return undefined;
}

/**
 * The detector of a repeated output.
 *
 * The detector keeps the tail of the stream and nothing else: the
 * transcript of the session holds the whole output.
 */
export class RepetitionDetector {
	private buffer = "";

	/**
	 * The text that was seen.
	 */
	push(chunk: string): RepetitionFinding | undefined {
		if (!chunk) return undefined;
		this.buffer += chunk;
		if (this.buffer.length > REPETITION_MAX_TAIL * 2) {
			this.buffer = this.buffer.slice(-REPETITION_MAX_TAIL);
		}
		return this.findingIn(this.buffer.slice(-REPETITION_MAX_TAIL));
	}

	/**
	 * The repetition in the tail, if there is one.
	 *
	 * The generic rule comes first: a run of one symbol is the plain case.
	 * The framed rule comes second: a control token of a provider is longer
	 * than the generic bound and carries letters.
	 */
	private findingIn(tail: string): RepetitionFinding | undefined {
		const symbol = motifAtEnd(tail);
		if (symbol) {
			return {
				motif: symbol.motif,
				repeats: symbol.repeats,
				tail: tail.slice(-symbol.motif.length * symbol.repeats),
			};
		}
		const framed = framedMotifAtEnd(tail);
		if (framed) {
			return {
				motif: framed.motif,
				repeats: framed.repeats,
				tail: tail.slice(-framed.motif.length * framed.repeats),
			};
		}
		const dense = denseFramedMotif(tail);
		if (!dense) return undefined;
		return {
			motif: dense.motif,
			repeats: dense.repeats,
			tail: tail.slice(-REPETITION_FRAMED_WINDOW),
		};
	}

	/**
	 * The tail that was seen.
	 */
	tail(): string {
		return this.buffer.slice(-REPETITION_MAX_TAIL);
	}

	/**
	 * Forget the stream.
	 */
	reset(): void {
		this.buffer = "";
	}
}

/**
 * The state of a run that repeats itself.
 */
export interface GenerationLoopState {
	/** The session the run belongs to. */
	sessionId: string;
	/** The generation of the request the run belongs to. */
	requestGeneration: number;
	/** The id of the message that repeats itself. */
	messageId?: string;
	/** When the repetition was found. */
	detectedAt: number;
	/** What the guard found. */
	finding: RepetitionFinding;
	/** The recovery of the run was already tried. */
	recovered: boolean;
}

/**
 * The guard of the runs that repeat themselves.
 *
 * The state is marked before the run is stopped: a stop of the guard and
 * a stop of the human are two different things, and only the first one
 * may be recovered.
 */
export class GenerationLoopGuard {
	private state: GenerationLoopState | undefined;
	/**
	 * The findings of the run, one for every repetition.
	 *
	 * The findings are not one: a run that repeats itself, recovers and
	 * repeats itself again has two findings, and the noise of the first
	 * one belongs out of the context as well.
	 */
	private findings: Array<{
		sessionId: string;
		finding: RepetitionFinding;
	}> = [];

	/**
	 * The state of the run, if it is in one.
	 */
	current(): GenerationLoopState | undefined {
		return this.state;
	}

	/**
	 * The findings of the run.
	 */
	findingsOf(): ReadonlyArray<{
		sessionId: string;
		finding: RepetitionFinding;
	}> {
		return this.findings;
	}

	/**
	 * Mark the run before it is stopped.
	 */
	mark(input: {
		sessionId: string;
		requestGeneration: number;
		messageId?: string;
		finding: RepetitionFinding;
		now?: () => number;
	}): GenerationLoopState {
		const state: GenerationLoopState = {
			sessionId: input.sessionId,
			requestGeneration: input.requestGeneration,
			messageId: input.messageId,
			detectedAt: (input.now ?? Date.now)(),
			finding: input.finding,
			// The claim of the recovery belongs to the request: a run that
			// repeats itself again after its recovery is not recovered a
			// second time.
			recovered: this.state?.recovered ?? false,
		};
		this.state = state;
		this.findings.push({
			sessionId: input.sessionId,
			finding: input.finding,
		});
		return state;
	}

	/**
	 * Claim the one recovery of the run.
	 *
	 * The second call is refused: a repetition that survives a recovery is
	 * not retried forever.
	 */
	claimRecovery(): boolean {
		if (!this.state || this.state.recovered) return false;
		this.state = { ...this.state, recovered: true };
		return true;
	}

	/**
	 * The state of the run belongs to a request, and a new request is a
	 * new run: the state is dropped.
	 *
	 * The findings stay: they describe the noise of the transcript, and the
	 * transcript of the session keeps the noise after a new request of the
	 * human. The noise belongs out of the context of the next call of the
	 * model as well.
	 */
	resetRun(): void {
		this.state = undefined;
	}

	/**
	 * Forget everything.
	 *
	 * A new session has a new transcript: the noise of the old session is
	 * not in it.
	 */
	reset(): void {
		this.state = undefined;
		this.findings = [];
	}
}

/**
 * The text of a block of the content of a message.
 */
interface ContentBlock {
	[key: string]: unknown;
}

/** Read answer text without interpreting thinking, images or tool calls as text. */
function blockText(block: ContentBlock): string | undefined {
	if (block.type !== undefined && block.type !== "text") return undefined;
	return typeof block.text === "string" ? block.text : undefined;
}

/**
 * The content of a message, decoded.
 *
 * The content of a message of the context is a string or a list of
 * blocks. The decode happens once, at the boundary, so the rest of the
 * guard works with the shape it knows.
 */
type DecodedContent =
	| { kind: "text"; text: string }
	| { kind: "blocks"; blocks: ContentBlock[] }
	| { kind: "none" };

function decodeContent(content: unknown): DecodedContent {
	if (typeof content === "string") return { kind: "text", text: content };
	if (!Array.isArray(content)) return { kind: "none" };
	const blocks: ContentBlock[] = [];
	for (const block of content) {
		// Retain the protocol blocks themselves. Projecting them to { text }
		// removes their discriminant and makes Pi treat them as tool calls.
		if (typeof block !== "object" || block === null) return { kind: "none" };
		blocks.push(block as ContentBlock);
	}
	return { kind: "blocks", blocks };
}

/**
 * The text of a message of the context.
 */
function textOf(message: ContextMessage): string {
	const content = decodeContent(message.content);
	if (content.kind === "text") return content.text;
	if (content.kind === "none") return "";
	return content.blocks
		.map((block) => blockText(block) ?? "")
		.join("");
}

/**
 * A message of the context of a model.
 *
 * The harness does not need the whole shape of a message of Pi: it needs
 * the role and the content, and it has to keep the rest of the message.
 */
export interface ContextMessage {
	role?: string;
	content?: unknown;
	[key: string]: unknown;
}

/**
 * The message without the tail of the repetition.
 *
 * The message of the transcript keeps the noise. The context of the next
 * model call does not: the noise is replaced by a short line that says
 * what happened.
 */
export function withoutRepetitiveTail(
	message: ContextMessage,
	finding: RepetitionFinding,
): ContextMessage {
	if (message.role !== "assistant") return message;
	const content = decodeContent(message.content);
	const note = `[the output of the model repeated ${finding.motif} ${finding.repeats} times and was stopped by the guard]`;
	if (content.kind === "text") {
		const cleaned = textWithoutNoise(content.text, finding, note);
		if (cleaned === undefined) return message;
		return { ...message, content: cleaned };
	}
	if (content.kind === "none") return message;
	const replaced = blocksWithoutNoise(content.blocks, finding, note);
	return replaced.changed ? { ...message, content: replaced.blocks } : message;
}

/**
 * A span of the text that carries the noise.
 */
interface NoiseSpan {
	/** The offset of the first character of the span. */
	start: number;
	/** The offset behind the last character of the span. */
	end: number;
}

/**
 * Is the region a run of the motif?
 *
 * A run is contiguous: the same unit, over and over, without anything
 * between. A model that interleaves the marker of a provider with prose
 * does not write a run, and the prose between the markers is part of the
 * answer.
 */
function isContiguousRun(region: string, motif: string): boolean {
	if (!motif) return false;
	if (region.length % motif.length !== 0) return false;
	return region === motif.repeat(region.length / motif.length);
}

/**
 * The occurrences of the motif inside the region.
 *
 * An occurrence of the marker of a provider carries the frame that closes
 * it, and the frame belongs to the noise: it goes with the unit.
 */
function occurrencesOf(region: string, motif: RepetitionFinding["motif"]): NoiseSpan[] {
	if (!motif) return [];
	const spans: NoiseSpan[] = [];
	// The frame that closes the unit is only consumed for a framed motif:
	// a plain symbol has no frame, and the punctuation that follows it
	// belongs to the answer.
	const framed = [...motif].some((character) => isLetter(character));
	let index = region.indexOf(motif);
	while (index >= 0) {
		let end = index + motif.length;
		if (framed) {
			while (end < region.length && isFraming(region[end])) end += 1;
		}
		spans.push({ start: index, end });
		index = region.indexOf(motif, index + motif.length);
	}
	return spans;
}

/**
 * The spans of the noise inside the region of the tail.
 *
 * A run of the motif is one span - the whole run. A dense interleaving is
 * many spans, one per occurrence of the motif, and the prose between them
 * stays in the context.
 */
function noiseSpansOf(region: string, finding: RepetitionFinding): NoiseSpan[] {
	if (isContiguousRun(region, finding.motif)) {
		return [{ start: 0, end: region.length }];
	}
	return occurrencesOf(region, finding.motif);
}

/**
 * The text without the spans of the noise.
 *
 * The note of the guard takes the place of the first span, so the context
 * says that the output repeated itself and the prose between the units
 * stays.
 */
function textWithoutNoise(
	text: string,
	finding: RepetitionFinding,
	note: string,
): string | undefined {
	const at = text.lastIndexOf(finding.tail);
	if (at < 0) return undefined;
	const region = text.slice(at, at + finding.tail.length);
	const spans = noiseSpansOf(region, finding);
	if (spans.length === 0) return undefined;
	const placed = { placed: false };
	const cleaned = applySpans(
		region,
		spans.map((span) => ({ from: span.start, to: span.end })),
		note,
		placed,
	);
	return `${text.slice(0, at)}${cleaned}${text.slice(at + finding.tail.length)}`;
}

/**
 * The text without the spans that fall into it.
 *
 * The offsets of the spans are the offsets of the joined text, so the
 * span that starts in another block is cut at the border of the block.
 */
function applySpans(
	text: string,
	cuts: { from: number; to: number }[],
	note: string,
	placed: { placed: boolean },
): string {
	const usable = cuts
		.map((cut) => ({
			from: Math.max(0, cut.from),
			to: Math.min(text.length, cut.to),
		}))
		.filter((cut) => cut.from < cut.to);
	if (usable.length === 0) return text;
	let out = "";
	let cursor = 0;
	for (const cut of usable) {
		out += text.slice(cursor, cut.from);
		if (!placed.placed) {
			out += note;
			placed.placed = true;
		}
		cursor = cut.to;
	}
	out += text.slice(cursor);
	return out;
}

/**
 * The blocks without the noise of the repetition.
 *
 * The blocks are searched together when no single block carries the whole
 * tail: the run of the noise can be split by the transcript.
 */
function blocksWithoutNoise(
	blocks: ContentBlock[],
	finding: RepetitionFinding,
	note: string,
): { blocks: ContentBlock[]; changed: boolean } {
	const bounds: number[] = [];
	let offset = 0;
	for (const block of blocks) {
		offset += (blockText(block) ?? "").length;
		bounds.push(offset);
	}
	const joined = blocks.map((block) => blockText(block) ?? "").join("");
	const at = joined.lastIndexOf(finding.tail);
	if (at < 0) return { blocks, changed: false };
	const region = joined.slice(at, at + finding.tail.length);
	const local = noiseSpansOf(region, finding);
	if (local.length === 0) return { blocks, changed: false };
	// The spans are the offsets of the joined text.
	const spans = local.map((span) => ({
		start: at + span.start,
		end: at + span.end,
	}));
	const placed = { placed: false };
	let changed = false;
	const result = blocks.map((block, index) => {
		const text = blockText(block);
		if (text === undefined) return block;
		const blockStart = index === 0 ? 0 : bounds[index - 1];
		const inBlock = spans
			.map((span) => ({
				from: span.start - blockStart,
				to: span.end - blockStart,
			}))
			.filter((cut) => cut.to > 0 && cut.from < text.length);
		if (inBlock.length === 0) return block;
		const cleaned = applySpans(text, inBlock, note, placed);
		if (cleaned === text) return block;
		changed = true;
		return { ...block, text: cleaned };
	});
	return { blocks: changed ? result : blocks, changed };
}

/**
 * The messages of a context without the tail of the repetition.
 *
 * Only the last message that carries the tail is changed: the rest of the
 * context is the context of the user.
 */
export function contextWithoutRepetitiveTail(
	messages: ContextMessage[],
	finding: RepetitionFinding,
): ContextMessage[] {
	const result = [...messages];
	for (let index = result.length - 1; index >= 0; index -= 1) {
		const message = result[index];
		if (message.role !== "assistant") continue;
		if (!textOf(message).includes(finding.tail)) continue;
		result[index] = withoutRepetitiveTail(message, finding);
		break;
	}
	return result;
}

/**
 * The text of a delta of the stream of Pi.
 *
 * Pi streams the answer of the model in deltas. Only the text of the
 * answer is the output that repeats itself: the thinking of the model and
 * the arguments of a tool call are not an answer, and a table of a tool
 * call may well repeat a sign.
 *
 * A delta of another kind carries no text, and the guard is not fed with
 * it.
 */
export function textDeltaOf(event: unknown): string | undefined {
	if (!event || typeof event !== "object") return undefined;
	const delta = (event as { type?: unknown; delta?: unknown }).type === "text_delta"
		? (event as { delta?: unknown }).delta
		: undefined;
	if (typeof delta !== "string") return undefined;
	return delta.length > 0 ? delta : undefined;
}

/**
 * Who stopped the run?
 *
 * A guard that stops a run and a human that stops a run are two different
 * things. The guard is the harness itself, and the human is the human: the
 * recovery of a repetition is allowed after the guard stopped a run, and it
 * is not allowed after the human stopped it.
 *
 * The guard wins when the run was stopped by the guard: the signal of the
 * run does not say who stopped it, and the human and the guard share it.
 * A human that stops the run at the same moment as the guard is not
 * recognized here: the harness cannot tell the two apart.
 */
export function classifyRunStop(input: {
	/** The guard of the repetition stopped the run. */
	stoppedByGuard: boolean;
	/**
	 * The harness stopped the run itself.
	 *
	 * The harness stops a turn that carried nothing but an obsolete
	 * control message. That stop is not a decision of the human and not a
	 * failure of the provider, so it is told apart from both.
	 */
	stoppedInternally?: boolean;
	/** The reason the run ended, as Pi reports it. */
	stopReason?: unknown;
	/** The signal of the run was aborted. */
	signalAborted?: boolean;
}): "guard" | "internal" | "human" | "none" {
	const aborted =
		input.stopReason === "aborted" || input.signalAborted === true;
	if (!aborted) return "none";
	if (input.stoppedByGuard) return "guard";
	if (input.stoppedInternally === true) return "internal";
	return "human";
}
