/**
 * The reviewed learning workflow.
 *
 * The modules of this directory are small and each of them has one
 * boundary:
 *
 * - `evidence` reads the sanitized events of the diagnostics and turns
 *   the chains of a session into candidates,
 * - `journal` is the durable memory of the candidates, with the cursor,
 *   the deduplication and the lease,
 * - `synthesis` runs the bounded worker that writes the drafts,
 * - `drafts` validates an untrusted draft and keeps the private
 *   namespace,
 * - `review` is the queue and the decision of a named reviewer,
 * - `publication` writes a reviewed revision, reads it back, indexes it
 *   and rolls it back,
 * - `feedback` records the retrieval of a published revision and what
 *   came of it,
 * - `startup` reports the honest state of the workflow.
 */

export {
	candidatesFromEvents,
	learningFingerprint,
	normalizeSubject,
	type EvidenceOptions,
} from "./evidence.ts";
export {
	appendCandidate,
	claimBatch,
	completeBatch,
	defaultLearningDir,
	journalCandidatesPath,
	journalStatePath,
	readCandidates,
	readJournalState,
	recordRun,
	releaseLease,
	takeLease,
	writeJournalState,
	type JournalState,
} from "./journal.ts";
export {
	DEFAULT_SYNTHESIS_LIMITS,
	runSynthesis,
	type SynthesisLimits,
	type SynthesisOptions,
	type SynthesisRun,
} from "./synthesis.ts";
export {
	buildDraft,
	draftDir,
	hasFrontmatter,
	listDrafts,
	MAX_DRAFT_BODY,
	MAX_DRAFT_SUMMARY,
	MAX_DRAFT_TITLE,
	readDraft,
	validateDraft,
	writeDraft,
	type DraftInput,
} from "./drafts.ts";
export {
	decideReview,
	listApproved,
	listQueue,
	submitForReview,
	type ReviewDecisionInput,
	type ReviewOutcome,
} from "./review.ts";
export {
	indexRevision,
	publishDraft,
	readIndex,
	readPublications,
	revisionOfContent,
	rollbackPublication,
	writeIndex,
	type PublishOptions,
	type PublicationWriter,
} from "./publication.ts";
export {
	feedbackPath,
	readFeedback,
	recordRetrieval,
	usageOf,
} from "./feedback.ts";
export {
	graphAvailability,
	learningEnabled,
	learningRow,
	measureLearning,
	type LearningGraphAvailability,
	type LearningReadiness,
	type LearningRow,
	type LearningState,
} from "./startup.ts";
export type {
	DraftState,
	DraftValidation,
	LearningCandidate,
	LearningClass,
	PublicationRecord,
	RetrievalFeedback,
	SkillDraft,
} from "./types.ts";
