/**
 * The contract of an outside review.
 *
 * A reviewer of another vendor answers in prose, and prose is not a
 * contract: "looks good, but the error path is wrong" is neither an
 * approval nor a list of findings. The harness therefore asks the reviewer
 * for a JSON payload and validates the payload itself.
 *
 * The validation is in the harness and not in the adapter: neither of the
 * installed adapters offers a structured output of its own, so the payload
 * is read from the text of the answer and checked here. A process that
 * exited with zero is not a verdict: only a payload that passes every
 * check below is a review.
 *
 * The rules of the contract:
 *
 * - A verdict is one of `approved`, `changes_requested` or `blocked`.
 * - A review has a summary, the coverage it claims and the limitations it
 *   knows of. A reviewer that claims nothing about its limits is not
 *   trusted: the limitations are what make the verdict readable.
 * - Every finding has an id of its own, a severity, a path inside the
 *   scope, the concrete evidence and a proposed repair.
 * - `changes_requested` needs at least one finding, `blocked` needs a
 *   reason, and an approval may not carry a material finding: a verdict
 *   that contradicts its own findings is not a verdict.
 */

/**
 * The verdicts a review can carry.
 */
export const REVIEW_VERDICTS = ["approved", "changes_requested", "blocked"] as const;

/** A verdict of a review. */
export type ReviewVerdict = (typeof REVIEW_VERDICTS)[number];

/**
 * The severities a finding can carry.
 *
 * The scale is the one of a code review: `critical` breaks the software,
 * `high` breaks a case of the software, `medium` is a real defect, `low`
 * is a weakness and `info` is an observation.
 */
export const REVIEW_SEVERITIES = ["critical", "high", "medium", "low", "info"] as const;

/** A severity of a finding. */
export type ReviewSeverity = (typeof REVIEW_SEVERITIES)[number];

/**
 * The severities that block an approval.
 *
 * A finding of a material severity is a defect of the code. An approval
 * that carries one contradicts itself, so the payload is refused.
 */
export const MATERIAL_SEVERITIES: readonly ReviewSeverity[] = [
	"critical",
	"high",
	"medium",
];

/**
 * Is the severity a material one?
 */
export function isMaterialSeverity(severity: ReviewSeverity): boolean {
	return MATERIAL_SEVERITIES.includes(severity);
}

/**
 * One finding of a review.
 */
export interface ReviewFinding {
	/** The id of the finding. It is unique inside the review. */
	id: string;
	/** How bad the finding is. */
	severity: ReviewSeverity;
	/** The file the finding is about. It is inside the scope. */
	path: string;
	/** The line of the file, when the finding has one. */
	line?: number;
	/** The concrete evidence: the code, the line, the fact. */
	evidence: string;
	/** The proposed repair. */
	fix: string;
	/**
	 * What the finding can do.
	 *
	 * The field belongs to the third round: the reviewer names it, and
	 * the rule of the owner reads it. A value that is not in the list is
	 * kept as it was written, and the rule treats it as unknown.
	 */
	impact?: string;
	/**
	 * How the finding compares with the code of `develop`.
	 *
	 * The field belongs to the third round, like the impact.
	 */
	comparedWithDevelop?: string;
}

/**
 * A validated review.
 */
export interface ReviewPayload {
	/** The verdict of the reviewer. */
	verdict: ReviewVerdict;
	/** What the reviewer says about the change. */
	summary: string;
	/** What the reviewer says it covered. */
	coverage: string[];
	/** What the reviewer says it could not cover. */
	limitations: string[];
	/** The findings of the reviewer. */
	findings: ReviewFinding[];
	/** The reason of a blocked review. */
	reason?: string;
}

/**
 * The key of a finding.
 *
 * The key names the problem and the file, not the wording of the
 * reviewer: the same problem in the same file is one issue, however two
 * reviewers word it. The place of the finding is not part of the key:
 * it is compared beside the key, because two anchors that are near each
 * other name one place.
 */
export function findingKey(finding: ReviewFinding): string {
	return `${finding.path}|${finding.evidence.trim().replace(/\s+/g, " ")}`;
}

