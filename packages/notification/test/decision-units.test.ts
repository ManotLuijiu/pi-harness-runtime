/**
 * The decision units of a mixed handoff.
 *
 * The handoff of the round mixes a decision with the rest of the work: an
 * implicit ask without a question mark, a choice between two concrete
 * actions, and the blockers that wait for the owner. The units have to be
 * found separately, so that a blocked unit never hides an eligible one and
 * so that the authorization of one unit never falls over another one.
 */

import { describe, it, expect } from "bun:test";
import {
	extractDecisionUnits,
	choiceUnits,
	type DecisionUnit,
} from "../src/decision-units.js";
import { createPendingQuestionController } from "../src/pending-question.js";

/** The exact sanitized handoff of the round. */
const MIXED_HANDOFF = [
	"The release report is ready.",
	"",
	"## Two decisions are yours",
	"",
	"1. The receiver race:",
	"",
	"   - Say the word and I repair the receiver race.",
	"",
	"2. The Logging changes:",
	"",
	"   - Commit them (with the wiring test) or leave them in the index?",
	"",
	"## The blockers stay open",
	"",
	"- The reboot of the target needs your approval.",
	"- The key file of the other account waits for your offer.",
	"- The raw event records of the affected session are still unread.",
].join("\n");

/** The unit that carries the given action. */
function unitWith(units: readonly DecisionUnit[], needle: string): DecisionUnit {
	const found = units.find((unit) =>
		`${unit.text} ${unit.action} ${unit.alternatives.join(" ")}`
			.toLowerCase()
			.includes(needle.toLowerCase()),
	);
	if (!found) {
		throw new Error(
			`no unit carries "${needle}": ${JSON.stringify(
				units.map((unit) => unit.text),
			)}`,
		);
	}
	return found;
}

