/**
 * The capture of the work of a request.
 *
 * A request of the human names work: a request that asks for two things
 * asks for two items in the task list. The reminder of the task list used
 * to look at the list alone, so one item silenced the reminder about the
 * work that the other items stood for.
 *
 * This module reads the steps of a request and reconciles them with the
 * task list. The work that has no item is named, so the reminder can name
 * it and the agent can record it.
 *
 * The reading of the request is deterministic. The decomposition of a
 * request into steps is a question of meaning, and a meaning that is
 * guessed wrong is worse than no decomposition at all: a reminder that
 * asks for a step the request never named is noise, and noise is what
 * makes an agent ignore the reminder.
 */

/**
 * The shape of a todo that the capture reads.
 */
import { createHash } from "node:crypto";
import { HARNESS_BLOCK_MARKER, ownerIntentOf } from "./resume-control.ts";

export interface CaptureTodo {
	/** The subject of the todo. */
	subject?: string;
	/** The description of the todo. */
	description?: string;
	/** The state of the todo. */
	status?: string;
	/** The metadata of the todo. */
	metadata?: Record<string, unknown>;
}

/**
 * The words that greet and close a conversation.
 *
 * They are not the work of a request. A message that holds nothing but a
 * greeting has no step, and a reminder about it would be noise.
 */
const SOCIAL_WORDS = new Set([
	"awesome",
	"bye",
	"cool",
	"done",
	"good",
	"goodbye",
	"great",
	"hello",
	"hey",
	"hi",
	"nice",
	"ok",
	"okay",
	"perfect",
	"right",
	"thank",
	"thanks",
	"thx",
	"welcome",
	"yeah",
	"yep",
]);

/**
 * The words that carry no meaning for the match.
 *
 * They are the words that every sentence has, so they tell nothing about
 * whether a step and an item are about the same work.
 */
const STOP_WORDS = new Set([
	"a",
	"an",
	"and",
	"are",
	"as",
	"at",
	"be",
	"but",
	"by",
	"can",
	"do",
	"does",
	"for",
	"from",
	"has",
	"have",
	"how",
	"i",
	"in",
	"into",
	"is",
	"it",
	"its",
	"me",
	"my",
	"of",
	"on",
	"or",
	"our",
	"please",
	"should",
	"so",
	"that",
	"the",
	"their",
	"them",
	"then",
	"there",
	"they",
	"this",
	"to",
	"us",
	"was",
	"we",
	"were",
	"what",
	"when",
	"which",
	"who",
	"will",
	"with",
	"would",
	"you",
	"your",
]);

/**
 * The words that start a clause that continues the previous one.
 *
 * A clause that starts with one of them is not a step of its own: it says
 * something about the step before it.
 */
const CONTINUATION_WORDS = new Set([
	"because",
	"but",
	"since",
	"so",
	"that",
	"which",
	"while",
	"who",
	"whose",
	"and",
	"then",
	"also",
	"plus",
	"however",
	"otherwise",
]);

/**
 * The words that open a clause that reports a result.
 *
 * A clause that opens with a label of a report says what the work
 * produced: "Validation: 98 tests" is the outcome of the work and not
 * the work itself. A task for it asks for work that is already done.
 *
 * The label names the kind of the section and not its content: the
 * section that follows the label decides what it is. "Validation: run
 * the focused tests" asks for work, and the label does not turn the
 * request into a report.
 */
const STATUS_LABEL =
	/^(?:validation|validations|result|results|status|note|notes|detail|details|finding|findings|summary|evidence|output|report|reports)\b\s*[:\-–—]\s*(.*)$/i;
/**
 * The words that open a clause that reports a negation.
 *
 * "No reboot is required" says what is not the case. A clause that
 * begins with a negation carries no work of its own.
 */
const NEGATION_OPENING = /^(?:no|not|never|none|nothing|neither|nor)\b/i;
/**
 * The verbs of work.
 *
 * A clause that names one of them asks for work, or reports the work
 * that was done. The list holds the words themselves and not their
 * stems: "validate" asks for work and "validation" reports it, and a
 * matcher that knows no difference turns a report into a task.
 */
