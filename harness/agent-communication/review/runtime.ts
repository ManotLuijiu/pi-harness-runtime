/**
 * The runtime of the outside reviews.
 *
 * A review of another vendor is a consultation with a contract: the
 * harness freezes the input, asks one worker of another family to look at
 * it, validates the answer and records what the reviewer really saw.
 *
 * The rules of the runtime:
 *
 * - The input of a review is frozen before the worker starts. The
 *   requirements, the patch and the manifest come from one capture, and
 *   the copy of the workspace that the worker reads has to hold the same
 *   content. A capture that does not match the copy is stale: it is
 *   discarded and the caller is told.
 * - The reviewer may not be a known author of the scope. A reviewer that
 *   wrote the code does not review it. A scope whose authors are unknown
 *   may be reviewed, and the review says that its independence is
 *   unverified.
 * - The review is advisory. Its findings are data: they never close a
 *   todo, they never satisfy the gate of the validation and they never
 *   approve anything.
 * - An edit of the reviewed input makes the result stale. The stale
 *   result stays for the history, and a fresh request is needed to review
 *   the changed input.
 */

import { realpathSync } from "node:fs";
import { collectScope } from "../../../packages/multi-phase-review/dist/index.js";
import type { IndexEntry } from "../../../packages/multi-phase-review/dist/scope.js";
import type { AgentCommunicationRuntime } from "../runtime.ts";
import type {
	ConsultSender,
	ConsultStatus,
	ConsultTarget,
} from "../types.ts";
import { isConsultTarget } from "../types.ts";
import {
	decideIndependence,
	AuthorshipRegistry,
	REVIEWER_FAMILIES,
	familyOfProvider,
} from "./authorship.ts";
import {
	captureScope,
	compareStagedCopy,
	deltaPatchOf,
	stagedFiles,
} from "./capture.ts";
import type { ScopeCapture } from "./capture.ts";
import {
	disposeFinding as disposeFindingOf,
	type DispositionOutcome,
	type DispositionRequest,
	type TodoMatch,
	type TodoOutcome,
	type TodoRequest,
} from "./disposition.ts";
import {
	duplicateFindingMatches,
	reviewContractInstruction,
	validateReviewReply,
} from "./contract.ts";
import type { ReviewFinding, ReviewVerdict } from "./contract.ts";
import { isTestFile, linesOfPatch, numstatOf, type ChangedFile } from "./risk.ts";
import type {
	UnreviewedPushService,
	UnreviewedPushOutcome,
	UnreviewedPushVerdict,
} from "./unreviewed-push.ts";
import { contentDigest, hashText, scopeDigest } from "./digest.ts";
import type { ScopedFileState } from "./digest.ts";
import { excludeFromReview } from "./scope-filter.ts";
import { codeDigestOfRepository } from "../../code-digest.ts";
import { splitPatchIntoParts } from "./parts.ts";
import type { PatchPart } from "./parts.ts";
import { ReviewStore, type FindingDisposition, type ReviewRecord } from "./store.ts";
import {
	decideOwnerRuleForRound,
	MAX_REVIEW_ROUNDS,
	OWNER_RULE_BRANCH,
	RoundStore,
	type OwnerRuleFinding,
	type ReleaseRecord,
	type RoundRecord,
} from "./rounds.ts";
import { roundInstruction, type RoundAnswer, type RoundFinding } from "./round-request.ts";
import type { SatisfactionDecision } from "./auto-start.ts";
import type { AgentEventInput } from "../../agent-events.ts";
import type { AvailabilityTracker } from "./availability.ts";
import { outcomeOf } from "./availability.ts";
import type { QueuedReview, ReviewQueue } from "./queue.ts";

/**
 * One chunk of the task that may be reviewed.
 */
export interface ReviewScopeChunk {
	/** The id of the chunk. */
	id: string;
	/** The files of the chunk. */
	files: string[];
}

/**
 * The state of the task of the session.
 *
 * The harness knows the task: the revision it started at, the files that
 * were already changed when it started and the chunks of its diff.
 */
export interface ReviewScopeSource {
	/** The id of the task. */
	taskId: string;
	/**
	 * The workflow of the task.
	 *
	 * The authorship of a task belongs to the task and not to the
	 * session: a session that runs a second task does not inherit the
	 * authors of the first one. A source that names no workflow falls
	 * back to the task of the session.
	 */
	workflowId?: string;
	/** The revision the task started at. */
	startRevision: string | null;
	/** The files that were already changed when the task started. */
	baselineFiles: Record<string, string>;
	/**
	 * The index of the task start: the files that were staged when the
	 * task started.
	 *
	 * The staged part of a file is measured against this snapshot, so the
	 * work that was staged before the task began is not the work of the
	 * task and stays out of the review.
	 */
	baselineIndex?: Record<string, IndexEntry>;
	/** The chunks of the task. */
	chunks: ReviewScopeChunk[];
}

/**
 * Reads the state of the task of the session.
 */
export type ReviewScopeReader = () => ReviewScopeSource | undefined;

/**
 * The scope of a review.
 */
export type ReviewScope = "chunk" | "task-diff";

/**
 * A request for a review.
 */
export interface ReviewRequest {
	/** The worker that reviews. */
	target: ConsultTarget;
	/** The scope of the review. */
	scope: ReviewScope;
	/** The chunk of the task, when the scope is a chunk. */
	chunkId?: string;
	/** The requirements of the task, as they are given to the reviewer. */
	requirements?: string;
	/**
	 * The question of this slice of the review.
	 *
	 * A reviewer that reads a diff and answers in prose drifts: the
	 * question names what the slice has to answer, so the answer is about
	 * the slice and not about the change in general.
	 */
	question?: string;
	/**
	 * The checkpoint the reviewer is asked for.
	 *
	 * The checkpoint is a short note of what the reviewer has read and
	 * what it has not. A reviewer that ran out of time leaves a
	 * checkpoint, and the checkpoint is what a fresh session reads before
	 * it reviews the scope that is still open.
	 */
	checkpoint?: string;
	/** How long the reviewer may take. */
	timeoutMs?: number;
	/** The canonical absolute path of the workspace of the reviewer. */
	workspace: string;
	/** Who asks. */
	sender: ConsultSender;
	/**
	 * The provider of the model that asks for the review.
	 *
	 * The provider is the one of the turn that asks: the model that
	 * runs the turn is the model that may have written the change. A
	 * request without a provider keeps the family that the runtime
	 * knows, which may be the family of an earlier turn.
	 */
	provider?: string;
	/**
	 * Is the review started by the harness itself?
	 *
	 * A review that the harness starts by itself only reads code that
	 * nobody read yet: the code of a task that was reviewed already and
	 * did not change since is not reviewed again, and the rounds of the
	 * task are not spent on it. A review that the agent asks for by hand
	 * is the decision of the agent, and the harness does not refuse it.
	 */
	automatic?: boolean;
	/**
	 * Does the request come from the queue of the reviews that wait?
	 *
	 * The queue knows when the reviewer is back: an entry with a known
	 * time of the return runs when that time has passed, and an entry
	 * without one runs after a bounded wait. The queue has already made
	 * that decision, so the old fact of the availability does not refuse
	 * the review again. The other rules of an automatic review still
	 * hold: only Codex runs by itself, and code that was reviewed
	 * already is not reviewed again.
	 */
	queued?: boolean;
}

/**
 * Why a review did not start.
 *
 * - `request`: the request itself may not run (an unknown reviewer, a
 *   workspace that is not a path).
 * - `scope`: the subject of the request is gone (the task, the chunk or
 *   the change that was to be reviewed).
 * - `author`: the reviewer wrote the code of the scope, so it may not
 *   review it.
 * - `rounds`: the task had its three rounds, and the rule of the owner
 *   decides now.
 * - `capture`: the change of the scope could not be read.
 * - `satisfaction`: the writer is not satisfied with its own work yet.
 * - `reviewer`: the reviewer is not available.
 * - `reviewed`: the code of the scope was reviewed already and did not
 *   change since, so the review has nothing left to do.
 */
export type ReviewRefusalKind =
	| "request"
	| "scope"
	| "author"
	| "rounds"
	| "capture"
	| "satisfaction"
	| "reviewer"
	| "reviewed"
	| "unknown";

/**
 * The refusals that never pass by themselves.
 *
 * A refusal of this group waits for the owner: the request may not run
 * again, and the entry of the queue keeps the words of the refusal
 * instead of disappearing.
 */
const PERMANENT_REFUSALS: ReadonlySet<ReviewRefusalKind> = new Set([
	"request",
	"scope",
	"author",
	"rounds",
]);

/**
 * Are two workspaces the same directory?
 *
 * The path of the session is canonical, and the path of a queued entry
 * is canonical too. The comparison still resolves a link, so that two
 * names of one directory are one workspace.
 */
function sameWorkspace(left: string, right: string): boolean {
	const a = (left ?? "").trim();
	const b = (right ?? "").trim();
	if (a.length === 0 || b.length === 0) return false;
	if (a === b) return true;
	try {
		return realpathSync(a) === realpathSync(b);
	} catch {
		return false;
	}
}

/**
 * The result of a request for a review.
 */
export interface ReviewStart {
	/** The id of the job. It is the id of the consultation. */
	jobId: string;
	/** The state of the job. */
	status: ConsultStatus | "refused";
	/** The record of the review, when it started. */
	record?: ReviewRecord;
	/** Why the review did not start. */
	diagnostic?: string;
	/** What kind of refusal it was. */
	refusal?: ReviewRefusalKind;
}

/**
 * The options of the runtime of the reviews.
 */
export interface ReviewRuntimeOptions {
	/** The runtime of the consultations. */
	consult: AgentCommunicationRuntime;
	/** The store of the reviews. */
	store: ReviewStore;
	/** The registry of the authorship. */
	authors: AuthorshipRegistry;
	/** Reads the state of the task of the session. */
	scope: ReviewScopeReader;
	/**
	 * The digest of the code of the workspace.
	 *
	 * The decision of the satisfaction is a fact of a moment: the code
	 * that changed after the decision is not the code the decision was
	 * made of. The runtime reads the digest of the code now and refuses
	 * a review of a code that the decision does not know.
	 */
	/**
	 * The digest of the code of the workspace, when the caller reads it.
	 *
	 * The digest is unknown when the code cannot be read, and an unknown
	 * digest is never the digest of the code that was validated.
	 */
	codeDigest?: () => string | undefined;
	/**
	 * The workspace of the session.
	 *
	 * The file of the queue is shared by the sessions of the machine: a
	 * queued review of another task or of another workspace waits for its
	 * own session. The runtime compares the workspace of the entry with
	 * the workspace of the session before it runs anything.
	 */
	workspace?: () => string | undefined;
	/** The family of the model of the session, when it is known. */
	sessionFamily?: () => string | undefined;
	/** The log of the runtime. */
	log?: (message: string) => void;
	/** The clock. */
	now?: () => number;
	/** How long a review may take. */
	defaultTimeoutMs?: number;
	/** How long a tool call waits for the review. */
	defaultWaitMs?: number;
	/**
	 * How many characters of the patch go to the reviewer.
	 *
	 * A patch that does not fit is cut, and the reviewer is told that it
	 * is cut: a reviewer that does not know that it reads half a patch
	 * would report a coverage it does not have.
	 */
	patchLimit?: number;
	/**
	 * The gate the verdict of the reviewer reaches.
	 *
	 * The runtime does not know the blackboard of the write review and
	 * the blackboard does not know the runtime: the runtime hands the
	 * verdict over and the caller writes it to the gate.
	 *
	 * The verdict is copied, never chosen: it is the verdict of the
	 * reviewer, and it is only handed over when the review finished,
	 * carries a payload and is not stale. A stale review is about
	 * something that is not there any more.
	 */
	gate?: (verdict: ReviewVerdict, meta: ReviewVerdictMeta) => void;
	/**
	 * The state of the rounds of the tasks.
	 *
	 * The store counts the rounds of a task and refuses a fourth one.
	 * The runtime asks it for the number of the next round, and it builds
	 * the question of the round from the round before it.
	 */
	rounds?: RoundStore;
	/**
	 * The gate the release by the rule of the owner reaches.
	 *
	 * A release is not an approval: the reviewer did not approve the
	 * code, the rule of the owner allowed it after the third round. The
	 * runtime hands the release over and the caller writes it to the
	 * gate beside the verdict of the reviewer, never as one.
	 */
	ownerRelease?: (release: ReleaseRecord) => void;
	/**
	 * The gate of the satisfaction.
	 *
	 * When the gate is on, a review is only started when the writer is
	 * satisfied with its own work. The decision is set by the session
	 * (`setSatisfaction`), and a task whose decision was never read is
	 * not satisfied: the review starts by itself, and the agent does not
	 * call the reviewer in between.
	 */
	enforceSatisfaction?: boolean;
	/**
	 * The events of the rounds.
	 *
	 * The event is a fact about the work: it goes to the channels of the
	 * machine, and it never approves, releases or pushes anything. A
	 * channel that fails does not stop the review: the emitter keeps the
	 * event for later.
	 */
	events?: (event: AgentEventInput) => void | Promise<void>;
	/**
	 * The availability of the workers.
	 *
	 * A worker that could not run twice is not available: the review of
	 * the task waits in the queue, and it runs when the worker is back.
	 */
	availability?: AvailabilityTracker;
	/**
	 * The queue of the reviews that could not run.
	 *
	 * The queue is a file outside the repository: a restart does not
	 * lose it, and the reviews that wait run oldest first.
	 */
	queue?: ReviewQueue;
	/**
	 * The service of an unreviewed push.
	 *
	 * When the reviewer is away for more than six hours, or the time of
	 * its return is unknown, the service decides whether the change may
	 * go to `develop` without a reviewer. The service reads the world
	 * and decides, the runtime asks it, and the runtime never pushes:
	 * the push of a change is the work of the caller that owns the
	 * commit.
	 */
	unreviewedPush?: UnreviewedPushService;
}

/**
 * What the gate learns about a verdict.
 */
export interface ReviewVerdictMeta {
	/** The job of the review the verdict comes from. */
	jobId: string;
	/** The digest of the code the verdict is about. */
	digest: string;
	/** The words of the reviewer. */
	message?: string;
	/**
	 * The scope of the review the verdict comes from.
	 *
	 * The scope tells the reader of the gate how far the verdict
	 * reaches: an approval of a part of the task is not an approval of
	 * the whole task.
	 */
	scopeId?: string;
	/**
	 * The files the review read.
	 *
	 * The files are the code the verdict is about, so the reader of the
	 * gate can tell whether the code of the build is still the code of
	 * the approval.
	 */
	files?: string[];
}

/**
 * The longest patch that goes to a reviewer.
 */
export const DEFAULT_PATCH_LIMIT = 120_000;

/**
 * How long a review may take.
 */
export const DEFAULT_REVIEW_TIMEOUT_MS = 300_000;

/**
 * The outcome of a review, as the consultation tells it.
 *
 * The outcome is a subset of the result of a consultation: a review that
 * failed before the worker answered has no model, no exit code and no
 * workspace.
 */
interface ReviewOutcome {
	/** The state of the job. */
	status: ConsultStatus;
	/** The answer of the worker, when it answered. */
	answer: string;
	/**
	 * Was the output of the worker cut off?
	 *
	 * An answer that was cut off is not the answer of the worker: it may
	 * hold a whole payload by chance, and a cut answer is never a
	 * review.
	 */
	truncated?: boolean;
	/** The id that ties the answer to the request. */
	correlationId?: string;
	/** The worker that answered. */
	target?: ConsultTarget;
	/** The model that answered, when the worker named it. */
	model?: string;
	/** A short reason, when there is one. */
	diagnostic?: string;
	/** How long the worker took. */
	durationMs?: number;
	/**
	 * Did the harness fail the review instead of the worker?
	 *
	 * A failure of the harness - the input of the review was stale, for
	 * example - says nothing about the worker: the worker was never
	 * asked. The availability of the worker is not read from such a
	 * failure, and the counter of the failures of the worker does not
	 * move.
	 */
	harnessFailure?: boolean;
}

/**
 * The part of a request that chooses a scope.
 *
 * The scope of a review is a piece of the task: a chunk of it or the
 * whole diff of it.
 */
interface ReviewScopeSelection {
	/** The kind of the scope. */
	scope: "chunk" | "task-diff";
	/** The chunk of the task, when the scope is a chunk. */
	chunkId?: string;
	/** The workspace the task lives in. */
	workspace: string;
}

/**
 * Do two lists of files hold the same files?
 *
 * The order of the files does not matter for the scope of a review: the
 * scope is a set of files.
 */
/**
 * The words of the end of a round.
 *
 * The words are plain, and they say what happened: the verdict of the
 * reviewer and the number of the findings that are open. A review that
 * did not finish is not a verdict, and the words say so.
 */
