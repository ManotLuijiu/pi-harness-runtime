#!/usr/bin/env bun
/**
 * Publish the review status of a release candidate.
 *
 * The approval of a reviewer lives in the blackboard of the project,
 * and a runner of a workflow cannot read it. The status of the candidate
 * is therefore written where both can see it: a check run of the exact
 * commit of the candidate.
 *
 * What is published:
 *
 *   - the status of the reviewer: the approval of the whole task, the
 *     code it was made of, and the reason when it refuses;
 *   - the release by the rule of the owner, when the rule released the
 *     candidate. The release never clears a candidate: `main` belongs
 *     to the owner.
 *
 * The status is bound to the candidate in two ways: the commit it is
 * written for, and the digest of the reviewed files at that commit. A
 * candidate whose code is not the code of the approval is refused.
 *
 * A release to `main` is refused while unreviewed code waits on
 * `develop`, and the publisher refuses to publish a status that clears
 * such a candidate.
 *
 * The publisher never invents a status: it reads the machine, and it
 * writes what it read. When it cannot write, it says so and stops.
 *
 * Usage:
 *   bun scripts/publish-release-review-status.ts [--sha <commit>] [--repo <owner/name>]
 */

import { execFileSync } from "node:child_process";
import {
	WriteReviewBlackboard,
	resolveProjectRoot,
} from "../packages/write-review/dist/index.js";
import { codeDigestOfCommit } from "../harness/code-digest.ts";
import { harnessRoot } from "../harness/harness-root.ts";
import { UnreviewedPushStore } from "../harness/agent-communication/review/unreviewed.ts";
import { OwnerReleaseStore } from "../harness/agent-communication/review/owner-release.ts";
import {
	OWNER_RULE_CHECK,
	OWNER_RULE_EXTERNAL_ID,
	REVIEW_STATUS_CHECK,
	REVIEW_STATUS_EXTERNAL_ID,
	encodeReviewStatus,
} from "./lib/release-review-status.mjs";

/** The scope of an approval of the whole task. */
const WHOLE_TASK_SCOPE = "task-diff";

/** The facts of the review of a project, as the blackboard holds them. */
export interface ReviewFacts {
	/** The phase of the review. */
	phase: string;
	/** The verdict of the reviewer. */
	verdict?: string;
	/** Where the verdict comes from. */
	source?: string;
	/** The scope of the verdict. */
	scope?: string;
	/** The digest of the code the verdict is about. */
	digest?: string;
	/** The files the verdict is about. */
	files?: string[];
	/** The job of the review the verdict comes from. */
	jobId?: string;
	/** The verdicts of the parts of the task. */
	parts: Record<string, { verdict: string }>;
}

/** The release of the owner that covers a candidate. */
export interface OwnerReleaseFacts {
	/** The commit that the rule of the owner released. */
	commit: string;
	/** The digest of the code of that commit. */
	digest: string;
	/** The task of the release. */
	taskId: string;
	/** The branch the release authorizes. */
	branch: string;
	/** The round that was released. */
	round: number;
}

/** The facts of the machine about a candidate. */
export interface CandidateFacts {
	/** The commit of the candidate. */
	sha: string;
	/** The review of the project, when there is one. */
	review?: ReviewFacts;
	/** The digest of the reviewed files at the candidate. */
	candidateDigest?: string;
	/** The pushes that wait for the review of Codex. */
	waitingUnreviewed: number;
	/** Why the state of the pushes could not be read. */
	unreviewedUnreadable?: string;
	/** The releases of the owner that wait for the review of Codex. */
	waitingOwnerReleases: number;
	/** Why the state of the releases could not be read. */
	ownerUnreadable?: string;
	/** The release of the owner that covers the candidate. */
	ownerRelease?: OwnerReleaseFacts;
}

