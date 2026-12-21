/**
 * Ontology Pilot - Report
 *
 * The summary of the pilot is generated from the score artifact of a run.
 * The document therefore reports the artifact and not a number that was
 * written by hand: the two can never disagree.
 */

import type { ArmResult } from "./evaluate.js";
import type { CorpusQuestion } from "./corpus.js";

/** The marker that opens the result section of the document. */
export const RESULT_START = "<!-- ontology-result:start -->";

/** The marker that closes the result section of the document. */
export const RESULT_END = "<!-- ontology-result:end -->";

/** The marker that opens the worked example of the document. */
export const EXAMPLE_START = "<!-- ontology-example:start -->";

/** The marker that closes the worked example of the document. */
export const EXAMPLE_END = "<!-- ontology-example:end -->";

/** The score artifact of a run. */
export interface ScoreArtifact {
	answerer: string;
	threshold: {
		requiredGain: number;
		gain: number;
		unsupportedOk: boolean;
		falseAnswersOk: boolean;
		passed: boolean;
		inconclusive?: string[];
	};
	recommendation: string;
	extraction: {
		status: string;
		reason?: string;
		durationMs: number;
		facts: number;
		diagnostics: number;
	};
	raw: ArmResult;
	facts: ArmResult;
	misses?: Array<{ id: string; prompt: string; cause: string }>;
	/** The questions with their labels, so that the artifact can be reviewed. */
	questions?: CorpusQuestion[];
}

/**
 * The result of the blinded review, as the review command writes it.
 *
 * The type lives here and not in the review module, because the review
 * module reads the score artifact of this module.
 */
export interface ReviewSummary {
	/** The recommendation of the pilot after the metric and the review. */
	recommendation: string;
	/** Why the pilot does not adopt. */
	reasons?: string[];
	/** The result of the automatic score. */
	metric?: {
		gain: number;
		passed: boolean;
		unsupportedOk: boolean;
		falseAnswersOk: boolean;
	};
	/** The result of the blinded review. */
	review?: {
		raw: { correctlyCited: number; extraClaims: number; falseAnswers: number };
		facts: { correctlyCited: number; extraClaims: number; falseAnswers: number };
		gain: number;
		requiredGain: number;
		unsupportedOk: boolean;
		falseAnswersOk: boolean;
		passed: boolean;
		recommendation: string;
		judged: number;
		missing?: string[];
		incomplete?: string[];
		/** The groups whose judgments carry claim ids that do not match the
		 * question of the group. */
		invalid?: string[];
		/** The fingerprint of the answers of the artifact the review judged,
		 * so that a review of another run can be refused. */
		fingerprint?: string;
		/** The identity of the packet the review judged. */
		packetId?: string;
	};
}

/**
 * The numbers of a blinded review, as the verdict is computed from them.
 *
 * The derived numbers of a review (its gain, its booleans and its
 * recommendation) are not part of this shape: the verdict is computed from
 * the counts of the two arms and from the groups that the review did not
 * cover, so that a file whose derived numbers were edited cannot change
 * the verdict of the pilot.
 *
 * The threshold of the artifact decides the verdict, not a number of the
 * review file: `requiredGain` is here the threshold that the review file
 * records, and the caller compares it with the threshold of the artifact.
 * A file that records another threshold is refused, and it never decides
 * the verdict of the pilot.
 */
export interface ReviewVerdict {
	raw: { correctlyCited: number; extraClaims: number; falseAnswers: number };
	facts: { correctlyCited: number; extraClaims: number; falseAnswers: number };
	/** The threshold the review file records. The threshold of the artifact
	 * decides the verdict, so this is data the caller compares and not a
	 * decision input. */
	requiredGain?: number;
	/** The groups without a judgment. */
	missing?: string[];
	/** The groups whose judgments do not cover every answer of the group. */
	incomplete?: string[];
	/** The groups whose judgments carry claim ids that do not match the
	 * question of the group. */
	invalid?: string[];
}
/**
 * The verdict of the pilot, computed from the numbers.
 *
 * The pilot adopts only when the automatic score and the blinded review
 * agree, and every number of the verdict is computed here: the counts of
 * the two arms of the review, the groups that the review did not cover and
 * the threshold of the run. A review file therefore never decides the
 * verdict by its own recommendation; it only supplies the numbers.
 *
 * The threshold of the artifact decides both verdicts: the automatic score
 * and the blinded review are measured against
 * `artifact.threshold.requiredGain`. The threshold that a review file
 * records is data that the caller compares with the threshold of the
 * artifact, it is never a decision input here.
 */
