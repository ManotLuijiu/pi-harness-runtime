/**
 * The question that carries a decision.
 *
 * A question that carries a decision belongs to that decision: the window
 * of the owner is the window of the decision, so the question ends when the
 * deadline of the decision ends and not later. A question without a
 * decision keeps the window of the controller.
 */
import { describe, it, expect } from "bun:test";
import { createPendingQuestionController } from "../src/pending-question.js";

describe("the question of a decision", () => {
	it("keeps the deadline of the decision", () => {
		const controller = createPendingQuestionController({
			evaluationDelayMs: 5 * 60 * 1000,
			jevEnabled: false,
		});
		const deadline = new Date("2026-12-07T12:00:00.000Z");
		const question = controller.createQuestion({
			text: "Say the word and I repair the receiver race.",
			sessionId: "s-1",
			workspacePath: "/tmp",
			kind: "approval",
			dueAt: deadline,
			decisionId: "du-receiver",
		});
		expect(question.dueAt?.toISOString()).toBe(deadline.toISOString());
		expect(question.decisionId).toBe("du-receiver");
	});

	it("keeps the window of the controller without a decision", () => {
		const controller = createPendingQuestionController({
			evaluationDelayMs: 5 * 60 * 1000,
			jevEnabled: false,
		});
		const before = Date.now();
		const question = controller.createQuestion({
			text: "Do you want me to continue?",
			sessionId: "s-1",
			workspacePath: "/tmp",
			kind: "approval",
		});
		expect(question.dueAt).toBeInstanceOf(Date);
		const window = (question.dueAt?.getTime() ?? 0) - before;
		expect(window).toBeGreaterThan(4 * 60 * 1000);
		expect(window).toBeLessThanOrEqual(5 * 60 * 1000 + 1000);
		expect(question.decisionId).toBeUndefined();
	});
});