function summaryOfRound(record: ReviewRecord): string {
	if (record.stale) {
		return "The review of the change of the task is stale: the code changed while the reviewer read it.";
	}
	if (record.status !== "completed" || !record.payload) {
		return `The review of the change of the task did not finish: ${record.diagnostic ?? record.status}.`;
	}
	const findings = record.payload.findings.length;
	if (record.payload.verdict === "approved") {
		return "The reviewer approved the change of the task.";
	}
	if (record.payload.verdict === "blocked") {
		return "The reviewer could not review the change of the task.";
	}
	return `The reviewer asked for a change: ${findings} finding(s) are open.`;
}

function sameFiles(a: readonly string[], b: readonly string[]): boolean {	if (a.length !== b.length) return false;
	const left = [...a].sort();
	const right = [...b].sort();
	return left.every((file, index) => file === right[index]);
}

/**
 * The scope of a round of a review.
 *
 * The first round of a task reads the whole change of the task. A later
 * round reads only the change since the round before it: the files whose
 * content changed and the patch of those files. A round that reads the
 * whole change again finds new things every time and never ends.
 *
 * The scope is resolved once per round: the parts of a split change read
 * the same scope, and the baseline of the round is the round before it and
 * never a part of the round that is running.
 */
interface ReviewRoundScope {
	/** The files of the round. */
	files: string[];
	/** The patch of the files of the round, one entry per file. */
	entries: { path: string; text: string }[];
	/** The manifest of the change of the round. */
	manifest: string[];
	/** The instruction of the round. It carries no patch. */
	instruction: string;
	/** Whether the round reads a change since the round before it. */
	later: boolean;
	/**
	 * The findings of the earlier rounds: the id of the finding and the
	 * file it was about.
	 *
	 * A later round carries those findings forward and judges them
	 * again, and the file of such a finding is often not in the change
	 * of the later round. The id and the file say that the reviewer
	 * judged a finding that an earlier round read: the file is part of
	 * the identity, because the ids of the findings of the different
	 * rounds may collide.
	 */
	priorFindings: { id: string; path: string }[];
}

/**
 * The context of a running review.
 */
interface ReviewContext {
	/** The state of the task. */
	source: ReviewScopeSource;
	/** The workspace of the reviewer. */
	workspace: string;
	/** The scope of the review. */
	scopeId: string;
	/** The files of the scope. */
	scopeFiles: string[];
	/** The digest of the captured content. */
	contentDigest: string;
	/** The requirements of the task. */
	requirements: string;
	/** The question of this slice of the review. */
	question?: string;
	/** The checkpoint the reviewer is asked for. */
	checkpoint?: string;
	/** The capture of the scope. */
	captureFiles: string[];
	/**
	 * The scope of the round.
	 *
	 * The first round reads the whole change of the task. A later round
	 * reads only the change since the round before it, and this is the
	 * scope of that change: the files it names and the patch of those
	 * files.
	 */
	roundScope: ReviewRoundScope;
	/**
	 * The copy of the workspace the reviewer reads.
	 *
	 * The path is taken when the worker starts: the copy exists then, and
	 * a worker that finishes right away does not take the copy away
	 * before the capture was compared with it.
	 */
	stagedPath?: string;
	/** The timeout of the request, in milliseconds. */
	timeoutMs: number;
	/**
	 * The files of the scope whose patch was delivered.
	 *
	 * A review is a review of the patch that was sent: a finding about a
	 * file whose patch was cut away is a finding about a change the
	 * reviewer did not read.
	 */
	deliveredFiles: string[];
	/**
	 * The files of the scope whose patch was not delivered.
	 *
	 * A finding about one of them is a finding about a change the
	 * reviewer did not read.
	 */
	undeliveredFiles?: string[];
	/**
	 * The paths of the scope that the policy of the consultation held
	 * back.
	 *
	 * The content of those paths was not read and not sent, so their
	 * change was not reviewed. The record names them.
	 */
	withheld: string[];
	/**
	 * The files of the scope whose change was not shown as text.
	 *
	 * A file that is not text cannot be shown as a difference of lines,
	 * so the change of such a file was never shown to the reviewer.
	 */
	notTextFiles: string[];
	/**
	 * The part of the change that this job carries.
	 *
	 * A change whose patch does not fit the limit is split into parts,
	 * and every part is a review of its own.
	 */
	part?: { index: number; total: number };
	/**
	 * The parts of the change that follow this one.
	 *
	 * The parts are reviewed one after the other: the machine allows one
	 * worker of a vendor at a time.
	 */
	remainingParts?: PatchPart[];
	/**
	 * The capture of the scope.
	 *
	 * The parts that follow read the same capture: the change is
	 * captured once, and the capture is the input of every part.
	 */
	capture?: Awaited<ReturnType<typeof captureScope>>;
	/** The session that asked for the review. */
	sender: ConsultSender;
	/** The worker that reviews. */
	target: ConsultTarget;
	/** The number of the round of the task. */
	round?: number;
	/**
	 * The attempt of the round.
	 *
	 * A round may be tried again: a review that failed does not use a
	 * round, so the next try has the same number. The attempt tells the
	 * tries of the same round apart, so that the verdict of a round is
	 * the verdict of its last try and not the verdict of every try.
	 */
	attempt?: string;
	/**
	 * The files of the scope that a review does not read.
	 */
	excludedFiles?: string[];
}

/**
 * The runtime of the outside reviews.
 */
/**
 * The snapshot of the index of the task start, for a capture.
 *
 * The snapshot of the index is the state of the index when the task
 * started: the staged part of a file is measured against it, and the work
 * that was staged before the task began is not the work of the task.
 *
 * The snapshot of the task is used while the session is on that task,
 * and the snapshot of the record is the fallback for a review of another
 * task.
 */
function indexSnapshotOf(
	source: ReviewScopeSource | undefined,
	record: ReviewRecord,
	sameTask: boolean,
): { baselineIndex?: Record<string, IndexEntry> } {
	const snapshot = sameTask ? source?.baselineIndex : record.baselineIndex;
	return snapshot ? { baselineIndex: snapshot } : {};
}

/**
 * The whole attempt of a review.
 *
 * A change that is too large for one review is split into parts, and
 * every part is a review of its own. The caller that asked for the
 * review wants the verdict of the whole attempt: the verdict of the
 * first part says nothing about the parts that follow it.
 *
 * The parts stay the durable truth in the store. The attempt is the
 * answer that the caller reads, and every finding keeps the job of the
 * part that named it, so that a repair can be recorded against the part
 * that named it.
 */
export interface ReviewAttempt {
	/** The job the caller asked for. */
	jobId: string;
	/** The task of the attempt. */
	taskId: string;
	/** The scope of the attempt. */
	scopeId: string;
	/** The round of the attempt, when it has one. */
	round?: number;
	/** The try of the round, when it has one. */
	attempt?: string;
	/** The state of the attempt: "completed" when every part is over. */
	status: string;
	/** The verdict of the whole attempt. */
	verdict: ReviewVerdict;
	/** The summary of the attempt. */
	summary: string;
	/** The parts of the attempt, in the order of the change. */
	parts: ReviewRecord[];
	/** The findings of every part, each with the job that named it. */
	findings: { jobId: string; finding: ReviewFinding }[];
	/** The files that every part covered. */
	coveredFiles: string[];
	/** The files that no part covered. */
	undeliveredFiles: string[];
}

export class ReviewRuntime {
	private readonly consult: AgentCommunicationRuntime;
	private readonly store: ReviewStore;
	private readonly authors: AuthorshipRegistry;
	private readonly scope: ReviewScopeReader;
	/** The digest of the code of the workspace, when the caller reads it. */
	private readonly codeDigest?: () => string | undefined;
	private readonly workspace?: () => string | undefined;
	private readonly sessionFamily?: () => string | undefined;
	private readonly log: (message: string) => void;
	private readonly now: () => number;
	private readonly defaultTimeoutMs: number;
	private readonly defaultWaitMs: number;
	private readonly patchLimit: number;
	/** The gate the verdict of the reviewer reaches. */
	private readonly gate?: (verdict: ReviewVerdict, meta: ReviewVerdictMeta) => void;
	/** The state of the rounds of the tasks. */
	private readonly rounds?: RoundStore;
	/**
	 * The gate the release by the rule of the owner reaches.
	 *
	 * The release is a decision of the rule of the owner and not a
	 * verdict of the reviewer, so it has a gate of its own.
	 */
	private readonly ownerRelease?: (release: ReleaseRecord) => void;
	/**
	 * The events of the rounds.
	 *
	 * The event goes to the channels of the machine, and a channel that
	 * fails does not stop the review: the emitter keeps the event.
	 */
	private readonly events?: (event: AgentEventInput) => void | Promise<void>;
	/**
	 * The availability of the workers.
	 */
	private readonly availability?: AvailabilityTracker;
	/**
	 * The queue of the reviews that could not run.
	 */
	private readonly queue?: ReviewQueue;
	/**
	 * The entries of the queue that a review of this session runs.
	 *
	 * A review that came out of the queue is not forgotten when it
	 * fails: it goes back into the queue, so that the reviewer that is
	 * still away does not lose the review of the task. The id of the
	 * entry is the id of the request, so the entry that comes back is
	 * the same one and not a copy of it.
	 */
	private readonly queuedJobs = new Map<string, string>();
	/**
	 * The decision of the satisfaction, per task.
	 *
	 * The decision is a fact of the session: the session reads the work
	 * items, the validation and the code, and it writes the decision
	 * here. The runtime reads it before it starts a review.
	 */
	private readonly satisfaction = new Map<string, SatisfactionDecision>();
	/** Whether a review without a decision is refused. */
	private readonly enforceSatisfaction: boolean;
	/** The context of the reviews that run right now. */
	private readonly contexts = new Map<string, ReviewContext>();
	/**
	 * The service of an unreviewed push.
	 */
	private readonly unreviewedPush?: UnreviewedPushService;
	/**
	 * The tasks the owner was asked about.
	 *
	 * One question per task is enough: the owner decides once, and the
	 * task does not ask again while it waits for that answer.
	 */
	private readonly ownerQuestions = new Set<string>();
	/**
	 * The requirements of every scope that was reviewed.
	 *
	 * The digest of the requirements is kept, not the requirements: a
	 * review that is asked again with other requirements is about another
	 * input, and the older review of that scope is stale.
	 */
	/**
	 * The requirements of every scope the session reviewed.
	 *
	 * The time of the requirements is kept with them: the requirements
	 * that are known now are the ones of the newest review of the scope,
	 * in this session or in another one.
	 */
	private readonly requirementsByScope = new Map<
		string,
		{ digest: string; at: number }
	>();

	constructor(options: ReviewRuntimeOptions) {
		this.consult = options.consult;
		this.store = options.store;
		this.authors = options.authors;
		this.scope = options.scope;
		this.codeDigest = options.codeDigest;
		this.workspace = options.workspace;
		this.sessionFamily = options.sessionFamily;
		this.log = options.log ?? (() => {});
		this.now = options.now ?? Date.now;
		this.defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_REVIEW_TIMEOUT_MS;
		this.defaultWaitMs = options.defaultWaitMs ?? this.defaultTimeoutMs;
		this.patchLimit = options.patchLimit ?? DEFAULT_PATCH_LIMIT;
		this.gate = options.gate;
		this.rounds = options.rounds;
		this.ownerRelease = options.ownerRelease;
		this.enforceSatisfaction = options.enforceSatisfaction === true;
		this.events = options.events;
		this.availability = options.availability;
		this.queue = options.queue;
		this.unreviewedPush = options.unreviewedPush;
	}

	/**
	 * The words of an absence of a reviewer.
	 *
	 * The reason names the reviewer and what the machine said about it.
	 */
	private absenceDiagnostic(target: string, detail?: string): string {
		const base = `the reviewer ${target} is not available`;
		return detail ? `${base}: ${detail}` : base;
	}

	/**
	 * The summary of an absence of a reviewer.
	 */
	private absenceSummary(
		target: string,
		decision: UnreviewedPushVerdict,
	): string {
		const reasons = decision.reasons.join("; ");
		return `The reviewer ${target} is not available: the change may go to develop without a review. ${reasons}`;
	}

	/**
	 * The changed files of a change, as the classifier of the risk reads
	 * them.
	 *
	 * The files are the files of the capture and the files that the
	 * scope left out: a lock file is a change of the dependencies of the
	 * machine, and the rules of the risk see every file of the change.
	 * The files that were left out are named with their path alone: they
	 * do not count for the size of the change.
	 *
	 * A test file carries the lines of the change: the rules of the risk
	 * read them to see whether the change weakened the test, and a test
	 * without its lines cannot be shown to be safe.
	 */
	private changedFilesOf(
		capture: {
			files: ScopedFileState[];
			patches?: { path: string; text: string }[];
		},
		excluded: readonly string[] = [],
	): ChangedFile[] {
		const textByPath = new Map(
			(capture.patches ?? []).map((entry) => [entry.path, entry.text]),
		);
		return [
			...capture.files.map((file) => {
				const entry: ChangedFile = {
					path: file.path,
					status: file.kind,
					added: file.additions,
					removed: file.deletions,
				};
				if (isTestFile(file.path)) {
					const lines = linesOfPatch(textByPath.get(file.path) ?? "");
					entry.addedLines = lines.added;
					entry.removedLines = lines.removed;
					entry.linesKnown = true;
				}
				return entry;
			}),
			...excluded.map((path) => ({ path })),
		];
	}

	/**
	 * The changed files of a review that is on record.
	 *
	 * The files of the scope are the files of the change the review was
	 * about, and the files that the scope left out are part of it too:
	 * the rules of the risk see every file of them.
	 *
	 * The counts of the lines are read from the candidate diff: a file
	 * whose size nobody read leaves the size of the change unknown, and
	 * an unknown change is dangerous.
	 */
	private changedFilesOfRecord(record: ReviewRecord): ChangedFile[] {
		const scope = record.scopeFiles ?? [];
		const counts = record.workspace
			? numstatOf(record.workspace, record.baselineRevision ?? null, scope)
			: new Map<string, { added: number; removed: number }>();
		return [
			...scope.map((path) => {
				const count = counts.get(path);
				return {
					path,
					...(count ? { added: count.added, removed: count.removed } : {}),
				};
			}),
			...(record.excludedFiles ?? []).map((path) => ({ path })),
		];
	}

	/**
	 * Authorize a push of a commit without a reviewer.
	 *
	 * The runtime never pushes: the caller that owns the commit pushes
	 * it, and it confirms that the push happened. The service decides
	 * and records, so the record of the push is made of the same reading
	 * of the world as the decision.
	 */
	authorizeUnreviewedPush(request: {
		/** The todo the change belongs to. */
		todoId: string;
		/** The commit the caller pushes. */
		commit: string;
		/** The branch the push goes to. */
		target?: string;
		/** Why the reviewer was not available. */
		reason: string;
		/** The changed files, when the caller knows them. */
		files?: readonly ChangedFile[];
		/** The time the reviewer is back, when the machine named one. */
		backAt?: string;
	}): UnreviewedPushOutcome {
		const service = this.unreviewedPush;
		if (!service) {
			return {
				kind: "refused",
				reasons: [
					"the service of an unreviewed push is not registered: the push does not go without a reviewer",
				],
			};
		}
		const outcome = service.authorize({
			todoId: request.todoId,
			target: request.target ?? "develop",
			reason: request.reason,
			commit: request.commit,
			files: request.files ?? [],
			...(request.backAt ? { backAt: request.backAt } : {}),
		});
		if (outcome.kind === "authorized") {
			this.log(
				`[review] the push ${outcome.record.commit} of ${request.todoId} is authorized without a reviewer`,
			);
		}
		return outcome;
	}

	/**
	 * Confirm that the push of a commit happened.
	 *
	 * The confirmation is the fact that the push happened: a push that
	 * failed leaves a pending record, and a pending record is never a
	 * release.
	 */
	confirmUnreviewedPush(commit: string): boolean {
		const service = this.unreviewedPush;
		if (!service) return false;
		const state = service.records();
		for (const record of state) {
			if (record.commit !== commit) continue;
			if (service.confirm(record)) return true;
		}
		return false;
	}

	/**
	 * The decision of the machine about an unreviewed push.
	 *
	 * The service reads the world and decides. The runtime asks it and
	 * keeps the answer: a decision is not a push, and the runtime never
	 * pushes.
	 */
	private unreviewedDecisionOf(
		todoId: string,
		reason: string,
		backAt: string | undefined,
		files: readonly ChangedFile[],
	): UnreviewedPushVerdict | undefined {
		const service = this.unreviewedPush;
		if (!service) return undefined;
		return service.decide({
			todoId,
			target: "develop",
			reason,
			files,
			...(backAt ? { backAt } : {}),
		});
	}

