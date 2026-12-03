/**
 * Tests for the fallback of a review that nobody answered.
 *
 * The fallback decides what happens to the work of a request when the
 * five-minute wait is over and no answer arrived. The rules that must
 * hold are the safeguards: silence is never an approval, a requirement is
 * never downgraded to a courtesy, unknown evidence stays unknown, and a
 * closure needs complete work, a passed validation and a known issue.
 */

import { describe, it, expect } from "bun:test";
import {
	assessReviewFallback,
	classifyReviewObligation,
	classifyReviewResponder,
	reviewClosureSteer,
	reviewContinuationSteer,
	reviewFallbackStatusLabel,
	unansweredReviewNote,
	type ReviewFallbackFacts,
} from "../src/review-fallback.js";

/** The facts of a benign, authorized request whose review was not answered. */
function facts(overrides: Partial<ReviewFallbackFacts> = {}): ReviewFallbackFacts {
	return {
		requestId: "req-1",
		issueId: "pi-harness-runtime-abc",
		questionText: "Should I add the line done to report.md?",
		reviewTexts: ["Review the change when you have a moment"],
		risk: {
			known: true,
			requiresExplicitAuthorization: false,
			destructive: false,
			reversible: true,
			external: false,
			sensitive: false,
		},
		work: { available: true, state: "unfinished", openTodos: 2, doneTodos: 3 },
		validation: { available: true, state: "passed", missingIsAuthorized: false },
		authorized: true,
		waitedMinutes: 5,
		...overrides,
	};
}

describe("the obligation of a review", () => {
	it("reads a courtesy review as optional", () => {
		const result = classifyReviewObligation([
			"Review the change when you have a moment",
		]);
		expect(result.obligation).toBe("optional");
	});

	it("reads a review that the text keeps the issue open for as a requirement", () => {
		const result = classifyReviewObligation([
			"Keep issue open until owner and Codex review",
		]);
		expect(result.obligation).toBe("mandatory");
	});

	it("reads an explicit completion requirement as mandatory", () => {
		for (const text of [
			"Do not close until the owner approves",
			"Required review before closing",
			"The issue must not be closed before the review",
			"Close only after sign-off",
		]) {
			expect(classifyReviewObligation([text]).obligation).toBe("mandatory");
		}
	});

	it("reads an unclear requirement as ambiguous", () => {
		expect(
			classifyReviewObligation(["the state of the request is unknown"])
				.obligation,
		).toBe("ambiguous");
		expect(classifyReviewObligation([]).obligation).toBe("ambiguous");
	});

	it("lets a requirement win over a courtesy", () => {
		const result = classifyReviewObligation([
			"Please review when you have time, but do not close until it is done",
		]);
		expect(result.obligation).toBe("mandatory");
	});

	it("does not let an unrelated constraint make an optional review mandatory", () => {
		const result = classifyReviewObligation(
			["Optional owner review when convenient"],
			{ obligation: "optional", source: "Todo 1" },
			"Fix the sidebar. You must preserve existing settings.",
		);
		expect(result.obligation).toBe("optional");
	});

	it("keeps a required unit test out of the obligation of the review", () => {
		const result = classifyReviewObligation([
			"Owner review when you have a moment",
			"The required unit tests must pass",
		]);
		expect(result.obligation).toBe("optional");
	});

	it("still reads a requirement that binds a reviewer response as mandatory", () => {
		const result = classifyReviewObligation(
			[],
			undefined,
			"Fix the sidebar. The owner must review the change before closing.",
		);
		expect(result.obligation).toBe("mandatory");
		expect(result.provenance).toBe("the instruction of the request");
	});

	it("requires both parties only when the text names both", () => {
		expect(classifyReviewResponder(["the owner and Codex review"])).toBe("both");
		expect(classifyReviewResponder(["the owner reviews"])).toBe("owner");
		expect(classifyReviewResponder(["Codex reviews"])).toBe("reviewer");
		expect(classifyReviewResponder(["a review is requested"])).toBe("unknown");
	});
});

