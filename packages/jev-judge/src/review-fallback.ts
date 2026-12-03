/**
 * The fallback of a review that nobody answered.
 *
 * The harness asks a human a question and waits five minutes. When the
 * wait is over the question is decided once - by the human, by Jev, or not
 * at all. This module owns the part of that decision that must not depend
 * on the mood of a model: the assessment of what the missing response
 * means.
 *
 * The rules that matter:
 *
 * - Silence is no response, never approval. Nothing here turns an
 *   unanswered question into an approval.
 * - The recommendation is typed: `continue`, `close_candidate` or
 *   `wait_required`. The reason belongs to the result, and a wait names
 *   the blocker, so the reader of the log knows what is missing.
 * - Code enforces the non-negotiable constraints: an explicit denial is
 *   never overridden, a mandatory review is never downgraded to a
 *   courtesy, unknown risk facts never become a low risk, and missing or
 *   failed validation never becomes a success.
 * - Unknown evidence stays unknown. A task list that cannot be read is
 *   not an empty task list, and a ledger that cannot be read is not an
 *   empty ledger.
 * - A general label ("execute", "build", "fix") never establishes risk or
 *   authority. Only the facts of the action do.
 */

/**
 * What the recommendation of the fallback is.
 *
 * - `continue`: the missing response was optional and the work that
 *   remains is already authorized. The work continues, scoped.
 * - `close_candidate`: the work of the request is complete and its
 *   validation passed. The closure of the issue is proposed, with the
 *   evidence; it is never asserted here.
 * - `wait_required`: a human is needed. The blocker says what exactly is
 *   missing.
 */
export type ReviewFallbackRecommendation =
	| "continue"
	| "close_candidate"
	| "wait_required";

/**
 * How mandatory the missing review is.
 *
 * - `optional`: a courtesy review. Nobody answered, and the work does not
 *   wait for the answer.
 * - `mandatory`: an explicit completion requirement. The work waits.
 * - `ambiguous`: the requirement is not clear. It waits, because an
 *   unclear requirement is never silently downgraded to an optional one.
 */
export type ReviewObligation = "optional" | "mandatory" | "ambiguous";

/** The obligation of a review and the reason of the classification. */
export interface ReviewObligationResult {
	/** The obligation of the review. */
	obligation: ReviewObligation;
	/** Why the obligation is what it is. */
	reason: string;
	/**
	 * Where the obligation comes from.
	 *
	 * The provenance names the source of the classification: a Todo that
	 * declares its obligation, or the text of the request. A reader can
	 * tell a declared requirement from a wording that was read.
	 */
	provenance?: string;
}

/**
 * A review obligation that a Todo declares.
 *
 * The declaration is typed: the Todo says that its review is optional,
 * mandatory or ambiguous, and the fallback trusts the declaration instead
 * of reading a text. A Todo that declares nothing never gets an obligation
 * invented for it.
 */
export interface DeclaredReviewObligation {
	/** The declared obligation. */
	obligation: ReviewObligation;
	/** Where the declaration is (the Todo that declares it). */
	source: string;
}


/** The risk facts of the action the question is about. */
export interface ReviewRiskFacts {
	/** Are the facts known? An unknown fact is never a benign fact. */
	known: boolean;
	/** Does the action need an explicit approval? */
	requiresExplicitAuthorization: boolean;
	/** Does the action destroy something? */
	destructive: boolean;
	/** Can the action be undone? */
	reversible: boolean;
	/** Does the action reach outside the repository? */
	external: boolean;
	/** Does the action touch sensitive data? */
	sensitive: boolean;
}

/** The state of the work of the request. */
export interface ReviewWorkFacts {
	/** Is the task list readable? */
	available: boolean;
	/** The state of the work: complete, unfinished or unknown. */
	state: "complete" | "unfinished" | "unknown";
	/** How many Todos of the request are still open. */
	openTodos: number;
	/** How many Todos of the request are done. */
	doneTodos: number;
}

/** The state of the validation of the work. */
export interface ReviewValidationFacts {
	/** Is the ledger readable? */
	available: boolean;
	/** The state of the final tier. */
	state: "passed" | "pending" | "failed" | "unknown";
	/** Is the missing validation itself authorized work? */
	missingIsAuthorized: boolean;
	/**
	 * How many Todos of the request could not be read.
	 *
	 * An unreadable state is not an empty state: it keeps the aggregate
	 * from being a passed one.
	 */
	unreadable?: number;
	/**
	 * Is the plan of the validation itself defective?
	 *
	 * A plan that requires a final tier and declares none, and a plan
	 * that declares a large job without a measured pilot, are defects of
	 * the plan. They keep the aggregate from being a passed one.
	 */
	planIncomplete?: boolean;
	/** Why the plan is defective, in plain words. */
	planIncompleteReasons?: string[];
}

/** How the request for the review was delivered. */
export type ReviewDeliveryOutcome =
	| "delivered"
	| "failed"
	| "unreachable"
	| "unknown";

