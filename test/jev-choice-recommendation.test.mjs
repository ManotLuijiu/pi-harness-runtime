/**
 * The recommendation provenance of an option.
 *
 * The agent that offers alternatives often says which one it prefers. That
 * statement is evidence about ONE option: a marker that belongs to another
 * option must never be attributed to this one, and a wording that names
 * several options is not the evidence of one of them.
 *
 * These regressions cover the extraction itself and the wiring into the
 * decision context the evaluation reads.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import {
	extractOptionRecommendations,
	recommendationWeight,
	conditionMatchesGoal,
} from "../packages/jev-judge/dist/recommendation.js";
import { buildChoiceDecisionContext } from "../packages/jev-judge/dist/decision-context.js";
import {
	HONCHO_CHOICE_MESSAGE,
	HONCHO_CHOICE_QUESTION,
	HONCHO_CHOICE_ALTERNATIVES,
} from "../packages/jev-judge/tests/fixtures/honcho-choice-message.ts";

/**
 * Extract the provenance of the options of a message.
 *
 * The regions are derived the way the decision context derives them: the
 * header of an option and the text that follows it until the next option
 * starts.
 */
function extract(source, options) {
	const regions = options.map((option, index) => {
		const header = source.indexOf(option);
		const next = options
			.slice(index + 1)
			.map((other) => source.indexOf(other))
			.filter((position) => position >= 0);
		const end = next.length > 0 ? Math.min(...next) : source.length;
		return {
			id: `option_${index + 1}`,
			label: option,
			mentionAnchors: [option],
			region: header >= 0 ? { start: header, end } : undefined,
		};
	});
	return extractOptionRecommendations({ source, options: regions });
}

test("a marker in the region of an option is the evidence of that option", () => {
	const source = [
		"**A. Keep the current base.**",
		"This one is recommended: it changes the least.",
		"",
		"**B. Adjust the font size.**",
		"The size can be tuned later.",
	].join("\n");
	const result = extract(source, ["A", "B"]);
	assert.equal(result.get("option_1")?.kind, "explicit");
	assert.equal(result.get("option_2")?.kind, "none");
});

test("a marker in the header of another option never reaches this option", () => {
	const source = [
		"**A. Recommended: keep the base.**",
		"",
		"**B. Adjust the font size.**",
		"B changes the rendering.",
	].join("\n");
	const result = extract(source, ["A", "B"]);
	// The marker names "A" only, so it belongs to A and to no other.
	assert.equal(result.get("option_1")?.kind, "explicit");
	assert.equal(result.get("option_2")?.kind, "none");
});

test("a wording that names two options is conditional evidence for both", () => {
	const source = [
		"**A. Keep the base.**",
		"",
		"**B. Adjust the font size.**",
		"",
		"A and B both work, but only if the optical size is preserved.",
	].join("\n");
	const result = extract(source, ["A", "B"]);
	assert.equal(result.get("option_1")?.kind, "conditional");
	assert.equal(result.get("option_2")?.kind, "conditional");
});

test("an explicit recommendation is never downgraded by a later conditional one", () => {
	const source = [
		"**A. Keep the base.**",
		"This is my pick: it keeps the Thai font.",
		"",
		"**B. Adjust the font size.**",
		"",
		"A and B are possible if the optical size is preserved.",
	].join("\n");
	const result = extract(source, ["A", "B"]);
	assert.equal(result.get("option_1")?.kind, "explicit");
});

test("an anchor that is a prefix of another option never matches inside it", () => {
	const source = [
		"**A. Keep the base.**",
		"",
		"**AB. Adjust the font size.**",
		"AB is recommended.",
	].join("\n");
	const result = extract(source, ["A", "AB"]);
	assert.equal(result.get("option_2")?.kind, "explicit");
	assert.equal(result.get("option_1")?.kind, "none");
});

test("an option the source says nothing about keeps the kind none", () => {
	const source = [
		"**A. Keep the base.**",
		"",
		"**B. Adjust the font size.**",
		"",
		"**C. Change the font.**",
		"Changing the font needs a new file.",
	].join("\n");
	const result = extract(source, ["A", "B", "C"]);
	assert.equal(result.get("option_1")?.kind, "none");
	assert.equal(result.get("option_2")?.kind, "none");
	assert.equal(result.get("option_3")?.kind, "none");
});

test("a message without a marker gives every option the kind none", () => {
	const result = extract("A or B?", ["A", "B"]);
	for (const option of ["option_1", "option_2"]) {
		assert.equal(result.get(option)?.kind, "none");
	}
});

test("the weight of a provenance orders the options", () => {
	assert.equal(recommendationWeight({ kind: "explicit" }), 2);
	assert.equal(recommendationWeight({ kind: "conditional" }), 1);
	assert.equal(recommendationWeight({ kind: "none" }), 0);
	assert.equal(recommendationWeight(undefined), 0);
});

test("a condition matches only when every content word is part of the goal", () => {
	assert.equal(
		conditionMatchesGoal("preserve the optical size", "keep the optical size of the heading"),
		true,
	);
	assert.equal(
		conditionMatchesGoal("preserve the optical size", "adjust the font size"),
		false,
	);
	assert.equal(conditionMatchesGoal(undefined, "any goal"), false);
	assert.equal(conditionMatchesGoal("preserve", undefined), false);
});

test("the decision context carries the provenance of every option", () => {
	const source = [
		"**A. Keep the base.**",
		"A is recommended: it keeps the existing Thai font.",
		"",
		"**B. Adjust the font size.**",
		"B changes the rendering of every heading.",
	].join("\n");
	const context = buildChoiceDecisionContext({
		question: "Which one should I implement?",
		alternatives: ["A", "B"],
		contextText: source,
	});
	assert.equal(context.options[0]?.recommendation?.kind, "explicit");
	// An option without a marker keeps no provenance: the evaluation input
	// stays exactly as it was before the provenance existed.
	assert.equal(context.options[1]?.recommendation, undefined);
});

test("the long message keeps its caveat and its options", () => {
	const context = buildChoiceDecisionContext({
		question: HONCHO_CHOICE_QUESTION,
		alternatives: HONCHO_CHOICE_ALTERNATIVES,
		contextText: HONCHO_CHOICE_MESSAGE,
	});
	assert.equal(context.options.length, 2);
	// The caveat of the second option stands behind the two thousandth
	// character, so a truncation that keeps the beginning loses it.
	const second = context.options[1];
	assert.ok(second);
	const secondFacts = [...second.constraints, ...second.tradeoffs].join(" ");
	assert.match(secondFacts, /mcp_servers_change/);
	assert.match(secondFacts, /must actually connect/);
});