describe("the decision units of a mixed handoff", () => {
	it("finds the implicit ask that has no question mark", () => {
		const units = extractDecisionUnits(MIXED_HANDOFF);
		const unit = unitWith(units, "receiver race");
		expect(unit.kind).toBe("approval");
		expect(unit.explicit).toBe(false);
		expect(unit.action).toBe("repair the receiver race.");
	});

	it("reads a choice between two concrete actions as a choice", () => {
		const units = extractDecisionUnits(MIXED_HANDOFF);
		const unit = unitWith(units, "leave them in the index");
		expect(unit.kind).toBe("choice");
		expect(unit.explicit).toBe(true);
		expect(unit.alternatives.length).toBe(2);
		expect(unit.alternatives[0]).toContain("Commit them");
		expect(unit.alternatives[1]).toContain("leave them in the index");
		expect(unit.action).toContain("Commit them");
	});

	it("keeps the blockers of the owner apart from the decisions", () => {
		const units = extractDecisionUnits(MIXED_HANDOFF);
		const reboot = unitWith(units, "reboot");
		// The blocker is its own unit, and it never carries the action of
		// a decision of another unit.
		expect(reboot.action).toContain("reboot");
		expect(reboot.context).not.toContain("receiver race");
		expect(reboot.section).toBe("The blockers stay open");
	});

	it("gives every unit its own span, its own context and its own id", () => {
		const units = extractDecisionUnits(MIXED_HANDOFF);
		expect(units.length).toBeGreaterThanOrEqual(3);
		const ids = new Set(units.map((unit) => unit.id));
		expect(ids.size).toBe(units.length);
		for (const unit of units) {
			expect(unit.span.start).toBeGreaterThanOrEqual(0);
			expect(unit.span.end).toBeGreaterThan(unit.span.start);
			expect(unit.context.length).toBeGreaterThan(0);
			expect(unit.action.length).toBeGreaterThan(0);
		}
	});

	it("keeps the id of a unit stable across two reads", () => {
		const first = extractDecisionUnits(MIXED_HANDOFF).map((unit) => unit.id);
		const second = extractDecisionUnits(MIXED_HANDOFF).map((unit) => unit.id);
		expect(second).toEqual(first);
	});

	it("gives the choice of the handoff to the choice units", () => {
		const choices = choiceUnits(extractDecisionUnits(MIXED_HANDOFF));
		expect(choices.length).toBe(1);
		expect(choices[0].alternatives.length).toBe(2);
	});

	it("never reads the code of a report as a decision", () => {
		const text = [
			"Here is the fix:",
			"",
			"```sh",
			"grep -n 'want me to' index.ts # should I change this?",
			"```",
			"",
			"Shall I apply it?",
		].join("\n");
		const units = extractDecisionUnits(text);
		expect(units.length).toBe(1);
		expect(units[0].text).toBe("Shall I apply it?");
	});

	it("never reads a quoted example as a decision", () => {
		const text = [
			'The old rule was "want me to run it?" and it is gone.',
			"",
			"Shall I apply the new rule?",
		].join("\n");
		const units = extractDecisionUnits(text);
		expect(units.length).toBe(1);
		expect(units[0].text).toBe("Shall I apply the new rule?");
	});

	it("reads a choice that names no approval stem as a choice", () => {
		const units = extractDecisionUnits(
			"Commit the Logging changes or leave them staged?",
		);
		expect(units.length).toBe(1);
		expect(units[0].kind).toBe("choice");
		expect(units[0].alternatives.length).toBe(2);
	});

	it("keeps a missing fact a clarification", () => {
		const units = extractDecisionUnits(
			"Which of the two receivers is the one that answers?",
		);
		expect(units.length).toBe(1);
		expect(units[0].kind).toBe("clarification");
	});

	it("yields no unit for a message that asks nothing", () => {
		expect(extractDecisionUnits("The release is published.")).toEqual([]);
		expect(extractDecisionUnits("")).toEqual([]);
	});

	it("is bounded on a long report", () => {
		const long = Array.from(
			{ length: 500 },
			(_, index) => `- Item ${index}: shall I apply it?`,
		).join("\n");
		const units = extractDecisionUnits(long, { limit: 10 });
		expect(units.length).toBe(10);
	});

	it("keeps the grounding of an ambiguous reference with its files", () => {
		const text = [
			"## The Logging changes",
			"",
			"- I edited harness/session-diagnostics-startup.ts and the test.",
			"- Commit them or leave them staged?",
		].join("\n");
		const units = extractDecisionUnits(text);
		const unit = units[0];
		expect(unit.grounding).toBe("ambiguous");
		expect(unit.contextFiles).toContain(
			"harness/session-diagnostics-startup.ts",
		);
	});

	it("preserves the uncertainty when no file resolves the reference", () => {
		const units = extractDecisionUnits("Commit them or leave them staged?");
		expect(units.length).toBe(1);
		expect(units[0].grounding).toBe("unresolved");
		expect(units[0].contextFiles).toEqual([]);
	});

	it("grounds an action that names its own target", () => {
		const units = extractDecisionUnits(
			"Shall I repair the receiver race in deploy/diagnostics-receiver/start.sh?",
		);
		expect(units.length).toBe(1);
		expect(units[0].grounding).toBe("grounded");
	});
});

describe("the controller of a mixed handoff", () => {
	it("yields the decisions of the full handoff instead of one question", () => {
		const controller = createPendingQuestionController();
		const detected = controller.detectDecisions(MIXED_HANDOFF, {
			contextText: MIXED_HANDOFF,
		});
		// The three defects of the round: the full handoff was not
		// detected, the ask without a question mark was missed and the
		// commit/leave choice was a clarification.
		expect(detected.units.length).toBeGreaterThanOrEqual(3);
		expect(detected.contextText).toBe(MIXED_HANDOFF);
		const kinds = detected.units.map((unit) => unit.kind);
		expect(kinds).toContain("approval");
		expect(kinds).toContain("choice");
		expect(kinds).not.toContain("clarification");
	});

	it("keeps the units for the caller", () => {
		const controller = createPendingQuestionController();
		expect(controller.getDecisionUnits()).toEqual([]);
		controller.detectDecisions(MIXED_HANDOFF);
		expect(controller.getDecisionUnits().length).toBeGreaterThanOrEqual(3);
	});

	it("leaves the single question of a message unchanged", () => {
		const controller = createPendingQuestionController();
		const detected = controller.detectQuestion("Shall I apply the fix?", {
			contextText: "Shall I apply the fix?",
		});
		expect(detected.detected).toBe(true);
		expect(detected.questionText).toBe("Shall I apply the fix?");
		expect(detected.kind).toBe("approval");
	});

	it("finds no decision in a message that asks nothing", () => {
		const controller = createPendingQuestionController();
		const detected = controller.detectDecisions("The release is published.");
		expect(detected.units).toEqual([]);
		expect(controller.getDecisionUnits()).toEqual([]);
	});
});