/** What is published about a candidate. */
export interface StatusDecision {
	/** Whether the artifact clears the candidate. */
	cleared: boolean;
	/** The verdict of the reviewer. */
	verdict: string;
	/** Where the verdict comes from. */
	source: string;
	/** The digest of the code the status is about. */
	digest: string | null;
	/** The task the verdict belongs to. */
	taskId: string | null;
	/** The job of the review the verdict comes from. */
	jobId: string | null;
	/** The scope of the verdict. */
	scope: string | null;
	/** The files the verdict is about. */
	files: string[];
	/** Why the candidate is not released. */
	reason: string | null;
}

/** A check run of a commit, as GitHub reports it. */
export interface CheckRun {
	id?: number;
	name?: string;
	external_id?: string;
	status?: string;
	conclusion?: string;
	head_sha?: string;
	output?: { title?: string; summary?: string; text?: string };
}

/** The status that is written into a run. */
export interface StatusBody {
	/** The name of the artifact. */
	name: string;
	/** The marker of the runs of this harness. */
	externalId: string;
	/** The commit the status is about. */
	sha: string;
	/** The conclusion of the run. */
	conclusion: "success" | "failure";
	/** The title of the run. */
	title: string;
	/** The summary of the run. */
	summary: string;
	/** The payload of the run. */
	text: string;
}

/** The way the status of a candidate is written. */
export interface CheckRunClient {
	/** The runs of a commit. */
	runsOf(sha: string): CheckRun[];
	/** Write a status, and replace the earlier run of this harness. */
	write(body: StatusBody): { created: boolean; id?: number };
}

/**
 * The status of the reviewer of a candidate.
 *
 * The status clears the candidate when the approval of the reviewer is
 * about the whole task, when it is the code of the candidate, and when
 * no unreviewed code waits on the branch.
 */
export function decideReviewerStatus(facts: CandidateFacts): StatusDecision {
	const base = {
		verdict: "unknown",
		source: "unknown",
		digest: null,
		taskId: null,
		jobId: null,
		scope: null,
		files: [] as string[],
	};
	const refuse = (reason: string, verdict = base.verdict): StatusDecision => ({
		...base,
		cleared: false,
		verdict,
		reason,
	});
	const review = facts.review;
	if (!review) {
		return refuse("there is no review of the task");
	}
	const files = review.files ?? [];
	const scope = review.scope ?? null;
	const jobId = review.jobId ?? null;
	const digest = review.digest ?? null;
	if (review.phase !== "approved") {
		return refuse(
			`the review of the task is "${review.phase}"`,
			review.verdict ?? review.phase,
		);
	}
	if (review.verdict !== "approved") {
		return refuse(
			`the reviewer answered "${review.verdict ?? "nothing"}"`,
			review.verdict ?? "unknown",
		);
	}
	if (review.source !== "reviewer") {
		return refuse(
			`the verdict comes from "${review.source ?? "nowhere"}" and not from the reviewer`,
			review.verdict ?? "unknown",
		);
	}
	if (review.scope !== WHOLE_TASK_SCOPE) {
		return refuse(
			`the approval is about "${review.scope ?? "an unnamed scope"}" and not about the whole task`,
			review.verdict ?? "unknown",
		);
	}
	const refused = Object.entries(review.parts).find(
		([, part]) => part.verdict !== "approved",
	);
	if (refused) {
		return refuse(
			`the review of the part "${refused[0]}" asks for changes`,
			review.verdict ?? "unknown",
		);
	}
	if (!digest) {
		return refuse("the approval names no code", review.verdict ?? "unknown");
	}
	if (files.length === 0) {
		return refuse("the approval names no files", review.verdict ?? "unknown");
	}
	if (!facts.candidateDigest) {
		return refuse(
			"the digest of the candidate is unknown",
			review.verdict ?? "unknown",
		);
	}
	if (facts.candidateDigest !== digest) {
		return refuse(
			"the code of the candidate is not the code of the approval",
			review.verdict ?? "unknown",
		);
	}
	if (facts.unreviewedUnreadable) {
		return refuse(
			"the pushes that wait for the review of Codex cannot be read",
			review.verdict ?? "unknown",
		);
	}
	if (facts.waitingUnreviewed > 0) {
		return refuse(
			`${facts.waitingUnreviewed} push(es) wait for the review of Codex`,
			review.verdict ?? "unknown",
		);
	}
	if (facts.ownerUnreadable) {
		return refuse(
			"the releases of the owner cannot be read",
			review.verdict ?? "unknown",
		);
	}
	if (facts.waitingOwnerReleases > 0) {
		return refuse(
			`${facts.waitingOwnerReleases} release(s) of the owner wait for the review of Codex`,
			review.verdict ?? "unknown",
		);
	}
	return {
		cleared: true,
		verdict: "approved",
		source: "reviewer",
		digest: facts.candidateDigest,
		taskId: null,
		jobId,
		scope,
		files,
		reason: null,
	};
}

