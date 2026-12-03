/**
 * The position of the selected option.
 *
 * The letter of an option can only be derived from the PLACE of the
 * option: the criterion of the choice question is named `option_<n>` and
 * the criteria are built from the alternatives that reached the
 * evaluation, in their order. The index is therefore carried from the
 * judge to the harness, and a reader never has to guess a position from
 * the text of an alternative.
 *
 * These tests prove:
 *
 *   - the first alternative is 0, the second 1, the third 2,
 *   - a selection the preference filled carries its position too,
 *   - an option without a position keeps the old output,
 *   - the position refers to the alternatives that reached the evaluation,
 *     even when more alternatives were offered than the evaluation saw,
 *   - the position names the exact option, even when two alternatives
 *     carry the same text.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import {
	AutoContinueJudge,
	applyRecommendationPreference,
	createTaskState,
} from "../packages/jev-judge/dist/auto-continue.js";

/** A judge that returns a fixed result. */
function fakeJudge(result) {
	return { evaluate: async () => result };
}

/** The result of an evaluation that approves and picks an option. */
function pickingResult(selected, extra = {}) {
	return {
		decisions: {
			shouldProceed: { probability: 0.95 },
			riskLevel: { response: { score: 1 } },
			urgency: { response: { choice: "normal" } },
			estimatedImpact: { response: { choice: "minimal" } },
			waitBenefit: { response: { noul: 0.5 } },
			outcome: { response: { choice: "approve" } },
			selectedOption: { response: { choice: selected } },
			scope: { response: { choice: "full_scope" } },
			...extra,
		},
	};
}

/**
 * The task state of a choice question.
 */
function choiceState(alternatives, contextText, overrides = {}) {
	const context = {
		question: {
			requestId: "q-1",
			text: "Which option do I take?",
			kind: "choice",
			askType: "choice",
			alternatives,
			contextText,
			requiresExplicitAuthorization: false,
			destructive: false,
			external: false,
			reversible: true,
			...overrides.question,
		},
		currentTask: overrides.currentTask ?? "keep the optical size",
		totalTasks: 1,
		completedTasks: 0,
		waitedMinutes: 5,
	};
	return createTaskState([], ["do the work"], new Date(), new Date(), context);
}

/**
 * A message that recommends the FIRST option only.
 *
 * One recommendation, so the preference is not a tie: two options of the
 * same weight are a genuine ambiguity and the preference does not pick one
 * of them.
 */
function recommendingMessage(count = 3) {
	const letters = ["A", "B", "C"].slice(0, count);
	const lines = [];
	for (const letter of letters) {
		lines.push(`**${letter}. Keep the base.**`);
		if (letter === letters[0]) {
			lines.push(`${letter} is recommended: it keeps the existing Thai font.`);
		} else {
			lines.push(`${letter} changes the rendering of every heading.`);
		}
		lines.push("");
	}
	return lines.join("\n");
}

/** A message that recommends nothing. */
function plainMessage(count = 3) {
	const letters = ["A", "B", "C"].slice(0, count);
	const lines = [];
	for (const letter of letters) {
		lines.push(`**${letter}. Keep the base.**`);
		lines.push(`${letter} changes the rendering of every heading.`);
		lines.push("");
	}
	return lines.join("\n");
}

test("the position of the selected option is the place of the option", async () => {
	const judge = new AutoContinueJudge(
		{ providers: [] },
		fakeJudge(pickingResult("option_1")),
	);
	const decision = await judge.decide(
		choiceState(["A", "B", "C"], recommendingMessage()),
	);
	// The first alternative is the first one, not the one whose text
	// looks like a letter.
	assert.equal(decision.selectedOption, "A");
	assert.equal(decision.selectedOptionIndex, 0);
});