const WORK_VERBS = new Set([
	"add",
	"added",
	"adding",
	"adds",
	"apply",
	"applied",
	"applying",
	"applies",
	"audit",
	"audited",
	"auditing",
	"audits",
	"avoid",
	"avoided",
	"avoiding",
	"avoids",
	"build",
	"built",
	"building",
	"builds",
	"capture",
	"captured",
	"capturing",
	"captures",
	"check",
	"checked",
	"checking",
	"checks",
	"collect",
	"collected",
	"collecting",
	"collects",
	"commit",
	"committed",
	"committing",
	"commits",
	"configure",
	"configured",
	"configuring",
	"configures",
	"correct",
	"corrected",
	"correcting",
	"corrects",
	"create",
	"created",
	"creating",
	"creates",
	"decide",
	"decided",
	"decides",
	"delete",
	"deleted",
	"deleting",
	"deletes",
	"deploy",
	"deployed",
	"deploying",
	"deploys",
	"diagnose",
	"diagnosed",
	"diagnosing",
	"diagnoses",
	"document",
	"documented",
	"documenting",
	"documents",
	"ensure",
	"ensured",
	"ensures",
	"ensuring",
	"execute",
	"executed",
	"executing",
	"executes",
	"explain",
	"explained",
	"explaining",
	"explains",
	"extract",
	"extracted",
	"extracting",
	"extracts",
	"fix",
	"fixed",
	"fixes",
	"fixing",
	"gather",
	"gathered",
	"gathering",
	"gathers",
	"generate",
	"generated",
	"generating",
	"generates",
	"implement",
	"implemented",
	"implementing",
	"implements",
	"inspect",
	"inspected",
	"inspecting",
	"inspects",
	"install",
	"installed",
	"installing",
	"installs",
	"integrate",
	"integrated",
	"integrating",
	"integrates",
	"investigate",
	"investigated",
	"investigating",
	"investigates",
	"keep",
	"kept",
	"keeping",
	"keeps",
	"log",
	"logged",
	"logging",
	"logs",
	"make",
	"made",
	"making",
	"makes",
	"measure",
	"measured",
	"measuring",
	"measures",
	"merge",
	"merged",
	"merging",
	"merges",
	"migrate",
	"migrated",
	"migrating",
	"migrates",
	"need",
	"needed",
	"needs",
	"override",
	"overridden",
	"overrides",
	"overriding",
	"plan",
	"planned",
	"planning",
	"plans",
	"prepare",
	"prepared",
	"preparing",
	"prepares",
	"produce",
	"produced",
	"producing",
	"produces",
	"prove",
	"proving",
	"publish",
	"published",
	"publishing",
	"publishes",
	"read",
	"reading",
	"reads",
	"record",
	"recorded",
	"recording",
	"records",
	"remove",
	"removed",
	"removing",
	"removes",
	"rename",
	"renamed",
	"renaming",
	"renames",
	"repair",
	"repaired",
	"repairing",
	"repairs",
	"replace",
	"replaced",
	"replacing",
	"replaces",
	"report",
	"reported",
	"reporting",
	"reports",
	"reuse",
	"reused",
	"reusing",
	"reuses",
	"review",
	"reviewed",
	"reviewing",
	"reviews",
	"run",
	"ran",
	"running",
	"runs",
	"send",
	"sent",
	"sending",
	"sends",
	"show",
	"showed",
	"shown",
	"showing",
	"shows",
	"split",
	"splitting",
	"splits",
	"support",
	"supported",
	"supporting",
	"supports",
	"sync",
	"synced",
	"syncing",
	"syncs",
	"trace",
	"traced",
	"tracing",
	"traces",
	"update",
	"updated",
	"updating",
	"updates",
	"use",
	"used",
	"using",
	"uses",
	"validate",
	"validated",
	"validates",
	"validating",
	"verify",
	"verifies",
	"verifying",
	"work",
	"worked",
	"working",
	"works",
	"write",
	"writes",
	"wrote",
	"writing",
	"written",
]);
/**
 * The verbs of a result.
 *
 * A clause that names one of them and no work of its own reports what
 * came out of the work: "the timeout is not reproducible" is a finding
 * and not a task.
 */
