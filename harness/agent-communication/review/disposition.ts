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
import { findingKey } from "./contract.ts";
import type { ReviewFinding } from "./contract.ts";
import { hashText } from "./digest.ts";
import type { FindingDisposition, ReviewStore } from "./store.ts";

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
	/** The subject of the todo of a confirmed finding. */
	subject?: string;
}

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
	 */
	findTodo?: (subjects: readonly string[]) => Promise<number | undefined>;
	/**
	 * Is the review that named the finding current any more?
	 *
	 * The input of a review changes while the task goes on, and a review
	 * that does not describe the code of today may not create the work of
	 * a repair for the code of today.
	 */
	stale?: boolean;
	/** The clock of the record. */
	now?: () => number;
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
	return [...new Set(candidates)].filter(
		(value) => value === issue.subject || !held.has(value),
	);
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
	const store = options.store;
	const issueKey = base.issueKey ?? findingKey(finding);
	const known = store.confirmedOfIssue(issueKey, finding.line);
	if (known && known.todoId !== undefined) {
		return outcomeOf(base, {
			todoId: known.todoId,
			todoSubject: known.todoSubject ?? subject,
			reused: true,
			reason: `The issue already has its item of repair: todo #${known.todoId}. A retry of the review does not create a second one.`,
		});
	}
	if (options.findTodo) {
		const found = await options.findTodo(
			subjectsOf(store, {
				key: issueKey,
				path: finding.path,
				line: finding.line,
				subject,
			}),
		);
		if (found !== undefined) {
			store.writeDisposition({ ...base, todoId: found, todoSubject: subject });
			return outcomeOf(base, {
				todoId: found,
				todoSubject: subject,
				reused: true,
				reason: `The issue already has its item of repair: todo #${found}. A retry of the review does not create a second one.`,
			});
		}
	}
	// The review is not current any more: the input of it changed after
	// it was captured, and the item of repair is work for the code of
	// today. The decision of the agent is a fact and it stays, but no
	// new work is created from a review that does not describe the code
	// of today.
	if (options.stale) {
		return outcomeOf(base, {
			reason:
				"The decision is recorded, but the review is not current any more: the input of it changed after it was captured, so it does not describe the code of today. No new item of repair is created from it. Ask the review again and dispose of the finding then.",
		});
	}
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
	const base: FindingDisposition = {
		jobId: request.jobId,
		findingId: finding.id,
		path: finding.path,
		line: finding.line,
		evidence: finding.evidence,
		issueKey,
		disposition: request.disposition,
		note: request.note,
		...(request.disposition === "confirmed" ? { todoSubject: subject } : {}),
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
