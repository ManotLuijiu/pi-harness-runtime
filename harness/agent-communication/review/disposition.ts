/**
 * The disposition of a finding of an outside review.
 *
 * The findings of a reviewer are data. The agent checks them against
 * the code of the workspace, and the answer it gives is the
 * disposition: the finding is a defect of the project, or it is not, or
 * it is not known yet.
 *
 * A confirmed finding holds one item of repair of the workflow: one
 * `[REVIEW-FIX]` todo. A retry of a review names the same issue, and a
 * retry does not create a second todo: the issue is one issue and it
 * has one todo, however many reviews named it.
 *
 * The disposition never closes a todo, never changes the gate of the
 * validation and never approves anything. The model of the reviewer
 * cannot dispose of anything by itself: the disposition is a call of
 * the agent, and the agent is the one that checked the code.
 */

import { REVIEW_FIX_PREFIX } from "../../../packages/multi-phase-review/dist/classify.js";
import { findingKey, sameLine } from "./contract.ts";
import type { ReviewFinding } from "./contract.ts";
import { hashText } from "./digest.ts";
import type {
	FindingDisposition,
	ReviewStore,
	WorkspaceCheck,
} from "./store.ts";

/**
 * What the agent decided about a finding.
 */
export type DispositionKind = "confirmed" | "rejected" | "needs_check";

/**
 * The dispositions the agent may give.
 */
export const DISPOSITIONS: readonly DispositionKind[] = [
	"confirmed",
	"rejected",
	"needs_check",
];

/**
 * A todo of the list of the session, as the lookup finds it.
 *
 * The id of a todo is not the identity of the item of repair: the
 * identity is the issue that the metadata of the todo names. A todo that
 * carries no issue metadata is a todo that the agent wrote by hand, and
 * it belongs to the issue that looks for it by the subject of the place.
 */
export interface TodoMatch {
	/** The id of the todo in the list of the session. */
	id: number;
	/** The issue that the metadata of the todo names, when it names one. */
	issueKey?: string;
}

/**
 * The request of a disposition.
 */
export interface DispositionRequest {
	/** The review that named the finding. */
	jobId: string;
	/** The id of the finding inside the review. */
	findingId: string;
	/** What the agent decided. */
	disposition: DispositionKind;
	/** Why the agent decided that. */
	note?: string;
	/**
	 * The check of the finding against the code of the workspace.
	 *
	 * A confirmed finding needs one: the confirmation is a claim about
	 * the code of the workspace, and the check is the evidence of it.
	 */
	check?: WorkspaceCheck;
	/** The subject of the todo of a confirmed finding. */
	subject?: string;
}
/**
 * The results a check of the workspace may report.
 */
const CHECK_RESULTS: readonly string[] = [
	"defect",
	"not-a-defect",
	"unknown",
];

/**
 * The todo the list of the session is asked to write.
 */
export interface TodoRequest {
	/** The subject of the todo, in the imperative. */
	subject: string;
	/** What the todo is about. */
	description?: string;
	/** The facts of the todo that the workflow reads. */
	metadata: Record<string, unknown>;
}

/**
 * The answer of the list of the session.
 */
export interface TodoOutcome {
	/** The id of the todo that was written. */
	id?: number;
	/** Why the todo was not written. */
	error?: string;
}

/**
 * The result of a disposition.
 */
export interface DispositionOutcome {
	/** Was the disposition recorded? */
	ok: boolean;
	/** Why the disposition was not recorded. */
	problem?: string;
	/** What the agent decided. */
	disposition?: DispositionKind;
	/** The review that named the finding. */
	jobId?: string;
	/** The finding of the review. */
	findingId?: string;
	/** The file of the finding. */
	path?: string;
	/** The line of the finding. */
	line?: number;
	/** The identity of the issue. */
	issueKey?: string;
	/** The todo that holds the issue. */
	todoId?: number;
	/** The subject of that todo. */
	todoSubject?: string;
	/** Does the todo come from an earlier disposition of the same issue? */
	reused?: boolean;
	/** What happened, in a sentence. */
	reason?: string;
}

/**
 * The options of a disposition.
 */