	/**
	 * The owner decides about a change that may not go.
	 *
	 * One question per task is enough: the owner decides once, and the
	 * task does not ask again while it waits for that answer.
	 */
	private askOwner(
		todoId: string,
		reason: string,
		decision: UnreviewedPushVerdict,
	): void {
		if (this.ownerQuestions.has(todoId)) return;
		this.ownerQuestions.add(todoId);
		this.log(
			`[review] the change of ${todoId} waits for the owner: ${reason}`,
		);
		this.emit({
			kind: "owner-question",
			todo: todoId,
			summary: `The reviewer is not available and the change may not go without a reviewer: ${reason}. ${decision.reasons.join("; ")}`,
			needsOwner: true,
		});
	}

	/**
	 * The decision of the satisfaction of a task.
	 *
	 * The session writes the decision after it read the facts, and the
	 * runtime asks it before it starts a review. A decision of another
	 * task says nothing about this one.
	 */
	setSatisfaction(taskId: string, decision: SatisfactionDecision): void {
		this.satisfaction.set(taskId, decision);
	}

	/**
	 * The decision of the satisfaction of a task, when there is one.
	 */
	satisfactionOf(taskId: string): SatisfactionDecision | undefined {
		return this.satisfaction.get(taskId);
	}

	/**
	 * The registry of the authorship.
	 *
	 * The write lane of the consultation records the files that a worker
	 * of another vendor wrote into this registry, so a review knows that
	 * the worker may not review its own work.
	 */
	get authorsRegistry(): AuthorshipRegistry {
		return this.authors;
	}

	/**
	 * Record the disposition of a finding of a review.
	 *
	 * The runtime owns the store of the reviews, so the disposition of a
	 * finding is asked of the runtime. The list of the session is asked
	 * by the caller: the harness writes the item of repair of a
	 * confirmed finding and never closes anything.
	 */
	async disposeFinding(
		request: DispositionRequest,
		createTodo: (todo: TodoRequest) => Promise<TodoOutcome>,
		findTodo?: (
			subjects: readonly string[],
			issueKey: string,
		) => Promise<TodoMatch | undefined>,
	): Promise<DispositionOutcome> {
		// The input of the review may have changed after it was captured:
		// a repair is work for the code of today, and a review that does
		// not describe the code of today may not create that work.
		//
		// A review that was marked stale stays stale: the input of it
		// changed after it was captured, and that does not change again.
		const record = this.store.read(request.jobId);
		const context = this.contexts.get(request.jobId);
		const stale = record
			? this.isStale(request.jobId, context, record)
			: false;
		return disposeFindingOf({
			store: this.store,
			request,
			createTodo,
			findTodo,
			stale,
			// The disposition waits for the list of the session, and the
			// input of the review may change while it waits: the
			// freshness is read again before the item of repair is
			// written.
			freshness: () => {
				const current = this.store.read(request.jobId);
				if (!current) return true;
				return (
					current.stale === true ||
					this.isStale(request.jobId, context, current)
				);
			},
			now: this.now,
		});
	}

	/**
	 * The dispositions of the findings of a review.
	 *
	 * The reader of a review wants to know which of its findings the
	 * agent already decided about: a finding that holds an item of
	 * repair must not be worked on a second time.
	 */
	dispositionsOf(jobId: string): FindingDisposition[] {
		return this.store
			.dispositions()
			.filter((disposition) => disposition.jobId === jobId);
	}

	/**
	 * Start a review.
	 *
	 * The review is refused when it may not run: a reviewer that wrote the
	 * scope may not review it, an empty scope has nothing to review, and
	 * a scope that does not exist may not be reviewed.
	 */
	start(request: ReviewRequest): ReviewStart {
		if (!isConsultTarget(request.target)) {
			return this.refuse(
				request,
				`unknown reviewer "${String(request.target)}"`,
				"request",
			);
		}
		const workspace = (request.workspace ?? "").trim();
		if (!workspace.startsWith("/")) {
			return this.refuse(request, "the workspace must be an absolute path", "request");
		}
		const source = this.scope();
		if (!source) {
			return this.refuse(request, "the task of the session is not known", "scope");
		}
		const resolved = this.resolveScope(source, request);
		if ("error" in resolved) {
			return this.refuse(request, resolved.error, "scope");
		}
		// The number of the round of this task. A task may have three
		// rounds, and a fourth one is refused: the rule of the owner
		// decides after the third round.
		const round = this.rounds?.nextRound(source.taskId);
		if (this.rounds && round === null) {
			// The task had its three rounds. The rule of the owner
			// decides now, and it decides once for the task.
			this.applyOwnerRule(source.taskId);
			return this.refuse(
				request,
				this.rounds.refuseRound(source.taskId).reason,
				"rounds",
			);
		}
		// The gate of the satisfaction: the reviewer of another vendor
		// reads the change only after the writer is satisfied with its own
		// work. A task whose decision was never read is not satisfied.
		const satisfaction = this.satisfaction.get(source.taskId);
		if (!satisfaction && this.enforceSatisfaction) {
			return this.refuse(
				request,
				"the satisfaction of the task was not read yet: the review starts by itself when the work is done",
				"satisfaction",
			);
		}
		if (satisfaction && !satisfaction.satisfied) {
			return this.refuse(
				request,
				`the writer is not satisfied yet: ${satisfaction.reason}`,
				"satisfaction",
			);
		}
		// The decision of the satisfaction is a fact of a moment: a code
		// that changed after it is not the code the decision was made of.
		// The review reads the code of the moment, so it may not read a
		// code that the writer has changed since the decision.
		if (satisfaction?.codeDigest) {
			const current = this.codeDigest?.() ?? codeDigestOfRepository(workspace);
			if (current !== satisfaction.codeDigest) {
				return this.refuse(
					request,
					"the code changed after the decision of the satisfaction: the decision is read again",
					"satisfaction",
				);
			}
		}
		const capture = captureScope(workspace, resolved.files, {
			baselineFiles: source.baselineFiles,
			baselineRevision: source.startRevision,
			...(source.baselineIndex ? { baselineIndex: source.baselineIndex } : {}),
		});
		if (capture.problems.length > 0) {
			// A capture that could not read a file of the scope is a
			// partial capture: the patch would be partial, and a digest
			// may not bind a partial patch as if it were the whole.
			return this.refuse(
				request,
				`the change of the scope could not be read: ${capture.problems.join("; ")}`,
				"capture",
			);
		}
		const requirements = (request.requirements ?? "").trim();
		// The review that the harness starts by itself reads code that
		// nobody read yet: the code of a task that was reviewed already
		// and did not change since is not reviewed again, and the rounds
		// of the task are not spent on it. A reviewer that is away takes
		// the review into the queue, and the review runs when the
		// reviewer is back.
		if (request.automatic) {
			// The harness starts Codex by itself. Claude is started by the
			// owner alone, so an automatic request for Claude never runs.
			if (request.target !== "codex") {
				return this.refuse(
					request,
					`the reviewer ${request.target} is started by the owner and not by the harness`,
					"request",
				);
			}
			const state = this.availability?.of(request.target);
			if (state?.unavailable === true && !request.queued) {
				const reason = this.absenceDiagnostic(request.target, state.detail);
				const decision = this.unreviewedDecisionOf(
					source.taskId,
					reason,
					state.backAt,
					this.changedFilesOf(capture, resolved.excluded),
				);
				if (decision && !decision.queued && !decision.allowed) {
					// The conditions of the owner are not met: the owner
					// decides about the change, and the task goes on.
					this.askOwner(source.taskId, reason, decision);
					return this.refuse(
						request,
						`${reason}: the owner decides`,
						"reviewer",
					);
				}
				if (decision && !decision.queued && decision.allowed) {
					// The change may go to develop without a reviewer. The
					// runtime does not push: the caller that owns the commit
					// pushes it, and the service records the push.
					this.log(
						`[review] the change of ${source.taskId} may go to develop without a review: ${reason}`,
					);
					return this.refuse(
						request,
						`${reason}: the change may go to develop without a review`,
						"reviewer",
					);
				}
				const queued = this.queue
					? this.queue.add({
							taskId: source.taskId,
							target: request.target,
							scope: resolved.scopeId === "task-diff" ? "task-diff" : "chunk",
							...(resolved.scopeId !== "task-diff"
								? { chunkId: resolved.scopeId }
								: {}),
							...(requirements ? { requirements } : {}),
							workspace,
							sender: request.sender,
							reason,
							...(state.backAt ? { backAt: state.backAt } : {}),
							queuedAt: new Date(this.now()).toISOString(),
						})
					: undefined;
				return this.refuse(
					request,
					queued
						? `${reason}: the review waits in the queue`
						: reason,
					"reviewer",
				);
			}
			if (this.alreadyReviewed(source.taskId, resolved.scopeId, capture)) {
				return this.refuse(
					request,
					"the code of the task was reviewed already and did not change since",
					"reviewed",
				);
			}
		}
		// A change whose files are all left out of the review has no
		// change to review. The automatic path above has already decided
		// about such a change: the rules of the risk see the files that
		// the review leaves out, and the owner decides about a change
		// that may not go.
		if (capture.files.length === 0) {
			return this.refuse(
				request,
				"the scope of the review has no change to review",
				"scope",
			);
		}
		// The scope of the round: the whole change of the task in the
		// first round, and the change since the round before it in every
		// round after it. A round that reads the whole change again
		// finds new things every time and never ends.
		//
		// The scope is resolved once per round: the parts of a split
		// change read the same scope, and the baseline of the round is
		// the round before it and never a part of the round that runs.
		const scope = this.roundScopeOf(source.taskId, round, capture, workspace);
		// A change whose patch does not fit the limit is split into
		// parts: a cut patch is a patch that the reviewer did not read,
		// and a review that reads half a change says nothing about the
		// change. The parts belong to one round of the task.
		const parts = splitPatchIntoParts(scope.entries, this.patchLimit);
		if (parts.length === 0 && !scope.later) {
			return this.refuse(
				request,
				"the scope of the review has no change to review",
				"scope",
			);
		}
		// A later round whose change since the round before it is
		// empty still runs: the round has to happen, or the rounds of
		// the task never end and the rule of the owner never decides.
		// The empty change is one part with nothing in it.
		const reviewParts: PatchPart[] =
			parts.length > 0
				? parts
				: [{ files: [], text: "", index: 1, entries: [] }];
		return this.runPart({
			request,
			source,
			resolved,
			capture,
			scope,
			workspace,
			requirements,
			part: reviewParts[0],
			total: reviewParts.length,
			remaining: reviewParts.slice(1),
			round,
			attempt: this.attemptOf(source.taskId, round),
		});
	}

	/**
	 * The id of the attempt of a round.
	 *
	 * A round may be tried again: a review that failed does not use a
	 * round, so the next try of the task has the same number. The
	 * attempt tells the tries apart, so that the verdict of a round is
	 * the verdict of its last try and not the verdict of every try that
	 * ever ran.
	 */
	private attemptOf(
		taskId: string,
		round: number | null | undefined,
	): string | undefined {
		if (round === undefined || round === null) return undefined;
		const attempts = new Set(
			this.store
				.list()
				.filter(
					(record) => record.taskId === taskId && record.round === round,
				)
				.map((record) => record.attempt)
				.filter((attempt): attempt is string => typeof attempt === "string"),
		);
		return `r${round}-a${attempts.size + 1}`;
	}