describe("the relation of a plain requirement to its target", () => {
	it("does not let a plain requirement of another thing make an optional review mandatory", () => {
		for (const instruction of [
			"You must preserve existing settings, and owner review is optional.",
			"Owner review is optional but you must run the tests.",
		]) {
			const result = classifyReviewObligation(
				["Optional owner review when convenient"],
				{ obligation: "optional", source: "Todo 1" },
				instruction,
			);
			expect(result.obligation).toBe("optional");
		}
	});

	it("keeps a plain requirement that demands the review mandatory", () => {
		const result = classifyReviewObligation(
			[],
			undefined,
			"You must get owner review before closing.",
		);
		expect(result.obligation).toBe("mandatory");
		expect(result.provenance).toBe("the instruction of the request");
	});

	it("keeps a plain requirement of a subject that stands before it mandatory", () => {
		for (const text of [
			"Owner review is required",
			"Owner review must happen",
		]) {
			expect(classifyReviewObligation([text]).obligation).toBe("mandatory");
		}
	});

	it("keeps a coordination of two reviewers one requirement", () => {
		const result = classifyReviewObligation([
			"Keep issue open until owner and Codex review",
		]);
		expect(result.obligation).toBe("mandatory");
	});

	it("leaves a contradictory instruction unclear", () => {
		const result = classifyReviewObligation([
			"Owner review is optional but you must get owner review",
		]);
		expect(result.obligation).toBe("ambiguous");
	});
});

describe("the table of the obligations of a review", () => {
	// The table is the contract: a negation of the review is not a
	// requirement of the review, a requirement of another thing leaves the
	// review alone, and an affirmative requirement of the review stays a
	// requirement.
	const cases: Array<{ text: string; obligation: string }> = [
		{ text: "Owner review is not required", obligation: "optional" },
		{ text: "Owner review is not mandatory", obligation: "optional" },
		{ text: "Owner review is not needed", obligation: "optional" },
		{
			text: "You must finish the tests, and owner review is optional",
			obligation: "optional",
		},
		{
			text: "You must run the tests, and owner review is optional",
			obligation: "optional",
		},
		{
			text: "You must preserve the existing settings, and owner review is optional",
			obligation: "optional",
		},
		{
			text: "Owner review is optional but you must run the tests",
			obligation: "optional",
		},
		{
			text: "You must run the tests but owner review is optional",
			obligation: "optional",
		},
		{ text: "You must get owner review before closing", obligation: "mandatory" },
		{ text: "Owner review is required before closing", obligation: "mandatory" },
		{ text: "Owner review is required", obligation: "mandatory" },
		{ text: "Owner review must happen", obligation: "mandatory" },
		{ text: "Do not close until the owner approves", obligation: "mandatory" },
		{ text: "Close only after sign-off", obligation: "mandatory" },
		{
			text: "Keep issue open until owner and Codex review",
			obligation: "mandatory",
		},
		{
			text: "Owner review is a prerequisite to completion",
			obligation: "mandatory",
		},
		{
			text: "The issue must not be closed before the review",
			obligation: "mandatory",
		},
		{
			text: "Please review when you have time, but do not close until it is done",
			obligation: "mandatory",
		},
		{
			text: "Owner review is optional but you must get owner review",
			obligation: "ambiguous",
		},
	];

	for (const { text, obligation } of cases) {
		it(`reads "${text}" as ${obligation}`, () => {
			const result = classifyReviewObligation([text]);
			expect(result.obligation).toBe(obligation);
		});
	}

	it("reads a negated review beside an optional declaration as a courtesy", () => {
		for (const instruction of [
			"Owner review is not required.",
			"Owner review is not mandatory.",
		]) {
			const textual = classifyReviewObligation([], undefined, instruction);
			expect(textual.obligation).toBe("optional");
			expect(textual.reason).toContain("courtesy");
			const declared = classifyReviewObligation(
				["Optional owner review when convenient"],
				{ obligation: "optional", source: "Todo 1" },
				instruction,
			);
			expect(declared.obligation).toBe("optional");
		}
	});
});