const RESULT_VERBS = new Set([
	"appear",
	"appeared",
	"appears",
	"contain",
	"contained",
	"contains",
	"count",
	"counted",
	"counting",
	"counts",
	"exceed",
	"exceeded",
	"exceeding",
	"exceeds",
	"exist",
	"existed",
	"exists",
	"fail",
	"failed",
	"failing",
	"fails",
	"follow",
	"followed",
	"follows",
	"improve",
	"improved",
	"improves",
	"pass",
	"passed",
	"passes",
	"passing",
	"remain",
	"remained",
	"remains",
	"reproduced",
	"reproduces",
	"reproducible",
	"required",
	"requires",
	"succeed",
	"succeeded",
	"succeeds",
	"sufficed",
	"suffices",
	"unchanged",
	"unverified",
	"verified",
	"verification",
]);
/**
 * The name of a file, wherever it stands in a clause.
 */
const FILE_TOKEN =
	/[\w./-]*\.(?:md|tsx?|m?js|cjs|json|txt|sh|py|ya?ml|toml)\b/gi;
/**
 * The name of a file, as a test.
 */
const FILE_NAME = /[\w./-]*\.(?:md|tsx?|m?js|cjs|json|txt|sh|py|ya?ml|toml)\b/i;
/**
 * The marker of the request of the capture.
 *
 * The harness asks the agent to record the work of a request with this
 * sentence. The text that follows it is the request of the human, and
 * the sentence itself is not a step of it. The name of the tool is a
 * part of the sentence, so the marker carries it.
 */
const CAPTURE_REQUEST_MARKER =
	/Please record the work of this request in the task list \([^)]*\):/;
/**
 * The prefix that the harness puts before the request of the human.
 *
 * The request of the human travels with this prefix, and the prefix is
 * not a step of the work.
 */
const CAPTURE_REQUEST_PREFIX = "also don't forget to implement this ->";
/**
 * The arrow that separates the request of the capture from the request
 * of the human.
 */
const CAPTURE_REQUEST_ARROW = "->";
/**
 * The marker of the reminder of the task list.
 */
const REMINDER_MARKER = "This request is the work to record:";
/**
 * The line of the reminder that names the steps without an item.
 */
const REMINDER_STEPS_MARKER =
	"These steps of it have no item in the task list yet:";
/**
 * The line of the reminder that names the tool of the list.
 */
const REMINDER_TOOL_LINE = /\bUse\s+\S+\s+\(the local Todos list, not bd\)/;
/**
 * The status line of the session, appended to the prompt of the human.
 *
 * The host writes it after the prompt of the human ("Worked for 1m 52s -
 * 10:56 AM"), so it travels with the text of the request. It is a status
 * of the session and not a step of the request: no item of the task list
 * can cover it, and a reminder about it asks for work that does not
 * exist.
 *
 * The line is recognised and not merely guessed: the duration and the
 * clock time are part of the shape, and a sentence of the human that
 * happens to mention a duration stays a step.
 */
const SESSION_FOOTER =
	/\s*Worked for\s+(?:\d+h\s+)?(?:\d+m\s+)?(?:\d+(?:\.\d+)?s)?\s*[\u2022\-\u2013\u2014]\s*\d{1,2}:\d{2}\s*(?:[AP]M)?\b/gi;

/**
 * The mark of a removed status line.
 *
 * The status line stands between two parts of a request, and the part
 * that follows it is a new beginning: a word that continues the
 * sentence before it ("then fix the list") is a step of its own there.
 */
const FOOTER_BOUNDARY = "\u0001";

/**
 * Drop the status line of the session from the text of a request.
 *
 * The line is dropped wherever it stands: it is a trailing line today,
 * and a footer that runs into the text that follows it must not turn
 * that text into a part of the status line either.
 */
function withoutSessionFooter(text: string): string {
	return text.replace(SESSION_FOOTER, ` ${FOOTER_BOUNDARY} `);
}

/**
 * A clause of a request, and whether it starts a new beginning.
 *
 * A clause that follows a removed status line starts a new beginning:
 * the word that opens it continues the line before the status line, and
 * the request of the human is on its own there.
 */
function clauseOfRequest(clause: string): { text: string; fresh: boolean } {
	const fresh = clause.includes(FOOTER_BOUNDARY);
	return { text: clause.split(FOOTER_BOUNDARY).join(" ").trim(), fresh };
}

/**
 * The words that end a clause of the request.
 *
 * The list is small on purpose. A request is a sentence with a few
 * actions in it, and a request that is cut into more pieces than it has
 * produces steps that do not exist.
 */