	/**
	 * Run one part of a review.
	 *
	 * Every part of a split change is a review of its own: it has its
	 * own job, its own record and its own answer of the reviewer. The
	 * parts share the round of the task, and the gate receives the
	 * verdict of the whole round, so that a part that asks for changes
	 * is not overwritten by a later clean part.
	 */
	private runPart(input: {
		request: ReviewRequest;
		source: ReviewScopeSource;
		resolved: { scopeId: string; files: string[]; excluded: string[] };
		capture: Awaited<ReturnType<typeof captureScope>>;
		/**
		 * The scope of the round.
		 *
		 * The scope is resolved once per round, and every part of a split
		 * change reads the same scope.
		 */
		scope: ReviewRoundScope;
		workspace: string;
		requirements: string;
		part: PatchPart;
		total: number;
		remaining: PatchPart[];
		round?: number | null;
		/**
		 * The attempt of the round.
		 *
		 * The parts of a split change share the attempt of their round.
		 */
		attempt?: string;
	}): ReviewStart {
		const {
			request,
			source,
			resolved,
			capture,
			scope,
			workspace,
			requirements,
			part,
			total,
			remaining,
			round,
			attempt,
		} = input;
		const requirementsDigest = hashText(requirements);
		const scopeKey = `${source.taskId}::${resolved.scopeId}`;
		// The families of the session that asks for the review.
		//
		// The request carries the provider of the turn that asks: the
		// model that runs the turn is the model that may have written the
		// change. The family that the runtime knows is the family of the
		// last turn the runtime saw, and it stays an author of the
		// change: a session that switched its model between the writing
		// and the review keeps the family that wrote the code.
		//
		// Both are resolved here, once. A second read of the state of
		// the session could give a second answer, and the decision of
		// the review and the list of its authors would then disagree.
		const sessionFamilies = new Set<string>();
		const requestFamily = familyOfProvider(request.provider);
		if (requestFamily) sessionFamilies.add(requestFamily);
		const knownFamily = this.sessionFamily?.();
		if (knownFamily) sessionFamilies.add(knownFamily);
		const files = capture.files.map((file) => file.path);
		// The key of the authorship: the workflow of the task, not the
		// session. A session that runs a second task does not inherit
		// the authors of the first one, and a reviewer of the family
		// that wrote the first task may review the second.
		const authorshipKey = source.workflowId ?? source.taskId;
		const authors = this.authorsOf(
			authorshipKey,
			files,
			workspace,
			[...sessionFamilies],
		);
		// The files of the scope whose author is not known at all.
		//
		// The session that asks for the review is a potential author of
		// the whole change: it wrote the change of its task, and the
		// scope is a part of that change. The registry adds the outside
		// workers that wrote files. A file that neither of them is known
		// to have written has an unknown author, and the review of such a
		// scope is a second opinion with an unverified independence.
		const byFile = this.authors.authorsByFile(files, {
			workspace,
			taskId: authorshipKey,
		});
		const uncovered = sessionFamilies.size > 0
			? []
			: files.filter((file) => !byFile.has(file));
		// The families of the session count for the decision: the
		// session may be the author of the change, and a session that
		// switched its model between the writing and the review keeps
		// the family that wrote the code. It is written to the registry
		// only when the review is accepted: a refused request must not
		// make the family of the session an author of the task.
		const decision = decideIndependence({
			reviewer: REVIEWER_FAMILIES[request.target],
			authors,
			// The files of the scope whose author is unknown: the review
			// of such a scope is a second opinion.
			uncovered,
			// The registry of the authorship may be incomplete: a write
			// that failed leaves the authorship of a file unknown.
			incomplete: !this.authors.isComplete(),
		});
		if (!decision.allowed) {
			return this.refuse(request, decision.reason, "author");
		}
		// The families of the session are potential authors of the
		// change: the session that asks for a review is very likely the
		// session that wrote the code. The families are recorded as
		// they were when the request was made, so a switch of the model
		// while the reviewer runs does not record another family.
		for (const family of sessionFamilies) {
			this.authors.noteTask(authorshipKey, family);
		}
		// The write of the family of the session may have failed: the
		// registry is then incomplete, and the independence of the
		// review cannot be verified.
		const authorshipIncomplete = !this.authors.isComplete();
		const independence =
			authorshipIncomplete && decision.independence === "independent"
				? "unverified"
				: decision.independence;
		// The patch that the reviewer reads is the part of the change
		// that this job carries. A part that does not fit even alone is
		// cut, and the cut is a fact of the input.
		const patch = this.patchText(part.text);
		// The whole change as the review rebuilds it: the digest of the
		// round and the re-check of the input both name it, so the two
		// always agree.
		const whole = this.patchText(capture.patch, this.patchLimit);
		// The files whose patch was in the text that was sent: a review
		// that was cut is a review of these files. The files of the
		// other parts are read by the parts that follow.
		//
		// The files of the round are the files of the change since the
		// round before it: the files outside of them were read in that
		// round, and they are not undelivered here.
		const scopeFilePaths = scope.files;
		// The text that the part carries: a file that is larger than the
		// limit is read in slices, and the slice is the entry of the part.
		const partPatches = part.entries ?? [];
		// The delivery of the part is read from the text that was sent:
		// the text of a part is the text of its files, joined by a
		// newline, and the reviewer reads it up to the limit. The file
		// whose text was cut is a file the reviewer did not read, and
		// so are the files that follow it.
		const cut = this.deliveredFilesOfPart(part.files, partPatches, this.patchLimit);
		const deliveredFiles = cut.delivered;
		const undelivered = [
			...new Set([
				...scopeFilePaths.filter((file) => !part.files.includes(file)),
				...cut.undelivered,
			]),
		];
		const digest = scopeDigest({
			taskId: source.taskId,
			scopeId: resolved.scopeId,
			baselineRevision: source.startRevision,
			baselineFiles: source.baselineFiles,
			requirements,
			scopeFiles: resolved.files,
			files: capture.files,
			// The digest of a round names the whole change, not the part
			// that one job carried: the parts of a split are one input.
			patchHash: hashText(whole.text),
			patchTruncated: whole.truncated,
		});
		const prompt = this.buildPrompt({
			requirements,
			question: request.question,
			checkpoint: request.checkpoint,
			deadlineMs: request.timeoutMs ?? this.defaultTimeoutMs,
			scopeId: resolved.scopeId,
			files: part.files,
			manifest: this.manifestOfPart(capture.manifest, part.files),
			patch: patch.text,
			patchTruncated: patch.truncated,
			withheld: capture.withheld ?? [],
			undelivered,
			stagedUncertain: capture.stagedUncertain ?? [],
			notTextFiles: capture.notTextFiles ?? [],
			// The change is read in parts: the reviewer knows that the
			// part it reads is a part of the change.
			...(total > 1 ? { part: { index: part.index, total } } : {}),
			// The files that a review does not read: their change was
			// not reviewed, and the reviewer has to know it.
			...(resolved.excluded.length > 0 ? { excluded: resolved.excluded } : {}),
			...(round !== undefined && round !== null
				? {
						// The instruction of the round carries no patch: the
						// patch of the change is the patch of this part, and
						// it is the only one.
						round: scope.instruction,
						roundNumber: round,
					}
				: {}),
		});
		const started = this.consult.start({
			target: request.target,
			prompt,
			workspace,
			sender: request.sender,
			timeoutMs: request.timeoutMs ?? this.defaultTimeoutMs,
			// The raw answer of the worker is not written to the disk: a
			// review keeps its validated review.
			persistAnswer: false,
			// The reviewer answers about a patch. It does not address the
			// session that asked.
			disableBridge: true,
			// The patch the reviewer reads is the patch the digest holds:
			// the path of the workspace is not rewritten in it.
			mapWorkspacePaths: false,
		});
		if (started.status !== "running") {
			return this.refuse(
				request,
				started.diagnostic ?? "the reviewer was not started",
				"reviewer",
			);
		}
		// The requirements of a scope are part of its input. When they
		// change, the reviews of that scope are about another input, and
		// they are stale. The requirements change when a request is
		// accepted: a request that was refused leaves the older review of
		// the scope as it is.
		const knownRequirements =
			this.requirementsByScope.get(scopeKey)?.digest ??
			this.storedRequirementsDigest(source.taskId, resolved.scopeId);
		if (knownRequirements && knownRequirements !== requirementsDigest) {
			for (const other of this.store.list()) {
				if (
					other.taskId === source.taskId &&
					other.scopeId === resolved.scopeId &&
					other.status !== "running" &&
					!other.stale &&
					// The requirements of that review are the ones that
					// changed: a review of the requirements that are in
					// force now is not invalidated by another session
					// that comes back with them.
					other.requirementsDigest !== requirementsDigest
				) {
					this.store.write({ ...other, stale: true });
				}
			}
		}
		this.requirementsByScope.set(scopeKey, { digest: requirementsDigest, at: this.now() });
		const context: ReviewContext = {
			source,
			workspace,
			scopeId: resolved.scopeId,
			// The scope of the review is the scope of the task: the files
			// that changed are the input of the review, and the scope is
			// what the review is about.
			scopeFiles: resolved.files,
			contentDigest: contentDigest(capture.files),
			requirements,
			...(request.question ? { question: request.question } : {}),
			...(request.checkpoint ? { checkpoint: request.checkpoint } : {}),
			captureFiles: files,
			// The scope of the round: the files of the change since the
			// round before it, and the patch of those files.
			roundScope: scope,
			withheld: capture.withheld ?? [],
			notTextFiles: capture.notTextFiles ?? [],
			deliveredFiles,
			...(undelivered.length > 0 ? { undeliveredFiles: undelivered } : {}),
			// The copy of the workspace exists while the worker runs: it
			// is taken now, before a fast worker is gone.
			stagedPath: this.consult.stagedPath(started.jobId),
			timeoutMs: request.timeoutMs ?? this.defaultTimeoutMs,
			// The part of the change that this job carries, and the parts
			// that follow it.
			...(total > 1 ? { part: { index: part.index, total } } : {}),
			...(remaining.length > 0 ? { remainingParts: remaining } : {}),
			// The capture of the scope: the parts that follow read it.
			capture,
			// The session that asked, and the worker that reviews: the
			// part that follows is asked by the same session and of the
			// same worker.
			sender: request.sender,
			target: request.target,
			...(round !== undefined && round !== null ? { round } : {}),
			...(attempt ? { attempt } : {}),
			...(resolved.excluded.length > 0 ? { excludedFiles: resolved.excluded } : {}),
		};
		this.contexts.set(started.jobId, context);
		const record: ReviewRecord = {
			jobId: started.jobId,
			correlationId: started.correlationId,
			target: request.target,
			taskId: source.taskId,
			scopeId: resolved.scopeId,
			scopeFiles: resolved.files,
			// The files of the change of a later round: the round reads
			// the change since the round before it, and the files of the
			// scope that it did not read were read in the round before
			// it.
			...(scope.later ? { roundFiles: scope.files } : {}),
			digest,
			independence,
			authors: decision.authors,
			status: "running",
			durationMs: 0,
			startedAt: this.now(),
			stale: false,
			...(request.question ? { question: request.question } : {}),
			...(request.checkpoint ? { checkpoint: request.checkpoint } : {}),
			workspace,
			contentDigest: context.contentDigest,
			requirementsDigest,
			// The state of the files of the scope: the next round needs
			// it to know what changed since this round.
			fileStates: capture.files.map((file) => ({
				path: file.path,
				worktree: file.worktree,
				index: file.index,
				// The Git object of the bytes of the file: the round after
				// this one reads the change since this one from it.
				...(file.worktreeBlob ? { worktreeBlob: file.worktreeBlob } : {}),
			})),
			// The number of the round: it is known now, and the round is
			// recorded when the review ends.
			...(round !== undefined && round !== null ? { round } : {}),
			// The attempt of the round: a try that failed and its retry
			// have the same round and a different attempt.
			...(attempt ? { attempt } : {}),
			baselineRevision: source.startRevision ?? null,
			baselineFiles: source.baselineFiles ?? {},
			...(source.baselineIndex ? { baselineIndex: source.baselineIndex } : {}),
			// The hash of the whole change: the re-check of the input
			// rebuilds it and compares it, so it names the change and not
			// the part that this job read.
			patchHash: hashText(whole.text),
			patchTruncated: whole.truncated,
			patchLimit: this.patchLimit,
			// The part of the change that this job carried, and the digest
			// of that part alone: the digest of the record names the
			// whole change, because the parts of a split are one input.
			...(total > 1 ? { part: { index: part.index, total } } : {}),
			partDigest: contentDigest(
				capture.files.filter((file) => part.files.includes(file.path)),
			),
			// The files of the scope that a review does not read: their
			// change was not reviewed, and the record says so.
			...(resolved.excluded.length > 0 ? { excludedFiles: resolved.excluded } : {}),
			// The paths that the policy of the consultation held back:
			// their change was not reviewed, and the record says so.
			withheld: capture.withheld ?? [],
			// The files of the scope whose author is not known: the
			// independence of the review is unverified because of them.
			uncovered,
			// The registry of the authorship could not be written: the
			// authors of the scope are not fully known, and the
			// independence of the review is unverified.
			...(authorshipIncomplete ? { authorshipIncomplete: true } : {}),
			// The files whose patch was not delivered: the review covers
			// the files of the patch that was sent.
			...(undelivered.length > 0 ? { undeliveredFiles: undelivered } : {}),
			// The files whose staged change is not anchored to the task
			// start: the staged part of the patch may also hold a change
			// that was staged before the task started.
			...(capture.stagedUncertain && capture.stagedUncertain.length > 0
				? { stagedUncertain: capture.stagedUncertain }
				: {}),
			// The files whose change was not shown as text: the bytes of
			// a file that is not text do not survive a difference, so the
			// change of these files was never shown.
			...(capture.notTextFiles && capture.notTextFiles.length > 0
				? { notTextFiles: capture.notTextFiles }
				: {}),
		};
		this.store.write(record);
		this.log(
			`[review] ${request.target} ${resolved.scopeId} started (${started.jobId})`,
		);
		// The round is a fact of the work: the channels of the machine
		// show it, and none of them decides anything.
		this.emit({
			kind: "review-round",
			todo: source.taskId,
			...(round !== undefined && round !== null ? { round } : {}),
			summary: `The review of the change of the task started with ${request.target}.`,
			needsOwner: false,
		});
		void this.track(started.jobId, context, capture.files);
		return { jobId: started.jobId, status: "running", record };
	}

	/**
	 * Send an event of the work to the channels.
	 *
	 * A channel that fails does not stop the work: the failure is
	 * logged, and the event is kept by the emitter for later.
	 */
	private emit(event: AgentEventInput): void {
		if (!this.events) return;
		try {
			const result = this.events(event);
			if (result && typeof (result as Promise<void>).catch === "function") {
				void (result as Promise<void>).catch((error: unknown) => {
					this.log(
						`[review] the event of the work failed: ${
							error instanceof Error ? error.message : String(error)
						}`,
					);
				});
			}
		} catch (error) {
			this.log(
				`[review] the event of the work failed: ${
					error instanceof Error ? error.message : String(error)
				}`,
			);
		}
	}

	/**
	 * Follow a review until it is over.
	 */
	private async track(
		jobId: string,
		context: ReviewContext,
		captured: ReviewScopeSource["baselineFiles"] extends never ? never : Awaited<ReturnType<typeof captureScope>>["files"],
	): Promise<void> {
		// The copy of the workspace is the source the reviewer reads. The
		// capture and the copy have to hold the same content: a reviewer
		// that reads a patch of one moment and a source of another reads
		// nothing.
		const mismatch = this.checkStagedCopy(
			context.stagedPath,
			captured,
			context.workspace,
		);
		if (mismatch) {
			await this.consult.cancel(jobId);
			this.finish(jobId, context, {
				status: "failed",
				answer: "",
				diagnostic: `the input of the review is stale: ${mismatch}`,
				// The input of the review was stale: the worker was
				// never asked a question about this code, so this
				// failure says nothing about the worker.
				harnessFailure: true,
			});
			return;
		}
		// The tracking waits the timeout of the request: a worker that is
		// still running at the end of the wait is not a finished review.
		const deadline = this.now() + context.timeoutMs + 5_000;
		while (true) {
			const remaining = deadline - this.now();
			if (remaining <= 0) break;
			const result = await this.consult
				.wait(jobId, remaining)
				.catch(() => undefined);
			if (!result) break;
			if (result.status === "running" || result.status === "queued") continue;
			this.finish(jobId, context, result);
			return;
		}
		this.finish(jobId, context, {
			status: "timed-out",
			answer: "",
			diagnostic: `the reviewer did not answer in time; the review stays open and only the scope it did not read has to be reviewed again`,
		});
	}

	/**
	 * Compare the capture with the copy of the workspace.
	 *
	 * The copy is made when the worker starts, so the comparison waits
	 * for it. A copy that never comes is a job that failed before the
	 * worker ran: there is nothing to compare.
	 */
	private checkStagedCopy(
		staged: string | undefined,
		captured: Awaited<ReturnType<typeof captureScope>>["files"],
		root?: string,
	): string | undefined {
		// A consultation that does not copy the workspace has nothing to
		// compare: the reviewer reads the workspace itself.
		if (!staged) return undefined;
		const comparison = compareStagedCopy(
			staged,
			{
				files: captured,
				patch: "",
				manifest: [],
				problems: [],
			},
			root,
		);
		if (comparison.agrees) return undefined;
		return comparison.mismatches.join(", ");
	}

	/**
	 * The files of the scope that a finished review of the same slice
	 * already covered.
	 *
	 * A slice that was reviewed by several reviewers is covered file by
	 * file: the scope that a timed-out reviewer did not read is the scope
	 * that no other reviewer of the slice covered either.
	 *
	 * The evidence of the coverage is the scope the finished review read,
	 * not the findings it made: a finding names a file that is defective,
	 * and a file that the reviewer read and found sound is covered
	 * although it has no finding at all.
	 *
	 * A review of another content covers nothing of this one: the input
	 * of a review is its content, and a review of a content that is not
	 * the content in front of us says nothing about it.
	 */
	private coveredFilesOf(context: ReviewContext): Set<string> {
		const covered = new Set<string>();
		for (const other of this.store.list()) {
			if (other.taskId !== context.source.taskId) continue;
			if (other.scopeId !== context.scopeId) continue;
			if (other.status !== "completed" || !other.payload) continue;
			if (other.stale) continue;
			if (
				other.contentDigest &&
				context.contentDigest &&
				other.contentDigest !== context.contentDigest
			) {
				continue;
			}
			// The files the review did not read: the change of a file
			// whose patch was cut, of a file that is not text and of a
			// path the policy held back was never shown to the reviewer.
			const unread = new Set([
				...(other.undeliveredFiles ?? []),
				...(other.notTextFiles ?? []),
				...(other.withheld ?? []),
			]);
			// The coverage of the review is the scope it read. A record
			// that names it is the proof; a record that does not name it
			// is about the scope of the slice, which is the best that is
			// known about it.
			const files = other.coveredFiles ?? other.scopeFiles;
			for (const file of files) {
				if (unread.has(file)) continue;
				covered.add(file);
			}
		}
		return covered;
	}

	/**
	 * The end of a review.
	 */
	/**
	 * Finish a review.
	 *
	 * The availability of the worker is read after every review: a
	 * worker that could not run twice is not available, and the review
	 * waits in the queue.
	 */
	private finish(
		jobId: string,
		context: ReviewContext,
		result: ReviewOutcome,
	): ReviewRecord {
		const finished = this.finishReview(jobId, context, result);
		this.readAvailability(finished, context, result);
		this.settleQueuedEntry(jobId, finished);
		return finished;
	}

	/**
	 * The availability of the worker, and the queue of the review.
	 *
	 * The plan of the owner asks for a second try that failed as well:
	 * the tracker holds that count. A worker that is not available takes
	 * the review into the queue, and the review runs when the worker is
	 * back.
	 *
	 * The state of the job of the worker decides, and not the state of
	 * the record of the review: a review that failed because the answer
	 * of the worker could not be read is a failed review, and the worker
	 * was there. Only a failure whose words name a reason the owner
	 * knows - a usage limit, a missing sign-in, no network, a timeout -
	 * says that the worker is missing.
	 */
	private readAvailability(
		record: ReviewRecord,
		context: ReviewContext,
		outcome: ReviewOutcome,
	): void {
		if (!this.availability) return;
		if (outcome.harnessFailure) {
			// The harness failed the review, not the worker: the worker
			// was never asked, so nothing is known about its availability.
			return;
		}
		const state = this.availability.observe(
			record.target,
			outcome.status,
			outcome.diagnostic,
		);
		// Only an absence may send a review into the queue. A failure
		// whose words name no reason the owner knows is a failed review
		// that waits for the owner, and it does not wait in the queue of
		// the reviews: the queue holds the reviews that wait for a
		// worker that is known to be away.
		if (outcomeOf(outcome.status, outcome.diagnostic) !== "absent") return;
		if (!state.unavailable) return;
		if (record.target !== "codex") {
			// The harness starts Codex by itself. Another reviewer is
			// asked for by the owner, so nothing is queued here: the
			// owner asks again when the reviewer is back.
			this.log(
				`[review] ${record.target} is not available: the review of ${record.taskId} waits for the owner`,
			);
			this.emit({
				kind: "parked",
				todo: record.taskId,
				summary: `The reviewer ${record.target} is not available: the review waits for the owner.`,
				needsOwner: true,
			});
			return;
		}
		const reason = this.absenceDiagnostic(record.target, state.detail);
		const decision = this.unreviewedDecisionOf(
			record.taskId,
			reason,
			state.backAt,
			this.changedFilesOfRecord(record),
		);
		if (decision && !decision.queued) {
			if (decision.allowed) {
				// The change may go to develop without a reviewer. The
				// runtime reports it and never pushes it.
				this.log(
					`[review] the change of ${record.taskId} may go to develop without a review: ${reason}`,
				);
				this.emit({
					kind: "review-round",
					todo: record.taskId,
					...(record.round !== undefined ? { round: record.round } : {}),
					summary: this.absenceSummary(record.target, decision),
					needsOwner: false,
				});
				return;
			}
			// The conditions of the owner are not met: the owner decides.
			this.askOwner(record.taskId, reason, decision);
			return;
		}
		if (!this.queue) return;
		const queued = this.queue.add({
			taskId: record.taskId,
			target: record.target,
			scope: context.scopeId === "task-diff" ? "task-diff" : "chunk",
			...(context.scopeId !== "task-diff" ? { chunkId: context.scopeId } : {}),
			...(context.requirements ? { requirements: context.requirements } : {}),
			...(context.question ? { question: context.question } : {}),
			...(context.checkpoint ? { checkpoint: context.checkpoint } : {}),
			workspace: context.workspace,
			sender: context.sender,
			reason: state.detail,
			...(state.backAt ? { backAt: state.backAt } : {}),
			queuedAt: new Date(this.now()).toISOString(),
		});
		this.log(
			`[review] ${record.target} is not available: the review of ${queued.taskId} waits in the queue`,
		);
		this.emit({
			kind: "review-round",
			todo: record.taskId,
			...(record.round !== undefined ? { round: record.round } : {}),
			summary: `The reviewer is not available: the review waits in the queue until ${
				state.backAt ?? "the reviewer is back"
			}.`,
			needsOwner: false,
		});
	}

