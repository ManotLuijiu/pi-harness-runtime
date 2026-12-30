/**
 * The state of the outside reviews.
 *
 * Every review is one job, and the state of the job is durable: the
 * session that asked may be gone when the answer arrives, and the review
 * is still a fact of the machine.
 *
 * The state holds no prompt, no diff and no raw reply of the reviewer.
 * The prompt is the content of the user, the diff is the work of the
 * project, and the raw reply is the text of another model: none of them
 * belongs in a durable record. What the record holds is the validated
 * review: the verdict, the coverage, the limitations and the findings.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, appendFileSync, openSync, closeSync, unlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { atomicWriteFileSync } from "../../../packages/cookie-sanitizer/dist/index.js";
import type { IndexEntry } from "../../../packages/multi-phase-review/dist/scope.js";
import { sameLine, type ReviewPayload } from "./contract.ts";
import type { IndependenceStatus } from "./authorship.ts";
import type { ConsultStatus, ConsultTarget } from "../types.ts";

/**
 * The check of a finding against the code of the workspace.
 *
 * A confirmation is a claim about the code: the agent says that the
 * defect is in the workspace. The check is the evidence of that claim:
 * the file of the scope that was read, the line of it that was read,
 * and what the read found there.
 *
 * The check names a place and a result. It holds no copy of the code:
 * the code is in the workspace, and the record keeps the facts of the
 * read, not the content of it.
 */
export interface WorkspaceCheck {
	/** The file of the scope that was read. */
	path: string;
	/** The line of it that was read, when the read named one. */
	line?: number;
	/**
	 * What the read found there.
	 *
	 * - `defect`: the defect of the finding is in the workspace.
	 * - `not-a-defect`: the code of the workspace is right there.
	 * - `unknown`: the read did not tell.
	 */
	result: "defect" | "not-a-defect" | "unknown";
	/** Why the read found that. */
	note?: string;
}
/**
 * The disposition of a finding of a review.
 *
 * The disposition is the answer of the agent about one finding: the
 * agent checked it against the code of the workspace, and the answer is
 * what it decided. The disposition is a fact of the machine and not an
 * approval: it never closes a todo and it never satisfies the gate of
 * the validation.
 */
export interface FindingDisposition {
	/** The review that named the finding. */
	jobId: string;
	/** The id of the finding inside the review. */
	findingId: string;
	/** The file of the finding. */
	path: string;
	/** The line of the finding, when it has one. */
	line?: number;
	/** The words of the finding. They are the identity of the issue. */
	evidence: string;
	/** The identity of the issue: the file and the words. */
	issueKey: string;
	/** What the agent decided. */
	disposition: "confirmed" | "rejected" | "needs_check";
	/** Why the agent decided that. */
	note?: string;
	/**
	 * The check of the finding against the code of the workspace.
	 *
	 * A confirmed finding holds one: the confirmation is a claim about
	 * the code, and the check is the evidence of it.
	 */
	check?: WorkspaceCheck;
	/** The todo that holds the issue, when it is confirmed. */
	todoId?: number;
	/** The subject of that todo. */
	todoSubject?: string;
	/**
	 * Is the item of repair of the issue being written at this moment?
	 *
	 * The claim is written before the todo, so that another confirmation
	 * of the same issue does not write a second item of repair. The
	 * disposition that holds the id of the todo replaces it.
	 */
	claimed?: boolean;
	/** When the disposition was made. */
	at: number;
}

/**
 * The state of one review.
 */