/** Everything the assessment needs to know. */
export interface ReviewFallbackFacts {
	/** The request the review belongs to. */
	requestId: string;
	/** The bd issue of the request, when it is known. */
	issueId?: string;
	/** The text of the question that waits for the answer. */
	questionText?: string;
	/** The texts that ask for the review (the question and the Todos). */
	reviewTexts: readonly string[];
	/**
	 * The instruction of the request, when the runtime knows it.
	 *
	 * The instruction is read apart from the texts of the Todos: the
	 * words of the human outrank the wording of a task list, so the
	 * provenance of a requirement names the source that stated it.
	 */
	requestInstruction?: string;
	/**
	 * The obligation that a Todo of the request declares.
	 *
	 * A declaration is trusted: it names the requirement of the review
	 * with its provenance, and it wins over a reading of a text.
	 */
	reviewObligation?: DeclaredReviewObligation;
	/** The risk facts of the action. */
	risk: ReviewRiskFacts;
	/** The state of the work of the request. */
	work: ReviewWorkFacts;
	/** The state of the validation of the work. */
	validation: ReviewValidationFacts;
	/** Is the remaining work of the request authorized? */
	authorized: boolean;
	/** Did the human refuse the action? */
	explicitDenial?: boolean;
	/**
	 * Is the work of the request paused?
	 *
	 * A paused work is not resumed by the fallback: the pause is a
	 * decision of the human, and the fallback does not undo it.
	 */
	paused?: boolean;
	/** How the request for the review was delivered. */
	delivery?: ReviewDeliveryOutcome;
	/** How many minutes the human had to answer. */
	waitedMinutes?: number;
}

/** The evidence a closure carries. */
export interface ReviewClosureEvidence {
	/** The issue the closure belongs to. */
	issueId?: string;
	/** How many Todos of the request are done. */
	doneTodos: number;
	/** How many Todos of the request are still open. */
	openTodos: number;
	/** The state of the validation of the work. */
	validationState: ReviewValidationFacts["state"];
	/** The note that names the unanswered review. */
	note: string;
}

/** The result of the assessment. */
export interface ReviewFallbackAssessment {
	/** What the fallback recommends. */
	recommendation: ReviewFallbackRecommendation;
	/** Why, in words. */
	reason: string;
	/** What is missing, when the recommendation waits. */
	blocker?: string;
	/** A stable name of the blocker, for the log and the status. */
	blockerKey?: string;
	/** The obligation of the missing review. */
	obligation: ReviewObligation;
	/** The evidence a closure would carry. */
	evidence: ReviewClosureEvidence;
}

/**
 * The requirements that bind the completion or the continuation of the work
 * to the response of a reviewer by their own wording.
 *
 * They name the closing, the continuation or the approval, so a response in
 * the same clause makes them a requirement of the review. A Todo that asks
 * for a review without such a word is a courtesy, even when it says "keep
 * the issue open until the review".
 */
const BINDING_REVIEW_PATTERNS: readonly RegExp[] = [
	/\bmust\s+(?:not\s+)?(?:be\s+)?(?:close|closed|merge|merged|deploy|deployed|ship|shipped|finish|finished)\b/i,
	/\bdo\s+not\s+close\b/i,
	/\bno\s+close\b/i,
	/\bcannot\s+close\b/i,
	/\bbefore\s+(?:we\s+)?clos(?:e|ing)\b/i,
	/\bprior\s+to\s+clos(?:e|ing)\b/i,
	/\bonly\s+after\b/i,
	/\bblock(?:s|ed)?\s+(?:the\s+issue\s+)?(?:until|on)\b/i,
	/\bwait\s+for\b[^.]{0,40}(?:approv|sign[-\s]?off)/i,
	/\buntil\b[^.]{0,40}(?:approv|sign(?:s|ed)?[-\s]?off)/i,
	// A work that is kept open until somebody reviews it is a requirement:
	// the issue waits for the review, and the fallback does not continue.
	/\bkeep\b[^.]{0,40}\bopen\s+until\b/i,
	/\bhold\b[^.]{0,40}\b(?:open|back)\s+until\b/i,
	/\buntil\b[^.]{0,40}\breview(?:s|ed|ing)?\b/i,
	// A prerequisite names a condition of the completion: the work waits
	// for the review, whatever the wording around it.
	/\bpre-?requisite\b/i,
	/\bprecondition\b/i,
	/\bcondition\s+(?:for|of)\s+(?:the\s+)?(?:completion|closing|closure|merge|shipping)\b/i,
	/\bdepend(?:s|ence)?\s+on\s+(?:the\s+)?(?:owner\s+|codex\s+|reviewer\s+)?review\b/i,
];

/**
 * The plain requirement words.
 *
 * They only concern the review when they demand the response of a reviewer
 * itself: "you must get owner review before closing" demands the review,
 * while "you must run the tests, owner review is optional" demands the
 * tests. The relation to the target of the requirement decides.
 */
const PLAIN_REQUIREMENT_PATTERNS: readonly RegExp[] = [
	/\bmust\b/i,
	/\brequired\b/i,
	/\bmandatory\b/i,
];

/**
 * The phrases that state that the response of a reviewer is optional.
 *
 * The phrase is a unit: "owner review is optional", "optional owner review",
 * "no owner review needed". A requirement that demands another thing does
 * not make such a response mandatory.
 */