export function pilotVerdict(
	artifact: ScoreArtifact,
	review: ReviewVerdict,
): {
	recommendation: string;
	reasons: string[];
	metricVerdict: string;
	reviewVerdict: string;
} {
	const missing = review.missing ?? [];
	const incomplete = review.incomplete ?? [];
	const invalid = review.invalid ?? [];
	const gain = review.facts.correctlyCited - review.raw.correctlyCited;
	const unsupportedOk = review.facts.extraClaims <= review.raw.extraClaims;
	const falseAnswersOk = review.facts.falseAnswers <= review.raw.falseAnswers;
	// A review that does not cover every answer of every group cannot
	// decide anything.
	const complete =
		missing.length === 0 && incomplete.length === 0 && invalid.length === 0;
	const reviewPassed =
		complete &&
		gain >= artifact.threshold.requiredGain &&
		unsupportedOk &&
		falseAnswersOk;
	const metricInconclusive = (artifact.threshold.inconclusive ?? []).length > 0;
	const metricPassed =
		!metricInconclusive &&
		artifact.threshold.gain >= artifact.threshold.requiredGain &&
		artifact.threshold.unsupportedOk &&
		artifact.threshold.falseAnswersOk;
	const metricVerdict = metricInconclusive
		? "inconclusive"
		: metricPassed
			? "adopt"
			: "keep_experimental";
	const reviewVerdict = !complete
		? "inconclusive"
		: reviewPassed
			? "adopt"
			: "keep_experimental";
	const recommendation =
		metricVerdict === "inconclusive" || reviewVerdict === "inconclusive"
			? "inconclusive"
			: metricVerdict === "adopt" && reviewVerdict === "adopt"
				? "adopt"
				: "keep_experimental";
	const reasons: string[] = [];
	if (reviewVerdict === "inconclusive") {
		reasons.push(
			`the review does not cover every answer of every group (missing ${missing.length}, incomplete ${incomplete.length}, invalid ${invalid.length})`,
		);
	}
	if (metricVerdict !== "adopt") {
		reasons.push(
			`the metric did not reach the threshold (gain ${artifact.threshold.gain}, needed ${artifact.threshold.requiredGain})`,
		);
	}
	if (reviewVerdict !== "adopt") {
		reasons.push(
			`the review did not reach the threshold (gain ${gain}, needed ${artifact.threshold.requiredGain})`,
		);
	}
	if (metricVerdict === "adopt" && reviewVerdict !== "adopt") {
		reasons.push("the metric and the review disagree");
	}
	return { recommendation, reasons, metricVerdict, reviewVerdict };
}
/**
 * The fingerprint of the review packet of an artifact.
 *
 * The fingerprint binds a review to the run that produced it: the question
 * of every group with its claim labels and every answer with the passage it
 * cited are hashed. A change of an excerpt, of a source location or of a
 * claim label changes the fingerprint, so a review of another run, or of a
 * run whose evidence changed, is refused.
 *
 * The order of the groups does not matter here: the groups of the packet
 * are shuffled, and the fingerprint walks the artifact.
 */