export interface DispositionOptions {
	/** The store of the reviews. */
	store: ReviewStore;
	/** The request of the agent. */
	request: DispositionRequest;
	/** The list of the session, as the agent writes it. */
	createTodo: (todo: TodoRequest) => Promise<TodoOutcome>;
	/**
	 * The list of the session, as the agent reads it.
	 *
	 * The list is the place where the id of an item of repair is: the
	 * answer of the list may not report the todo that was written, and
	 * the id of it is then looked for by the subject of the item.
	 *
	 * The issue is a part of the lookup: a todo that another issue owns
	 * is not the item of repair of this issue, even when it holds the
	 * same subject.
	 */
	findTodo?: (
		subjects: readonly string[],
		issueKey: string,
	) => Promise<TodoMatch | undefined>;
	/**
	 * Is the review that named the finding current any more?
	 *
	 * The input of a review changes while the task goes on, and a review
	 * that does not describe the code of today may not create the work of
	 * a repair for the code of today.
	 */
	stale?: boolean;
	/**
	 * Is the review that named the finding current any more, now?
	 *
	 * The disposition waits: it waits for the lock of the issue and for
	 * the list of the session, and the input of the review may change
	 * while it waits. The freshness of the review is read again before
	 * the item of repair is written, so that the work is not created for
	 * a code that the review does not describe.
	 */
	freshness?: () => boolean;
	/** The clock of the record. */
	now?: () => number;
}

/**
 * The problem of a check of the workspace, when the check does not hold.
 *
 * A confirmation is a claim about the code of the workspace, and the
 * check is the evidence of the claim: the file of the scope that was
 * read, the line of it that was read, and what the read found there.
 *
 * A check of another place is not the check of that finding, and a
 * check of a file outside the scope of the review is not a check of
 * the workspace of the review at all.
 *
 * A rejected or a not-yet-known finding does not need a check: it must
 * not be made to invent one. A check that it carries anyway has to hold
 * like every other check.
 */
function checkProblem(
	request: DispositionRequest,
	finding: ReviewFinding,
	scopeFiles: readonly string[],
): string | undefined {
	const check = request.check;
	if (check === undefined) {
		if (request.disposition === "confirmed") {
			return "A confirmed finding needs the record of the check against the code of the workspace: the file of the scope that was read, the line of it that was read, and what the read found there.";
		}
		return undefined;
	}
	return (
		checkFileProblem(check, finding, scopeFiles) ??
		checkLineProblem(check, finding) ??
		checkResultProblem(check, request.disposition)
	);
}
/**
 * The problem of the file of a check, when the file does not hold.
 *
 * The file of a check is a file of the scope of the review, and it is
 * the file of the finding: a check of another file is not the check of
 * that finding.
 */
function checkFileProblem(
	check: WorkspaceCheck,
	finding: ReviewFinding,
	scopeFiles: readonly string[],
): string | undefined {
	if (typeof check.path !== "string" || check.path.trim().length === 0) {
		return "The check of the code of the workspace names no file.";
	}
	const path = check.path.trim();
	if (!scopeFiles.includes(path)) {
		return `The check of the code of the workspace names ${path}, which is not a file of the scope of the review: ${scopeFiles.join(", ") || "the scope of the review has no file"}.`;
	}
	if (path !== finding.path) {
		return `The check of the code of the workspace names ${path}, which is not the file of the finding (${finding.path}).`;
	}
	return undefined;
}
/**
 * The problem of the line of a check, when the line does not hold.
 *
 * A check that names no line holds at every place of the file. A check
 * that names a line names the place of the finding: the tolerance of
 * the place of the finding is the tolerance of the check.
 */
function checkLineProblem(
	check: WorkspaceCheck,
	finding: ReviewFinding,
): string | undefined {
	if (check.line === undefined) return undefined;
	if (
		typeof check.line !== "number" ||
		!Number.isInteger(check.line) ||
		check.line < 0
	) {
		return `The check of the code of the workspace names the line ${String(check.line)}, which is not a line of a file.`;
	}
	if (!sameLine(check.line, finding.line)) {
		return `The check of the code of the workspace names the line ${check.line}, which is not the place of the finding (${finding.path}${finding.line === undefined ? "" : `:${finding.line}`}).`;
	}
	return undefined;
}
/**
 * The problem of the result of a check, when the result does not hold.
 *
 * A confirmation is a claim that the code of the workspace holds the
 * defect, and a check that found no defect does not support it.
 */