export interface ReviewRecord {
	/** The id of the job. It is the id of the consultation of the worker. */
	jobId: string;
	/** The id that ties the review to the request. */
	correlationId: string;
	/** The worker that reviewed. */
	target: ConsultTarget;
	/** The task the review belongs to. */
	taskId: string;
	/** The scope of the review: a chunk of the task or the whole diff. */
	scopeId: string;
	/** The files of the scope. */
	scopeFiles: string[];
	/** The digest of the input of the review. */
	digest: string;
	/** The independence of the review. */
	independence: IndependenceStatus;
	/** The families that are known to have written the scope. */
	authors: string[];
	/** The state of the job. */
	status: ConsultStatus;
	/** The model that answered, when the worker named it. */
	model?: string;
	/** The validated review. */
	payload?: ReviewPayload;
	/** The problems of the reply, when the reply was not a review. */
	problems?: string[];
	/**
	 * The files of the scope whose author is not known.
	 *
	 * A file without a known author may have been written by the family
	 * of the reviewer, so the independence of the review is unverified.
	 */
	uncovered?: string[];
	/**
	 * Could the registry of the authorship not be written?
	 *
	 * A registry that lost a write does not hold every author: the
	 * authorship of a file that an outside worker wrote may be unknown.
	 * The independence of the review is unverified because of it.
	 */
	authorshipIncomplete?: boolean;
	/**
	 * The paths of the scope that the policy of the consultation held
	 * back.
	 *
	 * The content of a path that may not leave the machine is not read,
	 * so the change of that path was not reviewed. The record names the
	 * paths, so a reader of the review knows what it did not cover.
	 */
	withheld?: string[];
	/** A short reason, when there is one. */
	diagnostic?: string;
	/** How long the review took. */
	durationMs: number;
	/** When the job was created. */
	startedAt: number;
	/** When the job was over. */
	finishedAt?: number;
	/**
	 * Is the input of the review changed?
	 *
	 * A review of an input that is not there any more is stale: it stays
	 * for the history, and it may not be used without a fresh request.
	 */
	stale: boolean;
	/**
	 * The workspace the review was captured in.
	 *
	 * The path is not the content of the user: the re-check of the input
	 * needs to know where the scope lives, because a session that was
	 * away may have changed it.
	 */
	workspace?: string;
	/** The digest of the captured content alone. */
	contentDigest?: string;
	/**
	 * The state of the files of the scope when the review was asked.
	 *
	 * The state is a fact and not content: the path of the file and the
	 * hash of its content in the index and in the working directory. The
	 * next round needs it: the change since this round is the difference
	 * between these hashes and the hashes of the working directory now.
	 */
	fileStates?: {
		path: string;
		worktree: string | null;
		index: string | null;
		/**
		 * The Git object of the exact bytes of the file in the working
		 * directory: the round after this one reads the change since
		 * this one from that object. A hash names the content, the
		 * object holds the bytes that can be read again.
		 */
		worktreeBlob?: string | null;
	}[];
	/**
	 * The files of the change of a later round.
	 *
	 * A later round reads the change since the round before it, and the
	 * files of the scope that it did not read were read in the round
	 * before it: they are not files the change was not read of. The
	 * files of the change of the round are the files the round has to
	 * read, and the files it did not read block it.
	 */
	roundFiles?: string[];
	/**
	 * The number of the round of the task this review belongs to.
	 *
	 * The number comes from the state of the rounds when the review was
	 * asked, and it is kept here so that the round that ran is known
	 * when it ends.
	 */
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
	 * The part of the change that this review carried.
	 *
	 * A change whose patch does not fit the limit is split into parts,
	 * and every part is a review of its own. The record names the number
	 * of the part and the number of the parts, so that a reader knows
	 * that the change was read in parts.
	 */
	part?: { index: number; total: number };
	/**
	 * The digest of the part alone.
	 *
	 * The digest of the record names the whole change, because the parts
	 * of a split are one input. This digest names what this job read.
	 */
	partDigest?: string;
	/**
	 * The files of the scope that a review does not read.
	 *
	 * The build output and the lock files are left out of a review. Their
	 * change was not reviewed, and the record names them, so that a
	 * reader of the review knows what it did not cover.
	 */
	excludedFiles?: string[];
	/** The digest of the requirements of the task. */
	requirementsDigest?: string;
	/** The revision the task started at, for the re-check of the input. */
	baselineRevision?: string | null;
	/** The files that were already changed when the task started. */
	baselineFiles?: Record<string, string>;
	/**
	 * The index of the task start: the files that were staged when the
	 * task started.
	 *
	 * The staged part of a file is measured against this snapshot, so the
	 * work that was staged before the task began is not the work of the
	 * task. The re-check of the input rebuilds the capture with it.
	 */
	baselineIndex?: Record<string, IndexEntry>;
	/**
	 * The findings that were already reported for this scope.
	 *
	 * A finding that a previous review of the same task already named is
	 * one issue and not two: the workflow makes one review-fix item of it,
	 * even when a review is asked twice, and even when the review of the
	 * chunk and the review of the whole task found it.
	 */
	duplicateFindings?: string[];
	/**
	 * The review that named every duplicate.
	 *
	 * Every duplicate names the review whose finding it repeats: a
	 * review that repeats one finding of each of two chunk reviews has
	 * two sources and not one.
	 */
	duplicateSources?: { findingId: string; jobId: string; stale: boolean }[];
	/** The review that named the findings that were already reported. */
	duplicateSource?: string;
	/**
	 * The hash of the patch text that was sent to the reviewer.
	 *
	 * The digest holds it as well: the record says which patch the
	 * reviewer read.
	 */
	patchHash?: string;
	/**
	 * The limit of the patch that was sent.
	 *
	 * The patch is rebuilt with this limit when the input is compared
	 * again: a review of a cut patch is about the text that was sent.
	 */
	patchLimit?: number;