export function artifactFingerprint(artifact: ScoreArtifact): string {
	const questions = new Map(
		(artifact.questions ?? []).map((question) => [question.id, question]),
	);
	const parts: string[] = [];
	// The threshold and the automatic decision are part of the identity of
	// the run: a run with another required gain is another run, and the
	// verdict of the review has to be recomputed for it.
	parts.push(
		`threshold:${artifact.threshold.requiredGain}:${artifact.threshold.gain}:${artifact.threshold.passed}:${artifact.threshold.unsupportedOk}:${artifact.threshold.falseAnswersOk}`,
	);
	parts.push(`recommendation:${artifact.recommendation}`);
	for (const arm of [artifact.raw, artifact.facts]) {
		for (const outcome of arm.outcomes) {
			const question = questions.get(outcome.id);
			const claims = (question?.claims ?? [])
				.map(
					(claim) =>
						`${claim.id}[${claim.keywords.join(",")}|${claim.sources.join(",")}]`,
				)
				.join(";");
			const answers = outcome.repetitions
				.map((repetition) => {
					const citations = repetition.citations
						.map(
							(citation) =>
								`${citation.id}@${citation.source ?? ""}:${citation.startLine ?? ""}-${citation.endLine ?? ""}:${citation.excerpt ?? ""}`,
						)
						.join(",");
					return `${repetition.answer}{${citations}}`;
				})
				.join("\n");
			parts.push(
				`${arm.arm}:${outcome.id}:${outcome.type}:${outcome.prompt}:${claims}:${answers}`,
			);
		}
	}
	let value = 0x811c9dc5;
	const text = parts.join("|");
	for (let index = 0; index < text.length; index += 1) {
		value ^= text.charCodeAt(index);
		value = Math.imul(value, 0x01000193) >>> 0;
	}
	return (value >>> 0).toString(16);
}

/**
 * Refuse a review that does not belong to the artifact.
 *
 * A review of another run would judge the wrong answers, so the fingerprint
 * of the answers has to be the one of the artifact that is published.
 */
export function assertReviewMatchesArtifact(
	review: ReviewSummary,
	artifact: ScoreArtifact,
): void {
	const fingerprint = review.review?.fingerprint;
	if (fingerprint === undefined || fingerprint === "") {
		throw new Error(
			"the review does not name the run it judged: rebuild it with the review command",
		);
	}
	if (fingerprint !== artifactFingerprint(artifact)) {
		throw new Error(
			"the review judged another run than the artifact: rebuild it with the review command",
		);
	}
	// The recommendation of a review file is not the verdict of the pilot:
	// the verdict is computed from the numbers of the run and of the
	// review. A file whose recommendation contradicts its own numbers is
	// refused, so that a review cannot publish a verdict by its name.
	const result = review.review;
	if (result === undefined) {
		throw new Error(
			"the review does not name the run it judged: rebuild it with the review command",
		);
	}
	// The threshold of the artifact decides the verdict, so a review file
	// that records another threshold belongs to another plan and is refused
	// before any of its numbers are compared.
	if (result.requiredGain !== artifact.threshold.requiredGain) {
		throw new Error(
			`the review records the threshold ${result.requiredGain} while the artifact requires ${artifact.threshold.requiredGain}: rebuild it with the review command`,
		);
	}
	const verdict = pilotVerdict(artifact, result);
	if (review.recommendation !== verdict.recommendation) {
		throw new Error(
			`the review states the recommendation ${review.recommendation} while its numbers say ${verdict.recommendation}: rebuild it with the review command`,
		);
	}
	// The derived numbers of the review have to agree with the counts they
	// come from, so that a file cannot publish a verdict that its own
	// numbers contradict.
	const gain = result.facts.correctlyCited - result.raw.correctlyCited;
	const unsupportedOk = result.facts.extraClaims <= result.raw.extraClaims;
	const falseAnswersOk = result.facts.falseAnswers <= result.raw.falseAnswers;
	const inconsistent: string[] = [];
	if (result.gain !== gain) inconsistent.push(`the gain ${result.gain} against ${gain}`);
	if (result.unsupportedOk !== unsupportedOk) {
		inconsistent.push(`the unsupported claims ${result.unsupportedOk} against ${unsupportedOk}`);
	}
	if (result.falseAnswersOk !== falseAnswersOk) {
		inconsistent.push(`the false answers ${result.falseAnswersOk} against ${falseAnswersOk}`);
	}
	if (result.recommendation !== verdict.reviewVerdict) {
		inconsistent.push(
			`the recommendation ${result.recommendation} against ${verdict.reviewVerdict}`,
		);
	}
	if (result.passed !== (verdict.reviewVerdict === "adopt")) {
		inconsistent.push(
			`the verdict ${result.passed} against ${verdict.reviewVerdict === "adopt"}`,
		);
	}
	if (inconsistent.length > 0) {
		throw new Error(
			`the review contradicts its own numbers: ${inconsistent.join(", ")}: rebuild it with the review command`,
		);
	}
}

