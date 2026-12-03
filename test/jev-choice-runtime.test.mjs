/**
 * The runtime path of a choice with a recommended option.
 *
 * The report of the inactive recommended choice named one expectation: after
 * the five-minute wait of a choice question expires, the explicitly
 * recommended option is the one that is selected, the decision names it, and
 * the authorized, reversible work continues with it.
 *
 * This file proves that path end to end with the REAL classes:
 *
 *   - the real WaitLifecycleController with a clock that moves past the
 *     five minutes,
 *   - the real AutoContinueJudge with a model that approves but picks no
 *     option (the shape of the reported run),
 *   - the real extraction of the recommendation of the source,
 *   - the real renderer of the status of a decision.
 *
 * The wiring of the runtime (that the decision reaches the evaluation with
 * its position and its provenance, and that the record keeps them) is
 * asserted on the source of index.ts, so the test does not re-implement the
 * mapping of the runtime.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
	AutoContinueJudge,
	createTaskState,
} from "../packages/jev-judge/dist/auto-continue.js";
import { WaitLifecycleController } from "../packages/jev-judge/dist/wait-lifecycle.js";
import { jevDecisionStatus } from "../harness/jev-decision-feedback.ts";

const indexSource = readFileSync(new URL("../index.ts", import.meta.url), "utf8");

/**
 * The message of a choice with one explicitly recommended option.
 *
 * The wording of the marker is the one the extraction understands, and the
 * message says plainly which option is recommended.
 */
const CHOICE_MESSAGE = [
	"**A. Keep the base.**",
	"A is recommended: it keeps the existing Thai font.",
	"",
	"**B. Adjust the font size.**",
	"B changes the rendering of every heading.",
].join("\n");

/** A judge that returns a fixed result. */
function fakeJudge(result) {
	return { evaluate: async () => result };
}

/** The result of a model that approves but names no option. */
function approvingWithoutOption(extra = {}) {
	return {
		decisions: {
			shouldProceed: { probability: 0.95 },
			riskLevel: { response: { score: 1 } },
			urgency: { response: { choice: "normal" } },
			estimatedImpact: { response: { choice: "minimal" } },
			waitBenefit: { response: { noul: 0.5 } },
			outcome: { response: { choice: "approve" } },
			selectedOption: { response: { choice: "none_of_these" } },
			scope: { response: { choice: "full_scope" } },
			...extra,
		},
	};
}

/**
 * The task state of a choice question.
 *
 * The message carries the recommendation marker, so the extraction reads the
 * provenance of the options, and the goal of the task is the goal of the
 * request.
 */
function choiceState(alternatives, contextText, overrides = {}) {
	const context = {
		question: {
			requestId: "req-1",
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
 * The wait of a choice question, with a clock the test moves.
 *
 * The evaluation maps the decision of the judge onto the evaluation of the
 * controller the way the runtime does it, and the mapping itself is
 * asserted on the source of index.ts below.
 */
async function expiredWait(options = {}) {
	let now = 1_700_000_000_000;
	const judge = new AutoContinueJudge(
		{ providers: [] },
		fakeJudge(approvingWithoutOption(options.resultExtra)),
	);
	let evaluations = 0;

	const controller = new WaitLifecycleController({
		now: () => now,
		waitMinutes: 5,
		currentSessionId: () => "session-1",
		evaluate: async (request) => {
			evaluations += 1;
			const state = choiceState(
				request.alternatives ?? [],
				request.contextText ?? "",
				options.questionOverrides,
			);
			const decision = await judge.decide(state);
			return {
				outcome: decision.outcome,
				selectedOption: decision.selectedOption,
				selectedOptionIndex: decision.selectedOptionIndex,
				optionRecommendation: decision.optionRecommendation,
				preferenceApplied: decision.preferenceApplied,
				scope: decision.scope,
				reasoning: decision.reasoning,
				policyApplied: decision.policyApplied,
				riskLevel: decision.riskLevel,
			};
		},
	});

	controller.begin({
		requestId: "req-1",
		sessionId: "session-1",
		kind: "choice",
		askType: "choice",
		text: "Which option do I take?",
		contextText: CHOICE_MESSAGE,
		alternatives: ["A", "B"],
	});

	// The five minutes of the wait are over.
	now += 6 * 60 * 1000;

	const result = await controller.evaluateDue();
	return { result, controller, evaluations: () => evaluations };
}

test("the expired wait selects the explicitly recommended option", async () => {
	const { result } = await expiredWait();
	const evaluation = result.evaluation;
	assert.ok(evaluation, "the wait was decided");
	assert.equal(evaluation.selectedOption, "A");
	assert.equal(evaluation.selectedOptionIndex, 0);
	assert.equal(evaluation.optionRecommendation?.kind, "explicit");
	assert.equal(evaluation.preferenceApplied, "explicit-recommendation");
	assert.equal(evaluation.outcome, "approve");
	assert.equal(evaluation.requestId, "req-1");
	assert.equal(evaluation.sessionId, "session-1");
});

test("the decision names the option, its provenance and the state of the action", async () => {
	const { result } = await expiredWait();
	assert.equal(
		jevDecisionStatus(result.evaluation, "dispatched"),
		"[RUN] Jev: SELECT A | explicitly recommended | dispatched",
	);
});

test("the work continues only when every gate allows it", async () => {
	const { result, controller } = await expiredWait({
		questionOverrides: { question: { requiresExplicitAuthorization: true } },
	});
	const evaluation = result.evaluation;
	assert.ok(evaluation, "the wait was decided");
	// The gate of the policy is authoritative: an explicit authorization is
	// never decided autonomously, so the work does not continue.
	assert.equal(evaluation.outcome, "wait");
	assert.equal(evaluation.policyApplied, "explicit-authorization-required");
	// The wait ends as a wait for a human: the work does not continue.
	assert.equal(controller.currentState, "human_required");
	assert.equal(
		jevDecisionStatus(evaluation, "dispatched").includes("SELECT"),
		false,
	);
});

test("the question is decided once", async () => {
	const { controller, evaluations } = await expiredWait();
	const second = await controller.evaluateDue();
	assert.equal(second.applied, false);
	assert.equal(second.discardReason, "not-waiting");
	assert.equal(evaluations(), 1);
});

test("the runtime propagates the position and the provenance of the option", () => {
	// The evaluation of the runtime carries the position of the option and
	// the provenance of the recommendation.
	assert.match(
		indexSource,
		/selectedOption:\s*decision\.selectedOption,/,
		"the evaluation has no selected option",
	);
	assert.match(
		indexSource,
		/selectedOptionIndex:\s*decision\.selectedOptionIndex,/,
		"the evaluation has no position of the option",
	);
	assert.match(
		indexSource,
		/optionRecommendation:\s*decision\.optionRecommendation,/,
		"the evaluation has no provenance of the option",
	);
	assert.match(
		indexSource,
		/preferenceApplied:\s*decision\.preferenceApplied,/,
		"the evaluation has no rule of the preference",
	);
	// The retained record keeps them as well, so the decision can be read
	// back with the option and its provenance.
	assert.match(
		indexSource,
		/index:\s*evaluation\.selectedOptionIndex,/,
		"the record has no position of the option",
	);
	assert.match(
		indexSource,
		/preferenceApplied:\s*evaluation\.preferenceApplied,/,
		"the record has no rule of the preference",
	);
});
