import type { WaitEvaluation } from "../packages/jev-judge/dist/wait-lifecycle.js";

/** Keep provider text on one bounded terminal line. */
function statusDetail(text: string): string {
	return text.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
		.replace(/[\x00-\x1f\x7f-\x9f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 180);
}

/**
 * The reason of a decision, on one bounded terminal line.
 *
 * The reason comes from a model, and the record of a decision shows it to
 * the user. It is bounded and stripped of control characters like the text
 * of the status line is.
 */
export function jevReasonText(text: string | undefined): string {
	return text ? statusDetail(text) : "";
}

/**
 * What happened to the action of a decision.
 *
 * The application state is the fact that the transient status of the footer
 * cannot carry: a decision that says "continuing" before the action was
 * handed to the host is a claim, not a fact.
 */
export type JevApplicationState =
	/** The judge decided; the action was not handed to the host yet. */
	| "decided"
	/** The action was handed to the host as a steer. */
	| "dispatched"
	/** The turn that the action started has settled: the work continued. */
	| "applied"
	/** A human has to act before the action can run. */
	| "blocked"
	/** The action could not be handed over. */
	| "failed";

/** What the judge decided. */
export type JevDecisionOutcome =
	| "approve"
	| "proceed_with_caution"
	| "reject"
	| "wait"
	| "error";

/**
 * The outcome of an evaluation, in the vocabulary of the record.
 *
 * A failed evaluation is never presented as a decision to wait or reject.
 */
export function jevDecisionOutcome(evaluation: WaitEvaluation): JevDecisionOutcome {
	if (evaluation.error) return "error";
	if (evaluation.outcome === "wait") return "wait";
	if (evaluation.outcome === "reject") return "reject";
	if (evaluation.outcome === "proceed_with_caution") return "proceed_with_caution";
	return "approve";
}

/**
 * The label of a decision.
 *
 * The label says what was decided and what happened to the action of the
 * decision. It never claims that the work continues before the action was
 * handed to the host.
 */
export function jevOutcomeLabel(
	outcome: JevDecisionOutcome,
	application?: JevApplicationState,
): string {
	if (outcome === "error") return "[WARN] Jev: evaluation failed";
	if (outcome === "wait") return "[WAIT] Jev: waiting for your approval";
	if (outcome === "reject") return "[STOP] Jev: NO - paused";
	const caution = outcome === "proceed_with_caution";
	if (application === "dispatched") {
		return caution
			? "[RUN] Jev: YES - continuing with caution"
			: "[RUN] Jev: YES - continuing";
	}
	if (application === "applied") {
		return caution
			? "[DONE] Jev: YES - applied with caution"
			: "[DONE] Jev: YES - applied";
	}
	if (application === "blocked") {
		return caution
			? "[STOP] Jev: YES - blocked with caution"
			: "[STOP] Jev: YES - blocked";
	}
	if (application === "failed") {
		return caution
			? "[WARN] Jev: YES - dispatch failed with caution"
			: "[WARN] Jev: YES - dispatch failed";
	}
	return caution
		? "[RUN] Jev: YES - decided with caution"
		: "[RUN] Jev: YES - decided";
}

/**
 * The marker of the footer for a state of the application.
 *
 * The marker says how far the action of the decision got, so the reader
 * does not have to read the state to know whether the work continued.
 */
function jevApplicationMarker(application: JevApplicationState): string {
	if (application === "applied") return "[DONE]";
	if (application === "blocked") return "[STOP]";
	if (application === "failed") return "[WARN]";
	return "[RUN]";
}

/**
 * The letter of an option, from its position.
 *
 * The letter is positional: it is the place of the option in the
 * alternatives that reached the evaluation, never a guess from the text
 * of the alternative. Two options with the same text therefore keep
 * different letters, and an option whose text happens to be "A" does not
 * become the first option.
 *
 * It is empty when the position is unknown or out of range.
 */
export function jevOptionLetter(index: number | undefined): string {
	if (index === undefined || !Number.isInteger(index)) return "";
	if (index < 0 || index > 25) return "";
	return String.fromCharCode(65 + index);
}

/**
 * The status of a decision that selected an option.
 *
 * The line names the option, the provenance of the option and the state
 * of the action, in the shape "Jev: SELECT A | explicitly recommended |
 * dispatched".
 *
 * It is rendered only when the facts are there: the position of the
 * selected option, the recommendation provenance of that option and the
 * state of the action. Without one of them the ordinary label of the
 * decision is used, so the output of a decision that says nothing about a
 * choice stays exactly what it was.
 *
 * Two facts keep it from being rendered. A decision that the judge took
 * with caution keeps its cautious label, because the caution is the more
 * important fact of the outcome. And an option that the source did not
 * recommend keeps the ordinary label, because the line would claim a
 * recommendation that does not exist.
 *
 * The state is the fact of the application, so the line never claims a
 * dispatch before the action was handed to the host.
 */
export function jevChoiceStatus(
	evaluation: WaitEvaluation,
	application?: JevApplicationState,
): string {
	const letter = jevOptionLetter(evaluation.selectedOptionIndex);
	const kind = evaluation.optionRecommendation?.kind;
	if (!letter || !application) return "";
	if (kind !== "explicit" && kind !== "conditional") return "";
	if (jevDecisionOutcome(evaluation) !== "approve") return "";
	const condition = evaluation.optionRecommendation?.condition;
	const provenance =
		kind === "conditional"
			? condition
				? `conditionally recommended (${statusDetail(condition)})`
				: "conditionally recommended"
			: "explicitly recommended";
	return `${jevApplicationMarker(application)} Jev: SELECT ${letter} | ${provenance} | ${application}`;
}

/** A failed evaluation is never presented as a decision to wait or reject. */
export function jevDecisionStatus(
	evaluation: WaitEvaluation,
	application?: JevApplicationState,
): string {
	const choice = jevChoiceStatus(evaluation, application);
	if (choice) return choice;
	const label = jevOutcomeLabel(jevDecisionOutcome(evaluation), application);
	const detail = statusDetail(evaluation.error?.message || evaluation.reasoning || evaluation.policyApplied || "");
	return detail ? `${label} | ${detail}` : label;
}

export interface HumanRequiredQuestion {
	requestId: string;
	text: string;
	kind?: string;
	alternatives?: string[];
}

/** Send a follow-up for the existing question; do not open a second approval. */
export async function notifyJevHumanRequired(options: {
	question: HumanRequiredQuestion;
	evaluation: WaitEvaluation;
	isCurrent(): boolean;
	deliver(question: HumanRequiredQuestion, text: string): Promise<{
		success: boolean; channel: string; error?: string;
	}[]>;
	onFailure(message: string): void;
}): Promise<void> {
	if (options.evaluation.error || options.evaluation.outcome !== "wait" || !options.isCurrent()) return;
	const lines = ["Jev: waiting for your approval", "", options.question.text];
	if (options.question.alternatives && options.question.alternatives.length >= 2) {
		lines.push("", "Options:", ...options.question.alternatives.map((text, index) => `${index + 1}. ${text}`));
	}
	lines.push("", `Reason: ${options.evaluation.reasoning || options.evaluation.policyApplied || "A human answer is required."}`,
		"The work is paused until you answer this question.");
	let failure: string | undefined;
	try {
		const results = await options.deliver(options.question, lines.join("\n"));
		const failed = results.filter((result) => !result.success);
		if (results.length === 0) failure = "no Telegram/LINE approval channel is available";
		else if (failed.length > 0) failure = `approval notification failed: ${failed.map((result) => result.channel).join(", ")}`;
	} catch {
		failure = "the approval notification could not be sent";
	}
	// A late delivery failure must not overwrite a reply or a newer question.
	if (failure && options.isCurrent()) options.onFailure(failure);
}