const CLAUSE_SEPARATORS =
	/\s*(?:;|\n+|\band then\b|\band also\b|\band after that\b|, and |, then |, also | and |, )\s*/i;

/**
 * The words of a text that carry its meaning.
 */
export function contentWords(text: string | undefined): string[] {
	const words = (text ?? "")
		.toLowerCase()
		.split(/[^a-z0-9]+/)
		.filter((word) => word.length > 0);
	const kept: string[] = [];
	for (const word of words) {
		if (STOP_WORDS.has(word)) continue;
		if (SOCIAL_WORDS.has(word)) continue;
		if (word.length < 2) continue;
		kept.push(word);
	}
	return kept;
}

/**
 * The canonical request of a text.
 *
 * A text of the session is either the request of the human or a message
 * of the harness that quotes it. A message of the harness is a
 * reference to the request: a reference that is decomposed again turns
 * one request into instructions about recording the request, and the
 * item that is created to satisfy that second pass is bookkeeping
 * about the bookkeeping.
 */
export interface CanonicalRequest {
	/** The request of the human. */
	request: string;
	/** Does the text quote the request instead of being it? */
	quoted: boolean;
	/** A stable identity of the request. */
	origin: string;
}
/**
 * The request of the human that a text of the harness quotes.
 *
 * The null is returned when the text is the request itself.
 */
function quotedRequestOf(text: string): string | null {
	const capture = CAPTURE_REQUEST_MARKER.exec(text);
	if (capture) {
		return canonicalTail(text.slice(capture.index + capture[0].length));
	}
	const prefix = text.indexOf(CAPTURE_REQUEST_PREFIX);
	if (prefix >= 0) {
		return canonicalTail(text.slice(prefix + CAPTURE_REQUEST_PREFIX.length));
	}
	const marker = text.indexOf(REMINDER_MARKER);
	if (marker >= 0) {
		return canonicalTail(text.slice(marker + REMINDER_MARKER.length));
	}
	return null;
}
/**
 * The request of the human inside the tail of a message of the harness.
 *
 * The tail holds the request and then the instructions of the harness.
 * The instructions are cut away, and a prefix of the harness inside the
 * request is cut away as well.
 */
function canonicalTail(tail: string): string {
	let end = tail.length;
	const tool = REMINDER_TOOL_LINE.exec(tail);
	if (tool) end = Math.min(end, tool.index);
	const steps = tail.indexOf(REMINDER_STEPS_MARKER);
	if (steps >= 0) end = Math.min(end, steps);
	let request = tail.slice(0, end).trim();
	const prefix = request.indexOf(CAPTURE_REQUEST_PREFIX);
	if (prefix >= 0) {
		request = request.slice(prefix + CAPTURE_REQUEST_PREFIX.length).trim();
	}
	const arrow = request.lastIndexOf(CAPTURE_REQUEST_ARROW);
	if (arrow >= 0 && CAPTURE_REQUEST_MARKER.test(request.slice(0, arrow))) {
		request = request.slice(arrow + CAPTURE_REQUEST_ARROW.length).trim();
	}
	return request;
}
/**
 * The identity of a request.
 *
 * The identity is the same for the request and for every message that
 * quotes it, so a message of the harness is recognized as a reference
 * to a request and not as a request of its own.
 */
export function originOfRequest(request: string | undefined): string {
	const normalized = (request ?? "").toLowerCase().replace(/\s+/g, " ").trim();
	if (normalized.length === 0) return "";
	return createHash("sha256").update(normalized).digest("hex").slice(0, 16);
}
/**
 * The canonical request of a text.
 */
export function canonicalRequest(text: string | undefined): CanonicalRequest {
	const value = (text ?? "").trim();
	if (value.length === 0) {
		return { request: "", quoted: false, origin: "" };
	}
	const quoted = quotedRequestOf(value);
	if (quoted !== null) {
		return {
			request: quoted,
			quoted: true,
			origin: originOfRequest(quoted),
		};
	}
	return { request: value, quoted: false, origin: originOfRequest(value) };
}
/**
 * The nouns that end with the ending of a gerund and name no subject
 * of their own.
 */
const GERUND_NOUNS = new Set([
	"anything",
	"everything",
	"including",
	"nothing",
	"something",
	"thing",
	"during",
	"following",
	"regarding",
	"string",
	"morning",
	"evening",
	"reading",
	"writing",
	"building",
	"training",
]);
/**
 * Is the word a gerund, the name of an action as a subject?
 */