/**
 * The number of lines within which two anchors name the same place.
 *
 * Two reviewers that name the same defect do not always anchor it at
 * the same line: one names the line of the statement and the other the
 * line of the function it stands in. Two anchors that are near each
 * other therefore name one place. Two anchors that are far apart name
 * two places, even when the two findings carry the same words: the
 * same defect that occurs twice in a file is two defects, and the
 * repair of one of them does not repair the other.
 */
const PLACE_TOLERANCE = 5;

/**
 * Are two findings about the same place?
 *
 * A finding without a line names no place, so it names every place:
 * without the line of both findings there is nothing that tells the
 * two places apart.
 */
function samePlace(one: ReviewFinding, other: ReviewFinding): boolean {
	return sameLine(one.line, other.line);
}

/**
 * Are two lines near each other?
 *
 * A line that is not known names every place: without the line of both
 * findings there is nothing that tells the two places apart.
 */
export function sameLine(one?: number, other?: number): boolean {
	if (one === undefined || other === undefined) return true;
	return Math.abs(one - other) <= PLACE_TOLERANCE;
}

/**
 * The findings of a review that another review already named.
 *
 * The ids of the duplicates are returned, so the workflow knows that
 * those findings are one issue and not two.
 */
export function duplicateFindingIds(
	current: readonly ReviewFinding[],
	previous: readonly ReviewFinding[],
): string[] {
	return duplicateFindingMatches(current, previous).map((match) => match.id);
}

/**
 * A finding of this review that an earlier review already named.
 */
export interface DuplicateMatch {
	/** The id of the finding of this review. */
	id: string;
	/** The place of the finding of the earlier review that it matches. */
	index: number;
}

/**
 * The findings of this review that an earlier review already named.
 *
 * The match carries the place of the finding it matched, so the reader
 * knows which finding of which review it is: the ids of the reviews are
 * the ids of their reviewers, and two reviewers name their findings the
 * way they like.
 */
export function duplicateFindingMatches(
	current: readonly ReviewFinding[],
	previous: readonly ReviewFinding[],
): DuplicateMatch[] {
	const matches: DuplicateMatch[] = [];
	for (const finding of current) {
		const key = findingKey(finding);
		// The place is compared beside the key: the same words about two
		// places of a file are two defects, and each of them has to be
		// repaired.
		const index = previous.findIndex(
			(other) => findingKey(other) === key && samePlace(finding, other),
		);
		if (index >= 0) matches.push({ id: finding.id, index });
	}
	return matches;
}

/**
 * The result of the validation of a reply.
 *
 * A reply that is not a payload is not a partial payload: the problems
 * name what is wrong, and there is no payload to show.
 */
export interface ReviewValidation {
	/** Does the reply hold a review that passes every rule? */
	ok: boolean;
	/** The review, when the reply holds one. */
	payload?: ReviewPayload;
	/** The problems of the reply. */
	problems: string[];
	/**
	 * The findings that were about a file the reviewer did not read.
	 *
	 * A finding about a file outside the patch cannot be checked: the
	 * reviewer never saw that file. The finding is kept out of the
	 * review and named here, so that Pi may check it against the code
	 * and record a disposition for it.
	 */
	refused?: { id: string; path: string }[];
}

/**
 * The keys a payload may hide behind.
 *
 * A model that answers with `{"review": {...}}` has answered with a
 * review. The harness reads the payload and checks it.
 */
const PAYLOAD_KEYS = ["review", "result", "payload"] as const;

/**
 * A value of a JSON document.
 */
export type JsonValue =
	| string
	| number
	| boolean
	| null
	| JsonValue[]
	| { [key: string]: JsonValue };

/**
 * Parse a text into a JSON value.
 *
 * The parser of the platform is the only parser of the harness: a JSON
 * document that the platform does not read is not a document.
 */
function parseJson(text: string): JsonValue | undefined {
	try {
		return JSON.parse(text) as JsonValue;
	} catch {
		return undefined;
	}
}

/**
 * Is the value a JSON object?
 */