const OPTIONAL_RESPONSE_PHRASES: readonly RegExp[] = [
	/\b(?:review|feedback|opinion|sign[-\s]?off|approval|response|answer)\b[^.;!?\n]{0,16}?\b(?:is|are|remains|stays|will\s+be)?\s*(?:optional|not\s+required|not\s+needed|not\s+mandatory)\b/i,
	/\b(?:optional|not\s+required|not\s+needed|not\s+mandatory)\b[^.;!?\n]{0,16}?\b(?:review|feedback|opinion|sign[-\s]?off|approval|response|answer)\b/i,
];

/**
 * The words that name a review at all.
 *
 * Without such a word the texts do not ask for a review, and the
 * fallback cannot claim that a missing response was a courtesy one.
 */
const REVIEW_MENTION_PATTERNS: readonly RegExp[] = [
	/\breview\b/i,
	/\bfeedback\b/i,
	/\bopinion\b/i,
	/\blook\s+over\b/i,
];

/**
 * The words that name a response to a review.
 *
 * A requirement only concerns a review when it binds the response of a
 * reviewer to the continuation or the completion of the work. An ordinary
 * constraint ("you must preserve the existing settings") binds no
 * response, so it is an obligation of the work and not of the review.
 */
const REVIEW_RESPONSE_PATTERNS: readonly RegExp[] = [
	/\breview(?:s|ed|ing)?\b/i,
	/\bfeedback\b/i,
	/\bopinion\b/i,
	/\blook\s+over\b/i,
	/\bsign[-\s]?off\b/i,
	/\bapprov(?:e|es|ed|al|als)\b/i,
	/\bauthoriz(?:e|es|ed|ation)\b/i,
	/\bresponse\b/i,
	/\brepl(?:y|ies)\b/i,
	/\banswer\b/i,
	/\bconsent\b/i,
];

/**
 * The clause of a text that holds a match, with the part before the match.
 */
interface ObligationClause {
	/** The whole clause. */
	text: string;
	/** The part of the clause that stands before the match. */
	before: string;
}

/**
 * The clause of a text that holds a match.
 *
 * A clause is a sentence or a part of one. The requirement of a review
 * binds the response of a reviewer inside its own clause, and a
 * constraint of the implementation lives in another one. The clause of a
 * match that spans a line break holds the whole match.
 */
function clauseAround(
	text: string,
	start: number,
	end: number,
): ObligationClause {
	const boundary = /[.;!?\n]/;
	let from = 0;
	for (let i = start - 1; i >= 0; i -= 1) {
		if (boundary.test(text.charAt(i))) {
			from = i + 1;
			break;
		}
	}
	let to = text.length;
	for (let i = end; i < text.length; i += 1) {
		if (boundary.test(text.charAt(i))) {
			to = i;
			break;
		}
	}
	return { text: text.slice(from, to), before: text.slice(from, start) };
}

/**
 * The boundaries that separate two obligations inside a clause.
 *
 * A comma and a contrastive conjunction ("but", "however") separate two
 * obligations: "owner review is optional but you must run the tests" states
 * one obligation about the review and another one about the tests. A plain
 * coordination is not a boundary, because "owner and Codex review" names
 * one obligation of two reviewers.
 */
const OBLIGATION_SEPARATOR =
	/[,;]|\b(?:but|however|though|although|whereas|nevertheless|nonetheless)\b/i;

/** The group of a match: the text around it without another obligation. */
interface ObligationGroup {
	/** The text before the match, without the obligation before it. */
	before: string;
	/** The text after the match, without the obligation after it. */
	after: string;
	/** The text of the match itself. */
	match: string;
	/**
	 * The whole obligation, the match included.
	 *
	 * The intact text is the unit of the negation: "owner review is not
	 * required" is one phrase, and a check that looks at the text around
	 * the requirement word alone sees "review is not" and misses the
	 * negation.
	 */
	intact: string;
}

/**
 * The ranges of the separators of a text.
 */
function separatorRanges(text: string): Array<[number, number]> {
	const ranges: Array<[number, number]> = [];
	const pattern = new RegExp(OBLIGATION_SEPARATOR.source, "gi");
	let match: RegExpExecArray | null;
	while ((match = pattern.exec(text)) !== null) {
		ranges.push([match.index, match.index + match[0].length]);
	}
	return ranges;
}

/**
 * The group of a match.
 *
 * The group is the obligation that the match belongs to: the text around
 * the match without another obligation of the same clause.
 */
function groupAround(
	text: string,
	start: number,
	end: number,
	match: string,
): ObligationGroup {
	let from = 0;
	for (let i = start - 1; i >= 0; i -= 1) {
		if (/[.;!?\n]/.test(text.charAt(i))) {
			from = i + 1;
			break;
		}
	}
	let to = text.length;
	for (let i = end; i < text.length; i += 1) {
		if (/[.;!?\n]/.test(text.charAt(i))) {
			to = i;
			break;
		}
	}
	const before = text.slice(from, start);
	const after = text.slice(end, to);
	const beforeRanges = separatorRanges(before);
	const afterRanges = separatorRanges(after);
	const groupBefore =
		beforeRanges.length > 0
			? before.slice(beforeRanges[beforeRanges.length - 1][1])
			: before;
	const groupAfter =
		afterRanges.length > 0 ? after.slice(0, afterRanges[0][0]) : after;
	return {
		before: groupBefore,
		after: groupAfter,
		match,
		intact: `${groupBefore}${match}${groupAfter}`,
	};
}