function isGerund(word: string): boolean {
	if (!word.endsWith("ing")) return false;
	if (word.length < 5) return false;
	return !GERUND_NOUNS.has(word);
}
/**
 * The words of a clause, without the names of the files.
 *
 * A file name says nothing about the work of a clause, and a file whose
 * name holds a verb must not turn a report into a task.
 */
function wordsOfClause(clause: string): string[] {
	return clause
		.replace(FILE_TOKEN, " ")
		.toLowerCase()
		.split(/[^a-z0-9]+/)
		.filter((word) => word.length > 0);
}
/**
 * The marker of the name of a file inside the tokens of a clause.
 *
 * The name of a file says what the work is about, and a file that a verb
 * of work names right after it is the target of that work. The marker
 * keeps the place of the name, so the words around it stay in order.
 */
const FILE_MARKER = "filemark";
/**
 * The tokens of a clause, with the names of the files marked.
 *
 * The tokens keep the order of the text, so two words can be told apart
 * by what stands between them.
 */
function tokensOfClause(clause: string): string[] {
	return clause
		.replace(FILE_TOKEN, ` ${FILE_MARKER} `)
		.toLowerCase()
		.split(/[^a-z0-9]+/)
		.filter((token) => token.length > 0);
}
/**
 * The first token of a clause that carries meaning.
 */
function firstContentToken(
	tokens: string[],
): { index: number; token: string } | null {
	for (let index = 0; index < tokens.length; index += 1) {
		const token = tokens[index];
		if (token === FILE_MARKER) continue;
		if (STOP_WORDS.has(token)) continue;
		if (SOCIAL_WORDS.has(token)) continue;
		return { index, token };
	}
	return null;
}
/**
 * Does the clause ask for work on a file?
 *
 * A verb of work that names a file right after it asks for work on that
 * file: "Please review README.md" asks for the review of the file. The
 * name of the file is read before the words are stripped, because the
 * file is the target of the work.
 */
function asksForWorkOnFile(tokens: string[]): boolean {
	for (let index = 0; index + 1 < tokens.length; index += 1) {
		if (tokens[index + 1] !== FILE_MARKER) continue;
		if (!WORK_VERBS.has(tokens[index])) continue;
		return true;
	}
	return false;
}
/**
 * Does the section after a label ask for work?
 *
 * A section that opens with a verb of work asks for work: "Validation:
 * run the focused tests" is work that is asked for. A section that names
 * a file right after that verb asks for work on that file, and a file
 * that names a document after a noun points at the document instead:
 * "Details: review report (wiki/plan.md)" reports the document.
 */
function sectionAsksForWork(section: string): boolean {
	const tokens = tokensOfClause(section);
	const head = firstContentToken(tokens);
	if (!head) return false;
	if (!WORK_VERBS.has(head.token)) return false;
	const fileAt = tokens.indexOf(FILE_MARKER);
	if (fileAt < 0) return true;
	return fileAt === head.index + 1;
}
/**
 * Is the clause a report instead of a step of the work?
 *
 * A report says what came out of the work: a validation, a measurement,
 * a state of the machine. A step asks for work or reports the work that
 * was done, and it names it with a verb or with the file it asks for.
 */
/**
 * Does the clause name a result?
 */
function namesResult(words: string[]): boolean {
	return words.some((word) => RESULT_VERBS.has(word));
}
/**
 * Does a work verb at the end of the clause name no work of its own?
 *
 * "the root TypeScript check" reports a check, it does not ask for one.
 * A clause that names another work beside it asks for that work.
 */
function isTrailingWorkVerb(words: string[]): boolean {
	const workVerbs = words.filter((word) => WORK_VERBS.has(word));
	if (workVerbs.length !== 1) return false;
	if (namesResult(words)) return false;
	const last = words.at(-1);
	return last !== undefined && WORK_VERBS.has(last);
}
/**
 * Does the clause report a result before it names the work?
 *
 * A clause that reports a result and names the work beside it reports
 * that work: "the earlier error was a handshake exceeding 15 seconds.
 * Using the installed Pi dependency" reports the handshake. A clause
 * that names the work first and the result after it asks for the work:
 * "still needs deployment. No reboot is required".
 */