function checkResultProblem(
	check: WorkspaceCheck,
	disposition: DispositionKind,
): string | undefined {
	if (!CHECK_RESULTS.includes(check.result)) {
		return `The check of the code of the workspace reports ${String(check.result)}, which is not one of ${CHECK_RESULTS.join(", ")}.`;
	}
	if (disposition === "confirmed" && check.result !== "defect") {
		return `The check of the code of the workspace reports ${check.result}, and a confirmation needs a check that found the defect.`;
	}
	return undefined;
}
/**
 * The subject of the todo of a confirmed finding.
 *
 * The subject names the place of the defect and nothing else: what has
 * to be fixed there is the work of the agent that reads it.
 *
 * The subject carries the mark of the issue beside the place: the issue
 * is the file and the words of the finding, and two different defects
 * of one place have the same place. Without the mark, the item of
 * repair of the second defect would be the item of the first, and the
 * second defect would have no item of repair of its own.
 */
function defaultSubject(
	path: string,
	line: number | undefined,
	issueKey: string,
): string {
	const where = line === undefined ? path : `${path}:${line}`;
	const mark = hashText(issueKey).slice(0, 6);
	return `${REVIEW_FIX_PREFIX} Fix the confirmed defect of ${where} (${mark})`;
}

/**
 * The plain subject of a place.
 *
 * The subject without the mark of the issue is the subject the agent
 * writes when it writes the item of repair by hand: the item of repair
 * of the issue is found by it when the list holds it.
 */
function plainSubject(path: string, line: number | undefined): string {
	const where = line === undefined ? path : `${path}:${line}`;
	return `${REVIEW_FIX_PREFIX} Fix the confirmed defect of ${where}`;
}

/**
 * The description of the todo of a confirmed finding.
 *
 * The description holds the words of the finding and the repair the
 * reviewer proposed. They are the evidence of the defect, and the
 * agent checked them before it confirmed the finding.
 */
function descriptionOf(
	evidence: string,
	fix: string,
	note?: string,
): string {
	const parts = [`The review found: ${evidence}`, `The review proposed: ${fix}`];
	if (note && note.trim().length > 0) parts.push(`The agent confirmed it: ${note}`);
	return parts.join("\n");
}

/**
 * The subject of the item of repair of a finding.
 *
 * The subject is the identity of the item of repair: a list that does
 * not report the id of the todo that was written leaves the subject as
 * the only trace of it, and a retry finds the item by its subject.
 */
function subjectOf(
	request: DispositionRequest,
	finding: ReviewFinding,
	issueKey: string,
): string {
	const wanted = request.subject?.trim();
	if (!wanted) return defaultSubject(finding.path, finding.line, issueKey);
	return wanted.startsWith(REVIEW_FIX_PREFIX)
		? wanted
		: `${REVIEW_FIX_PREFIX} ${wanted}`;
}

/**
 * The answer of a disposition, built from the record of it.
 */
function outcomeOf(
	base: FindingDisposition,
	extra: Partial<DispositionOutcome> & { reason: string },
): DispositionOutcome {
	return {
		ok: true,
		disposition: base.disposition,
		jobId: base.jobId,
		findingId: base.findingId,
		path: base.path,
		line: base.line,
		issueKey: base.issueKey,
		todoSubject: base.todoSubject,
		...extra,
	};
}

/**
 * The subjects under which the item of repair of an issue may be found.
 *
 * The subject of the item that is written and the subjects of the
 * dispositions of the issue are the same issue, and one of them may be
 * the todo that the list did not report or the one that the agent wrote
 * by hand.
 *
 * A subject that another issue holds is not a subject of this issue: a
 * todo with that subject may be the item of repair of the other defect,
 * and the defect of this issue would have no item of repair of its own.
 *
 * The plain subject of the place belongs to the place and not to the
 * issue: when another issue of the same place is confirmed, the plain
 * subject is that issue and not this one.
 */