	/**
	 * Was the patch cut before it was sent?
	 *
	 * A cut patch is a review of a part of the change, and the reader of
	 * the record has to know it.
	 */
	patchTruncated?: boolean;
	/**
	 * Was the answer of the reviewer cut off?
	 *
	 * The output of the worker may be cut by the runner. An answer that
	 * was cut off is not a review, and the record has to say why the
	 * review failed.
	 */
	truncated?: boolean;
	/**
	 * The files of the scope whose patch was not delivered.
	 *
	 * A patch that is cut is a patch that was sent in a part: the review
	 * covers the files whose patch was in the text, and the files of this
	 * list were not reviewed.
	 */
	undeliveredFiles?: string[];
	/**
	 * The files of the scope that no review of the slice covered.
	 *
	 * A reviewer that ran out of time leaves the review open: the scope
	 * it did not read is named here, so the next request reviews exactly
	 * that and not the whole slice again. The findings that were verified
	 * are kept.
	 */
	outstandingFiles?: string[];
	/**
	 * The files of the scope that the reviewer read.
	 *
	 * A file that the reviewer read and found sound is covered, although
	 * it has no finding at all: the findings name the files that are
	 * defective, and the coverage is the scope the reviewer read. The
	 * record keeps the coverage, so a review that ran out of time later
	 * knows which scope another review of the slice already covered.
	 */
	coveredFiles?: string[];
	/**
	 * The question of the slice of the review.
	 *
	 * The question is what the reviewer was asked, and it is kept so a
	 * fresh session knows what the open scope still has to answer.
	 */
	question?: string;
	/**
	 * The checkpoint the reviewer was asked for.
	 *
	 * The checkpoint is the note of what the reviewer read. It survives
	 * the session that asked for it, so a fresh session continues the
	 * review instead of starting it again.
	 */
	checkpoint?: string;
	/**
	 * The files whose staged change is not anchored to the task start.
	 *
	 * The staged part of the patch of such a file is compared with the
	 * revision the task started at, and not with the index the task
	 * started at, because the index of the task start is not known. The
	 * staged part may therefore also hold a change that was staged before
	 * the task started, and the reader of the review has to know it.
	 */
	stagedUncertain?: string[];
	/**
	 * The files whose change was not shown as text.
	 *
	 * A file that is not text cannot be shown as a difference of lines:
	 * the bytes of such a file do not survive a difference. The change
	 * of these files was never shown to the reviewer, and the reader of
	 * the review has to know it.
	 */
	notTextFiles?: string[];
	/**
	 * The findings that the review made about a file whose patch was not
	 * delivered.
	 *
	 * The reviewer may have read the file in the working directory, but
	 * it did not read the change of that file. The finding is kept out of
	 * the review and named here, so that Pi may check it against the
	 * code.
	 */
	/**
	 * The findings the reviewer made about a file outside the patch.
	 *
	 * The reviewer never saw that file, so the finding cannot be
	 * checked. It is kept out of the review and named here.
	 */
	refusedFindings?: { id: string; path: string }[];
	droppedFindings?: {
		id: string;
		path: string;
		severity: string;
		evidence: string;
		fix: string;
	}[];
}

/**
 * How long the state of a review is kept.
 *
 * The state holds the findings of a reviewer, and they quote the code of
 * the user. A week is long enough for a session to ask for the review of
 * a job, and short enough that the state does not pile up.
 */
export const REVIEW_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * The store of the reviews.
 *
 * Every review is one file, so a review is never half written and a
 * reader never sees a review without its state.
 */
export class ReviewStore {
	/** The root of the store. */
	private readonly root: string;

	constructor(root: string) {
		this.root = root;
	}

	/** The directory of the reviews. */
	private reviewsDir(): string {
		return join(this.root, "agent-reviews");
	}

	/**
	 * Write the state of a review.
	 */
	write(record: ReviewRecord): void {
		const dir = this.reviewsDir();
		mkdirSync(dir, { recursive: true });
		atomicWriteFileSync(
			join(dir, `${record.jobId}.json`),
			JSON.stringify(record, null, 2),
		);
		this.expire();
	}

