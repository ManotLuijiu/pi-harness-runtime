/**
 * The status of a decision that selected an option.
 *
 * The line names the option, the provenance of the option and the state
 * of the action:
 *
 *     Jev: SELECT A | explicitly recommended | dispatched
 *
 * It is a NEW shape, so it may only appear when the facts are there:
 *
 *   - the position of the selected option (the letter is positional, it is
 *     never guessed from the text of the alternative),
 *   - the recommendation provenance of that option,
 *   - the state of the action.
 *
 * Without one of them the ordinary label of the decision is used, so every
 * existing output stays exactly what it was.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import {
	jevChoiceStatus,
	jevDecisionStatus,
	jevOptionLetter,
} from "../harness/jev-decision-feedback.ts";

/** An evaluation that selected an option with a recommendation. */
function selected(overrides = {}) {
	return {
		outcome: "approve",
		reasoning: "the option was recommended",
		selectedOption: "ship the change",
		selectedOptionIndex: 0,
		optionRecommendation: { kind: "explicit" },
		...overrides,
	};
}

test("the status names the option, its provenance and the state of the action", () => {
	assert.equal(
		jevDecisionStatus(selected(), "dispatched"),
		"[RUN] Jev: SELECT A | explicitly recommended | dispatched",
	);
});

test("the letter of the option is its position, not its text", () => {
	// The text of the alternative happens to be "A", but the option is the
	// second one, so the letter is B.
	const evaluation = selected({
		selectedOption: "A",
		selectedOptionIndex: 1,
	});
	assert.equal(
		jevDecisionStatus(evaluation, "dispatched"),
		"[RUN] Jev: SELECT B | explicitly recommended | dispatched",
	);
	assert.equal(jevOptionLetter(0), "A");
	assert.equal(jevOptionLetter(2), "C");
	assert.equal(jevOptionLetter(undefined), "");
});

test("two options with the same text keep different letters", () => {
	const first = selected({ selectedOption: "same", selectedOptionIndex: 0 });
	const second = selected({ selectedOption: "same", selectedOptionIndex: 1 });
	assert.match(jevDecisionStatus(first, "dispatched"), /SELECT A \|/);
	assert.match(jevDecisionStatus(second, "dispatched"), /SELECT B \|/);
});

test("a conditional recommendation names its condition", () => {
	const evaluation = selected({
		optionRecommendation: {
			kind: "conditional",
			condition: "preserve the optical size",
		},
	});
	assert.equal(
		jevDecisionStatus(evaluation, "dispatched"),
		"[RUN] Jev: SELECT A | conditionally recommended (preserve the optical size) | dispatched",
	);
});

test("the status claims a dispatch only when the action was handed over", () => {
	// The state is the fact of the application: a decision that was not
	// handed to the host says "decided", never "dispatched".
	assert.equal(
		jevDecisionStatus(selected(), "decided"),
		"[RUN] Jev: SELECT A | explicitly recommended | decided",
	);
	assert.match(jevDecisionStatus(selected(), "dispatched"), /\| dispatched$/);
	assert.match(jevDecisionStatus(selected(), "applied"), /\| applied$/);
});

test("without the provenance the ordinary label is used", () => {
	const evaluation = selected({ optionRecommendation: { kind: "none" } });
	assert.equal(
		jevDecisionStatus(evaluation, "dispatched"),
		"[RUN] Jev: YES - continuing | the option was recommended",
	);
});

test("without the position the ordinary label is used", () => {
	const evaluation = selected({ selectedOptionIndex: undefined });
	assert.equal(
		jevDecisionStatus(evaluation, "dispatched"),
		"[RUN] Jev: YES - continuing | the option was recommended",
	);
});

test("without the state of the action the ordinary label is used", () => {
	assert.equal(
		jevDecisionStatus(selected()),
		"[RUN] Jev: YES - decided | the option was recommended",
	);
});

test("a cautious decision keeps its cautious label", () => {
	// The caution is the more important fact of the outcome, so the line
	// of a selection is not used for it.
	const evaluation = selected({ outcome: "proceed_with_caution" });
	assert.equal(
		jevDecisionStatus(evaluation, "dispatched"),
		"[RUN] Jev: YES - continuing with caution | the option was recommended",
	);
});

test("a decision that selected nothing keeps its ordinary label", () => {
	assert.equal(
		jevDecisionStatus({ outcome: "approve", reasoning: "reason" }, "dispatched"),
		"[RUN] Jev: YES - continuing | reason",
	);
});

test("the choice status is empty when a fact is missing", () => {
	assert.equal(jevChoiceStatus(selected(), "dispatched").length > 0, true);
	assert.equal(jevChoiceStatus(selected(), undefined), "");
	assert.equal(jevChoiceStatus(selected({ selectedOptionIndex: undefined }), "dispatched"), "");
	assert.equal(
		jevChoiceStatus(selected({ optionRecommendation: { kind: "none" } }), "dispatched"),
		"",
	);
});

test("the marker of the state tells how far the action got", () => {
	assert.match(jevDecisionStatus(selected(), "decided"), /^\[RUN\]/);
	assert.match(jevDecisionStatus(selected(), "dispatched"), /^\[RUN\]/);
	assert.match(jevDecisionStatus(selected(), "applied"), /^\[DONE\]/);
	assert.match(jevDecisionStatus(selected(), "blocked"), /^\[STOP\]/);
	assert.match(jevDecisionStatus(selected(), "failed"), /^\[WARN\]/);
});
