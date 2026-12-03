/**
 * The preference of the source, and the gates of the policy.
 *
 * The recommendation of the agent is a preference signal: it may rank the
 * options the agent offered, but it is never a permission. The gates of the
 * policy stay authoritative, and the evaluation that picked an option keeps
 * its pick.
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
 *
 * The message carries the recommendation markers, so the extraction can
 * read the provenance of the options.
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

test("an explicit recommendation is the preference", () => {
	const result = applyRecommendationPreference(
		[
			{ alternative: "A", recommendation: { kind: "explicit" } },
			{ alternative: "B", recommendation: { kind: "none" } },
		],
		"keep the optical size",
	);
	assert.equal(result.option, "A");
	assert.equal(result.rule, "explicit-recommendation");
});

test("a conditional recommendation counts only when its condition is the goal", () => {
	const options = [
		{
			alternative: "C",
			recommendation: {
				kind: "conditional",
				condition: "preserve the optical size",
			},
		},
		{ alternative: "B", recommendation: { kind: "none" } },
	];
	const matching = applyRecommendationPreference(options, "preserve the optical size");
	assert.equal(matching.option, "C");
	assert.equal(matching.rule, "conditional-recommendation");

	const unrelated = applyRecommendationPreference(options, "adjust the font size");
	assert.equal(unrelated.option, undefined);
});

test("two options of the same weight are not resolved by the preference", () => {
	const result = applyRecommendationPreference(
		[
			{ alternative: "A", recommendation: { kind: "explicit" } },
			{ alternative: "B", recommendation: { kind: "explicit" } },
		],
		"any goal",
	);
	assert.equal(result.option, undefined);
	assert.equal(result.rule, undefined);
});

test("an option the source says nothing about is never preferred", () => {
	const result = applyRecommendationPreference(
		[
			{ alternative: "A", recommendation: { kind: "none" } },
			{ alternative: "B", recommendation: undefined },
		],
		"any goal",
	);
	assert.equal(result.option, undefined);
});

test("the preference fills a selection the evaluation did not make", async () => {
	const judge = new AutoContinueJudge(
		{ providers: [] },
		fakeJudge(pickingResult("none_of_these")),
	);
	const state = choiceState(
		["A", "B"],
		[
			"**A. Keep the base.**",
			"A is recommended: it keeps the existing Thai font.",
			"",
			"**B. Adjust the font size.**",
			"B changes the rendering of every heading.",
		].join("\n"),
	);
	const decision = await judge.decide(state);
	// The evaluation picked nothing, so the preference fills the selection.
	assert.equal(decision.selectedOption, "A");
	assert.equal(decision.optionRecommendation?.kind, "explicit");
	assert.equal(decision.preferenceApplied, "explicit-recommendation");
});

test("the preference keeps the selection the evaluation made", async () => {
	const judge = new AutoContinueJudge(
		{ providers: [] },
		fakeJudge(pickingResult("option_2")),
	);
	const state = choiceState(
		["A", "B"],
		[
			"**A. Keep the base.**",
			"A is recommended: it keeps the existing Thai font.",
			"",
			"**B. Adjust the font size.**",
			"B changes the rendering of every heading.",
		].join("\n"),
	);
	const decision = await judge.decide(state);
	// The evaluation chose B. The preference is a preference, not an
	// override: the choice of the evaluation stays.
	assert.equal(decision.selectedOption, "B");
	assert.equal(decision.preferenceApplied, undefined);
});

test("the preference never decides a question that needs an authorization", async () => {
	const judge = new AutoContinueJudge(
		{ providers: [] },
		fakeJudge(pickingResult("none_of_these")),
	);
	const state = choiceState(
		["A", "B"],
		[
			"**A. Keep the base.**",
			"A is recommended.",
			"",
			"**B. Adjust the font size.**",
			"B changes the rendering.",
		].join("\n"),
		{ question: { requiresExplicitAuthorization: true } },
	);
	const decision = await judge.decide(state);
	// The gates of the policy are authoritative: an explicit
	// authorization is never decided autonomously.
	assert.equal(decision.outcome, "wait");
	assert.equal(decision.policyApplied, "explicit-authorization-required");
});

test("the preference never decides a clarification", async () => {
	const judge = new AutoContinueJudge(
		{ providers: [] },
		fakeJudge(pickingResult("none_of_these")),
	);
	const state = choiceState(
		["A", "B"],
		[
			"**A. Keep the base.**",
			"A is recommended.",
			"",
			"**B. Adjust the font size.**",
			"B changes the rendering.",
		].join("\n"),
		{ question: { kind: "clarification", askType: "clarification" } },
	);
	const decision = await judge.decide(state);
	assert.equal(decision.outcome, "wait");
	assert.equal(decision.policyApplied, "clarification-never-approved");
});

test("the risk of the preferred option is judged, not the risk of the question", async () => {
	const judge = new AutoContinueJudge(
		{ providers: [] },
		fakeJudge(pickingResult("none_of_these")),
	);
	const state = choiceState(
		["A", "B"],
		[
			"**A. Delete the production database.**",
			"This one is recommended.",
			"",
			"**B. Keep the database.**",
			"Nothing changes.",
		].join("\n"),
	);
	const decision = await judge.decide(state);
	// The question itself is harmless, but the option the preference
	// selected is not: the policy has to see the option.
	assert.equal(decision.selectedOption, "A");
	assert.equal(decision.outcome, "wait");
	assert.equal(decision.policyApplied, "selected-option-requires-authorization");
});