	/**
	 * The states that are too old go.
	 */
	expire(now: number = Date.now()): number {
		const dir = this.reviewsDir();
		if (!existsSync(dir)) return 0;
		let expired = 0;
		for (const name of readdirSync(dir)) {
			if (!name.endsWith(".json")) continue;
			const path = join(dir, name);
			try {
				if (now - statSync(path).mtimeMs <= REVIEW_RETENTION_MS) continue;
				rmSync(path, { force: true });
				expired++;
			} catch {
				// A state that cannot be removed stays: it harms nobody.
			}
		}
		return expired;
	}

	/**
	 * The state of a review.
	 */
	read(jobId: string): ReviewRecord | undefined {
		const path = join(this.reviewsDir(), `${jobId}.json`);
		if (!existsSync(path)) return undefined;
		try {
			const parsed = JSON.parse(readFileSync(path, "utf8")) as ReviewRecord;
			if (!parsed || typeof parsed.jobId !== "string") return undefined;
			return parsed;
		} catch {
			return undefined;
		}
	}

	/**
	 * The states of every review of the store.
	 */
	list(): ReviewRecord[] {
		const dir = this.reviewsDir();
		if (!existsSync(dir)) return [];
		const found: ReviewRecord[] = [];
		for (const name of readdirSync(dir)) {
			if (!name.endsWith(".json")) continue;
			const record = this.read(name.slice(0, -".json".length));
			if (record) found.push(record);
		}
		return found.sort((a, b) => b.startedAt - a.startedAt);
	}

	/**
	 * The file of the dispositions of the findings.
	 *
	 * A disposition is not the state of a job: it is the answer of the
	 * agent about one finding of one job, and it lives as long as the
	 * issue lives. A retry of a review names the same issue, and the
	 * disposition of the first attempt tells which todo holds it.
	 */
	private dispositionsFile(): string {
		return join(this.reviewsDir(), "dispositions.ndjson");
	}

	/**
	 * Record the disposition of a finding.
	 *
	 * The record is appended: a disposition is a fact of the machine,
	 * and the file grows with the findings that were checked.
	 */
	writeDisposition(disposition: FindingDisposition): void {
		mkdirSync(this.reviewsDir(), { recursive: true });
		appendFileSync(
			this.dispositionsFile(),
			`${JSON.stringify(disposition)}\n`,
			"utf8",
		);
	}

	/**
	 * Every disposition of the store.
	 *
	 * A line that cannot be read is skipped: a broken line does not
	 * undo the dispositions that came before it.
	 *
	 * The disposition of one finding is one fact: a finding that was
	 * written twice - once before its item of repair and once with it -
	 * is one disposition, and the last one is the state of it.
	 */
	dispositions(): FindingDisposition[] {
		const path = this.dispositionsFile();
		if (!existsSync(path)) return [];
		const found = new Map<string, FindingDisposition>();
		let raw = "";
		try {
			raw = readFileSync(path, "utf8");
		} catch {
			return [];
		}
		for (const line of raw.split("\n")) {
			if (line.trim().length === 0) continue;
			try {
				const parsed = JSON.parse(line) as FindingDisposition;
				if (!parsed || typeof parsed.jobId !== "string") continue;
				found.set(`${parsed.jobId}|${parsed.findingId}`, parsed);
			} catch {
				// A line that is not a disposition is not a disposition.
			}
		}
		return [...found.values()];
	}

	/**
	 * The disposition of one finding.
	 *
	 * The disposition of a finding is one fact, and the last line of it
	 * is the state of it: a retry of the agent reads the fact of the
	 * first attempt before it writes its own, so that the retry does not
	 * lose the item of repair that the first attempt wrote.
	 */
	dispositionOf(
		jobId: string,
		findingId: string,
	): FindingDisposition | undefined {
		for (const disposition of this.dispositions()) {
			if (
				disposition.jobId === jobId &&
				disposition.findingId === findingId
			) {
				return disposition;
			}
		}
		return undefined;
	}