describe("the assessment of an unanswered review", () => {
	it("continues authorized work when the review was optional", () => {
		const result = assessReviewFallback(facts());
		expect(result.recommendation).toBe("continue");
		expect(result.obligation).toBe("optional");
	});

	it("proposes a closure when the work is complete, validated and the issue is known", () => {
		const result = assessReviewFallback(
			facts({
				work: { available: true, state: "complete", openTodos: 0, doneTodos: 5 },
				validation: { available: true, state: "passed", missingIsAuthorized: false },
			}),
		);
		expect(result.recommendation).toBe("close_candidate");
		expect(result.evidence.issueId).toBe("pi-harness-runtime-abc");
		expect(result.evidence.validationState).toBe("passed");
		expect(result.evidence.note).toContain("no answer arrived");
	});

	it("waits for an explicit denial", () => {
		const result = assessReviewFallback(facts({ explicitDenial: true }));
		expect(result.recommendation).toBe("wait_required");
		expect(result.blockerKey).toBe("denial");
	});

	it("waits when the risk facts are unknown", () => {
		const result = assessReviewFallback(
			facts({
				risk: {
					known: false,
					requiresExplicitAuthorization: false,
					destructive: false,
					reversible: true,
					external: false,
					sensitive: false,
				},
			}),
		);
		expect(result.recommendation).toBe("wait_required");
		expect(result.blockerKey).toBe("unknown-risk");
	});

	it("waits for an action that needs an explicit approval", () => {
		const result = assessReviewFallback(
			facts({
				risk: {
					known: true,
					requiresExplicitAuthorization: true,
					destructive: false,
					reversible: true,
					external: false,
					sensitive: false,
				},
			}),
		);
		expect(result.recommendation).toBe("wait_required");
		expect(result.blockerKey).toBe("explicit-approval");
	});

	it("waits for an action that cannot be undone", () => {
		const result = assessReviewFallback(
			facts({
				risk: {
					known: true,
					requiresExplicitAuthorization: false,
					destructive: true,
					reversible: false,
					external: false,
					sensitive: false,
				},
			}),
		);
		expect(result.recommendation).toBe("wait_required");
		expect(result.blockerKey).toBe("irreversible");
	});

	it("waits for an action outside the repository and for sensitive data", () => {
		const external = assessReviewFallback(
			facts({
				risk: {
					known: true,
					requiresExplicitAuthorization: false,
					destructive: false,
					reversible: true,
					external: true,
					sensitive: false,
				},
			}),
		);
		expect(external.blockerKey).toBe("external");
		const sensitive = assessReviewFallback(
			facts({
				risk: {
					known: true,
					requiresExplicitAuthorization: false,
					destructive: false,
					reversible: true,
					external: false,
					sensitive: true,
				},
			}),
		);
		expect(sensitive.blockerKey).toBe("sensitive");
	});

	it("waits for a mandatory review", () => {
		const result = assessReviewFallback(
			facts({ reviewTexts: ["Do not close until the owner approves"] }),
		);
		expect(result.recommendation).toBe("wait_required");
		expect(result.blockerKey).toBe("mandatory-review");
	});

	it("continues the independent work when the requirement of the review is not clear", () => {
		const result = assessReviewFallback(
			facts({ reviewTexts: ["the state of the request is unknown"] }),
		);
		expect(result.recommendation).toBe("continue");
		expect(result.obligation).toBe("ambiguous");
	});

	it("does not close the issue when the requirement of the review is not clear", () => {
		const result = assessReviewFallback(
			facts({
				reviewTexts: ["the state of the request is unknown"],
				work: { available: true, state: "complete", openTodos: 0, doneTodos: 5 },
			}),
		);
		expect(result.recommendation).toBe("wait_required");
		expect(result.blockerKey).toBe("ambiguous-review");
	});

	it("waits when the task list cannot be read", () => {
		const result = assessReviewFallback(
			facts({ work: { available: false, state: "unknown", openTodos: 0, doneTodos: 0 } }),
		);
		expect(result.recommendation).toBe("wait_required");
		expect(result.blockerKey).toBe("work-unavailable");
	});

	it("waits when the validation ledger cannot be read", () => {
		const result = assessReviewFallback(
			facts({
				validation: { available: false, state: "unknown", missingIsAuthorized: false },
			}),
		);
		expect(result.recommendation).toBe("wait_required");
		expect(result.blockerKey).toBe("validation-unavailable");
	});

	it("never closes without a passed validation", () => {
		const result = assessReviewFallback(
			facts({
				work: { available: true, state: "complete", openTodos: 0, doneTodos: 5 },
				validation: { available: true, state: "failed", missingIsAuthorized: false },
			}),
		);
		expect(result.recommendation).toBe("wait_required");
		expect(result.blockerKey).toBe("validation-missing");
	});

	it("continues with the missing validation when it is authorized work", () => {
		const result = assessReviewFallback(
			facts({
				work: { available: true, state: "complete", openTodos: 0, doneTodos: 5 },
				validation: { available: true, state: "pending", missingIsAuthorized: true },
			}),
		);
		expect(result.recommendation).toBe("continue");
		expect(result.reason).toContain("validation");
	});

	it("waits when the issue of the request is unknown", () => {
		const result = assessReviewFallback(
			facts({
				issueId: undefined,
				work: { available: true, state: "complete", openTodos: 0, doneTodos: 5 },
			}),
		);
		expect(result.recommendation).toBe("wait_required");
		expect(result.blockerKey).toBe("issue-unknown");
	});

	it("waits when the remaining work is not authorized", () => {
		const result = assessReviewFallback(facts({ authorized: false }));
		expect(result.recommendation).toBe("wait_required");
		expect(result.blockerKey).toBe("unauthorized");
	});
});