	/**
	 * The reviews that wait and may run now.
	 *
	 * The entries that wait run oldest first: the review that waits the
	 * longest is the first one that runs.
	 *
	 * The file of the queue is shared by the sessions of the machine.
	 * An entry of another task or of another workspace waits for its own
	 * session: it is neither run nor deleted here, because the verdict
	 * of a review has to reach the gate of its own task.
	 *
	 * Only Codex runs by itself. Another reviewer waits for the owner.
	 */
	runDueReviews(now: number = this.now()): ReviewStart[] {
		if (!this.queue) return [];
		const started: ReviewStart[] = [];
		const source = this.scope();
		const taskId = source?.taskId;
		const workspace = this.workspace?.();
		for (const entry of this.queue.due(now)) {
			if (!this.belongsToSession(entry, taskId, workspace)) continue;
			// The harness starts Codex by itself. Another reviewer is
			// asked for by the owner.
			if (entry.target !== "codex") {
				this.park(
					entry,
					`the harness never starts ${entry.target} by itself: the owner asks for it`,
				);
				continue;
			}
			// The reviewer may still be away: the entry waits longer,
			// and the wait grows with every try.
			const state = this.availability?.of(entry.target);
			if (state?.unavailable === true) {
				this.log(
					`[review] ${entry.target} is still not available: the queued review of ${entry.taskId} waits`,
				);
			}
			// The entry is taken under the lock of the queue: two
			// sessions that poll at the same time do not start the same
			// review twice, and the try of this one is counted here.
			const claimed = this.queue.claim(entry.id, now);
			if (!claimed) continue;
			const result = this.startQueuedReview(claimed);
			if (result.status === "running") {
				// The entry stays in the queue while its review runs: a
				// review that fails comes back into the queue, and a
				// review that finishes takes the entry with it.
				this.queuedJobs.set(result.jobId, claimed.id);
				started.push(result);
				continue;
			}
			this.handleQueuedRefusal(claimed, result);
		}
		return started;
	}

	/**
	 * Say whether the entry belongs to the task and the workspace of
	 * this session.
	 *
	 * The file of the queue is shared by the sessions of the machine.
	 * An entry of another task or of another workspace waits for its
	 * own session: it is neither run nor deleted here, because the
	 * verdict of a review has to reach the gate of its own task.
	 */
	private belongsToSession(
		entry: QueuedReview,
		taskId: string | undefined,
		workspace: string | undefined,
	): boolean {
		if (!taskId || entry.taskId !== taskId) return false;
		if (!workspace) return false;
		return sameWorkspace(entry.workspace, workspace);
	}

	/**
	 * The request of the queued review.
	 *
	 * The harness starts this review by itself, so the rules of the
	 * harness apply. The entry came out of the queue, and the queue
	 * already decided that the reviewer is back: the old fact of the
	 * availability does not refuse the review again.
	 */
	private startQueuedReview(entry: QueuedReview): ReviewStart {
		return this.start({
			target: "codex",
			scope: entry.scope,
			...(entry.chunkId ? { chunkId: entry.chunkId } : {}),
			...(entry.requirements ? { requirements: entry.requirements } : {}),
			...(entry.question ? { question: entry.question } : {}),
			...(entry.checkpoint ? { checkpoint: entry.checkpoint } : {}),
			workspace: entry.workspace,
			sender: entry.sender,
			automatic: true,
			queued: true,
		});
	}

	/**
	 * The entry of the queue that a review that did not start belongs
	 * to.
	 *
	 * A refusal that may pass gives the entry back: it waits and is
	 * tried again. A refusal that never passes waits for the owner.
	 */
	private handleQueuedRefusal(entry: QueuedReview, result: ReviewStart): void {
		const refusal = result.refusal ?? "unknown";
		if (refusal === "reviewed") {
			// The code of the scope was reviewed already: the entry
			// has nothing left to do.
			this.queue?.remove(entry.id);
			return;
		}
		if (PERMANENT_REFUSALS.has(refusal)) {
			this.park(entry, result.diagnostic ?? "the review was refused");
			return;
		}
		// The refusal may pass: the entry waits and is tried again.
		this.queue?.markWaiting(
			entry.id,
			result.diagnostic ?? "the review did not start",
		);
		this.log(
			`[review] the queued review of ${entry.taskId} did not start: ${
				result.diagnostic ?? "unknown reason"
			}`,
		);
	}

	/**
	 * The entry of the queue that a finished review belongs to.
	 *
	 * A review of the queue that finishes takes the entry with it: the
	 * review of the task is done, and the entry has nothing left to do.
	 * A review that did not finish gives the entry back, and the entry
	 * waits for the next try.
	 *
	 * A change that is read in parts keeps its entry until the last part
	 * is over: the entry is the request of the whole change, and it may
	 * not be lost when a part of the change failed.
	 */
	private settleQueuedEntry(jobId: string, record: ReviewRecord): void {
		const entryId = this.queuedJobs.get(jobId);
		if (!entryId) return;
		this.queuedJobs.delete(jobId);
		const done = record.status === "completed" && record.payload !== undefined;
		if (!done) {
			// The review did not finish: the change was not read, and the
			// entry waits for the next try.
			this.queue?.markWaiting(
				entryId,
				record.diagnostic ?? "the review did not finish",
			);
			return;
		}
		const part = record.part;
		if (part && part.total > 1 && part.index < part.total) {
			// The change is read in parts: the entry stays until the last
			// part is over, so that a part that fails leaves the request
			// in the queue.
			return;
		}
		this.queue?.remove(entryId);
	}

	/**
	 * An entry of the queue that waits for the owner.
	 *
	 * The entry stays in the file with the words of the refusal: a
	 * refusal is not a completion, and the owner decides what happens
	 * with it.
	 */
	private park(entry: QueuedReview, reason: string): void {
		this.queue?.markOwner(entry.id, reason);
		this.log(
			`[review] the queued review of ${entry.taskId} waits for the owner: ${reason}`,
		);
		this.emit({
			kind: "parked",
			todo: entry.taskId,
			summary: `A queued review waits for the owner: ${reason}`,
			needsOwner: true,
		});
	}

	/**
	 * The record of a review that is over.
	 */
	private finishReview(
		jobId: string,
		context: ReviewContext,
		result: ReviewOutcome,
	): ReviewRecord {
		const record = this.store.read(jobId);
		const base: ReviewRecord = record ?? {
			jobId,
			correlationId: result.correlationId ?? "",
			target: result.target ?? "codex",
			taskId: context.source.taskId,
			scopeId: context.scopeId,
			scopeFiles: context.scopeFiles,
			digest: "",
			independence: "unverified",
			authors: [],
			status: result.status,
			durationMs: result.durationMs ?? 0,
			startedAt: this.now(),
			stale: false,
			withheld: context.withheld,
		};
		const finished: ReviewRecord = {
			...base,
			status: result.status,
			durationMs: result.durationMs ?? base.durationMs,
			finishedAt: this.now(),
			diagnostic: result.diagnostic,
		};
		if (result.model) finished.model = result.model;
		if (result.status === "timed-out") {
			// A timeout leaves the review open.
			//
			// The findings that were verified are kept: a review that
			// answered partly is not thrown away because the time ran out.
			// The scope that no review of this slice covered is named, so
			// the next request reviews exactly that and not the whole slice
			// again. The record is not stale: the input of the review did
			// not change, the reviewer only ran out of time.
			const covered = this.coveredFilesOf(context);
			const outstanding = context.captureFiles.filter(
				(file) => !covered.has(file),
			);
			finished.outstandingFiles = outstanding;
			finished.stale = false;
			this.store.write(finished);
			this.contexts.delete(jobId);
			return finished;
		}
		if (result.status === "completed" && result.truncated) {
			// The output of the worker was cut off: the answer may hold a
			// whole payload by chance, and a payload of a cut answer is
			// not a review. The check comes before the validation of the
			// payload, because a cut answer may not be read at all.
			finished.status = "failed";
			finished.truncated = true;
			finished.diagnostic =
				"the answer of the reviewer was cut off: it is not a review";
			finished.stale = false;
			this.store.write(finished);
			this.contexts.delete(jobId);
			return finished;
		}
		if (result.status === "completed") {
			let validation: ReturnType<typeof validateReviewReply>;
			try {
				validation = validateReviewReply(result.answer, {
					// The files of the patch are the files the reviewer
					// read: a finding about another file of the scope is
					// not a finding of this review. A later round reads the
					// change since the round before it, and the files of that
					// change are the files of the round.
					patchFiles: context.roundScope.files,
					// The findings of the earlier rounds: the reviewer
					// carries them forward and judges them again, and
					// their files are often not in the change of this
					// round.
					priorFindings: context.roundScope.priorFindings,
				});
			} catch (error) {
				// A validation that throws is a failure of the review: the
				// record has to say so, and it may not stay running.
				finished.status = "failed";
				finished.diagnostic = `the answer of the reviewer could not be read: ${
					error instanceof Error ? error.message : String(error)
				}`;
				finished.stale = false;
				this.store.write(finished);
				this.contexts.delete(jobId);
				return finished;
			}
			if (validation.ok && validation.payload) {
				finished.payload = validation.payload;
				// The coverage of the review: the files whose change was
				// shown to the reviewer. A file that is not text was never
				// shown as a difference, so it was not read.
				const notText = new Set(context.notTextFiles);
				finished.coveredFiles = context.deliveredFiles.filter(
					(file) => !notText.has(file),
				);
				// The findings about a file the reviewer did not read are
				// named: they are not part of the review, and Pi may
				// check them against the code.
				if (validation.refused && validation.refused.length > 0) {
					finished.refusedFindings = validation.refused;
				}
			} else {
				// The worker answered, but the answer is not a review. The
				// problems name what is wrong: a process that exited with
				// zero is not a verdict.
				finished.status = "failed";
				finished.problems = validation.problems;
				if (validation.refused && validation.refused.length > 0) {
					finished.refusedFindings = validation.refused;
				}
				finished.diagnostic =
					`the answer of the reviewer is not a review: ${validation.problems.join("; ")}`;
			}
		}
		if (finished.payload) {
			// A finding about a file whose patch was not delivered is a
			// finding about a change the reviewer did not read. It is
			// named and kept out of the review, so that Pi may check it
			// against the code.
			const undelivered = new Set(context.undeliveredFiles ?? []);
			if (undelivered.size > 0) {
				const findings = finished.payload.findings;
				const dropped = findings.filter((finding) => undelivered.has(finding.path));
				if (dropped.length > 0) {
					finished.droppedFindings = dropped.map((finding) => ({
						id: finding.id,
						path: finding.path,
						severity: finding.severity,
						evidence: finding.evidence,
						fix: finding.fix,
					}));
					finished.payload = {
						...finished.payload,
						findings: findings.filter((finding) => !undelivered.has(finding.path)),
					};
				}
			}
			// A finding that a previous review of the same task already
			// named is one issue: the workflow makes one review-fix item of
			// it, even when the review was asked twice, and even when the
			// review of the chunk and the review of the whole task found
			// it.
			// The history of the issues of the task: every finding that
			// a review of this task named is an issue of the task, even
			// when the review that named it was invalidated later. The
			// source of a duplicate says whether that review is still
			// current, so the workflow knows that the issue was reported
			// by a review that is not current any more.
			const earlier = this.store
				.list()
				.filter(
					(other) =>
						other.jobId !== jobId &&
						other.taskId === finished.taskId &&
						other.status === "completed",
				);
			// Every finding of the earlier reviews, with the review it
			// belongs to: the source of a duplicate is the review whose
			// finding matched, and the ids of the findings belong to their
			// reviewer.
			const previous: {
				finding: NonNullable<typeof finished.payload>["findings"][number];
				jobId: string;
				stale: boolean;
			}[] = [];
			for (const other of earlier) {
				// The source of a duplicate says whether its review is
				// current now, and not what it was when it was stored: a
				// review that became stale after it was written is stale,
				// also when nobody asked about it.
				const stale = other.stale === true || this.isStale(other.jobId, context, other);
				if (stale && other.stale !== true) {
					this.store.write({ ...other, stale: true });
				}
				for (const finding of other.payload?.findings ?? []) {
					previous.push({
						finding,
						jobId: other.jobId,
						stale,
					});
				}
			}
			const matches = duplicateFindingMatches(
				finished.payload.findings,
				previous.map((entry) => entry.finding),
			);
			if (matches.length > 0) {
				finished.duplicateFindings = matches.map((match) => match.id);
				// Every duplicate names the review whose finding it
				// repeats: the sources are not all the same review.
				finished.duplicateSources = matches
					.map((match) => {
						const source = previous[match.index];
						return source
							? {
									findingId: match.id,
									jobId: source.jobId,
									stale: source.stale === true,
								}
							: null;
					})
					.filter(
						(
							source,
						): source is {
							findingId: string;
							jobId: string;
							stale: boolean;
						} => source !== null,
					);
				const source = previous[matches[0].index];
				if (source) finished.duplicateSource = source.jobId;
			}
		}
		finished.stale = this.isStale(jobId, context, finished);
		this.store.write(finished);
		this.contexts.delete(jobId);
		this.publishVerdict(finished);
		// The record of a push that no reviewer saw waits for the review
		// that came later: the verdict of the review of the change
		// closes the record of the push of that change.
		if (finished.status === "completed" && finished.payload) {
			const closed = this.unreviewedPush?.closeRecordsOf(
				finished.taskId,
				finished.payload.verdict,
			);
			if (closed && closed > 0) {
				this.log(
					`[review] the review of ${finished.taskId} closed ${closed} record(s) of an unreviewed push`,
				);
			}
		}
		const recorded = this.recordRound(finished);
		// The rule of the owner decides after the third round, and only
		// when the reviewer did not approve the code.
		if (recorded && recorded.round === MAX_REVIEW_ROUNDS) {
			this.applyOwnerRule(finished.taskId);
		}
		// The end of the round is a fact of the work: the channels show
		// the verdict of the reviewer and the findings that are open.
		this.emit({
			kind: "review-round",
			todo: finished.taskId,
			...(finished.round !== undefined ? { round: finished.round } : {}),
			summary: summaryOfRound(finished),
			needsOwner: false,
		});
		// The change is read in parts, and the part that follows starts
		// when this part is over. A part that failed stops the chain:
		// the change was not read completely.
		if (finished.status === "completed") {
			this.startNextPart(context, finished);
		}
		this.log(
			`[review] ${finished.target} ${finished.status} in ${finished.durationMs}ms (${jobId})`,
		);
		return finished;
	}

	/**
	 * Start the part that follows the part that is over.
	 *
	 * The parts of a split change are reviewed one after the other: the
	 * machine allows one worker of a vendor at a time. The part that
	 * follows carries the round of the task, so that a split is one round
	 * and not three.
	 */
	private startNextPart(
		context: ReviewContext | undefined,
		finished: ReviewRecord,
	): void {
		const next = context?.remainingParts?.[0];
		if (!context || !next) return;
		const remaining = context.remainingParts?.slice(1) ?? [];
		// The entry of the queue of this change: the part that follows
		// belongs to the same request, and the request is removed from
		// the queue when the last part is over.
		const entryId = this.queuedJobs.get(finished.jobId);
		const started = this.runPart({
			request: {
				target: context.target ?? finished.target,
				scope: "task-diff",
				requirements: context.requirements,
				workspace: context.workspace,
				sender: context.sender,
				timeoutMs: context.timeoutMs,
				...(context.question ? { question: context.question } : {}),
				...(context.checkpoint ? { checkpoint: context.checkpoint } : {}),
			},
			source: context.source,
			resolved: {
				scopeId: context.scopeId,
				files: context.scopeFiles,
				excluded: context.excludedFiles ?? [],
			},
			capture: context.capture as Awaited<ReturnType<typeof captureScope>>,
			// The scope of the round is the scope that the round resolved,
			// and not a scope resolved again: the parts of a round read the
			// same change since the round before it.
			scope: context.roundScope,
			workspace: context.workspace,
			requirements: context.requirements,
			part: next,
			total: context.part?.total ?? remaining.length + 1,
			remaining,
			round: finished.round ?? context.round ?? null,
			attempt: context.attempt,
		});
		if (started.status !== "running") {
			this.log(
				`[review] the next part of the change did not start: ${
					started.diagnostic ?? "unknown reason"
				}`,
			);
			return;
		}
		if (entryId) {
			this.queuedJobs.set(started.jobId, entryId);
		}
	}