/**
 * Does the text state that a response of a reviewer is optional?
 */
function marksOptionalResponse(text: string): boolean {
	return OPTIONAL_RESPONSE_PHRASES.some((pattern) => pattern.test(text));
}

/**
 * The relation of a requirement to the response of a reviewer.
 *
 * A requirement concerns the review when it binds a response that the
 * owner did not mark optional. The response is bound when it is the
 * condition of the completion ("do not close until the owner approves"),
 * the subject of the requirement ("owner review is required") or the
 * review that the requirement names itself ("until the owner reviews").
 * A requirement may also refer back to an open response of the same
 * clause ("please review when you have time, but do not close until it
 * is done").
 *
 * A response that is marked optional is never bound. The negation ("owner
 * review is not required") and the independent target ("you must finish
 * the tests, and owner review is optional") leave the review alone. A
 * requirement that binds a response that the same clause marks optional
 * is contradictory, and a contradiction stays unclear.
 */
function relationOfRequirement(
	group: ObligationGroup,
	clause: ObligationClause,
): "demands" | "ignores" | "contradictory" {
	if (marksOptionalResponse(group.intact)) return "ignores";
	const bound =
		mentionsAnOpenResponse(group.after) ||
		mentionsAnOpenResponse(group.before) ||
		mentionsAnOpenResponse(group.match);
	if (bound) {
		return marksOptionalResponse(clause.text) ? "contradictory" : "demands";
	}
	if (mentionsAnOpenResponse(clause.before)) return "demands";
	return "ignores";
}

/**
 * Does the text name a response of a reviewer that is not marked optional?
 *
 * A response that the owner marked optional is closed: it never binds a
 * requirement.
 */
function mentionsAnOpenResponse(text: string): boolean {
	for (const pattern of REVIEW_RESPONSE_PATTERNS) {
		for (const match of matchesOf(pattern, text)) {
			const after = text.slice(match.index ?? 0);
			if (!marksOptionalResponse(after)) return true;
		}
	}
	return false;
}

/**
 * Every match of a pattern in a text.
 *
 * The first match is not enough: the evidence may sit in a clause that
 * binds no response, and a later match may be the requirement of the
 * review.
 */