test("the second and the third alternative carry their own position", async () => {
	const second = new AutoContinueJudge(
		{ providers: [] },
		fakeJudge(pickingResult("option_2")),
	);
	const secondDecision = await second.decide(
		choiceState(["A", "B", "C"], recommendingMessage()),
	);
	assert.equal(secondDecision.selectedOption, "B");
	assert.equal(secondDecision.selectedOptionIndex, 1);

	const third = new AutoContinueJudge(
		{ providers: [] },
		fakeJudge(pickingResult("option_3")),
	);
	const thirdDecision = await third.decide(
		choiceState(["A", "B", "C"], recommendingMessage()),
	);
	assert.equal(thirdDecision.selectedOption, "C");
	assert.equal(thirdDecision.selectedOptionIndex, 2);
});

test("a selection the preference filled carries its position", async () => {
	const judge = new AutoContinueJudge(
		{ providers: [] },
		fakeJudge(pickingResult("none_of_these")),
	);
	const decision = await judge.decide(
		choiceState(["A", "B", "C"], recommendingMessage()),
	);
	// The preference fills the missing selection, and the position of the
	// option it filled travels with it.
	assert.equal(decision.selectedOption, "A");
	assert.equal(decision.selectedOptionIndex, 0);
	assert.equal(decision.preferenceApplied, "explicit-recommendation");
});

test("the preference carries the position of the option it ranked", () => {
	const result = applyRecommendationPreference(
		[
			{ alternative: "A", recommendation: { kind: "none" } },
			{ alternative: "B", recommendation: { kind: "none" } },
			{ alternative: "C", recommendation: { kind: "explicit" } },
		],
		"keep the optical size",
	);
	assert.equal(result.option, "C");
	assert.equal(result.index, 2);
});

test("an option without a position keeps the old output", async () => {
	const judge = new AutoContinueJudge(
		{ providers: [] },
		fakeJudge(pickingResult("none_of_these")),
	);
	const decision = await judge.decide(choiceState(["A", "B"], plainMessage(2)));
	// Nothing selected the option and nothing recommended it, so there is
	// no option and no position: the old output is unchanged.
	assert.equal(decision.selectedOption, undefined);
	assert.equal(decision.selectedOptionIndex, undefined);
});

test("the position refers to the alternatives that reached the evaluation", async () => {
	// Twelve alternatives are offered, the evaluation sees ten of them.
	const alternatives = Array.from({ length: 12 }, (_, index) => `option-${index + 1}`);
	const judge = new AutoContinueJudge(
		{ providers: [] },
		fakeJudge(pickingResult("option_10")),
	);
	const decision = await judge.decide(
		choiceState(alternatives, alternatives.join("\n")),
	);
	// The tenth option of the evaluation is the tenth alternative, and its
	// position is 9 - not the index in a list of twelve.
	assert.equal(decision.selectedOption, "option-10");
	assert.equal(decision.selectedOptionIndex, 9);
});

test("the position names the exact option when two alternatives share a text", async () => {
	const judge = new AutoContinueJudge(
		{ providers: [] },
		fakeJudge(pickingResult("option_2")),
	);
	const decision = await judge.decide(
		choiceState(["same text", "same text", "another"], "same text\nsame text\nanother"),
	);
	// The text of the second option is the text of the first one, so only
	// the position can name it.
	assert.equal(decision.selectedOptionIndex, 1);
});

test("the risk of the selected option is applied through its position", async () => {
	// The alternatives are truncated for the evaluation. The option that
	// needs an explicit authorization sits at the end of the evaluated
	// set, and its risk has to be applied even though its position is
	// beyond the options of the context of a full list.
	const alternatives = Array.from({ length: 12 }, (_, index) => `option-${index + 1}`);
	const judge = new AutoContinueJudge(
		{ providers: [] },
		fakeJudge(pickingResult("option_10")),
	);
	const decision = await judge.decide(
		choiceState(alternatives, alternatives.join("\n"), {
			question: { requiresExplicitAuthorization: true },
		}),
	);
	// The gate of the policy is authoritative: the question waits.
	assert.equal(decision.outcome, "wait");
	assert.equal(decision.policyApplied, "explicit-authorization-required");
});