function subjectsOf(
	store: ReviewStore,
	issue: {
		key: string;
		path: string;
		line: number | undefined;
		subject: string;
	},
): string[] {
	const others = store
		.dispositions()
		.filter(
			(disposition) =>
				disposition.disposition === "confirmed" &&
				disposition.issueKey !== issue.key,
		);
	const held = new Set(
		others
			.map((disposition) => disposition.todoSubject)
			.filter((value): value is string => typeof value === "string"),
	);
	const samePlace = others.some(
		(disposition) =>
			disposition.path === issue.path &&
			(disposition.line === issue.line ||
				issue.line === undefined ||
				disposition.line === undefined),
	);
	const candidates = [
		...store
			.issueDispositions(issue.key, issue.line)
			.map((disposition) => disposition.todoSubject),
		issue.subject,
		// The plain subject of the place: the item that the agent wrote
		// by hand is found by it, as long as no other issue of the same
		// place holds it.
		...(samePlace ? [] : [plainSubject(issue.path, issue.line)]),
	].filter((value): value is string => typeof value === "string");
	return [...new Set(candidates)].filter((value) => !held.has(value));
}

/**
 * Confirm a finding and give its issue one item of repair.
 *
 * The item of repair is one todo, however many reviews named the issue.
 * The list of the session is asked for it before a second one is
 * written: the list may not have reported the todo that was written, and
 * the agent may have written it by hand.
 */
async function confirmFinding(
	options: DispositionOptions,
	base: FindingDisposition,
	finding: ReviewFinding,
	subject: string,
): Promise<DispositionOutcome> {
	const issueKey = base.issueKey ?? findingKey(finding);
	// Two confirmations of the same issue that overlap in time would write
	// two items of repair for one issue. The lock of the issue makes the
	// second wait for the first, and the second finds the item of repair
	// that the first wrote.
	return creationLock(issueKey, finding.line).run(() =>
		confirmFindingLocked(options, base, finding, subject, issueKey),
	);
}

/**
 * The creations of the items of repair that are in flight.
 *
 * The key is the identity of the issue: the file and the words of the
 * finding. Two confirmations of the same issue wait for each other, and
 * the second one finds the item of repair that the first one wrote.
 */
const creations = new Map<string, Promise<unknown>>();

/**
 * The lock of the creation of the item of repair of an issue.
 */
function creationLock(
	issueKey: string,
	line: number | undefined,
): { run<T>(work: () => Promise<T>): Promise<T> } {
	const key = `${issueKey}|${line ?? ""}`;
	const previous = creations.get(key) ?? Promise.resolve();
	let release: () => void = () => {};
	const held = new Promise<void>((resolve) => {
		release = resolve;
	});
	const chain = previous.then(() => held);
	creations.set(key, chain);
	return {
		async run<T>(work: () => Promise<T>): Promise<T> {
			await previous;
			try {
				return await work();
			} finally {
				release();
				if (creations.get(key) === chain) creations.delete(key);
			}
		},
	};
}

/**
 * How long a claim of the creation of an item of repair is respected.
 *
 * The claim is written before the todo, so that another process that
 * confirms the same issue does not write a second item of repair. A
 * process that dies leaves the claim behind, and a claim that is older
 * than this is taken over.
 */
const CLAIM_TTL_MS = 60_000;

/**
 * The claim of the creation of the item of repair of an issue.
 *
 * The claim is a fact of the store: the last disposition of the finding
 * holds it while the todo is written, and the disposition with the id of
 * the todo replaces it.
 */
function claimOf(
	store: ReviewStore,
	issueKey: string,
	line: number | undefined,
	now: number,
): FindingDisposition | undefined {
	for (const disposition of store.issueDispositions(issueKey, line)) {
		if (disposition.claimed !== true) continue;
		if (now - disposition.at < CLAIM_TTL_MS) return disposition;
	}
	return undefined;
}

/**
 * The confirmation of a finding, with the lock of the issue held.
 */