function isJsonObject(value: JsonValue): value is { [key: string]: JsonValue } {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Read the JSON object of a reply.
 *
 * The reply may be the payload itself, the payload in a fence of code, or
 * the payload in a text that says more. The three are read, and a reply
 * that holds no JSON object at all is not a payload.
 */
export function extractJsonObject(
	text: string,
): { [key: string]: JsonValue } | undefined {
	const trimmed = (text ?? "").trim();
	if (trimmed.length === 0) return undefined;
	const direct = parseJson(trimmed);
	if (direct !== undefined) return isJsonObject(direct) ? direct : undefined;
	const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
	if (fenced?.[1]) {
		const parsed = parseJson(fenced[1].trim());
		if (parsed !== undefined) return isJsonObject(parsed) ? parsed : undefined;
	}
	const start = trimmed.indexOf("{");
	const end = trimmed.lastIndexOf("}");
	if (start >= 0 && end > start) {
		const parsed = parseJson(trimmed.slice(start, end + 1));
		if (parsed !== undefined) return isJsonObject(parsed) ? parsed : undefined;
	}
	return undefined;
}

/**
 * The object that holds the payload.
 */
function payloadObject(
	value: { [key: string]: JsonValue },
): { [key: string]: JsonValue } | undefined {
	for (const key of PAYLOAD_KEYS) {
		const nested = value[key];
		if (nested !== undefined && isJsonObject(nested)) return nested;
	}
	return value;
}

/**
 * Is the value a non-empty string?
 */
/**
 * Show a value that is not a string.
 *
 * The value comes from the answer of a reviewer, and the answer is
 * JSON of another model: a value may hold anything, and a value
 * whose toString is not a function throws when it is shown. The
 * value is shown as JSON, and a value that cannot be shown is
 * named as such.
 */
function describe(value: unknown): string {
	if (typeof value === "string") return value;
	try {
		const json = JSON.stringify(value);
		return json === undefined ? "a value without a shape" : json;
	} catch {
		return "a value that cannot be shown";
	}
}

function isFilledString(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0;
}

/**
 * Is the value a list of non-empty strings?
 */
function isStringList(value: unknown): value is string[] {
	return (
		Array.isArray(value) &&
		value.every((entry) => typeof entry === "string" && entry.trim().length > 0)
	);
}

/**
 * Validate a reply of a reviewer.
 *
 * The files of the patch are the files the review was about: a finding
 * about a file that the reviewer did not read is not a finding of this
 * review. An empty list of files is a review about no file, and every
 * finding of it names a file that was not read.
 */
export function validateReviewReply(
	text: string,
	options: {
		patchFiles: readonly string[];
		/**
		 * The findings of the earlier rounds: the id of the finding and
		 * the file it was about.
		 *
		 * A later round carries the findings of the earlier rounds
		 * forward and judges them again. The id alone does not name the
		 * finding: the ids of the findings of the different rounds may
		 * collide, and a finding of another file that borrows the id of
		 * a carried one is not the finding that was carried.
		 */
		priorFindings?: readonly { id: string; path: string }[];
	},
): ReviewValidation {
	const problems: string[] = [];
	const parsed = extractJsonObject(text);
	if (parsed === undefined) {
		return {
			ok: false,
			problems: ["the reply of the reviewer is not a JSON payload"],
		};
	}
	const object = payloadObject(parsed);
	if (!object) {
		return {
			ok: false,
			problems: ["the payload of the reviewer is not an object"],
		};
	}
	const verdict = object.verdict;
	if (typeof verdict !== "string" || !REVIEW_VERDICTS.includes(verdict as ReviewVerdict)) {
		problems.push(
			`the verdict "${describe(verdict)}" is not one of ${REVIEW_VERDICTS.join(", ")}`,
		);
	}
	const summary = object.summary;
	if (!isFilledString(summary)) {
		problems.push("the review has no summary");
	}
	const coverage = object.coverage;
	if (!isStringList(coverage)) {
		problems.push("the review has no coverage: it must be a list of what it covered");
	} else if (coverage.length === 0) {
		problems.push("the review covers nothing: it must say what it covered");
	}
	const limitations = object.limitations;
	if (!isStringList(limitations)) {
		problems.push("the review has no limitations: it must be a list, and \"none\" is a list");
	} else if (limitations.length === 0) {
		problems.push("the review names no limitation: it must say what it could not cover");
	}
	const reason = object.reason;
	if (reason !== undefined && !isFilledString(reason)) {
		problems.push("the reason of the review is not a text");
	}
	const refused: { id: string; path: string }[] = [];
	const findings = readFindings(
		object.findings,
		options.patchFiles,
		problems,
		refused,
		options.priorFindings ?? [],
	);
	// The verdict has to agree with the findings it carries. A finding
	// that was refused is a finding the reviewer made: the verdict may
	// ask for the change of it, even though the finding is not part of
	// the review.
	if (verdict === "changes_requested" && findings.length === 0 && refused.length === 0) {
		problems.push("the verdict asks for changes, but the review has no finding");
	}
	// A blocked review without a reason says nothing: the reason is
	// mandatory for a blocked verdict, whatever the summary says.
	if (verdict === "blocked" && !isFilledString(reason)) {
		problems.push("the verdict is blocked, but the review has no reason");
	}
	if (verdict === "approved") {
		const material = findings.filter((finding) => isMaterialSeverity(finding.severity));
		if (material.length > 0) {
			problems.push(
				`the verdict approves the change, but the review has ${material.length} material finding(s)`,
			);
		}
	}
	if (problems.length > 0) return { ok: false, problems, refused };
	const payload: ReviewPayload = {
		verdict: verdict as ReviewVerdict,
		summary: (summary as string).trim(),
		coverage: (coverage as string[]).map((entry) => entry.trim()),
		limitations: (limitations as string[]).map((entry) => entry.trim()),
		findings,
	};
	if (isFilledString(reason)) payload.reason = reason.trim();
	return { ok: true, payload, problems: [], refused };
}

/**
 * Read the findings of a payload.
 *
 * A finding without an id, without a severity, without a path, without
 * evidence or without a proposed repair is not a finding: the problems
 * name it, and the review is refused.
 *
 * The required fields are read before the scope is read. A finding about
 * a file the reviewer did not read is a finding the reviewer made, and
 * it is kept out of the review and named. A finding that is not a
 * finding is not one of them: it has to be read the same way, whatever
 * the file it names.
 */
function readFindings(
	value: unknown,
	patchFiles: readonly string[],
	problems: string[],
	refused: { id: string; path: string }[],
	priorFindings: readonly { id: string; path: string }[] = [],
): ReviewFinding[] {
	if (value === undefined) {
		problems.push("the review has no findings: it must be a list, empty when there are none");
		return [];
	}
	if (!Array.isArray(value)) {
		problems.push("the findings of the review are not a list");
		return [];
	}
	const scope = new Set(patchFiles);
	// The findings of the earlier rounds: a later round carries them
	// forward and judges them again, and the file of such a finding is
	// often not in the change of the later round. The id of the finding
	// and the file it was about say that the reviewer judged a finding
	// that an earlier round read, so it is a finding of this review.
	//
	// The file is part of the identity: the ids of the findings of the
	// different rounds may collide, and a finding of another file that
	// borrows the id of a carried one is not the finding that was
	// carried.
	const prior = new Map<string, string[]>();
	for (const finding of priorFindings) {
		const paths = prior.get(finding.id) ?? [];
		paths.push(finding.path);
		prior.set(finding.id, paths);
	}
	const findings: ReviewFinding[] = [];
	const seen = new Set<string>();
	for (const [index, entry] of value.entries()) {
		if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
			problems.push(`finding ${index + 1} is not an object`);
			continue;
		}
		const record = entry as Record<string, unknown>;
		const id = record.id;
		if (!isFilledString(id)) {
			problems.push(`finding ${index + 1} has no id`);
			continue;
		}
		const findingId = id.trim();
		if (seen.has(findingId)) {
			problems.push(`the id "${findingId}" is used by two findings`);
			continue;
		}
		seen.add(findingId);
		const severity = record.severity;
		if (
			typeof severity !== "string" ||
			!REVIEW_SEVERITIES.includes(severity as ReviewSeverity)
		) {
			problems.push(
				`the severity "${describe(severity)}" of finding ${findingId} is not one of ${REVIEW_SEVERITIES.join(", ")}`,
			);
			continue;
		}
		const path = record.path;
		if (!isFilledString(path)) {
			problems.push(`finding ${findingId} has no path`);
			continue;
		}
		const findingPath = path.trim();
		const line = record.line;
		if (line !== undefined && line !== null) {
			if (typeof line !== "number" || !Number.isInteger(line) || line < 0) {
				problems.push(`the line of finding ${findingId} is not a line number`);
				continue;
			}
		}
		const evidence = record.evidence;
		if (!isFilledString(evidence)) {
			problems.push(`finding ${findingId} has no evidence`);
			continue;
		}
		const fix = record.fix;
		if (!isFilledString(fix)) {
			problems.push(`finding ${findingId} has no proposed fix`);
			continue;
		}
		const carriedPaths = prior.get(findingId) ?? [];
		if (!scope.has(findingPath) && !carriedPaths.includes(findingPath)) {
			// The reviewer named a file it did not read: the finding
			// cannot be checked and is kept out of the review. It is
			// named, so that the reader knows that it was there.
			//
			// The set of the files is the set of the files the review
			// was about, and an empty set is a review about no file:
			// every finding of it names a file that was not read.
			refused.push({ id: findingId, path: findingPath });
			continue;
		}
		const finding: ReviewFinding = {
			id: findingId,
			severity: severity as ReviewSeverity,
			path: findingPath,
			evidence: evidence.trim(),
			fix: fix.trim(),
		};
		if (typeof line === "number") finding.line = line;
		readOwnerRuleFields(record, finding);
		findings.push(finding);
	}
	return findings;
}

