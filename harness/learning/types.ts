/**
 * The types of the reviewed learning workflow.
 *
 * The workflow turns the evidence of a session into a reviewed and
 * published skill. The types of this file are the vocabulary of that
 * path, and they are deliberately narrow:
 *
 *   - a candidate is an observation with a fingerprint, not a lesson,
 *   - a draft is an untrusted text with a provenance, not a skill,
 *   - a review is a decision of a named reviewer, not an approval of the
 *     model,
 *   - a publication is an immutable revision that the server read back.
 *
 * No type of this file carries a path of the machine, a credential or a
 * transcript. The evidence is a reference, and the text of a session
 * never becomes the text of a skill without a validation.
 */

/** What a candidate of the journal holds. */
export type LearningClass =
	/** A personal preference of the user. */
	| "personal"
	/** A lesson about a project. */
	| "lesson"
	/** A procedure that another agent can repeat. */
	| "skill"
	/** A defect of the runtime itself. */
	| "runtime-bug";

/** The state of a draft. */
export type DraftState =
	/** The draft waits for a review. */
	| "draft"
	/** The draft is in the review queue. */
	| "in_review"
	/** The review refused the draft. */
	| "rejected"
	/** The revision was published and read back. */
	| "published";

/** One observation of the journal. */
export interface LearningCandidate {
	/** The fingerprint of the observation. */
	candidateId: string;
	/** The kind of the observation. */
	kind: LearningClass;
	/** The bounded summary of the observation. */
	summary: string;
	/** The restricted references of the evidence. */
	evidence: string[];
	/** The session the observation comes from. */
	sessionId: string;
	/** The request the observation belongs to. */
	requestId?: string;
	/** The moment of the observation. */
	observedAt: string;
	/**
	 * Whether the evidence of the observation is complete.
	 *
	 * An incomplete chain is an unknown, not a success: a candidate
	 * without a verified outcome never becomes a lesson.
	 */
	completeness: "complete" | "incomplete";
}

/** One untrusted draft of a skill. */
export interface SkillDraft {
	/** The id of the draft. */
	draftId: string;
	/** The canonical id of the skill. */
	skillId: string;
	/** The private namespace the draft belongs to. */
	namespace: string;
	/** The state of the draft. */
	state: DraftState;
	/** The title of the skill. */
	title: string;
	/** The bounded summary of the skill. */
	summary: string;
	/** The instructions of the skill. */
	body: string;
	/** The restricted references of the evidence. */
	provenance: string[];
	/** The revision of the content of the draft. */
	revision: string;
	/** The revision the draft replaces. */
	parentRevision?: string;
	/** The moment the draft was created. */
	createdAt: string;
	/** The decision of the review, when there was one. */
	review?: {
		/** The decision of the review. */
		decision: "approved" | "rejected";
		/** The identity that decided. */
		reviewer: string;
		/** The moment of the decision. */
		at: string;
		/** The reason of the decision. */
		reason?: string;
	};
}

/** The result of the validation of a draft. */
export interface DraftValidation {
	/** True when the draft may be written and reviewed. */
	ok: boolean;
	/** The reasons why the draft was refused. */
	problems: string[];
}

/** The record of a publication. */
export interface PublicationRecord {
	/** The id of the draft that was published. */
	draftId: string;
	/** The canonical id of the skill. */
	skillId: string;
	/** The namespace the revision was written into. */
	namespace: string;
	/** The revision that was published. */
	revision: string;
	/** The state of the publication. */
	state: "staged" | "published" | "confirmed" | "failed";
	/** How the revision was written. */
	via: "graph" | "local";
	/** The reason of a failure, without a credential. */
	reason?: string;
	/** The moment of the publication. */
	at: string;
}

/** The retrieval of a published skill and what came of it. */
export interface RetrievalFeedback {
	/** The opaque id of the correlation. */
	correlationId: string;
	/** The canonical id of the skill. */
	skillId: string;
	/** The revision that was retrieved. */
	revision: string;
	/** Whether the skill was really used. */
	invoked: boolean;
	/** The bounded outcome of the use. */
	outcome?: string;
	/** The bounded correction of the user. */
	correction?: string;
	/** The moment of the retrieval. */
	at: string;
}