async function confirmFindingLocked(
	options: DispositionOptions,
	base: FindingDisposition,
	finding: ReviewFinding,
	subject: string,
	issueKey: string,
): Promise<DispositionOutcome> {
	const store = options.store;
	// The lock of the issue is held while the item of repair is written.
	// The lock is a file of the store: it is held across the processes
	// of the machine, and a second process waits for the first and finds
	// the item of repair that the first wrote.
	const released = store.holdIssueLock(issueKey, finding.line);
	if (!released) {
		return outcomeOf(base, {
			reason:
				"The decision is recorded, and the item of repair of this issue is being written by another session. Look for the item of the repair in the list of the session before writing a second one.",
		});
	}
	try {
		return await confirmFindingHeld(
			options,
			base,
			finding,
			subject,
			issueKey,
		);
	} finally {
		released();
	}
}

/**
 * Is the review that named the finding current any more, now?
 *
 * The disposition waits: it waits for the lock of the issue and for the
 * list of the session. The input of the review may change while it
 * waits, and a review that does not describe the code of today may not
 * create the work of a repair for the code of today.
 *
 * A freshness that cannot be read is not a freshness that holds: the
 * work is not created from a review that may not describe the code of
 * today.
 */
function freshnessOf(options: DispositionOptions): boolean {
	if (options.stale) return true;
	if (!options.freshness) return false;
	try {
		return options.freshness() === true;
	} catch {
		return true;
	}
}

/**
 * The confirmation of a finding, with the lock of the issue held.
 */
async function confirmFindingHeld(
	options: DispositionOptions,
	base: FindingDisposition,
	finding: ReviewFinding,
	subject: string,
	issueKey: string,
): Promise<DispositionOutcome> {
	const store = options.store;
	const now = options.now ?? Date.now;
	// The state of the issue is read again: another session may have
	// written the item of repair while this one waited for the lock.
	const known = store.confirmedOfIssue(issueKey, finding.line);
	if (known && known.todoId !== undefined) {
		// The durable fact of the reuse is written: the row of this
		// confirmation names the item of repair of the issue, so that a
		// reader of the record finds it without reading the answer.
		store.writeDisposition({
			...base,
			todoId: known.todoId,
			todoSubject: known.todoSubject ?? subject,
		});
		return outcomeOf(base, {
			todoId: known.todoId,
			todoSubject: known.todoSubject ?? subject,
			reused: true,
			reason: `The issue already has its item of repair: todo #${known.todoId}. A retry of the review does not create a second one.`,
		});
	}
	if (options.findTodo) {
		const match = await options.findTodo(
			subjectsOf(store, {
				key: issueKey,
				path: finding.path,
				line: finding.line,
				subject,
			}),
			issueKey,
		);
		if (match !== undefined) {
			// The identity of the item of repair is the issue that the
			// metadata of the todo names. A todo of another issue is not
			// the item of repair of this one, even when it holds the same
			// subject.
			if (match.issueKey === undefined || match.issueKey === issueKey) {
				store.writeDisposition({ ...base, todoId: match.id, todoSubject: subject });
				return outcomeOf(base, {
					todoId: match.id,
					todoSubject: subject,
					reused: true,
					reason: `The issue already has its item of repair: todo #${match.id}. A retry of the review does not create a second one.`,
				});
			}
		}
	}
	// The review is not current any more: the input of it changed after
	// it was captured, and the item of repair is work for the code of
	// today. The decision of the agent is a fact and it stays, but no
	// new work is created from a review that does not describe the code
	// of today.
	//
	// The freshness is read again here: the disposition waited for the
	// list of the session, and the input of the review may have changed
	// while it waited.
	if (freshnessOf(options)) {
		return outcomeOf(base, {
			reason:
				"The decision is recorded, but the review is not current any more: the input of it changed after it was captured, so it does not describe the code of today. No new item of repair is created from it. Ask the review again and dispose of the finding then.",
		});
	}
	// Another process may be writing the item of repair of this issue at
	// this very moment. The claim of the creation is written before the
	// todo, and a claim that is still fresh is respected: the item of
	// repair of an issue is one item, however many processes confirm it.
	const claim = claimOf(store, issueKey, finding.line, now());
	if (claim !== undefined) {
		return outcomeOf(base, {
			reason:
				"The decision is recorded, and the item of repair of this issue is being written by another confirmation of it. Look for the item of the repair in the list of the session before writing a second one.",
		});
	}
	store.writeDisposition({ ...base, claimed: true });
	const created = await options.createTodo({
		subject,
		description: descriptionOf(finding.evidence, finding.fix, options.request.note),
		metadata: {
			kind: "review_fix",
			issueKey,
			path: finding.path,
			line: finding.line,
			jobId: base.jobId,
			findingId: finding.id,
		},
	});
	if (created.id === undefined) {
		// The claim is released: the list of the session did not write the
		// item of repair, and the next attempt of the agent has to be
		// able to write it.
		store.writeDisposition(base);
		return outcomeOf(base, {
			reason: `The disposition is recorded, but the list of the session did not report the item of repair, so the disposition holds no id of it: ${created.error ?? "the list of the session did not report the todo"}. Look for the subject in the list before writing one: ${subject}`,
		});
	}
	store.writeDisposition({ ...base, todoId: created.id, todoSubject: subject });
	return outcomeOf(base, {
		todoId: created.id,
		todoSubject: subject,
		reused: false,
		reason: `The finding is confirmed and its item of repair is todo #${created.id}.`,
	});
}