function reportsResultBeforeWork(words: string[]): boolean {
	const firstResult = words.findIndex((word) => RESULT_VERBS.has(word));
	if (firstResult < 0) return false;
	const firstWork = words.findIndex((word) => WORK_VERBS.has(word));
	return firstWork < 0 || firstResult < firstWork;
}
function isEvidenceClause(clause: string): boolean {
	// A clause that opens with a label of a report names the kind of the
	// section, and the section decides what it is: "Validation: run the
	// focused tests" asks for work, and "Validation: 98 tests passed"
	// reports the outcome of it.
	const label = STATUS_LABEL.exec(clause);
	if (label) return !sectionAsksForWork(label[1] ?? "");
	// A clause that opens with a negation says what is not the case.
	if (NEGATION_OPENING.test(clause)) return true;
	const tokens = tokensOfClause(clause);
	const words = wordsOfClause(clause);
	const head = words[0] ?? "";
	// A clause that opens with a gerund names a subject, and a subject
	// with a predicate beside it reports: "matching every phrase in
	// subjects is unnecessary" says what is not needed, and it asks
	// for nothing.
	if (namesResult(words) && isGerund(head)) return true;
	// A clause that opens with a verb of work asks for work, even when
	// it names the result of it.
	if (WORK_VERBS.has(head)) return false;
	// A verb of work that names a file right after it asks for work on
	// that file: "Please review README.md" asks for the review of the
	// file. The name of the file is read before the words are stripped,
	// because the file is the target of the work.
	if (asksForWorkOnFile(tokens)) return false;
	// A work verb at the end of a clause names no work of its own.
	if (isTrailingWorkVerb(words)) return true;
	// A clause that reports a result before it names the work reports
	// that work.
	if (reportsResultBeforeWork(words)) return true;
	// A clause that names work asks for it.
	if (words.some((word) => WORK_VERBS.has(word))) return false;
	// A clause that names a file names the work it asks for.
	if (FILE_NAME.test(clause) && !namesResult(words)) return false;
	// A clause that names no work at all reports something.
	return true;
}

/**
 * The steps of a request.
 *
 * A step is a clause of the request that carries meaning of its own. A
 * clause that continues the one before it is not a step, and a clause
 * without meaning is not a step either.
 */
export function stepsOfRequest(text: string | undefined): string[] {
	// The work of a request is read from the intent of the owner. The
	// harness appends its own instructions to the text it receives, and
	// the instruction of the harness is not a step of the work. A text
	// that a harness message quotes is resolved first: that text carries
	// the request of the owner inside it.
	const canonical = canonicalRequest(text);
	const intent = canonical.quoted ? canonical.request : ownerIntentOf(canonical.request).text;
	const value = withoutSessionFooter(intent).trim();
	if (value.length === 0) return [];
	const clauses = value
		.split(CLAUSE_SEPARATORS)
		.map((clause) =>
			clause
				.trim()
				.replace(/[.!?]+$/, "")
				.trim(),
		)
		.filter((clause) => clause.length > 0);
	const steps: string[] = [];
	for (const raw of clauses) {
		const clause = clauseOfRequest(raw);
		const first = clause.text.split(/\s+/)[0]?.toLowerCase() ?? "";
		// A clause that continues the previous one is not a step. The
		// text after a removed status line starts a new beginning, so
		// there the first word does not continue anything.
		if (!clause.fresh && CONTINUATION_WORDS.has(first)) continue;
		// A clause without meaning is not a step.
		if (contentWords(clause.text).length === 0) continue;
		// A clause that reports a result is not a step of the work: a
		// task for it asks for work that is already done.
		if (isEvidenceClause(clause.text)) continue;
		if (!steps.includes(clause.text)) steps.push(clause.text);
	}
	return steps;
}

/**
 * The states of an item that was removed from the list.
 *
 * A removed item covers nothing: the work it stood for is not tracked
 * any more, and a reminder that is silenced by it hides work that is
 * not done.
 */
const REMOVED_STATUSES = new Set(["deleted", "tombstoned"]);
/**
 * Was the item removed from the list?
 */