/**
 * The two fields of the third round.
 *
 * The reviewer names them, and a value that is not in the list stays as
 * it was written: the rule of the owner reads the value, and an unknown
 * one means that the owner decides.
 */
function readOwnerRuleFields(
	record: Record<string, unknown>,
	finding: ReviewFinding,
): void {
	if (isFilledString(record.impact)) finding.impact = record.impact.trim();
	if (isFilledString(record.comparedWithDevelop)) {
		finding.comparedWithDevelop = record.comparedWithDevelop.trim();
	}
}

/**
 * The instruction that asks the reviewer for a payload.
 *
 * The instruction is the contract itself: a reviewer that does not know
 * the shape of the payload answers in prose, and prose is not a verdict.
 */
export function reviewContractInstruction(
	patchFiles: readonly string[],
	options: { round?: number } = {},
): string {
	const lines = [
		"Answer with one JSON object and with nothing else.",
		"The object has the fields:",
		'  "verdict": "approved" | "changes_requested" | "blocked"',
		'  "summary": one text that says what you think of the change',
		'  "coverage": a list of the parts of the change you really read',
		'  "limitations": a list of the parts you could not cover (write ["none"] when there are none)',
		'  "findings": a list of the defects you found',
		'  "reason": a text, only when the verdict is "blocked"',
		"Every finding has the fields:",
		'  "id": a unique id of your own, for example "F1"',
		'  "severity": "critical" | "high" | "medium" | "low" | "info"',
		'  "path": a file of the patch, relative to the root of the workspace',
		'  "line": a number, when the finding has a line',
		'  "evidence": the concrete evidence, the code or the fact that shows the defect',
		'  "fix": what has to change',
	];
	if (options.round !== undefined && options.round >= 3) {
		lines.push(
			'  "impact": "data-loss" | "security" | "crash" | "other"',
			'  "comparedWithDevelop": "worse" | "not-worse" | "unknown"',
		);
	}
	lines.push(
		"An approval may not carry a finding of the severity critical, high or medium:",
		"use the verdict changes_requested when you found one.",
		"A verdict of changes_requested needs at least one finding.",
		"The files of the patch are:",
		...patchFiles.map((file) => `  - ${file}`),
	);
	return lines.join("\n");
}