/**
 * The release by the rule of the owner of a candidate.
 *
 * The release never clears a candidate. It says that the rule of the
 * owner released the code, and that `main` belongs to the owner.
 */
export function decideOwnerStatus(facts: CandidateFacts): StatusDecision | null {
	const release = facts.ownerRelease;
	if (!release) return null;
	return {
		cleared: false,
		verdict: "released-by-owner-rule",
		source: "owner-rule",
		digest: release.digest,
		taskId: release.taskId,
		jobId: null,
		scope: null,
		files: [],
		reason: `the rule of the owner released ${release.commit} of round ${release.round}`,
	};
}

/**
 * The payload of a status, as it is written into the run.
 */
export function payloadOf(
	facts: CandidateFacts,
	decision: StatusDecision,
	at: string,
): string {
	return encodeReviewStatus({
		sha: facts.sha,
		digest: decision.digest,
		verdict: decision.verdict,
		source: decision.source,
		jobId: decision.jobId,
		taskId: decision.taskId,
		scope: decision.scope,
		files: decision.files,
		at,
		reason: decision.reason,
		waitingUnreviewed: facts.waitingUnreviewed,
		waitingOwnerReleases: facts.waitingOwnerReleases,
	});
}

/**
 * The title and the summary of a status, as a reader of the pull
 * request sees them.
 */
export function titleOf(
	name: string,
	facts: CandidateFacts,
	decision: StatusDecision,
): { title: string; summary: string } {
	const short = facts.sha.slice(0, 7);
	if (decision.cleared) {
		return {
			title: `${name}: the candidate ${short} carries the approval of the reviewer`,
			summary: `The approval of the reviewer is about the code of ${short} (${decision.digest}).`,
		};
	}
	return {
		title: `${name}: the candidate ${short} is not released`,
		summary: decision.reason ?? "the candidate is not released",
	};
}

/**
 * Read the facts of the machine about a candidate.
 */
export function readCandidateFacts(options: {
	root: string;
	sha: string;
	home?: string;
	/** Whether a commit is part of the candidate. */
	covers?: (commit: string) => boolean;
}): CandidateFacts {
	const root = options.root;
	const home = harnessRoot({ root: options.home });
	const blackboard = new WriteReviewBlackboard(root);
	const status = blackboard.load();
	const review: ReviewFacts | undefined = status
		? {
				phase: status.phase,
				verdict: status.verdict,
				source: status.verdictSource,
				scope: status.verdictScope,
				digest: status.verdictDigest,
				files: status.verdictFiles,
				jobId: status.verdictJobId,
				parts: status.partVerdicts ?? {},
			}
		: undefined;
	const files = review?.files ?? [];
	const candidateDigest =
		files.length > 0 ? codeDigestOfCommit(root, options.sha, files) : undefined;

	const unreviewed = new UnreviewedPushStore(home).state();
	let ownerRecords: ReturnType<OwnerReleaseStore["list"]> = [];
	let ownerUnreadable: string | undefined;
	try {
		ownerRecords = new OwnerReleaseStore(home).list();
	} catch (error) {
		ownerUnreadable =
			error instanceof Error ? error.message : String(error);
	}
	const covers = options.covers ?? (() => false);
	const ownerRelease = ownerRecords
		.filter((record) => record.commit === options.sha || covers(record.commit))
		.sort((a, b) => b.time.localeCompare(a.time))[0];

	return {
		sha: options.sha,
		review,
		candidateDigest,
		waitingUnreviewed: unreviewed.open.length,
		unreviewedUnreadable: unreviewed.unreadable,
		waitingOwnerReleases: ownerRecords.filter(
			(record) => record.status === "open",
		).length,
		ownerUnreadable,
		ownerRelease: ownerRelease
			? {
					commit: ownerRelease.commit,
					digest: ownerRelease.digest,
					taskId: ownerRelease.taskId,
					branch: ownerRelease.branch,
					round: ownerRelease.round,
				}
			: undefined,
	};
}