/**
 * Render the result section of the document from a score artifact.
 *
 * Every number of the section comes from the artifact.
 */
export function renderResultSection(
	artifact: ScoreArtifact,
	review?: ReviewSummary,
): string {
	const questions = artifact.raw.outcomes.length;
	const rows: Array<[string, string, string]> = [
		[
			"Correctly cited answers",
			count(artifact.raw.correctlyCited, questions),
			count(artifact.facts.correctlyCited, questions),
		],
		[
			"Answers with support",
			count(artifact.raw.answered, questions),
			count(artifact.facts.answered, questions),
		],
		[
			"Unsupported claims",
			String(artifact.raw.unsupportedClaims),
			String(artifact.facts.unsupportedClaims),
		],
		[
			"Contradicted claims",
			metric(artifact.raw.contradictedClaims),
			metric(artifact.facts.contradictedClaims),
		],
		[
			"Missing citations",
			String(artifact.raw.missingCitations),
			String(artifact.facts.missingCitations),
		],
		[
			"Wrong citations",
			String(artifact.raw.wrongCitations),
			String(artifact.facts.wrongCitations),
		],
		[
			"False answers to unanswerable questions",
			String(artifact.raw.falseAnswers),
			String(artifact.facts.falseAnswers),
		],
		[
			"Context tokens",
			artifact.raw.contextTokens.toLocaleString("en-US"),
			artifact.facts.contextTokens.toLocaleString("en-US"),
		],
		["Model calls", String(artifact.raw.modelCalls), String(artifact.facts.modelCalls)],
		[
			"Cost",
			`$${artifact.raw.costUsd.toFixed(6)}`,
			`$${artifact.facts.costUsd.toFixed(6)}`,
		],
	];

	const inconclusive = artifact.threshold.inconclusive ?? [];
	const lines: string[] = [];
	lines.push(
		`The threshold of the plan asks for ${artifact.threshold.requiredGain} more correctly cited answers out of ${questions}, with no rise in unsupported claims and no rise in false answers to the unanswerable questions.`,
	);
	lines.push("");
	lines.push(renderTable(["Measure", "Raw documents", "With facts"], rows));
	lines.push("");
	lines.push(
		`The answerer was the ${artifact.answerer} answerer, every arm answered every question ${artifact.raw.repetitions} times, and the correctly cited answers of the repetitions were ${artifact.raw.perRepetition.join(", ")} for the raw arm and ${artifact.facts.perRepetition.join(", ")} for the arm with the facts. The extraction produced ${artifact.extraction.facts} facts in ${artifact.extraction.durationMs} ms and excluded ${artifact.extraction.diagnostics}.`,
	);
	if (inconclusive.length > 0) {
		lines.push("");
		lines.push(
			`The run cannot decide: ${inconclusive.join("; ")}.`,
		);
	} else {
		lines.push("");
		if (review === undefined) {
			lines.push(
				`The gain is ${artifact.threshold.gain} ${plural(artifact.threshold.gain, "answer", "answers")} against the ${artifact.threshold.requiredGain} the plan asks for. Without a blinded review of the same run this automatic score is provisional: the pilot adopts only when a review of the same run agrees with it, so this score alone cannot recommend the pilot.`,
			);
		} else {
			lines.push(
				`The gain is ${artifact.threshold.gain} ${plural(artifact.threshold.gain, "answer", "answers")} against the ${artifact.threshold.requiredGain} the plan asks for.`,
			);
		}
	}
	const reviewSection = renderReviewSection(artifact, review);
	if (reviewSection.length > 0) {
		lines.push("");
		lines.push(reviewSection);
	}
	return lines.join("\n");
}