	/**
	 * The round of the task is recorded when the review ends.
	 *
	 * The rounds count the reviews that ran, not the test runs of the
	 * writer. A review that failed has no verdict and no findings, and
	 * it is not a round of the task: the next review of the task asks
	 * the same question again.
	 *
	 * The recorded round is returned, so that the caller knows that a
	 * new round of the task exists and may read what was stored.
	 */
	private recordRound(record: ReviewRecord): RoundRecord | undefined {
		if (!this.rounds) return undefined;
		if (record.status !== "completed") return undefined;
		if (!record.payload) return undefined;
		const round = record.round ?? this.roundNumberOf(record);
		// The parts of a split change share one round: the round of the
		// task is counted once, and not once per part.
		const known = this.rounds
			.read(record.taskId)
			.rounds.some((entry) => entry.round === round && entry.stale !== true);
		if (known) return undefined;
		// The round is recorded when every part of the attempt is over.
		// A part that failed means that the change was not read
		// completely: the round is not used yet, and the try that comes
		// after it asks the same question again.
		// The parts are read in the order of their number: the findings
		// of the round are the findings of the parts, in the order the
		// reviewer read them.
		const attempt = this.recordsOfAttempt(record).sort(
			(left, right) =>
				(left.part?.index ?? 1) - (right.part?.index ?? 1),
		);
		const total = Math.max(
			...attempt.map((other) => other.part?.total ?? 1),
			1,
		);
		if (attempt.length < total) return undefined;
		// The verdict of the round is the verdict of all its parts, and
		// the findings of the round are the findings of all its parts: a
		// finding of the second part is as open as a finding of the
		// first one.
		const aggregate = this.aggregateOfRound(record);
		const findings = attempt
			.filter((other) => other.status === "completed" && other.payload)
			.flatMap((other) => other.payload?.findings ?? [])
			.map((finding) => ({
				id: finding.id,
				severity: finding.severity,
				...(finding.impact ? { impact: finding.impact } : {}),
				...(finding.comparedWithDevelop
					? { comparedWithDevelop: finding.comparedWithDevelop }
					: {}),
				evidence: finding.evidence,
			}));
		// The round is stale when one of its parts is stale: the code
		// that was reviewed is not the code that is there now, and a
		// later clean part does not hide that.
		const stale = attempt.some((other) => other.stale === true);
		const stored: RoundRecord = {
			round,
			jobId: record.jobId,
			digest: record.contentDigest ?? record.digest,
			verdict: aggregate?.verdict ?? record.payload.verdict,
			findings,
			at: this.now(),
			...(stale ? { stale: true } : {}),
		};
		try {
			this.rounds.recordRound(record.taskId, stored);
		} catch (error) {
			// The state of the rounds could not be read or written: the
			// round is not recorded, and the task waits for the owner. The
			// rounds that are there are not known, and writing over them
			// would lose them.
			this.log(
				`[review] the round ${round} of ${record.taskId} is not recorded: ${error instanceof Error ? error.message : String(error)}`,
			);
			return undefined;
		}
		return stored;
	}

	/**
	 * The rule of the owner decides after the third round.
	 *
	 * The rule is read from the fields that the reviewer named: the
	 * impact of a finding and how it compares with the code of `develop`.
	 * The runtime never decides them and never fills them in.
	 *
	 * The rule runs once for a task: the release or the escalation of
	 * the task is in the state of its rounds, and a task that has one
	 * of them does not get a second decision.
	 *
	 * A round that the reviewer approved needs no rule, and a round that
	 * is stale is about a code that is not there any more: the owner
	 * decides in both cases.
	 */
	private applyOwnerRule(taskId: string): void {
		if (!this.rounds) return;
		const state = this.rounds.read(taskId);
		// The rule already decided for this task.
		if (state.release || state.escalation) return;
		const round = state.rounds.find((entry) => entry.round === MAX_REVIEW_ROUNDS);
		if (!round) return;
		// The findings of the earlier rounds that nobody resolved are
		// still open: the third round that forgot them does not close
		// them.
		const carried = this.unresolvedEarlierFindings(taskId, MAX_REVIEW_ROUNDS);
		const decision = decideOwnerRuleForRound(round, carried);
		// Nothing to decide: the reviewer approved the code, and an
		// approval is not a release.
		if (decision.action === "none") return;
		if (decision.action === "release") {
			this.releaseByOwnerRule(taskId, round, decision.reason, decision.findings);
			return;
		}
		this.escalateToOwner(taskId, round, decision.reason, decision.findings);
	}

	/**
	 * The findings of the earlier rounds that nobody resolved.
	 *
	 * A finding of an earlier round that the agent never answered stays
	 * open, and a later round that does not repeat it does not close it:
	 * a later round reads the change since the round before it, so a
	 * file that did not change is not read again. The rule of the owner
	 * sees those findings, because a task with an open crash of the
	 * first round is not released by a third round that forgot it.
	 *
	 * The answer of the agent belongs to the job that delivered the
	 * finding, so the answer about a finding of another round never
	 * closes this one. A finding that the last round repeats is judged
	 * by that round, so it is not carried twice. A stale round is about
	 * a code that is not there any more, so its findings do not block.
	 */
	private unresolvedEarlierFindings(
		taskId: string,
		round: number,
	): OwnerRuleFinding[] {
		const state = this.rounds?.read(taskId);
		if (!state) return [];
		const current = state.rounds.find((entry) => entry.round === round);
		const judged = new Set((current?.findings ?? []).map((entry) => entry.id));
		const carried: OwnerRuleFinding[] = [];
		for (const entry of state.rounds) {
			if (entry.round >= round) continue;
			if (entry.stale === true) continue;
			for (const finding of entry.findings) {
				if (judged.has(finding.id)) continue;
				const disposition = this.answersOf(entry.jobId).find(
					(answer) => answer.findingId === finding.id,
				)?.disposition;
				if (disposition !== undefined && disposition !== "needs_check") {
					continue;
				}
				carried.push(finding);
			}
		}
		return carried;
	}