/**
 * The `gh` command, with its answer.
 */
function gh(args: string[], cwd: string, input?: string): string {
	return execFileSync("gh", args, {
		cwd,
		encoding: "utf8",
		...(input === undefined ? {} : { input }),
	});
}

/**
 * The client that writes the status through the `gh` command.
 */
export function ghCheckRunClient(options: {
	repo: string;
	cwd: string;
}): CheckRunClient {
	const { repo, cwd } = options;
	const runsOf = (sha: string): CheckRun[] => {
		const raw = gh(
			["api", `repos/${repo}/commits/${sha}/check-runs?per_page=100`],
			cwd,
		);
		const parsed = JSON.parse(raw) as { check_runs?: CheckRun[] };
		return Array.isArray(parsed.check_runs) ? parsed.check_runs : [];
	};
	return {
		runsOf,
		write(body: StatusBody) {
			const existing = runsOf(body.sha).find(
				(run) =>
					run.name === body.name && run.external_id === body.externalId,
			);
			const payload = {
				head_sha: body.sha,
				name: body.name,
				external_id: body.externalId,
				status: "completed",
				conclusion: body.conclusion,
				output: { title: body.title, summary: body.summary, text: body.text },
			};
			if (existing?.id !== undefined) {
				gh(
					[
						"api",
						"--method",
						"PATCH",
						`repos/${repo}/check-runs/${existing.id}`,
						"--input",
						"-",
					],
					cwd,
					JSON.stringify(payload),
				);
				return { created: false, id: existing.id };
			}
			const created = JSON.parse(
				gh(
					["api", "--method", "POST", `repos/${repo}/check-runs`, "--input", "-"],
					cwd,
					JSON.stringify(payload),
				),
			) as { id?: number };
			return { created: true, id: created.id };
		},
	};
}

/**
 * The commit of the branch on the remote.
 */
export function remoteSha(branch: string, cwd: string): string {
	const raw = gh(["ls-remote", "origin", `refs/heads/${branch}`], cwd).trim();
	const sha = raw.split(/\s+/)[0] ?? "";
	if (!/^[a-f0-9]{40}$/.test(sha)) {
		throw new Error(`the branch ${branch} has no commit on the remote`);
	}
	return sha;
}

/**
 * The repository of the checkout.
 */
export function repositoryOf(cwd: string): string {
	const raw = gh(
		["repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"],
		cwd,
	).trim();
	if (!/^[\w.-]+\/[\w.-]+$/.test(raw)) {
		throw new Error("the repository of the checkout is unknown");
	}
	return raw;
}

/**
 * Whether a commit is part of the candidate.
 */
export function coversOf(cwd: string): (commit: string) => boolean {
	return (commit: string) => {
		try {
			execFileSync("git", ["merge-base", "--is-ancestor", commit, "HEAD"], {
				cwd,
				stdio: "ignore",
			});
			return true;
		} catch {
			return false;
		}
	};
}

/**
 * The options of the publisher.
 */
export interface PublishOptions {
	/** The facts of the machine about the candidate. */
	facts: CandidateFacts;
	/** The way the status is written. */
	client: CheckRunClient;
	/** The clock of the publisher. */
	now?: () => Date;
}

/**
 * Publish the status of a candidate.
 *
 * The status of the reviewer is always written. The release by the rule
 * of the owner is written when the rule released the candidate, and an
 * earlier run of it is withdrawn when it does not any more.
 */