/**
 * Render the part of the section that reports the blinded review.
 *
 * The review is the second opinion on the same answers: a reviewer judged
 * every claim of every answer against its cited passage without knowing the
 * arm. The section keeps the two numbers apart, because the automatic score
 * and the review count differently.
 */
function renderReviewSection(
	artifact: ScoreArtifact,
	review?: ReviewSummary,
): string {
	const result = review?.review;
	if (review === undefined || result === undefined) return "";
	const questions = artifact.raw.outcomes.length;
	// The verdict of the pilot is computed from the numbers of the run and
	// of the review, never taken from the file of the review.
	const verdict = pilotVerdict(artifact, result);
	// The gain and the counts that the section names are the ones the
	// verdict was computed from, so that the text can never contradict the
	// verdict it publishes.
	const gain = result.facts.correctlyCited - result.raw.correctlyCited;
	const countsDiffer =
		result.raw.correctlyCited !== artifact.raw.correctlyCited ||
		result.facts.correctlyCited !== artifact.facts.correctlyCited;
	const sameVerdict = verdict.metricVerdict === verdict.reviewVerdict;
	const lines: string[] = [];
	lines.push(
		`A reviewer then judged the same answers claim by claim against their cited passages, without the label of the group: the packet names no arm and the groups are shuffled. The content of a passage can still show which arm it came from, because the arm with the facts receives the extracted facts. ${result.judged} answers of ${questions} questions were judged, and the review found ${result.raw.correctlyCited} of ${questions} correctly cited questions in the raw arm and ${result.facts.correctlyCited} of ${questions} in the arm with the facts, a gain of ${gain} against the ${artifact.threshold.requiredGain} the plan asks for. The automatic score counts more strictly than the review, because it also requires that every cited block is a source the question allows and that every material clause of the answer is carried, so the two counts ${countsDiffer ? "differ" : "agree"}; the verdict is ${sameVerdict ? "the same" : "different"}.`,
	);
	if ((result.missing ?? []).length > 0) {
		lines.push("");
		lines.push(
			`The review is missing the judgments of ${(result.missing ?? []).join(", ")}.`,
		);
	}
	if ((result.incomplete ?? []).length > 0) {
		lines.push("");
		lines.push(
			`The judgments of ${(result.incomplete ?? []).join(", ")} do not cover every answer of their group, so these groups are not counted.`,
		);
	}
	if ((result.invalid ?? []).length > 0) {
		lines.push("");
		lines.push(
			`The judgments of ${(result.invalid ?? []).join(", ")} name claims that the question of their group does not have, so these groups are not counted.`,
		);
	}
	const reasons = verdict.reasons;
	if (reasons.length > 0) {
		lines.push("");
		lines.push(
			`The pilot adopts only when the automatic score and the blinded review agree, and neither of them does: ${reasons.join("; ")}. The recommendation of the pilot is **${recommendation(verdict.recommendation)}**.`,
		);
	} else {
		lines.push("");
		lines.push(
			`The pilot adopts only when the automatic score and the blinded review agree, and they do: the recommendation of the pilot is **${recommendation(verdict.recommendation)}**.`,
		);
	}
	return lines.join("\n");
}

/**
 * Render the transcript of the evaluation from a score artifact.
 *
 * The transcript of the worked example is generated as well, so that the
 * document cannot show a run that it does not report.
 */