describe("the note of an unanswered review", () => {
	it("names the review and the wait", () => {
		const note = unansweredReviewNote({ waitedMinutes: 5, responder: "both" });
		expect(note).toContain("owner and the reviewer");
		expect(note).toContain("5 minute");
	});
});

describe("the steers of the fallback", () => {
	it("keeps the action of the question blocked in a continuation", () => {
		const assessment = assessReviewFallback(facts());
		const steer = reviewContinuationSteer({
			assessment,
			questionText: "Should I delete the branch?",
			openTodos: 2,
		});
		expect(steer).toContain("silence is not approval");
		expect(steer).toContain("Should I delete the branch?");
		expect(steer).toContain("2 todo(s)");
	});

	it("asks for the reconciliation before a closure and names the issue", () => {
		const assessment = assessReviewFallback(
			facts({
				work: { available: true, state: "complete", openTodos: 0, doneTodos: 5 },
			}),
		);
		const steer = reviewClosureSteer({ assessment });
		expect(steer).toContain("bd close pi-harness-runtime-abc");
		expect(steer).toContain("validation ledger");
		expect(steer).toContain("Close nothing else");
	});
});

describe("the status of a recommendation", () => {
	it("names the recommendation and what happened to it", () => {
		expect(
			reviewFallbackStatusLabel({
				recommendation: "continue",
				application: "dispatched",
				reason: "the review was optional",
			}),
		).toBe("Jev: CONTINUE | requested | the review was optional");
		expect(
			reviewFallbackStatusLabel({
				recommendation: "close_candidate",
				application: "applied",
			}),
		).toBe("Jev: CLOSE | done");
		expect(
			reviewFallbackStatusLabel({
				recommendation: "wait_required",
				application: "blocked",
			}),
		).toBe("Jev: WAIT | waiting");
		expect(
			reviewFallbackStatusLabel({
				recommendation: "close_candidate",
				application: "failed",
			}),
		).toBe("Jev: CLOSE | failed");
	});
});

describe("the obligation of a review that names a prerequisite", () => {
	it("reads a prerequisite of the completion as a requirement", () => {
		const result = classifyReviewObligation([
			"Owner review is a prerequisite to completion",
		]);
		expect(result.obligation).toBe("mandatory");
		expect(result.provenance).toBe("the text of the request");
	});

	it("reads a mentioned review with an unknown requirement as ambiguous", () => {
		const result = classifyReviewObligation(["Owner review is needed"]);
		expect(result.obligation).toBe("ambiguous");
		expect(result.reason).toContain("not clear");
	});

	it("trusts a declared obligation and names its provenance", () => {
		const result = classifyReviewObligation(["Review the change"], {
			obligation: "mandatory",
			source: 'the Todo 7 declares the review obligation "mandatory"',
		});
		expect(result.obligation).toBe("mandatory");
		expect(result.provenance).toContain("Todo 7");
	});

	it("waits for a declared requirement even when the work is complete", () => {
		const result = assessReviewFallback(
			facts({
				reviewTexts: ["Review the change"],
				reviewObligation: {
					obligation: "mandatory",
					source: "the Todo 7 declares it",
				},
				work: { available: true, state: "complete", openTodos: 0, doneTodos: 5 },
			}),
		);
		expect(result.recommendation).toBe("wait_required");
		expect(result.blockerKey).toBe("mandatory-review");
	});

	it("never closes an issue whose review was only mentioned", () => {
		const result = assessReviewFallback(
			facts({
				reviewTexts: ["Owner review is needed"],
				work: { available: true, state: "complete", openTodos: 0, doneTodos: 5 },
			}),
		);
		expect(result.recommendation).toBe("wait_required");
		expect(result.blockerKey).toBe("ambiguous-review");
	});
});

