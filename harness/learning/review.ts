/**
 * The review queue of the drafts.
 *
 * A draft is written by a model, so it is not published because it
 * exists: it is published because somebody read it and decided. The
 * queue of this module is that decision.
 *
 * Two rules of the plan shape the queue:
 *
 *   - the review is explicit and it names its reviewer. A model may
 *     rank and classify the candidates, but it never waives a required
 *     review, so a reviewer that is the model itself is refused.
 *   - the review and the publication are two different abilities. The
 *     review decides that a revision may be published; the publisher
 *     identity performs the publication. Neither can do the work of the
 *     other.
 */

import { listDrafts, readDraft, writeDraft } from "./drafts.ts";
import type { SkillDraft } from "./types.ts";

/** The decision of a review. */
export interface ReviewDecisionInput {
	/** The draft that is decided. */
	draftId: string;
	/** The decision of the reviewer. */
	decision: "approved" | "rejected";
	/** The name of the reviewer. */
	reviewer: string;
	/** The reason of the decision. */
	reason?: string;
}

/** What the queue answered. */
export type ReviewOutcome =
	/** The revision may be published. */
	| { state: "approved"; draft: SkillDraft }
	/** The revision stays unpublished. */
	| { state: "rejected"; draft: SkillDraft }
	/** The decision was refused. */
	| { state: "refused"; reason: string };

/**
 * The reviewers that may not waive a review.
 *
 * A model is allowed to rank the candidates and to classify them. It is
 * not allowed to be the reviewer of its own draft.
 */
const FORBIDDEN_REVIEWERS = new Set([
	"jev",
	"model",
	"auto",
	"automatic",
	"synthesis",
	"worker",
]);

/**
 * Put a draft into the queue.
 *
 * Only a draft that was never reviewed enters the queue, so a rejected
 * draft does not come back by accident.
 */
export function submitForReview(
	workspace: string,
	draftId: string,
): SkillDraft | undefined {
	const draft = readDraft(workspace, draftId);
	if (!draft) return undefined;
	if (draft.state !== "draft") return draft;
	draft.state = "in_review";
	writeDraft(workspace, draft);
	return draft;
}

/**
 * Decide a draft of the queue.
 *
 * The decision is written into the draft, so the state of a revision
 * is readable from the namespace and not only from a log.
 */
export function decideReview(
	workspace: string,
	input: ReviewDecisionInput,
): ReviewOutcome {
	const draft = readDraft(workspace, input.draftId);
	if (!draft) {
		return { state: "refused", reason: "the draft does not exist" };
	}
	if (draft.state !== "in_review") {
		return {
			state: "refused",
			reason: `the draft is ${draft.state} and waits for no review`,
		};
	}
	const reviewer = input.reviewer.trim();
	if (!reviewer) {
		return { state: "refused", reason: "the decision names no reviewer" };
	}
	if (FORBIDDEN_REVIEWERS.has(reviewer.toLowerCase())) {
		return {
			state: "refused",
			reason: "a model may not waive the review of its own draft",
		};
	}
	draft.review = {
		decision: input.decision,
		reviewer,
		at: new Date().toISOString(),
		reason: input.reason,
	};
	draft.state = input.decision === "approved" ? "draft" : "rejected";
	writeDraft(workspace, draft);
	return {
		state: input.decision === "approved" ? "approved" : "rejected",
		draft,
	};
}

/** The drafts that wait for a review. */
export function listQueue(workspace: string): SkillDraft[] {
	return listDrafts(workspace).filter((draft) => draft.state === "in_review");
}

/** The drafts that a review approved and that may be published. */
export function listApproved(workspace: string): SkillDraft[] {
	return listDrafts(workspace).filter(
		(draft) =>
			draft.state === "draft" && draft.review?.decision === "approved",
	);
}