export function renderTranscript(artifact: ScoreArtifact): string {
	const lines: string[] = [];
	lines.push(
		`[ontology-evaluation] answerer: ${artifact.answerer}`,
	);
	lines.push(
		`[ontology-evaluation] extraction: ${artifact.extraction.status}, ${artifact.extraction.facts} facts, ${artifact.extraction.diagnostics} excluded, ${artifact.extraction.durationMs} ms`,
	);
	for (const arm of [artifact.raw, artifact.facts]) {
		lines.push(
			`[${arm.arm}] correctly cited: ${arm.correctlyCited}/20 (answered with support: ${arm.answered}/20, repetitions: ${arm.repetitions}, per repetition: ${arm.perRepetition.join(", ")})`,
		);
		lines.push(`[${arm.arm}] unsupported claims: ${arm.unsupportedClaims}`);
		lines.push(`[${arm.arm}] missing citations: ${arm.missingCitations}`);
		lines.push(`[${arm.arm}] wrong citations: ${arm.wrongCitations}`);
		lines.push(
			`[${arm.arm}] false answers to unanswerable questions: ${arm.falseAnswers}`,
		);
		lines.push(`[${arm.arm}] context tokens: ${arm.contextTokens}`);
		lines.push(`[${arm.arm}] model calls: ${arm.modelCalls}`);
		lines.push(`[${arm.arm}] cost: $${arm.costUsd.toFixed(6)}`);
	}
	lines.push(
		`[ontology-evaluation] gain: ${artifact.threshold.gain} (needed ${artifact.threshold.requiredGain}), unsupported ok: ${artifact.threshold.unsupportedOk}, false answers ok: ${artifact.threshold.falseAnswersOk}`,
	);
	lines.push(automaticRecommendationLine(artifact.recommendation));
	return lines.join("\n");
}

/**
 * The line that names the automatic recommendation of a run.
 *
 * The recommendation of the metric is not the recommendation of the pilot:
 * the pilot adopts only when a blinded review of the same run agrees with
 * it, so the line names the automatic result as provisional.
 */
export function automaticRecommendationLine(recommendation: string): string {
	return `[ontology-evaluation] automatic recommendation: ${recommendation} (provisional: the final recommendation of the pilot comes from the blinded review of the same run)`;
}

/**
 * Replace a marked section of a document.
 *
 * The section lives between the two markers, so a document without the
 * markers is refused instead of silently keeping an old summary.
 */
function replaceSection(
	document: string,
	startMarker: string,
	endMarker: string,
	section: string,
): string {
	const start = document.indexOf(startMarker);
	// The end of the section is the first end marker behind the start, so a
	// document that mentions a marker in its text does not break the
	// replacement.
	const end = start === -1 ? -1 : document.indexOf(endMarker, start);
	if (start === -1 || end === -1 || end < start) {
		throw new Error(
			`the document has no section between ${startMarker} and ${endMarker}`,
		);
	}
	const before = document.slice(0, start + startMarker.length);
	const after = document.slice(end);
	return `${before}\n${section}\n${after}`;
}

/**
 * Replace the result section of a document.
 */
export function replaceResultSection(document: string, section: string): string {
	return replaceSection(document, RESULT_START, RESULT_END, section);
}

/**
 * Replace the worked example of a document.
 */
export function replaceExample(document: string, section: string): string {
	return replaceSection(document, EXAMPLE_START, EXAMPLE_END, section);
}

/** Render a table with aligned columns. */
function renderTable(
	header: string[],
	rows: string[][],
): string {
	const widths = header.map((cell, index) =>
		Math.max(cell.length, ...rows.map((row) => (row[index] ?? "").length)),
	);
	const line = (cells: string[]): string =>
		`| ${cells.map((cell, index) => cell.padEnd(widths[index] ?? 0)).join(" | ")} |`;
	return [
		line(header),
		`| ${widths.map((width) => "-".repeat(width)).join(" | ")} |`,
		...rows.map((row) => line(row)),
	].join("\n");
}

/** A count of the questions of an arm. */
function count(value: number, questions: number): string {
	return `${value}/${questions}`;
}

/** A number with its word. */
function plural(value: number, one: string, many: string): string {
	return value === 1 ? one : many;
}

/** The recommendation of a run, in words. */
function recommendation(value: string): string {
	if (value === "keep_experimental") return "keep experimental";
	return value;
}

/**
 * A number of the artifact.
 *
 * An artifact of an older run has no every field, so a missing number is
 * reported as zero and never as "undefined".
 */
function metric(value: number | undefined): string {
	return String(value ?? 0);
}