describe("the reconciliation of a declared and a textual obligation", () => {
	it("never lets a declaration relax a requirement that a text states", () => {
		const result = classifyReviewObligation(
			["Owner review is required before closing"],
			{ obligation: "optional", source: 'the Todo 7 declares it "optional"' },
		);
		expect(result.obligation).toBe("mandatory");
		expect(result.reason).toContain("cannot relax");
		expect(result.provenance).toBe("the text of the request");
	});

	it("reads the instruction of the request apart from the texts", () => {
		const result = classifyReviewObligation(
			["Implement the change"],
			undefined,
			"Owner review is required before closing",
		);
		expect(result.obligation).toBe("mandatory");
		expect(result.provenance).toBe("the instruction of the request");
	});

	it("lets a declaration resolve an unclear requirement", () => {
		const result = classifyReviewObligation(["Review the change"], {
			obligation: "optional",
			source: 'the Todo 7 declares it "optional"',
		});
		expect(result.obligation).toBe("optional");
		expect(result.provenance).toContain("Todo 7");
	});

	it("lets a declaration make an unclear requirement stricter", () => {
		const result = classifyReviewObligation(["Review the change"], {
			obligation: "mandatory",
			source: 'the Todo 7 declares it "mandatory"',
		});
		expect(result.obligation).toBe("mandatory");
	});
});

describe("a validation whose plan is defective", () => {
	it("names the defect of the plan instead of a missing run", () => {
		const result = assessReviewFallback(
			facts({
				reviewTexts: ["Review the change when you have a moment"],
				work: { available: true, state: "complete", openTodos: 0, doneTodos: 5 },
				validation: {
					available: true,
					state: "unknown",
					missingIsAuthorized: false,
					planIncomplete: true,
					planIncompleteReasons: [
						"the plan requires a final tier but declares none",
					],
				},
			}),
		);
		expect(result.recommendation).toBe("wait_required");
		expect(result.blockerKey).toBe("validation-incomplete");
		expect(result.reason).toContain("requires a final tier");
	});

	it("never closes an issue whose validation plan is defective", () => {
		const result = assessReviewFallback(
			facts({
				reviewTexts: ["Review the change when you have a moment"],
				work: { available: true, state: "complete", openTodos: 0, doneTodos: 5 },
				validation: {
					available: true,
					state: "unknown",
					missingIsAuthorized: false,
					planIncomplete: true,
				},
			}),
		);
		expect(result.recommendation).toBe("wait_required");
		expect(result.blockerKey).toBe("validation-incomplete");
	});
});

 describe("independent reviewer obligations", () => {
  for (const text of [
    "Owner review is required and Codex review is optional.",
    "Codex review is optional but owner review is required.",
    "Owner review is optional and Codex review is required.",
    "Codex review is required, and owner review is optional.",
    "Owner review is required. Codex review is optional.",
    "Owner and Codex review is required.",
  ]) {
    it(text, () => {
      expect(classifyReviewObligation([text]).obligation).toBe("mandatory");
      const result = assessReviewFallback(facts({
        requestInstruction: text,
        reviewTexts: [text],
        reviewObligation: { obligation: "optional", source: "Todo 1" },
        work: { available: true, state: "complete", openTodos: 0, doneTodos: 5 },
      }));
      expect(result.recommendation).toBe("wait_required");
      expect(result.blockerKey).toBe("mandatory-review");
    });
  }
});