function isRemovedItem(todo: CaptureTodo): boolean {
	const status = (todo?.status ?? "").toLowerCase();
	return REMOVED_STATUSES.has(status);
}
/**
 * Does the item belong to the scope of the request?
 *
 * An item may name the request it belongs to. An item of another
 * request never satisfies a step of this one. An item that names no
 * request belongs to the request only when the caller vouched for the
 * list: the owner of an untagged item is unknown, and an unknown owner
 * must not silence the reminder about the work of this request, because
 * an item of an earlier request would cover a step that this request
 * has not done.
 */
function belongsToScope(
	todo: CaptureTodo,
	origin: string | undefined,
	vouched: boolean,
): boolean {
	const declared = todo?.metadata?.requestOrigin;
	if (typeof declared === "string" && declared.length > 0) {
		return declared === origin;
	}
	if (!origin) return true;
	return vouched;
}
/**
 * The scope of a coverage.
 */
export interface CoverageOptions {
	/** The identity of the request whose work may satisfy a step. */
	origin?: string;
	/**
	 * The scope of the request: the items that belong to it.
	 *
	 * The list is the snapshot of the request scope: the items that the
	 * request created or changed. The caller vouches for it, so an item
	 * that names no request belongs to this request. Without it, the
	 * owner of such an item is unknown, and it covers no step.
	 */
	scope?: CaptureTodo[];
}

/**
 * The steps that no item of the task list covers.
 *
 * A step is covered when an item of the list is about the same work: the
 * words of the step that carry meaning appear in the item. The share that
 * has to match is high enough that an item about other work does not
 * cover the step, and low enough that an item that names the step in
 * more words still covers it.
 */
export function uncoveredSteps(
	steps: string[],
	todos: CaptureTodo[] | undefined,
	options?: CoverageOptions,
): string[] {
	if (!Array.isArray(steps) || steps.length === 0) return [];
	// The scope of the request is the list that the caller vouched for:
	// the items that belong to the request. Without it, the owner of an
	// item that names no request is unknown.
	const vouched = Array.isArray(options?.scope);
	const list = vouched ? options.scope : todos;
	if (!Array.isArray(list)) return [...steps];
	const items = list
		.filter((todo) => !isRemovedItem(todo))
		.filter((todo) => belongsToScope(todo, options?.origin, vouched))
		.map((todo) =>
			contentWords(`${todo?.subject ?? ""} ${todo?.description ?? ""}`),
		);
	const missing: string[] = [];
	for (const step of steps) {
		const words = contentWords(step);
		if (words.length === 0) continue;
		const covered = items.some((wordsOfItem) => {
			if (wordsOfItem.length === 0) return false;
			const shared = words.filter((word) => wordsOfItem.includes(word)).length;
			return shared / words.length >= 0.6;
		});
		if (!covered) missing.push(step);
	}
	return missing;
}

/**
 * The instruction that asks the agent to record the work of a request.
 *
 * The instruction names the request and the steps that have no item, so
 * the agent knows what to record. A generic instruction that asks for
 * "all tasks" is not enough: the agent does not know which tasks are
 * meant, and the work it leaves out is the work that is lost.
 */
export function captureInstruction(
	request: string | undefined,
	missing: string[],
	todoToolName = "todo",
): string {
	const lines: string[] = [
		HARNESS_BLOCK_MARKER,
		"The task list of this session does not hold the work of this request.",
	];
	const canonical = canonicalRequest(request).request.trim();
	if (canonical.length > 0) {
		lines.push(`This request is the work to record: ${canonical}`);
	}
	if (missing.length > 0) {
		lines.push(
			`These steps of it have no item in the task list yet: ${missing.join(
				"; ",
			)}`,
		);
	}
	lines.push(
		`Use ${todoToolName} (the local Todos list, not bd). Read the pending and the in_progress`,
		"items first; reuse the existing items and avoid duplicates. Add one item per",
		"missing step, the subject in the imperative, and the description with what the",
		"step is and how it is checked.",
		"Give every item you create its own completion condition in the metadata key",
		"completionCondition: the check that decides it, in the words of the step.",
		"Put an external blocker in the metadata key blockedReason, with the reason,",
		"who can clear it and the exact next action; an item that waits for someone",
		"else stays open with that blocker.",
		"Update progress, blockers and the exact next",
		"action, and mark an item completed only when its required validation has",
		"passed. Do not start unrelated backlog work.",
		"The task list is what survives a full context window: without it the work",
		"of this request is lost when the window fills.",
	);
	return lines.join(" ");
}