/**
 * Record the disposition of a finding.
 *
 * The disposition is recorded before the todo is written: a list that
 * refuses the todo leaves the disposition, and the next attempt of the
 * agent finds it and writes the todo then.
 */
export async function disposeFinding(
	options: DispositionOptions,
): Promise<DispositionOutcome> {
	const request = options.request;
	const store = options.store;
	const now = options.now ?? Date.now;
	const record = store.read(request.jobId);
	if (!record) {
		return {
			ok: false,
			problem: `The review ${request.jobId} is not known: there is no state of it on this machine.`,
		};
	}
	if (!record.payload || record.status !== "completed") {
		return {
			ok: false,
			problem: `The review ${request.jobId} has no findings to dispose of: its state is ${record.status}.`,
		};
	}
	const finding = record.payload.findings.find(
		(candidate) => candidate.id === request.findingId,
	);
	if (!finding) {
		const ids = record.payload.findings.map((candidate) => candidate.id);
		return {
			ok: false,
			problem: `The review ${request.jobId} does not name a finding ${request.findingId}. Its findings are: ${ids.join(", ") || "none"}.`,
		};
	}
	const issueKey = findingKey(finding);
	const subject = subjectOf(request, finding, issueKey);
	const problem = checkProblem(request, finding, record.scopeFiles);
	if (problem !== undefined) {
		return {
			ok: false,
			problem,
		};
	}
	// The disposition of the finding is read before the base is written:
	// the last line of a disposition is its state, and a base that does
	// not carry the item of repair of the first attempt would erase it.
	const known = store.dispositionOf(request.jobId, finding.id);
	const claimIsLive =
		known?.claimed === true && now() - known.at < CLAIM_TTL_MS;
	const base: FindingDisposition = {
		jobId: request.jobId,
		findingId: finding.id,
		path: finding.path,
		line: finding.line,
		evidence: finding.evidence,
		issueKey,
		disposition: request.disposition,
		note: request.note,
		...(request.check === undefined ? {} : { check: request.check }),
		...(request.disposition === "confirmed" ? { todoSubject: subject } : {}),
		// The item of repair that the first attempt wrote is kept: the
		// base of a retry does not lose the fact of the attempt.
		...(known?.todoId === undefined
			? {}
			: {
					todoId: known.todoId,
					todoSubject: known.todoSubject ?? subject,
				}),
		// A claim that is still fresh is kept: the item of repair of an
		// issue is one item, however many processes confirm it.
		...(claimIsLive ? { claimed: true } : {}),
		at: now(),
	};
	store.writeDisposition(base);
	if (request.disposition !== "confirmed") {
		return outcomeOf(base, {
			reason:
				request.disposition === "rejected"
					? "The finding is not a defect of the project, so no item of repair holds it."
					: "The finding is not known to be a defect yet, so no item of repair holds it.",
		});
	}
	return confirmFinding(options, base, finding, subject);
}