export function publishReleaseReviewStatus(options: PublishOptions): {
	reviewer: StatusDecision;
	owner: StatusDecision | null;
	cleared: boolean;
} {
	const at = (options.now?.() ?? new Date()).toISOString();
	const reviewer = decideReviewerStatus(options.facts);
	const reviewerTitle = titleOf(REVIEW_STATUS_CHECK, options.facts, reviewer);
	options.client.write({
		name: REVIEW_STATUS_CHECK,
		externalId: REVIEW_STATUS_EXTERNAL_ID,
		sha: options.facts.sha,
		conclusion: reviewer.cleared ? "success" : "failure",
		title: reviewerTitle.title,
		summary: reviewerTitle.summary,
		text: payloadOf(options.facts, reviewer, at),
	});

	const owner = decideOwnerStatus(options.facts);
	const ownerRun = options.client
		.runsOf(options.facts.sha)
		.find(
			(run) =>
				run.name === OWNER_RULE_CHECK &&
				run.external_id === OWNER_RULE_EXTERNAL_ID,
		);
	if (owner || ownerRun) {
		const decision: StatusDecision = owner ?? {
			cleared: false,
			verdict: "unknown",
			source: "owner-rule",
			digest: null,
			taskId: null,
			jobId: null,
			scope: null,
			files: [],
			reason: "the rule of the owner did not release this candidate",
		};
		const ownerTitle = titleOf(OWNER_RULE_CHECK, options.facts, decision);
		options.client.write({
			name: OWNER_RULE_CHECK,
			externalId: OWNER_RULE_EXTERNAL_ID,
			sha: options.facts.sha,
			conclusion: owner ? "success" : "failure",
			title: ownerTitle.title,
			summary: ownerTitle.summary,
			text: payloadOf(options.facts, decision, at),
		});
	}

	return { reviewer, owner, cleared: reviewer.cleared };
}

/**
 * The exit code of a publisher that published a status of a candidate
 * that is not released.
 */
export const EXIT_NOT_RELEASED = 3;

/**
 * The exit code of a publisher that could not write the status.
 */
export const EXIT_NOT_PUBLISHED = 4;

/**
 * The arguments of the publisher.
 */
function parseArgs(argv: string[]): { sha?: string; repo?: string; branch: string } {
	const args = { branch: "develop" } as {
		sha?: string;
		repo?: string;
		branch: string;
	};
	for (let index = 0; index < argv.length; index++) {
		const arg = argv[index];
		const value = argv[index + 1];
		if (arg === "--sha" && value) {
			args.sha = value;
			index++;
		} else if (arg === "--repo" && value) {
			args.repo = value;
			index++;
		} else if (arg === "--branch" && value) {
			args.branch = value;
			index++;
		}
	}
	return args;
}

/**
 * Publish the status of the candidate of the checkout.
 */
export function main(argv: string[] = process.argv.slice(2)): number {
	const args = parseArgs(argv);
	const root = resolveProjectRoot(process.cwd());
	try {
		const sha = args.sha ?? remoteSha(args.branch, root);
		const repo = args.repo ?? repositoryOf(root);
		const facts = readCandidateFacts({
			root,
			sha,
			covers: coversOf(root),
		});
		const result = publishReleaseReviewStatus({
			facts,
			client: ghCheckRunClient({ repo, cwd: root }),
		});
		console.log(
			result.cleared
				? `the candidate ${sha.slice(0, 7)} carries the approval of the reviewer`
				: `the candidate ${sha.slice(0, 7)} is not released: ${result.reviewer.reason}`,
		);
		return result.cleared ? 0 : EXIT_NOT_RELEASED;
	} catch (error) {
		console.error(
			`the review status of the candidate could not be published: ${
				error instanceof Error ? error.message : String(error)
			}`,
		);
		return EXIT_NOT_PUBLISHED;
	}
}

if (import.meta.main) {
	process.exitCode = main();
}