function matchesOf(pattern: RegExp, text: string): RegExpExecArray[] {
	const global = new RegExp(
		pattern.source,
		pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`,
	);
	return [...text.matchAll(global)];
}

/**
 * The words that make a review a courtesy.
 *
 * They are only read when no requirement was found: a requirement always
 * wins over a courtesy. They name the courtesy in the reason.
 */
const COURTESY_REVIEW_PATTERNS: readonly RegExp[] = [
	/\bcourtesy\b/i,
	/\boptional\b/i,
	/\bnot\s+required\b/i,
	/\bnot\s+mandatory\b/i,
	/\bnot\s+needed\b/i,
	/\bif\s+you\s+have\s+time\b/i,
	/\bwhen\s+you\s+have\s+a\s+moment\b/i,
	/\bat\s+your\s+convenience\b/i,
	/\bwhen\s+convenient\b/i,
	/\bif\s+you\s+can\b/i,
	/\bno\s+rush\b/i,
	/\bnice\s+to\s+have\b/i,
	/\bfor\s+(?:information|fyi)\b/i,
];

/**
 * Who has to answer.
 *
 * The rule of the plan: both parties are only required when an explicit
 * rule requires both. A review of one party does not wait for the other.
 */
export type ReviewResponder = "owner" | "reviewer" | "both" | "unknown";

/**
 * Classify the obligation of a missing review.
 *
 * The texts are the question and the Todos of the request: a Todo that
 * says "keep the issue open until the owner and Codex review" asks for a
 * courtesy, while a Todo that says "do not close until the owner
 * approves" states a requirement.
 *
 * An unclear text is ambiguous, and an ambiguous requirement waits.
 */
/**
 * The requirement that a text states.
 *
 * The four kinds stay apart, because they lead to different conclusions: a
 * requirement waits, a courtesy may let the work close, a mentioned review
 * with an unclear requirement waits, and a text that asks for nothing
 * leaves the requirement to the other sources.
 */
type TextualObligationKind = "requirement" | "courtesy" | "unclear" | "none";

/** The requirement that a text states, with its provenance. */
interface TextualObligation {
	kind: TextualObligationKind;
	obligation: ReviewObligation;
	reason: string;
	provenance?: string;
}

/**
 * Classify the requirement that a text states.
 *
 * The provenance names the source: the instruction of the request or the
 * text of the Todos.
 */
function classifyTexts(
	texts: readonly string[],
	provenance: string,
): TextualObligation {
	const joined = texts.filter((t) => typeof t === "string" && t.trim()).join("\n");
	// Classify independently stated reviewer obligations before combining them.
	// Optional Codex feedback cannot negate required owner review (or vice
	// versa). Split coordination only when a new reviewer/response starts;
	// "owner and Codex review" remains one shared obligation.
	const separator = /[.;!?]+|(?:,\s*(?:(?:and|but)\s+)?|\b(?:and|but|however|whereas)\s+)(?=(?:the\s+)?(?:owner|codex|reviewer|human|user)(?:'s)?\s+(?:review|feedback|approval|sign[-\s]?off|response|answer)\b)/gi;
	const obligations: string[] = [];
	let from = 0;
	for (const match of joined.matchAll(separator)) {
		const index = match.index ?? 0;
		const preceding = joined.slice(from, index);
		const sentenceBoundary = /^[.;!?]/.test(match[0]);
		if (!sentenceBoundary && !REVIEW_RESPONSE_PATTERNS.some((pattern) => pattern.test(preceding))) continue;
		if (preceding.trim()) obligations.push(preceding);
		from = index + match[0].length;
	}
	if (joined.slice(from).trim()) obligations.push(joined.slice(from));
	if (obligations.length > 1) {
		return strongestTextual(obligations.map((text) => classifyTexts([text], provenance)));
	}
	if (!joined.trim()) {
		return {
			kind: "none",
			obligation: "ambiguous",
			reason: "nothing says what the review is",
			provenance,
		};
	}
	const binding = bindingRequirement(joined, provenance);
	if (binding) return binding;
	const plain = plainRequirement(joined, provenance);
	if (plain) return plain;
	return mentionObligation(joined, provenance);
}

/**
 * The requirement that a binding pattern states.
 *
 * A binding pattern names the completion or the continuation of the work
 * ("do not close until the owner approves"). It binds the response of a
 * reviewer when the response is its condition or its subject. A
 * requirement of another thing ("you must finish the tests") binds no
 * response, so it stays an obligation of the work and never makes the
 * review mandatory.
 */
function bindingRequirement(
	joined: string,
	provenance: string,
): TextualObligation | undefined {
	for (const pattern of BINDING_REVIEW_PATTERNS) {
		for (const match of matchesOf(pattern, joined)) {
			const index = match.index ?? 0;
			const end = index + match[0].length;
			const clause = clauseAround(joined, index, end);
			const group = groupAround(joined, index, end, match[0]);
			const relation = relationOfRequirement(group, clause);
			if (relation === "contradictory") return contradiction(provenance);
			if (relation === "ignores") continue;
			return requirement(match[0], provenance);
		}
	}
	return undefined;
}

/**
 * The requirement that a plain requirement word states.
 *
 * A plain requirement word only concerns the review when it demands the
 * response itself: "you must get owner review before closing" demands the
 * review, "owner review is optional but you must run the tests" demands
 * the tests and leaves the review alone.
 */
function plainRequirement(
	joined: string,
	provenance: string,
): TextualObligation | undefined {
	for (const pattern of PLAIN_REQUIREMENT_PATTERNS) {
		for (const match of matchesOf(pattern, joined)) {
			const index = match.index ?? 0;
			const end = index + match[0].length;
			const clause = clauseAround(joined, index, end);
			const group = groupAround(joined, index, end, match[0]);
			const relation = relationOfRequirement(group, clause);
			if (relation === "contradictory") return contradiction(provenance);
			if (relation === "ignores") continue;
			return requirement(match[0], provenance);
		}
	}
	return undefined;
}

/**
 * The obligation of a review that is mentioned without a requirement.
 *
 * A review that is mentioned with a word that makes it a courtesy is a
 * courtesy. A review that is mentioned without such a word has an
 * unclear requirement, and an unclear requirement is never downgraded to
 * a courtesy: the work may continue, but the closure of the issue is
 * never proposed on it.
 */
function mentionObligation(joined: string, provenance: string): TextualObligation {
	if (!REVIEW_MENTION_PATTERNS.some((pattern) => pattern.test(joined))) {
		return {
			kind: "none",
			obligation: "ambiguous",
			reason: "nothing asks for a review",
			provenance,
		};
	}
	for (const pattern of COURTESY_REVIEW_PATTERNS) {
		const match = joined.match(pattern);
		if (match) {
			return {
				kind: "courtesy",
				obligation: "optional",
				reason: `the review is a courtesy ("${match[0].trim()}")`,
				provenance,
			};
		}
	}
	return {
		kind: "unclear",
		obligation: "ambiguous",
		reason: "the review is mentioned but its requirement is not clear",
		provenance,
	};
}

/** The requirement that a match states. */
function requirement(match: string, provenance: string): TextualObligation {
	return {
		kind: "requirement",
		obligation: "mandatory",
		reason: `the review is a requirement ("${match.trim()}")`,
		provenance,
	};
}

/** The contradiction of a clause that marks a response both ways. */
function contradiction(provenance: string): TextualObligation {
	return {
		kind: "unclear",
		obligation: "ambiguous",
		reason:
			"the review is stated as optional and as a requirement at the same time",
		provenance,
	};
}

/**
 * The strongest requirement of the sources.
 *
 * A requirement wins over an unclear requirement, an unclear requirement
 * wins over a courtesy, and a text that asks for nothing asks for
 * nothing. The instruction of the request comes first, so a requirement
 * that the human states keeps the provenance of the instruction.
 */
function strongestTextual(
	sources: readonly TextualObligation[],
): TextualObligation {
	const order: readonly TextualObligationKind[] = [
		"requirement",
		"unclear",
		"courtesy",
		"none",
	];
	for (const kind of order) {
		const found = sources.find((source) => source.kind === kind);
		if (found) return found;
	}
	return {
		kind: "none",
		obligation: "ambiguous",
		reason: "nothing says what the review is",
	};
}

/**
 * Reconcile a requirement that a text states with a declared obligation.
 *
 * A requirement that a text states is never relaxed by a declaration: a
 * task list may not lower the condition that the request states, and
 * nothing but an authorized change of the request may do that. Without a
 * requirement in the text, the declaration is the source of the
 * obligation, because it resolves an unclear requirement explicitly.
 */
function reconcileObligation(
	textual: TextualObligation,
	declared: DeclaredReviewObligation,
): ReviewObligationResult {
	if (textual.kind === "requirement") {
		return {
			obligation: "mandatory",
			reason: `${textual.reason}; the declaration (${declared.source}) cannot relax it`,
			provenance: textual.provenance,
		};
	}
	return {
		obligation: declared.obligation,
		reason: `the review obligation is declared (${declared.source})`,
		provenance: declared.source,
	};
}

/**
 * Classify the obligation of a missing review.
 *
 * The texts are the question and the Todos of the request: a Todo that
 * says "keep the issue open until the owner and Codex review" states a
 * requirement, while a Todo that says "review the change when you have a
 * moment" asks for a courtesy. The instruction of the request is read
 * apart from them and keeps its own provenance.
 *
 * An unclear text is ambiguous, and an ambiguous requirement waits.
 */
export function classifyReviewObligation(
	texts: readonly string[],
	declared?: DeclaredReviewObligation,
	instruction?: string,
): ReviewObligationResult {
	const sources: TextualObligation[] = [];
	if (instruction && instruction.trim()) {
		sources.push(classifyTexts([instruction], "the instruction of the request"));
	}
	sources.push(classifyTexts(texts, "the text of the request"));
	const textual = strongestTextual(sources);
	if (!declared) return textual;
	return reconcileObligation(textual, declared);
}

/**
 * Who has to answer the review.
 *
 * Both parties are only required when the text names both of them.
 */
export function classifyReviewResponder(
	texts: readonly string[],
): ReviewResponder {
	const joined = texts.filter((t) => typeof t === "string" && t.trim()).join("\n");
	const owner = /\bowner\b|\bhuman\b|\buser\b/i.test(joined);
	const reviewer = /\bcodex\b|\breviewer\b|\breview\s+agent\b/i.test(joined);
	if (owner && reviewer) return "both";
	if (owner) return "owner";
	if (reviewer) return "reviewer";
	return "unknown";
}

/**
 * The note that a closure carries.
 *
 * The closure says that the review was asked for and that nobody
 * answered: the reader of the issue must see that the review is missing
 * and that it was not a blocker.
 */
export function unansweredReviewNote(input: {
	waitedMinutes?: number;
	responder?: ReviewResponder;
}): string {
	const waited =
		typeof input.waitedMinutes === "number" && input.waitedMinutes > 0
			? ` after ${Math.round(input.waitedMinutes)} minute(s) of waiting`
			: "";
	const who =
		input.responder && input.responder !== "unknown"
			? ` (the review of the ${input.responder === "both" ? "owner and the reviewer" : input.responder})`
			: "";
	return `the optional review was requested${who} and no answer arrived${waited}; the work and its validation were verified instead`;
}

/**
 * The assessment of a review that nobody answered.
 *
 * The rules are enforced here, not by the model: a denial wins, a
 * requirement waits, an unknown fact waits, and a closure needs complete
 * work, a passed validation and a known issue.
 */
/**
 * A rule that ends the assessment with a wait.
 *
 * The rule names the reason, the blocker that a human has to resolve and
 * the key of the rule, so the reader can tell the blockers apart.
 */
interface ReviewWaitRule {
	/** Why the fallback waits. */
	reason: string;
	/** What a human has to resolve. */
	blocker: string;
	/** The key of the rule. */
	key: string;
}

/**
 * The rules of the risk.
 *
 * An action that was refused, whose risk is unknown or that is serious
 * waits for the human. The fallback never turns such an action into an
 * autonomous one.
 */
function riskBlocker(facts: ReviewFallbackFacts): ReviewWaitRule | undefined {
	if (facts.explicitDenial) {
		return {
			reason: "the human refused the action",
			blocker: "the human refused the action",
			key: "denial",
		};
	}
	if (!facts.risk.known) {
		return {
			reason: "the risk of the action is unknown",
			blocker: "the risk of the action is unknown",
			key: "unknown-risk",
		};
	}
	if (facts.risk.requiresExplicitAuthorization) {
		return {
			reason: "the action needs an explicit approval",
			blocker: "the action needs an explicit approval",
			key: "explicit-approval",
		};
	}
	if (facts.risk.destructive && !facts.risk.reversible) {
		return {
			reason: "the action cannot be undone",
			blocker: "the action cannot be undone",
			key: "irreversible",
		};
	}
	if (facts.risk.external) {
		return {
			reason: "the action reaches outside the repository",
			blocker: "the action reaches outside the repository",
			key: "external",
		};
	}
	if (facts.risk.sensitive) {
		return {
			reason: "the action touches sensitive data",
			blocker: "the action touches sensitive data",
			key: "sensitive",
		};
	}
	return undefined;
}

/**
 * The rules of the obligation.
 *
 * A review that is a required part of the completion waits. A review whose
 * requirement is not clear does not stop the independent work: the issue
 * stays open and the reason stays recorded, so the fallback never removes
 * a mandatory review.
 */
function obligationBlocker(
	obligation: ReviewObligationResult,
): ReviewWaitRule | undefined {
	if (obligation.obligation === "mandatory") {
		return {
			reason: obligation.reason,
			blocker: "the review is a required part of the completion",
			key: "mandatory-review",
		};
	}
	return undefined;
}

/**
 * The assessment of a work that waits.
 */
function waitAssessment(
	rule: ReviewWaitRule,
	obligation: ReviewObligationResult,
	evidence: ReviewClosureEvidence,
): ReviewFallbackAssessment {
	return {
		recommendation: "wait_required",
		reason: rule.reason,
		blocker: rule.blocker,
		blockerKey: rule.key,
		obligation: obligation.obligation,
		evidence,
	};
}

/**
 * The rule of a validation that is not a passed one.
 *
 * A plan that is defective is told apart from a plan that has not run: a
 * required final tier that the plan does not declare, and a large job
 * without a measured pilot, are defects of the plan and they are named.
 */
function validationRule(facts: ReviewFallbackFacts): ReviewWaitRule {
	const reasons = facts.validation.planIncompleteReasons ?? [];
	if (facts.validation.planIncomplete) {
		const detail = reasons.length > 0 ? `: ${reasons.join("; ")}` : "";
		return {
			reason: `the validation plan of the work is incomplete${detail}`,
			blocker: "the validation plan of the work is incomplete",
			key: "validation-incomplete",
		};
	}
	return {
		reason: "the validation of the work has not passed",
		blocker: "the validation of the work is missing",
		key: "validation-missing",
	};
}

/**
 * The rules of a work that is complete.
 *
 * A closure needs a passed validation and a known issue. A missing
 * validation is never a success: when the missing validation is itself
 * authorized work, the work continues instead.
 */
function decideFromCompleteWork(
	facts: ReviewFallbackFacts,
	obligation: ReviewObligationResult,
	evidence: ReviewClosureEvidence,
): ReviewFallbackAssessment {
	if (facts.validation.state !== "passed") {
		if (facts.authorized && facts.validation.missingIsAuthorized) {
			return {
				recommendation: "continue",
				reason:
					"the work is done but its validation has not run yet, and the missing validation is authorized work",
				obligation: obligation.obligation,
				evidence,
			};
		}
		return waitAssessment(validationRule(facts), obligation, evidence);
	}
	if (!facts.issueId) {
		return waitAssessment(
			{
				reason: "the issue of the request is not known",
				blocker: "the issue of the request is not known",
				key: "issue-unknown",
			},
			obligation,
			evidence,
		);
	}
	if (obligation.obligation !== "optional") {
		// The requirement of the review is not clear. The work may be
		// complete, but the issue is not closed: the fallback does not
		// remove a review that might be a requirement.
		return waitAssessment(
			{
				reason: obligation.reason,
				blocker: "the requirement of the review is not clear",
				key: "ambiguous-review",
			},
			obligation,
			evidence,
		);
	}
	return {
		recommendation: "close_candidate",
		reason:
			"the work of the request is complete, its validation passed and the review was optional",
		obligation: obligation.obligation,
		evidence,
	};
}

/**
 * The rules of the work.
 *
 * An unreadable list, an unknown work and an unreadable ledger wait. A
 * work that remains continues when it is authorized, and waits when it is
 * not.
 */
function decideFromWork(
	facts: ReviewFallbackFacts,
	obligation: ReviewObligationResult,
	evidence: ReviewClosureEvidence,
): ReviewFallbackAssessment {
	if (!facts.work.available) {
		return waitAssessment(
			{
				reason: "the task list of the request could not be read",
				blocker: "the state of the work is unknown",
				key: "work-unavailable",
			},
			obligation,
			evidence,
		);
	}
	if (facts.work.state === "unknown") {
		return waitAssessment(
			{
				reason: "the state of the work is unknown",
				blocker: "the state of the work is unknown",
				key: "work-unknown",
			},
			obligation,
			evidence,
		);
	}
	if (!facts.validation.available) {
		return waitAssessment(
			{
				reason: "the validation ledger could not be read",
				blocker: "the validation of the work is unknown",
				key: "validation-unavailable",
			},
			obligation,
			evidence,
		);
	}
	if (facts.work.state === "complete") {
		return decideFromCompleteWork(facts, obligation, evidence);
	}
	if (!facts.authorized) {
		return waitAssessment(
			{
				reason: "the remaining work of the request is not authorized",
				blocker: "the remaining work is not authorized",
				key: "unauthorized",
			},
			obligation,
			evidence,
		);
	}
	return {
		recommendation: "continue",
		reason:
			obligation.obligation === "ambiguous"
				? "the requirement of the review is not clear, so the issue stays open and the authorized work continues"
				: "the review was optional and the remaining work of the request is already authorized",
		obligation: obligation.obligation,
		evidence,
	};
}

/**
 * Assess an unanswered review.
 *
 * The rules are enforced here, not by the model: a denial wins, a
 * requirement waits, an unknown fact waits, and a closure needs complete
 * work, a passed validation and a known issue.
 */
export function assessReviewFallback(
	facts: ReviewFallbackFacts,
): ReviewFallbackAssessment {
	const obligation = classifyReviewObligation(
		facts.reviewTexts,
		facts.reviewObligation,
		facts.requestInstruction,
	);
	const responder = classifyReviewResponder(facts.reviewTexts);
	const evidence: ReviewClosureEvidence = {
		issueId: facts.issueId,
		doneTodos: facts.work.doneTodos,
		openTodos: facts.work.openTodos,
		validationState: facts.validation.state,
		note: unansweredReviewNote({
			waitedMinutes: facts.waitedMinutes,
			responder,
		}),
	};
	const risk = riskBlocker(facts);
	if (risk) return waitAssessment(risk, obligation, evidence);
	const required = obligationBlocker(obligation);
	if (required) return waitAssessment(required, obligation, evidence);
	if (facts.paused) {
		// The work is paused: the pause is a decision of the human, and
		// the fallback does not undo it.
		return waitAssessment(
			{
				reason: "the work of the request is paused",
				blocker: "the work is paused",
				key: "paused",
			},
			obligation,
			evidence,
		);
	}
	return decideFromWork(facts, obligation, evidence);
}

/**
 * The steer of a continuation.
 *
 * The steer continues the work of the request and names the action that
 * stays blocked: the question was not answered, so its action is not
 * authorized either.
 */
export function reviewContinuationSteer(input: {
	assessment: ReviewFallbackAssessment;
	questionText?: string;
	openTodos: number;
}): string {
	const question = input.questionText?.trim();
	const blocked = question
		? `\nThe action of the question "${question}" stays blocked until a human answers it: nobody answered, and silence is not approval.`
		: "\nThe action of the pending question stays blocked until a human answers it: nobody answered, and silence is not approval.";
	return [
		`The review that was asked for was optional and nobody answered it${blocked}`,
		`Continue the remaining authorized work of this request (${input.openTodos} todo(s) are still open).`,
		`Reason: ${input.assessment.reason}.`,
		"Do not close anything and do not start work that was not authorized.",
	].join("\n");
}

/**
 * The steer of a proposed closure.
 *
 * The steer asks for the reconciliation first: the Todos, the validation
 * ledger, the blockers of the issue and its acceptance criteria. The
 * closure happens only when all of them hold, and only for the issue of
 * this request.
 */
export function reviewClosureSteer(input: {
	assessment: ReviewFallbackAssessment;
	questionText?: string;
}): string {
	const evidence = input.assessment.evidence;
	const issue = evidence.issueId;
	const lines = [
		`The review that was asked for was optional and nobody answered it: ${evidence.note}.`,
		`Reason: ${input.assessment.reason}.`,
		"Reconcile the completion of this request before anything is closed:",
		"- reread the Todos of this request and the ones that are still open;",
		"- reread the validation ledger of this request and check that the final tier passed;",
		"- reread the blockers of the issue and the acceptance criteria of the issue itself.",
	];
	if (issue) {
		lines.push(
			`If every requirement holds, close only the issue ${issue} with its evidence (for example \`bd close ${issue} --reason "<the completion evidence>"\`) and add the note that ${evidence.note}.`,
			"If a requirement is missing, do the missing authorized work instead and leave the issue open.",
		);
	} else {
		lines.push(
			"The issue of this request is not known: do not close anything and say which issue is missing.",
		);
	}
	lines.push(
		"Close nothing else: the other open issues belong to other work.",
	);
	return lines.join("\n");
}

/**
 * The status of a recommendation, for the row of the session.
 *
 * The row names the recommendation and what happened to it: a failure is
 * a failure, never a completion.
 */
export function reviewFallbackStatusLabel(input: {
	recommendation: ReviewFallbackRecommendation;
	application: "dispatched" | "applied" | "blocked" | "failed";
	reason?: string;
}): string {
	const recommendation =
		input.recommendation === "continue"
			? "CONTINUE"
			: input.recommendation === "close_candidate"
				? "CLOSE"
				: "WAIT";
	const application =
		input.application === "dispatched"
			? "requested"
			: input.application === "applied"
				? "done"
				: input.application === "blocked"
					? "waiting"
					: "failed";
	const reason = input.reason ? ` | ${input.reason}` : "";
	return `Jev: ${recommendation} | ${application}${reason}`;
}