	/**
	 * Hold the lock of the creation of the item of repair of an issue.
	 *
	 * The item of repair of an issue is one item, however many sessions
	 * confirm the issue. The lock is a file that only one session can
	 * create: a session that cannot take the lock waits for the other
	 * one, and it finds the item of repair that the other one wrote.
	 *
	 * A lock whose owner is gone is an abandoned lock: it is removed,
	 * because the session that held it will never release it.
	 *
	 * The lock is not taken by force: a session that waits too long does
	 * not write, because a write without the lock writes a second item
	 * of repair for one issue.
	 */
	holdIssueLock(issueKey: string, line?: number): (() => void) | null {
		const dir = this.claimsDir();
		mkdirSync(dir, { recursive: true });
		const path = join(dir, `${claimName(issueKey, line)}.lock`);
		const waited = 100;
		for (let attempt = 0; attempt < waited; attempt++) {
			try {
				const handle = openSync(path, "wx");
				// The lock holds the pid of its owner: a session that died
				// while it held the lock leaves it behind, and a later
				// session has to be able to tell that the owner is gone.
				writeFileSync(handle, `${process.pid}\n`, "utf8");
				closeSync(handle);
				return () => {
					try {
						unlinkSync(path);
					} catch {
						// The lock of another session is not ours to remove.
					}
				};
			} catch {
				// The lock is held by another session.
			}
			if (lockIsAbandoned(path)) {
				try {
					unlinkSync(path);
				} catch {
					// Another session removed it first.
				}
				continue;
			}
			sleep(LOCK_WAIT_MS / waited);
		}
		return null;
	}

	/**
	 * The directory of the claims of the creation of the items of repair.
	 */
	private claimsDir(): string {
		return join(this.reviewsDir(), "claims");
	}

	/**
	 * The disposition that holds the todo of an issue.
	 *
	 * The issue is the path and the words of the finding, and the place
	 * is the line of it: the same words about two places of a file are
	 * two issues, and each of them has its own todo.
	 */
	confirmedOfIssue(
		issueKey: string,
		line?: number,
	): FindingDisposition | undefined {
		for (const disposition of this.issueDispositions(issueKey, line)) {
			if (disposition.todoId === undefined) continue;
			return disposition;
		}
		return undefined;
	}

	/**
	 * Every confirmed disposition of an issue.
	 *
	 * A disposition without the id of its todo is one of them: the list
	 * of the session may not have reported the todo that was written, and
	 * the subject of it is then the only trace of the item of repair of
	 * the issue.
	 */
	issueDispositions(
		issueKey: string,
		line?: number,
	): FindingDisposition[] {
		return this.dispositions().filter(
			(disposition) =>
				disposition.disposition === "confirmed" &&
				disposition.issueKey === issueKey &&
				sameLine(disposition.line, line),
		);
	}
}

/**
 * The time a session waits for the lock of the creation of an item of
 * repair.
 *
 * The wait is long enough for the write of another session to end, and
 * short enough that a session does not wait for a lock that will never
 * be released.
 */
const LOCK_WAIT_MS = 2000;

/**
 * The name of the claim of an issue.
 *
 * The identity of an issue is the file and the words of the finding, and
 * it holds characters that a name of a file may not hold: the name of
 * the claim is the digest of it.
 */
function claimName(issueKey: string, line: number | undefined): string {
	return createHash("sha256")
		.update(`${issueKey}|${line ?? ""}`)
		.digest("hex");
}

/**
 * Is the lock of the creation held by a session that is gone?
 *
 * The lock holds the pid of its owner. A pid that no process holds any
 * more cannot release the lock, so the lock is abandoned. A lock that
 * holds no pid belongs to a session that is not known: it is abandoned
 * when it is older than the whole wait, because a session holds the
 * lock only for the time of one write.
 */
function lockIsAbandoned(path: string): boolean {
	let owner: string;
	try {
		owner = readFileSync(path, "utf8").trim();
	} catch {
		// The lock is gone already: it is not abandoned, it is free.
		return false;
	}
	const pid = Number.parseInt(owner, 10);
	if (!Number.isInteger(pid) || pid <= 0) {
		try {
			const age = Date.now() - statSync(path).mtimeMs;
			return age > LOCK_WAIT_MS;
		} catch {
			return false;
		}
	}
	try {
		// A signal of 0 asks the process whether it exists, and it
		// changes nothing.
		process.kill(pid, 0);
		return false;
	} catch (error) {
		// The process does not exist: the lock is abandoned. A signal
		// that the process may not receive is a permission problem and
		// not an abandoned lock.
		return (error as { code?: string }).code === "ESRCH";
	}
}

/**
 * Wait for a moment, without a promise.
 */
function sleep(ms: number): void {
	const shared = new SharedArrayBuffer(4);
	Atomics.wait(new Int32Array(shared), 0, 0, ms);
}