	/**
	 * The owner allowed the code after the third round.
	 *
	 * A release is not an approval: the reviewer did not approve the
	 * code, the rule of the owner allowed it. The release is recorded
	 * beside the verdict of the reviewer and never as one.
	 */
	private releaseByOwnerRule(
		taskId: string,
		round: RoundRecord,
		reason: string,
		findings: OwnerRuleFinding[],
	): void {
		const release: ReleaseRecord = {
			round: round.round,
			reason,
			findings,
			at: this.now(),
			taskId,
			// The digest of the code the rule cleared: the digest of the
			// code, and not the fingerprint of the review input, so that
			// the reader of the release can compare it with the digest of
			// the code that a commit carries.
			digest: this.codeDigest?.() ?? round.digest,
			// The rule of round 3 is for `develop` only.
			branch: OWNER_RULE_BRANCH,
		};
		try {
			this.rounds?.recordRelease(taskId, release);
		} catch (error) {
			this.log(
				`[review] the release of ${taskId} is not recorded: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		// The gate is written by the caller: the runtime does not know
		// the blackboard of the write review. A gate that cannot be
		// written does not lose the release: the record of the rounds
		// holds it.
		try {
			this.ownerRelease?.(release);
		} catch (error) {
			this.log(
				`[review] the gate of the release could not be written: ${
					error instanceof Error ? error.message : String(error)
				}`,
			);
		}
		this.emit({
			kind: "decided-for-owner",
			todo: taskId,
			round: round.round,
			summary: `The rule of the owner released the change of round ${round.round}: ${reason}. ${findings.length} finding(s) stay open.`,
			needsOwner: false,
		});
	}

	/**
	 * The owner has to decide about the code.
	 *
	 * Nothing is pushed: the todo waits on its own branch, and the
	 * owner decides with the card of the decision.
	 */
	private escalateToOwner(
		taskId: string,
		round: RoundRecord,
		reason: string,
		findings: OwnerRuleFinding[],
	): void {
		try {
			this.rounds?.recordEscalation(taskId, {
				round: round.round,
				reason,
				findings,
				at: this.now(),
			});
		} catch (error) {
			this.log(
				`[review] the escalation of ${taskId} is not recorded: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		this.emit({
			kind: "owner-question",
			todo: taskId,
			round: round.round,
			summary: `The change of round ${round.round} waits for the owner: ${reason}. ${findings.length} finding(s) stay open.`,
			needsOwner: true,
		});
	}

	/**
	 * The records of the attempt of a round.
	 *
	 * The attempt tells the tries of the same round apart: the records
	 * of an earlier try are not part of the attempt.
	 */
	private recordsOfAttempt(record: ReviewRecord): ReviewRecord[] {
		return this.store
			.list()
			.filter(
				(other) =>
					other.taskId === record.taskId &&
					other.round === record.round &&
					// The try of the attempt: a record of an earlier try, or
					// a record without a try, is not part of this attempt.
					other.attempt === record.attempt,
			);
	}

	/**
	 * The verdict of the reviewer reaches the gate.
	 *
	 * Only a review that finished, that carries a payload and that is not
	 * stale has a verdict that may be used: a stale review is about
	 * something that is not there any more, and a review that failed has
	 * no verdict at all.
	 *
	 * The verdict is copied and never chosen. A gate that cannot be
	 * written does not lose the review: the record of the review holds
	 * the verdict, and the gate is written again when the next review
	 * finishes.
	 */
	private publishVerdict(record: ReviewRecord): void {
		if (!this.gate) return;
		if (record.status !== "completed") return;
		if (!record.payload) return;
		if (record.stale) return;
		const aggregate = this.aggregateOfRound(record);
		if (!aggregate) return;
		const digest = record.contentDigest ?? record.digest;
		try {
			this.gate(aggregate.verdict, {
				jobId: record.jobId,
				digest,
				message: aggregate.message,
				...(record.scopeId ? { scopeId: record.scopeId } : {}),
				...(record.coveredFiles && record.coveredFiles.length > 0
					? { files: [...record.coveredFiles] }
					: {}),
			});
		} catch (error) {
			this.log(
				`[review] the gate could not be written: ${
					error instanceof Error ? error.message : String(error)
				}`,
			);
		}
	}

	/**
	 * The verdict of a set of parts of a change.
	 *
	 * The parts of a change are read one after the other, and the gate
	 * holds one verdict: a part that asks for changes is not overwritten
	 * by a later clean part, and a change that is not read completely is
	 * blocked.
	 */
	private aggregateOfRecords(
		records: readonly ReviewRecord[],
		total: number,
		fallback: string,
	): { verdict: ReviewVerdict; message: string } {
		const finished = records.filter(
			(other) => other.status === "completed" && other.payload && !other.stale,
		);
		const failed = records.filter((other) => other.status !== "completed");
		const summaries = finished
			.map((other) => other.payload?.summary ?? "")
			.filter((summary) => summary.length > 0);
		const notes: string[] = [];
		// The files of the change that no part read: a change that was not
		// read completely is not approved, also when every part that ran
		// was clean.
		const unread = this.unreadFilesOf(records);
		if (unread.length > 0) {
			notes.push(
				`${unread.length} file(s) of the change were not read: the change was not read completely`,
			);
		}
		if (failed.length > 0) {
			notes.push(
				`${failed.length} part(s) of the change did not finish: the change was not read completely`,
			);
		}
		if (finished.length < total) {
			notes.push(
				`${finished.length} of ${total} parts of the change are read; the review is not over yet`,
			);
		}
		const verdict: ReviewVerdict =
			failed.length > 0
				? "blocked"
				: finished.some((other) => other.payload?.verdict === "changes_requested")
					? "changes_requested"
					: finished.some((other) => other.payload?.verdict === "blocked")
						? "blocked"
						: finished.length < total
							? "blocked"
							: unread.length > 0
								? "blocked"
								: "approved";
		return {
			verdict,
			message: [...summaries, ...notes].join("\n").trim() || fallback,
		};
	}

	/**
	 * The verdict of the round of a task.
	 *
	 * A change that is too large for one review is split into parts, and
	 * every part is a review of its own. The gate holds one verdict, and
	 * it is the verdict of the whole round: a part that asks for changes
	 * is not overwritten by a later clean part. A round that is not over
	 * yet is blocked, because the rest of the change is not read.
	 */
	private aggregateOfRound(record: ReviewRecord): {
		verdict: ReviewVerdict;
		message: string;
	} | undefined {
		const payload = record.payload;
		if (!payload) return undefined;
		const round = record.round;
		if (round === undefined) {
			return { verdict: payload.verdict, message: payload.summary };
		}
		const parts = this.store
			.list()
			.filter(
				(other) =>
					other.taskId === record.taskId &&
					other.round === round &&
					// The records of the last try of the round: a try that
					// failed is not part of the verdict of the try that
					// came after it, and a record without a try does not
					// join a try that has one.
					other.attempt === record.attempt,
			);
		const total = Math.max(
			...parts.map((other) => other.part?.total ?? 1),
			1,
		);
		return this.aggregateOfRecords(parts, total, payload.summary);
	}

	/**
	 * The files of the change that no part read.
	 *
	 * A file whose patch was cut is a file the reviewer never saw: the
	 * change was not read completely, and the round may not approve it.
	 * A file that is not text and a file that the policy of the
	 * consultation held back are named in the record and shown to the
	 * reviewer: they are disclosed, and they do not block the round.
	 */
	private unreadFilesOf(records: readonly ReviewRecord[]): string[] {
		const scope = new Set<string>();
		const covered = new Set<string>();
		const notText = new Set<string>();
		const withheld = new Set<string>();
		for (const other of records) {
			// The files the round has to read: the files of the change of
			// a later round, and the files of the scope otherwise. The
			// files of the scope that a later round did not read were
			// read in the round before it.
			for (const file of other.roundFiles ?? other.scopeFiles ?? []) scope.add(file);
			for (const file of other.coveredFiles ?? []) covered.add(file);
			for (const file of other.notTextFiles ?? []) notText.add(file);
			for (const file of other.withheld ?? []) withheld.add(file);
		}
		return [...scope]
			.filter(
				(file) =>
					!covered.has(file) && !notText.has(file) && !withheld.has(file),
			)
			.sort();
	}

	/**
	 * Is the input of the review changed?
	 *
	 * The input is captured again and compared with the capture of the
	 * review. A changed file, a changed index or a changed scope makes
	 * the review stale: it is about something that is not there any more.
	 */
	private isStale(
		jobId: string,
		context: ReviewContext | undefined,
		record: ReviewRecord,
	): boolean {
		const workspace = record.workspace ?? context?.workspace;
		if (!workspace) return false;
		// The scope of the record against the task of the session: a scope
		// that grew is another input, and a review of the smaller scope
		// is not a review of the bigger one. A scope of the same task that
		// is not there any more is an input that is gone, and a baseline
		// that changed is another input as well.
		const scopeNow = this.currentScopeOf(record);
		if (scopeNow === "gone") {
			this.log(`[review] the scope of ${jobId} is gone: the review is stale`);
			return true;
		}
		if (scopeNow === "other-task") {
			// The session has another task, or no task any more: the
			// scope of a review of the whole task is read from the
			// record itself, so a scope that grew is seen even when the
			// session moved on to another task.
			const files = this.filesOfTaskDiff(record);
			if (files && !sameFiles(files, record.scopeFiles)) {
				this.log(`[review] the scope of ${jobId} changed: the review is stale`);
				return true;
			}
		} else if (!sameFiles(scopeNow.files, record.scopeFiles)) {
			this.log(`[review] the scope of ${jobId} changed: the review is stale`);
			return true;
		}
		if (scopeNow !== "other-task") {
			const revision = this.scope()?.startRevision ?? null;
			const recorded = record.baselineRevision ?? null;
			if (recorded && revision && recorded !== revision) {
				this.log(
					`[review] the baseline of ${jobId} changed: the review is stale`,
				);
				return true;
			}
		}
		// The input of the review is rebuilt with the baseline of the
		// current task: a task that took a new snapshot of its dirty
		// files reviews another input, even when the revision, the scope
		// and the working directory are the same. The baseline of the
		// record is the fallback for a review of another task.
		const source = this.scope();
		const sameTask = scopeNow !== "other-task";
		const capture = captureScope(workspace, record.scopeFiles, {
			baselineFiles: sameTask
				? (source?.baselineFiles ?? {})
				: (record.baselineFiles ?? {}),
			baselineRevision: sameTask
				? (source?.startRevision ?? null)
				: (record.baselineRevision ?? null),
			// The snapshot of the index of the task start: the staged part
			// of a file is measured against it, and the work that was
			// staged before the task began is not the work of the task.
			...indexSnapshotOf(source, record, sameTask),
		});
		const current = contentDigest(capture.files);
		const captured = record.contentDigest ?? context?.contentDigest;
		if (captured && current !== captured) {
			this.log(`[review] the input of ${jobId} changed: the review is stale`);
			return true;
		}
		// The requirements of the scope are part of its input as well.
		// Every record of the scope counts, not only the one of this
		// session: a session that reviewed the same scope with other
		// requirements changed the input of the review.
		const scopeKey = `${record.taskId}::${record.scopeId}`;
		// The requirements that are known now are the ones of the newest
		// review of the scope: a session that reviewed the same scope
		// with other requirements changed the input of the review, even
		// when this session does not know it.
		const known: { digest: string; at: number }[] = [];
		const cached = this.requirementsByScope.get(scopeKey);
		if (cached) known.push(cached);
		const newest = this.store
			.list()
			.find(
				(other) =>
					other.taskId === record.taskId &&
					other.scopeId === record.scopeId &&
					typeof other.requirementsDigest === "string",
			);
		if (newest?.requirementsDigest) {
			known.push({ digest: newest.requirementsDigest, at: newest.startedAt });
		}
		const knownNow = known.sort((a, b) => b.at - a.at)[0];
		if (
			knownNow &&
			record.requirementsDigest &&
			knownNow.digest !== record.requirementsDigest
		) {
			this.log(
				`[review] the requirements of ${record.scopeId} changed: the review is stale`,
			);
			return true;
		}
		// The patch is rebuilt with the current state: a change of the
		// patch that does not change the state of the files (the context
		// of the difference, for example) is another input as well.
		if (record.patchHash) {
			// The patch is rebuilt with the limit of the record: the
			// limit is part of the input, and a review of a cut patch is
			// about the text that was sent.
			const rebuilt = this.patchText(capture.patch, record.patchLimit);
			if (
				hashText(rebuilt.text) !== record.patchHash ||
				rebuilt.truncated !== record.patchTruncated
			) {
				this.log(`[review] the patch of ${jobId} changed: the review is stale`);
				return true;
			}
		}
		return false;
	}


	/**
	 * The state of a review.
	 *
	 * The state is read from the store and the input is compared again:
	 * a review that became stale while the session was away says so.
	 */
	status(jobId: string): ReviewRecord | undefined {
		const record = this.store.read(jobId);
		if (!record) return undefined;
		const context = this.contexts.get(jobId);
		if (record.status === "running") return record;
		// The staleness of a record is a latch: a review that was
		// invalidated stays invalidated, even when the state that
		// invalidated it is restored.
		const stale = record.stale === true ? true : this.isStale(jobId, context, record);
		if (stale === record.stale) return record;
		const updated: ReviewRecord = { ...record, stale };
		this.store.write(updated);
		return updated;
	}

	/**
	 * Wait for the whole attempt of a review.
	 *
	 * A change that is too large for one review is read in parts, and the
	 * parts follow one another: the caller waits for the attempt, not
	 * for the first part. The budget of the call covers every part that
	 * is still running, and a change that is not read completely within
	 * the budget is blocked: the attempt fails closed.
	 */
	async waitForAttempt(
		jobId: string,
		waitMs?: number,
	): Promise<ReviewAttempt | undefined> {
		const bound = waitMs ?? this.defaultWaitMs;
		const deadline = this.now() + bound;
		for (;;) {
			const seed = this.store.read(jobId);
			if (!seed) return undefined;
			const parts = this.attemptParts(seed);
			const total = seed.part?.total ?? 1;
			if (this.attemptIsOver(parts, total)) {
				return this.attemptSummary(seed, parts, total);
			}
			if (this.now() >= deadline) {
				// The budget is over: the change was not read completely,
				// and the attempt is blocked.
				return this.attemptSummary(seed, parts, total);
			}
			await new Promise((resolve) => setTimeout(resolve, 50));
		}
	}

	/**
	 * The parts of the attempt of a review.
	 *
	 * The parts of one attempt share the task, the scope, the round, the
	 * try and the digest of the change, and every part knows its place
	 * in the split. A change that was not split has one part: itself.
	 */
	private attemptParts(seed: ReviewRecord): ReviewRecord[] {
		const part = seed.part;
		if (!part) return [seed];
		const candidates = this.store.list().filter(
			(other) =>
				other.taskId === seed.taskId &&
				other.scopeId === seed.scopeId &&
				other.round === seed.round &&
				other.attempt === seed.attempt &&
				other.digest === seed.digest &&
				other.part !== undefined &&
				other.part.total === part.total,
		);
		const byIndex = new Map<number, ReviewRecord>();
		for (const candidate of candidates) {
			const index = candidate.part?.index ?? 1;
			const current = byIndex.get(index);
			if (current === undefined) {
				byIndex.set(index, candidate);
				continue;
			}
			byIndex.set(index, this.closestPart(seed, current, candidate));
		}
		return [...byIndex.values()].sort(
			(a, b) => (a.part?.index ?? 1) - (b.part?.index ?? 1),
		);
	}

	/**
	 * The part of the try of the seed.
	 *
	 * Two tries of the same change carry the same digest, so the place of
	 * a part in the time of the seed decides which try it belongs to:
	 * the part that started at or after the seed, and the nearest such
	 * part, is the part of the try of the seed.
	 */
	private closestPart(
		seed: ReviewRecord,
		first: ReviewRecord,
		second: ReviewRecord,
	): ReviewRecord {
		const distance = (candidate: ReviewRecord): number =>
			candidate.startedAt >= seed.startedAt
				? candidate.startedAt - seed.startedAt
				: Number.POSITIVE_INFINITY;
		const distanceFirst = distance(first);
		const distanceSecond = distance(second);
		if (distanceFirst !== distanceSecond) {
			return distanceFirst < distanceSecond ? first : second;
		}
		return first.startedAt >= second.startedAt ? first : second;
	}

	/**
	 * Is the attempt over?
	 *
	 * The attempt is over when every part is over. A part that did not
	 * finish ends the chain: no part follows it.
	 */
	private attemptIsOver(parts: readonly ReviewRecord[], total: number): boolean {
		if (parts.some((other) => other.status === "running")) return false;
		if (parts.length >= total) return true;
		const last = parts[parts.length - 1];
		return last !== undefined && last.status !== "completed";
	}

	/**
	 * The attempt of a review, read from the records of its parts.
	 */
	private attemptSummary(
		seed: ReviewRecord,
		parts: readonly ReviewRecord[],
		total: number,
	): ReviewAttempt {
		// The staleness of a part is a latch, and it is refreshed when
		// the attempt is read: a part that became stale says so.
		for (const part of parts) this.status(part.jobId);
		const stored = this.attemptParts(seed);
		const list = stored.length > 0 ? stored : [...parts];
		const { verdict, message } = this.aggregateOfRecords(
			list,
			total,
			seed.payload?.summary ?? "",
		);
		const findings: { jobId: string; finding: ReviewFinding }[] = [];
		for (const other of list) {
			for (const finding of other.payload?.findings ?? []) {
				findings.push({ jobId: other.jobId, finding });
			}
		}
		const covered = new Set<string>();
		for (const other of list) {
			for (const file of other.coveredFiles ?? []) covered.add(file);
		}
		// The files of the change that no part of the attempt read: the
		// files of the parts that did not run yet and the file whose
		// patch was cut. A file that is not text and a file that the
		// policy held back are disclosed in the record of the part, and
		// they are not files the change was not read of.
		const undelivered = new Set<string>(this.unreadFilesOf(list));
		for (const other of list) {
			for (const file of other.undeliveredFiles ?? []) undelivered.add(file);
		}
		for (const file of covered) undelivered.delete(file);
		for (const other of list) {
			for (const file of other.notTextFiles ?? []) undelivered.delete(file);
			for (const file of other.withheld ?? []) undelivered.delete(file);
		}
		const running = list.some((other) => other.status === "running");
		const status = running
			? "running"
			: list.every((other) => other.status === "completed")
				? "completed"
				: "failed";
		return {
			jobId: seed.jobId,
			taskId: seed.taskId,
			scopeId: seed.scopeId,
			round: seed.round,
			attempt: seed.attempt,
			status,
			verdict,
			summary: message,
			parts: list,
			findings,
			coveredFiles: [...covered].sort(),
			undeliveredFiles: [...undelivered].sort(),
		};
	}

	/**
	 * Wait for a review.
	 */
	async wait(jobId: string, waitMs?: number): Promise<ReviewRecord | undefined> {
		const bound = waitMs ?? this.defaultWaitMs;
		const deadline = this.now() + bound;
		while (this.now() < deadline) {
			const record = this.status(jobId);
			if (record && record.status !== "running") return record;
			await new Promise((resolve) => setTimeout(resolve, 50));
		}
		return this.status(jobId);
	}

	/**
	 * Stop a review.
	 */
	async cancel(jobId: string): Promise<boolean> {
		return this.consult.cancel(jobId);
	}

	/**
	 * The families that wrote the files of the scope.
	 */
	private authorsOf(
		taskId: string,
		files: readonly string[],
		workspace: string | undefined,
		sessionFamilies: readonly string[],
	): string[] {
		const families = new Set<string>();
		// The families of the session that asks are potential authors of
		// the change: they are given by the caller, so the decision of
		// the review and the list of the authors read the same families.
		for (const family of sessionFamilies) families.add(family);
		// The families that worked on the task: a session that switched
		// its model between the writing and the review keeps the family
		// that wrote the code.
		for (const family of this.authors.taskFamilies(taskId)) families.add(family);
		for (const family of this.authors.authorsOf(files, { workspace, taskId })) {
			families.add(family);
		}
		return [...families].sort((a, b) => a.localeCompare(b));
	}

	/**
	 * The files of a part whose patch was in the text that was sent.
	 *
	 * The text of a part is the text of its files, joined by a newline,
	 * and the reviewer reads it up to the limit. The accounting is
	 * therefore the accounting of that text: the file whose text ends
	 * before the limit was read, and the file whose text the limit cut
	 * in half was not read at all.
	 */
	private deliveredFilesOfPart(
		files: readonly string[],
		patches: readonly { path: string; text: string }[],
		limit: number,
	): { delivered: string[]; undelivered: string[] } {
		const textByPath = new Map(patches.map((entry) => [entry.path, entry.text]));
		const delivered: string[] = [];
		const undelivered: string[] = [];
		// The place of every text in the text of the part.
		let cursor = 0;
		const placed: { path: string; start: number; end: number }[] = [];
		for (const path of files) {
			const text = textByPath.get(path) ?? "";
			// A file whose change is not text takes no room in the text
			// of the part: it was named in the manifest, and it was
			// read.
			if (text.length === 0) {
				delivered.push(path);
				continue;
			}
			const start = cursor;
			const end = cursor + text.length;
			// The newline that joins this text with the next one.
			cursor = end + 1;
			placed.push({ path, start, end });
		}
		for (const entry of placed) {
			if (entry.end <= limit) {
				delivered.push(entry.path);
				continue;
			}
			undelivered.push(entry.path);
		}
		return { delivered, undelivered };
	}

	/**
	 * The patch text that the reviewer reads.
	 *
	 * A patch that is too long is cut, and the reviewer reads a part of
	 * the change. The cut is a fact of the input, so the digest and the
	 * record name it.
	 */
	private patchText(
		patch: string,
		limit: number = this.patchLimit,
	): { text: string; truncated: boolean } {
		const truncated = patch.length > limit;
		return {
			text: truncated ? patch.slice(0, limit) : patch,
			truncated,
		};
	}

	/**
	 * The scope of a record against the task of the session.
	 *
	 * The scope of a review is a piece of the task, and the task grows
	 * while the work goes on. The scope of the record is resolved again,
	 * so a scope that gained a file is seen.
	 */
	private currentScopeOf(
		record: ReviewRecord,
	): { files: string[] } | "gone" | "other-task" {
		const source = this.scope();
		// The task of the session is not known, or it is another task: the
		// review belongs to the history of the task it was asked for.
		if (!source) return "other-task";
		if (source.taskId !== record.taskId) return "other-task";
		const selection = {
			workspace: record.workspace ?? "",
			scope:
				record.scopeId === "task-diff"
					? ("task-diff" as const)
					: ("chunk" as const),
			chunkId: record.scopeId === "task-diff" ? undefined : record.scopeId,
		};
		const resolved = this.resolveScope(source, selection);
		// The scope of the same task is not there any more: the task
		// dropped it.
		if ("error" in resolved) return "gone";
		return { files: resolved.files };
	}

	/**
	 * The digest of the requirements of a scope, as the store knows it.
	 *
	 * A session that comes back does not know the requirements of the
	 * scope in its memory, and the store holds the digest of the
	 * requirements that every review of that scope was asked with.
	 */
	private storedRequirementsDigest(
		taskId: string,
		scopeId: string,
	): string | undefined {
		const records = this.store
			.list()
			.filter(
				(record) =>
					record.taskId === taskId &&
					record.scopeId === scopeId &&
					typeof record.requirementsDigest === "string",
			);
		return records.length > 0 ? records[0].requirementsDigest : undefined;
	}

	/**
	 * The scope of the review.
	 */
	private resolveScope(
		source: ReviewScopeSource,
		selection: ReviewScopeSelection,
	): { scopeId: string; files: string[]; excluded: string[] } | { error: string } {
		if (selection.scope === "chunk") {
			const chunk = selection.chunkId
				? source.chunks.find((entry) => entry.id === selection.chunkId)
				: source.chunks[0];
			if (!chunk) {
				return {
					error: selection.chunkId
						? `there is no chunk ${selection.chunkId} in the task`
						: "the task has no chunk to review",
				};
			}
			const filtered = excludeFromReview(chunk.files);
			return { scopeId: chunk.id, files: filtered.kept, excluded: filtered.excluded };
		}
		const scope = collectScope(
			selection.workspace,
			source.startRevision,
			source.baselineFiles,
		);
		// A change that is staged and not in the working directory is in
		// neither the scope of the task nor the diff of the working
		// directory: the review of the whole task reads it as well.
		const files = [
			...new Set([
				...scope.files,
				...stagedFiles(
					selection.workspace,
					source.startRevision,
					source.baselineIndex,
				),
			]),
		];
		if (!scope.detected && files.length === 0) {
			return { error: `the scope of the task could not be read: ${scope.reason}` };
		}
		if (files.length === 0) {
			return { error: "the task has no change to review" };
		}
		// The build output and the lock files are not part of a review:
		// they are left out before the capture, so that the digest, the
		// patch and the record name the same files.
		const filtered = excludeFromReview(files);
		if (filtered.kept.length === 0) {
			return {
				error: "the task has no change to review: every file of it is left out of a review",
			};
		}
		return { scopeId: "task-diff", files: filtered.kept, excluded: filtered.excluded };
	}

	/**
	 * The files of the whole task, read from the record of a review.
	 *
	 * A review of the whole task is bound to the files the task had when
	 * the review was asked. A task that changed another file afterwards
	 * has another input, and the review of the smaller scope is not a
	 * review of the bigger one.
	 */
	private filesOfTaskDiff(record: ReviewRecord): string[] | null {
		if (record.scopeId !== "task-diff") return null;
		const workspace = record.workspace;
		const revision = record.baselineRevision;
		if (!workspace || !revision) return null;
		try {
			const scope = collectScope(workspace, revision, record.baselineFiles ?? {});
			const files = [
				...new Set([
					...scope.files,
					...stagedFiles(
						workspace,
						revision,
						record.baselineIndex,
					),
				]),
			];
			// The same files as the scope of the review: the build output
			// and the lock files are not part of the review, and they are
			// not part of the comparison of the scope either.
			return excludeFromReview(files).kept;
		} catch {
			return null;
		}
	}

	/**
	 * Was the code of the scope reviewed already?
	 *
	 * The answer is the digest of the content of the scope: a review
	 * that read the same content says the same thing as the review
	 * before it, and the rounds of the task are not spent on it. The
	 * comparison is with the completed reviews of the task that have a
	 * verdict: a review that failed read nothing.
	 */
	private alreadyReviewed(
		taskId: string,
		scopeId: string,
		capture: ScopeCapture,
	): boolean {
		const digest = contentDigest(capture.files);
		return this.store
			.list()
			.some(
				(record) =>
					record.taskId === taskId &&
					record.scopeId === scopeId &&
					record.status === "completed" &&
					record.payload !== undefined &&
					record.contentDigest === digest,
			);
	}

	/**
	 * The findings of the own reviewer of a task that are still open.
	 *
	 * A finding is open when the agent did not decide about it, or when
	 * the decision says that it is not checked yet. A confirmed finding
	 * is closed by its repair, and the repair is a work item of the task.
	 *
	 * Every round of the task counts: a finding of an earlier round that
	 * nobody answered stays open, and a later round that does not repeat
	 * it does not close it. The answer of the agent belongs to the job
	 * that delivered the finding, so the answer about a finding of
	 * another round never closes this one.
	 */
	openFindingsOf(taskId: string): string[] {
		const records = this.completedRecordsOf(taskId);
		if (records.length === 0) return [];
		const decided = new Map<string, string>();
		for (const record of records) {
			for (const answer of this.answersOf(record.jobId)) {
				decided.set(`${record.jobId}#${answer.findingId}`, answer.disposition);
			}
		}
		return records
			.flatMap((record) =>
				(record.payload?.findings ?? []).map((finding) => ({
					jobId: record.jobId,
					id: finding.id,
				})),
			)
			.filter((finding) => {
				const disposition = decided.get(`${finding.jobId}#${finding.id}`);
				return disposition === undefined || disposition === "needs_check";
			})
			.map((finding) => finding.id);
	}

	/**
	 * The records of the reviews of a task that are over and carry a
	 * review.
	 *
	 * The records are ordered by the time they started, so that the
	 * order of the findings follows the order of the rounds.
	 */
	private completedRecordsOf(taskId: string): ReviewRecord[] {
		return this.store
			.list()
			.filter(
				(record) =>
					record.taskId === taskId &&
					record.status === "completed" &&
					record.payload !== undefined,
			)
			.sort((a, b) => a.startedAt - b.startedAt);
	}

	/**
	 * The scope of a round.
	 *
	 * The first round of a task reads the whole change of the task. A
	 * later round reads only the change since the round before it: the
	 * files whose content changed and the patch of those files. A round
	 * that reads the whole change again finds new things every time and
	 * never ends.
	 *
	 * The scope is resolved once per round. The parts of a split change
	 * read the same scope, and the baseline of the round is the round
	 * before it and never a part of the round that is running: a part
	 * that finished already carries the state of the files now, and a
	 * baseline taken from it would name no change at all.
	 */
	private roundScopeOf(
		taskId: string,
		round: number | null | undefined,
		capture: ScopeCapture,
		workspace: string,
	): ReviewRoundScope {
		const files = capture.files.map((file) => file.path);
		const entries = this.patchEntriesOf(capture);
		if (round === undefined || round === null) {
			// The task has no rounds: the review reads the whole change.
			return {
				files,
				entries,
				manifest: capture.manifest,
				instruction: "",
				later: false,
				priorFindings: [],
			};
		}
		if (round <= 1) {
			return {
				files,
				entries,
				manifest: capture.manifest,
				instruction: roundInstruction({
				round: 1,
				changedFiles: [],
				manifest: [],
				findings: [],
			}),
				later: false,
				priorFindings: [],
			};
		}
		const previous = this.previousRoundRecords(taskId, round);
		const baseline = previous[0];
		const delta = this.deltaSince(baseline, capture, workspace);
		// The answer of the agent belongs to the finding of the job that
		// delivered it: two parts of a split change may name their
		// findings with the same id, and the answer of one of them is not
		// the answer of the other one.
		const findings: RoundFinding[] = previous.flatMap((record) => {
			const answers = this.answersOf(record.jobId);
			return (record.payload?.findings ?? []).map((finding) => {
				const answer = answers.find((entry) => entry.findingId === finding.id);
				return {
					id: finding.id,
					severity: finding.severity,
					path: finding.path,
					evidence: finding.evidence,
					fix: finding.fix,
					...(answer ? { answer } : {}),
				};
			});
		});
		return {
			files: delta.files,
			entries: delta.entries,
			manifest: delta.manifest,
			instruction: roundInstruction({
			round,
			...(baseline?.round !== undefined
				? { previousRound: baseline.round }
				: baseline
					? { previousRound: this.roundNumberOf(baseline) }
					: {}),
			changedFiles: delta.files,
			manifest: delta.manifest,
			findings,
			}),
			later: true,
			priorFindings: findings.map((finding) => ({
				id: finding.id,
				path: finding.path,
			})),
		};
	}

	/**
	 * The records of the round before the given one.
	 *
	 * The baseline of a later round is the state of the files at the end
	 * of the round before it. The records of the round that is running
	 * are not part of it: a part of that round already carries the state
	 * of the files now, and a baseline taken from it would name no change
	 * at all.
	 */
	private previousRoundRecords(taskId: string, round: number): ReviewRecord[] {
		const records = this.store
			.list()
			.filter(
				(record) =>
					record.taskId === taskId &&
					record.status === "completed" &&
					record.payload !== undefined &&
					record.round !== undefined &&
					record.stale !== true &&
					record.round < round,
			)
			.sort((a, b) => b.startedAt - a.startedAt);
		const last = records[0];
		if (!last) return [];
		return records.filter(
			(record) =>
				record.round === last.round &&
				(record.attempt === undefined ||
					last.attempt === undefined ||
					record.attempt === last.attempt),
		);
	}

	/**
	 * The number of the round a record belongs to.
	 */
	private roundNumberOf(record: ReviewRecord): number {
		const rounds = this.rounds?.read(record.taskId).rounds ?? [];
		return rounds.find((round) => round.jobId === record.jobId)?.round ?? 1;
	}

	/**
	 * The change since a round.
	 *
	 * The state of the files of the scope is the state of the moment of
	 * that round, and the capture is the state now: the files whose
	 * content changed are the change since that round. A round without
	 * that state has no change since it that can be named, and the whole
	 * change is the answer.
	 *
	 * The change is the files that changed and the patch of those files:
	 * the patch is the text that the reviewer reads, and it is bounded
	 * by the limit of a patch like every other patch.
	 */
	private deltaSince(
		record: ReviewRecord | undefined,
		capture: ScopeCapture,
		workspace: string,
	): { files: string[]; entries: { path: string; text: string }[]; manifest: string[] } {
		const entries = this.patchEntriesOf(capture);
		if (!record?.fileStates) {
			return {
				files: capture.files.map((file) => file.path),
				entries,
				manifest: capture.manifest,
			};
		}
		const before = new Map(record.fileStates.map((file) => [file.path, file]));
		// The files the round before it read: a file of that scope that
		// the round before it did not change held the content the task
		// started from.
		const examined = new Set(record.scopeFiles ?? []);
		// The files of the change of the round, and the patch of those
		// files. A file whose difference cannot be shown belongs to the
		// change of the round and has no patch: the part that reads the
		// round names it as undelivered, so that the round does not
		// approve a change it did not read.
		const changed: string[] = [];
		const deltaEntries: { path: string; text: string }[] = [];
		for (const file of capture.files) {
			const prior = before.get(file.path);
			// The content of the file at the end of the round before it:
			// the object the round before it stored, or the object of the
			// state the task started from when the round before it read
			// the file and found it unchanged.
			const base = this.deltaBaseOf(prior, file, examined);
			if (base === undefined) {
				// The content of the round before it cannot be read: the
				// difference of the file cannot be shown.
				changed.push(file.path);
				continue;
			}
			// The content of the file did not change since the round
			// before it: the file is not part of the change.
			if (prior && prior.worktree === file.worktree) continue;
			// The file is gone: the difference shows the deletion. A file
			// that is there and whose bytes are not stored has no
			// difference that can be shown.
			const current = file.worktree === null ? null : (file.worktreeBlob ?? null);
			if (file.worktree !== null && current === null) {
				changed.push(file.path);
				continue;
			}
			const text = deltaPatchOf(
				workspace,
				file.path,
				base,
				current,
				file.worktreeMode ?? null,
			);
			if (text === null) {
				// The difference cannot be shown: the file belongs to the
				// change of the round, and the round does not read it.
				changed.push(file.path);
				continue;
			}
			// The difference of a file whose content did not change is
			// empty: the file is not part of the change of the round.
			if (text.length === 0) continue;
			changed.push(file.path);
			deltaEntries.push({ path: file.path, text });
		}
		const manifest = capture.manifest.filter((line) =>
			changed.some((path) => line === path || line.startsWith(`${path} `)),
		);
		// The body of a later round is the change since the round before
		// it. The patch of the task would carry the repair of the round
		// before it again, and a reviewer that reads it twice finds
		// nothing new the second time.
		return {
			files: changed,
			entries: deltaEntries,
			manifest,
		};
	}

	/**
	 * The content of a file at the end of the round before the given one.
	 *
	 * The value is the Git object of the content of the file at that
	 * moment, null when the file was not there then, and undefined when
	 * the content of that moment cannot be read.
	 */
	private deltaBaseOf(
		prior:
			| { path: string; worktree: string | null; index: string | null; worktreeBlob?: string | null }
			| undefined,
		file: ScopedFileState,
		examined: ReadonlySet<string>,
	): string | null | undefined {
		// The round before it read the file and stored the object of its
		// content: that content is the base of the difference.
		if (prior) {
			// The file was gone at the end of the round before it: it was
			// added since.
			if (prior.worktree === null) return null;
			// The object of the content of that moment is the base of the
			// difference. Without it the content of that moment cannot be
			// read.
			return prior.worktreeBlob ?? undefined;
		}
		// The round before it did not read the file: its content then is
		// known only when the round before it read the file and found it
		// unchanged, which means that the content was the content the
		// task started from.
		if (!examined.has(file.path)) return undefined;
		// The state the task started from could not be read: the content
		// of that moment cannot be named.
		if (file.baselineUnknown === true) return undefined;
		// The file was there when the task started: the object of that
		// content is the base.
		if (file.baseline) return file.baseline;
		// The file was not there when the task started: it was not there
		// at the end of the round before it either.
		return null;
	}

	/**
	 * The answers of the agent to the findings of a review.
	 */
	private answersOf(jobId: string): RoundAnswer[] {
		return this.store
			.dispositions()
			.filter((disposition) => disposition.jobId === jobId)
			.map((disposition) => ({
				findingId: disposition.findingId,
				disposition: disposition.disposition,
				...(disposition.note ? { note: disposition.note } : {}),
				...(disposition.check ? { check: this.checkOf(disposition) } : {}),
			}));
	}

	/**
	 * The check of a finding, in the words of the round.
	 */
	private checkOf(disposition: FindingDisposition): NonNullable<RoundAnswer["check"]> {
		const check = disposition.check!;
		return {
			path: check.path,
			...(check.line !== undefined ? { line: check.line } : {}),
			result: check.result,
			...(check.note ? { note: check.note } : {}),
		};
	}

	/**
	 * The question of the reviewer.
	 */
	private buildPrompt(input: {
		requirements: string;
		question?: string;
		checkpoint?: string;
		deadlineMs?: number;
		scopeId: string;
		files: string[];
		manifest: string[];
		patch: string;
		patchTruncated: boolean;
		withheld?: string[];
		undelivered?: string[];
		stagedUncertain?: string[];
		notTextFiles?: string[];
		/** The question of the round, when the task has more than one round. */
		round?: string;
		/** The number of the round, when the task has one. */
		roundNumber?: number;
		/**
		 * The part of the change that the reviewer reads.
		 *
		 * A change that is too large for one review is split into parts,
		 * and the reviewer knows that the part it reads is a part.
		 */
		part?: { index: number; total: number };
		/**
		 * The files of the scope that a review does not read.
		 *
		 * The build output and the lock files are left out of a review.
		 */
		excluded?: string[];
	}): string {
		const patch = input.patch;
		const undelivered =
			input.undelivered && input.undelivered.length > 0
				? input.undelivered.map((path) => `  - ${path}`)
				: [];
		// A review that reads a part of the change says so, and it names
		// the files whose change it did not read. A change that is too
		// large for one review is cut when it does not fit in one part
		// and split when it fits in several.
		const cut =
			input.patchTruncated || undelivered.length > 0
				? `\n(${
						input.patchTruncated
							? `the patch was cut at ${this.patchLimit} characters; this review covers a part of the change.`
							: `this review reads one part of the change.`
					} The working directory holds the files of the scope, but not every change of them.${
						undelivered.length > 0
							? ` The change of these files of the scope was not in the patch and is not reviewed:`
							: ""
					}${undelivered.length > 0 ? `\n${undelivered.join("\n")}` : ""})`
				: "";
		const withheld =
			input.withheld && input.withheld.length > 0
				? [
						"",
						"The paths of the scope that the policy of the consultation holds back (their change was not reviewed, and their content was not sent):",
						...input.withheld.map((path) => `  - ${path}`),
					]
				: [];
		const stagedUncertain =
			input.stagedUncertain && input.stagedUncertain.length > 0
				? [
						"",
						"The staged change of these files is uncertain: the index of the task start is not known, so the staged part of the patch may also hold a change that was staged before the task started.",
						...input.stagedUncertain.map((path) => `  - ${path}`),
					]
				: [];
		const notText =
			input.notTextFiles && input.notTextFiles.length > 0
				? [
						"",
						"The change of these files is not shown as text: a file that is not text cannot be shown as a difference of lines, so the change of these files was not reviewed:",
						...input.notTextFiles.map((path) => `  - ${path}`),
					]
				: [];
		// The part of the change: the reviewer reads one part of a change
		// that is too large for one review.
		const partLines = input.part
			? [
					"",
					`This is part ${input.part.index} of ${input.part.total} of the change. The change is too large for one review, so it is read in parts. Answer about the part you read; the other parts are read by other reviews of the same round.`,
				]
			: [];
		// The files that a review does not read: their change was not
		// reviewed, and the reviewer has to know it.
		const excluded =
			input.excluded && input.excluded.length > 0
				? [
						"",
						"The change of these files of the scope was not reviewed: a review does not read the build output and the lock files.",
						...input.excluded.map((path) => `  - ${path}`),
					]
				: [];
		// The question of the slice: the reviewer answers this question and
		// not the change in general.
		const questionLines =
			input.question && input.question.trim().length > 0
				? [
						"The question of this slice of the review:",
						input.question.trim(),
						"Answer this question. Keep the answer about the files of the scope above.",
					]
				: [];
		// The checkpoint: a short note of what the reviewer read. The
		// checkpoint is what a fresh session reads when a reviewer ran out
		// of time, so it names the scope that is still open.
		const checkpointLines = [
			"",
			"Give a short checkpoint first: what you have read, what you have not, and what is left. Keep it to a few lines.",
			"Keep the answer concise: the verdict, the findings with their evidence, and the limitations of the coverage.",
			input.deadlineMs
				? `You have ${Math.round(input.deadlineMs / 1000)} seconds. When the time is up, the review stays open: the checkpoint and the findings you have verified are kept, and only the scope you have not read is reviewed again.`
				: "When the time is up, the review stays open: the checkpoint and the findings you have verified are kept, and only the scope you have not read is reviewed again.",
		];
		return [
			"You are a reviewer of a change of a software project.",
			"Another author wrote the change, and your job is to find what is wrong with it.",
			"",
			"The requirements of the task:",
			input.requirements.length > 0 ? input.requirements : "(none were given)",
			"",
			...(input.round ? [input.round, ""] : []),
			...questionLines,
			...checkpointLines,
			`The scope of the review: ${input.scopeId}`,
			"The files of the scope:",
			...input.files.map((file) => `  - ${file}`),
			...withheld,
			...stagedUncertain,
			...notText,
			...excluded,
			...partLines,
			"",
			"The manifest of the change (the path, what the task did, the lines added and removed):",
			...(input.manifest.length > 0 ? input.manifest : ["(the change is empty)"]),
			"",
			"The patch of the change:",
			patch.length > 0 ? patch : "(the change is empty)",
			cut,
			"",
			"The files of the scope are in the working directory of this process.",
			"You may read them, and you may not change them.",
			"",
			reviewContractInstruction(
				input.files,
				input.roundNumber !== undefined ? { round: input.roundNumber } : {},
			),
		].join("\n");
	}

	/**
	 * The patch of every file of a scope, in the order of the change.
	 *
	 * A file whose change is not text has no patch: it takes no room in
	 * the text of a part, but it belongs to the change and to the part
	 * that reads it.
	 */
	private patchEntriesOf(
		capture: Awaited<ReturnType<typeof captureScope>>,
	): { path: string; text: string }[] {
		const textByPath = new Map(
			(capture.patches ?? []).map((entry) => [entry.path, entry.text]),
		);
		return capture.files.map((file) => ({
			path: file.path,
			text: textByPath.get(file.path) ?? "",
		}));
	}

	/**
	 * The manifest of a part of the change.
	 *
	 * The manifest is one line per file, and the line starts with the
	 * path of the file. The manifest of a part holds the lines of the
	 * files of that part.
	 */
	private manifestOfPart(
		manifest: readonly string[],
		files: readonly string[],
	): string[] {
		if (files.length === 0) return [];
		const wanted = new Set(files);
		return manifest.filter((line) => {
			const path = line.split(" ", 1)[0] ?? "";
			return wanted.has(path);
		});
	}

	/**
	 * A refusal: a review that never ran.
	 *
	 * The kind of the refusal says whether the request may run later: a
	 * refusal of the scope waits for the owner, a refusal of the
	 * reviewer is tried again.
	 */
	private refuse(
		_request: ReviewRequest,
		diagnostic: string,
		refusal: ReviewRefusalKind = "unknown",
	): ReviewStart {
		this.log(`[review] refused: ${diagnostic}`);
		return {
			jobId: "",
			status: "refused",
			diagnostic,
			refusal,
		};
	}
}
