/**
 * The tool of the outside review.
 *
 * The agent may ask a worker of another vendor to review a change of the
 * project. The tool starts the review, waits for it within the budget of
 * the call and shows what the reviewer found.
 *
 * The tool never approves anything. A review is data: its findings are
 * checked by the agent against the code of the workspace, and a confirmed
 * finding becomes a review-fix item of the workflow. The model output
 * never closes a todo, never satisfies the gate of the validation and
 * never grants an approval.
 */

import { Type } from "typebox";
import {
	defineTool,
	type ExtensionAPI,
	type ExtensionContext,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { providerFromModelId } from "../../../packages/providers/dist/provider-id.js";
import {
	DISPOSITIONS,
	type DispositionKind,
	type DispositionOutcome,
	type TodoMatch,
	type TodoOutcome,
	type TodoRequest,
} from "./disposition.ts";
import type { ReviewAttempt, ReviewRuntime } from "./runtime.ts";
import type { FindingDisposition, ReviewRecord } from "./store.ts";
import type { ConsultSender } from "../types.ts";
import { CONSULT_TARGETS, isConsultTarget } from "../types.ts";

/**
 * The name of the tool that asks a reviewer.
 */
export const AGENT_REVIEW_TOOL = "agent_review";

/**
 * The name of the tool that disposes of a finding.
 */
export const AGENT_REVIEW_DISPOSITION_TOOL = "agent_review_disposition";

/**
 * The details of a tool result.
 */
export interface ReviewToolDetails {
	/** The id of the job. */
	jobId: string;
	/** The state of the job. */
	status: string;
	/** The worker that reviewed. */
	target: string;
	/** The verdict of the reviewer, when it answered. */
	verdict?: string;
	/** The independence of the review. */
	independence?: string;
	/** Is the input of the review changed? */
	stale?: boolean;
	/**
	 * The parts of a split change.
	 *
	 * A change that is too large for one review is read in parts, and
	 * every part is a review of its own. The parts are named with their
	 * job, so that a finding of a part can be recorded against the
	 * review that named it.
	 */
	parts?: {
		/** The job of the part. */
		jobId: string;
		/** The place of the part in the change. */
		index?: number;
		/** The number of the parts of the change. */
		total?: number;
		/** The state of the part. */
		status: string;
	}[];
}

/**
 * The options of the tool.
 */
export interface ReviewToolOptions {
	/** The runtime of the reviews. */
	runtime: ReviewRuntime;
	/** The identity of the session. */
	sender: () => ConsultSender;
	/** The canonical absolute path of the workspace of the session. */
	workspace: () => string;
	/** How long a tool call waits for the review. */
	waitMs?: number;
}

/**
 * The parameters of the tool.
 */
const reviewParameters = Type.Object({
	target: Type.String({
		description:
			"The reviewer: codex or claude. The reviewer is the user's own CLI of that name, and it may not be a known author of the scope.",
		enum: [...CONSULT_TARGETS],
	}),
	scope: Type.String({
		description:
			"The scope of the review: a chunk of the task diff, or the whole task diff.",
		enum: ["chunk", "task-diff"],
	}),
	chunkId: Type.Optional(
		Type.String({
			description:
				"The chunk to review, when the scope is a chunk. The first chunk of the task is reviewed when the chunk is not named.",
		}),
	),
	requirements: Type.Optional(
		Type.String({
			description:
				"The requirements of the task, as the reviewer has to read them. They are part of the input of the review: a change of them makes the result stale.",
		}),
	),
	timeoutMs: Type.Optional(
		Type.Number({
			description: "How long the reviewer may take, in milliseconds.",
		}),
	),
});

/**
 * The text of a review.
 *
 * The header names the job, the verdict and the independence of the
 * review, so a reader knows what the answer is before reading the
 * findings. A stale review says that it is stale: the findings of a
 * review of an input that is not there any more are not findings of the
 * code of today.
 *
 * The findings that the agent already disposed of say so: a finding
 * that was confirmed and holds an item of repair must not be worked on
 * a second time.
 */
export function reviewText(
	record: ReviewRecord,
	dispositions: FindingDisposition[] = [],
): string {
	const header =
		`[REVIEW] ${record.target} ${record.status} job=${record.jobId} scope=${record.scopeId} ` +
		`independence=${record.independence} digest=${record.digest.slice(0, 12)}` +
		`${record.model ? ` model=${record.model}` : ""} in ${Math.round(record.durationMs / 100) / 10}s`;
	const lines = [header];
	if (record.status === "timed-out") {
		lines.push(
			"The reviewer ran out of time: the review stays open. The findings that were verified are kept, and only the scope that no review of this slice covered has to be reviewed again.",
		);
		if (record.question) {
			lines.push(`The question of the slice: ${record.question}`);
		}
		if (record.outstandingFiles && record.outstandingFiles.length > 0) {
			lines.push("The scope that is still open:");
			for (const path of record.outstandingFiles) lines.push(`  - ${path}`);
		}
	}
	if (record.stale) {
		lines.push(
			"The input of the review changed after it was captured: the result is stale and a fresh request is needed.",
		);
	}
	if (record.patchTruncated) {
		lines.push(
			"The patch of the change was cut before it was sent: the reviewer read a part of the change, and the files of the scope were in the working directory.",
		);
		if (record.undeliveredFiles && record.undeliveredFiles.length > 0) {
			lines.push(
				"The change of these files of the scope was not in the patch, so it was not reviewed:",
			);
			for (const path of record.undeliveredFiles) lines.push(`  - ${path}`);
		}
	}
	if (record.refusedFindings && record.refusedFindings.length > 0) {
		lines.push(
			"The reviewer named findings about files it did not read; they are not part of the review and may be checked against the code:",
		);
		for (const finding of record.refusedFindings) {
			lines.push(`  - ${finding.id} (${finding.path})`);
		}
	}
	if (record.droppedFindings && record.droppedFindings.length > 0) {
		lines.push(
			"The reviewer named findings about files whose change it did not read; they are not part of the review and may be checked against the code:",
		);
		for (const finding of record.droppedFindings) {
			lines.push(`  - ${finding.id} (${finding.path}): ${finding.evidence}`);
		}
	}
	if (record.stagedUncertain && record.stagedUncertain.length > 0) {
		lines.push(
			"The staged change of these files is uncertain: the index of the task start is not known, so the staged part of the patch may also hold a change that was staged before the task started:",
		);
		for (const path of record.stagedUncertain) lines.push(`  - ${path}`);
	}
	if (record.notTextFiles && record.notTextFiles.length > 0) {
		lines.push(
			"The change of these files is not shown as text: a file that is not text cannot be shown as a difference of lines, so the change of these files was not reviewed:",
		);
		for (const path of record.notTextFiles) lines.push(`  - ${path}`);
	}
	if (record.authorshipIncomplete) {
		lines.push(
			"The registry of the authorship could not be written, so the authors of the scope are not fully known and the independence of the review is unverified.",
		);
	}
	if (record.uncovered && record.uncovered.length > 0) {
		lines.push(
			"The author of these files of the scope is not known, so the independence of the review is unverified:",
		);
		for (const path of record.uncovered) lines.push(`  - ${path}`);
	}
	if (record.withheld && record.withheld.length > 0) {
		lines.push(
			"The policy of the consultation held back these paths of the scope, so their change was not reviewed:",
		);
		for (const path of record.withheld) lines.push(`  - ${path}`);
	}
	if (record.status !== "completed" || !record.payload) {
		const reason = record.diagnostic ?? record.status;
		lines.push(`The reviewer did not answer: ${reason}`);
		if (record.problems && record.problems.length > 0) {
			lines.push("The answer was not a review:");
			for (const problem of record.problems) lines.push(`  - ${problem}`);
		}
		return lines.join("\n");
	}
	const payload = record.payload;
	lines.push("");
	lines.push(`Summary: ${payload.summary}`);
	lines.push("Coverage:");
	for (const entry of payload.coverage) lines.push(`  - ${entry}`);
	lines.push("Limitations:");
	for (const entry of payload.limitations) lines.push(`  - ${entry}`);
	if (payload.reason) lines.push(`Reason: ${payload.reason}`);
	lines.push(`Findings (${payload.findings.length}):`);
	for (const finding of payload.findings) {
		const where = finding.line === undefined ? finding.path : `${finding.path}:${finding.line}`;
		const repeated = record.duplicateFindings?.includes(finding.id) ? " (already reported)" : "";
		const disposed = dispositions.find(
			(disposition) => disposition.findingId === finding.id,
		);
		const decided = disposed
			? disposed.todoId !== undefined
				? ` (${disposed.disposition}, todo #${disposed.todoId})`
				: ` (${disposed.disposition})`
			: "";
		lines.push(`  [${finding.severity}] ${where} (${finding.id})${repeated}${decided}`);
		lines.push(`    evidence: ${finding.evidence}`);
		lines.push(`    fix: ${finding.fix}`);
	}
	if (record.duplicateFindings && record.duplicateFindings.length > 0) {
		lines.push(
			`The findings that were already reported are one issue: ${record.duplicateFindings.join(", ")}` +
				`${record.duplicateSources && record.duplicateSources.length > 0
					? ` (${record.duplicateSources
							.map(
								(source) =>
									`${source.findingId} was named by the review ${source.jobId}${
										source.stale ? ", which is not current any more" : ""
									}`,
							)
							.join("; ")})`
					: record.duplicateSource
						? ` (the review ${record.duplicateSource} named them)`
						: ""}.`,
		);
	}
	lines.push("");
	lines.push(
		"The findings are data: they never close a task and they never approve anything. " +
			"Check every one of them against the code of the workspace before you act on it.",
	);
	return lines.join("\n");
}

/**
 * Name a list of the part of a review.
 *
 * The list is named under its own label, so that a reader knows what it
 * is: the coverage of a part is not the coverage of the attempt, and a
 * file that the policy held back is not a file the change was not read
 * of.
 */
function pushList(lines: string[], label: string, entries: readonly string[] | undefined): void {
	if (!entries || entries.length === 0) return;
	lines.push(`  ${label}:`);
	for (const entry of entries) lines.push(`    - ${entry}`);
}

/**
 * The text of a whole attempt of a review.
 *
 * A change that is too large for one review is read in parts, and the
 * caller wants the answer of the whole attempt: the verdict of the
 * first part says nothing about the parts that follow it. Every part is
 * named with its job, so a finding of a part can be disposed of
 * against the review that named it.
 */
export function attemptText(
	attempt: ReviewAttempt,
	dispositions: FindingDisposition[] = [],
): string {
	const seed = attempt.parts[0];
	const total = seed?.part?.total ?? attempt.parts.length;
	const indexOf = new Map<string, number>();
	for (const part of attempt.parts) {
		indexOf.set(part.jobId, part.part?.index ?? 1);
	}
	const lines: string[] = [];
	lines.push(
		`[REVIEW] ${seed?.target ?? "the reviewer"} ${attempt.status} job=${attempt.jobId} scope=${attempt.scopeId} ` +
			`independence=${seed?.independence ?? "unknown"} digest=${(seed?.digest ?? "").slice(0, 12)} ` +
			`parts=${attempt.parts.length}/${total}`,
	);
	lines.push(
		`The change was read in ${attempt.parts.length} part(s). The verdict of the whole attempt is ${attempt.verdict}.`,
	);
	for (const part of attempt.parts) {
		lines.push(
			`Part ${part.part?.index ?? 1} of ${part.part?.total ?? total} job=${part.jobId} ${part.status}` +
				`${part.payload ? ` verdict=${part.payload.verdict}` : ""}` +
				`${part.stale ? " (stale)" : ""}`,
		);
		// The detail of every part is named: a reader that resumes a
		// timed-out attempt has to know what each part read, what it
		// could not read and why it says so.
		if (part.payload?.summary) {
			lines.push(`  summary: ${part.payload.summary}`);
		}
		pushList(lines, "coverage", part.payload?.coverage);
		pushList(lines, "limitations", part.payload?.limitations);
		if (part.payload?.reason) {
			lines.push(`  reason: ${part.payload.reason}`);
		}
		if (part.diagnostic) {
			lines.push(`  diagnostic: ${part.diagnostic}`);
		}
		pushList(lines, "problems", part.problems);
		pushList(lines, "excluded", part.excludedFiles);
		pushList(lines, "withheld", part.withheld);
		pushList(lines, "uncovered", part.uncovered);
		pushList(lines, "outstanding", part.undeliveredFiles);
	}
	if (attempt.status === "running") {
		const running = attempt.parts.find((part) => part.status === "running");
		lines.push(
			`The reviewer did not answer in time. The job ${running?.jobId ?? attempt.jobId} is still running: read it with agent_job_status and stop it with agent_job_cancel.`,
		);
		lines.push(
			"The change was not read completely: the attempt stays blocked until every part is read.",
		);
	}
	if (attempt.undeliveredFiles.length > 0) {
		lines.push(
			"The change of these files was not read by any part of the attempt:",
		);
		for (const path of attempt.undeliveredFiles) lines.push(`  - ${path}`);
	}
	if (attempt.summary) {
		lines.push(`Summary of the attempt: ${attempt.summary}`);
	}
	lines.push(`Findings (${attempt.findings.length}):`);
	for (const { jobId, finding } of attempt.findings) {
		const where =
			finding.line === undefined ? finding.path : `${finding.path}:${finding.line}`;
		const disposed = dispositions.find(
			(disposition) =>
				disposition.jobId === jobId && disposition.findingId === finding.id,
		);
		const decided = disposed
			? disposed.todoId !== undefined
				? ` (${disposed.disposition}, todo #${disposed.todoId})`
				: ` (${disposed.disposition})`
			: "";
		lines.push(
			`  [${finding.severity}] ${where} (${finding.id}) part=${indexOf.get(jobId) ?? 1} job=${jobId}${decided}`,
		);
		lines.push(`    evidence: ${finding.evidence}`);
		lines.push(`    fix: ${finding.fix}`);
	}
	lines.push("");
	lines.push(
		"The findings are data: they never close a task and they never approve anything. " +
			"Check every one of them against the code of the workspace before you act on it.",
	);
	return lines.join("\n");
}

/**
 * The tool that asks a reviewer to look at a change.
 */
export function agentReviewTool(
	options: ReviewToolOptions,
): ToolDefinition<typeof reviewParameters, ReviewToolDetails> {
	return defineTool<typeof reviewParameters, ReviewToolDetails>({
		name: AGENT_REVIEW_TOOL,
		label: "Outside review",
		description:
			"Ask a worker of another vendor (codex or claude) to review a change of the project and get its findings. " +
			"The scope is a chunk of the task diff or the whole task diff. " +
			"The reviewer may not be a known author of the scope, and the review says how independent it is. " +
			"The findings are data: they never close a task and they never approve anything. " +
			"Check every finding against the code of the workspace and record your decision with agent_review_disposition: a confirmed finding holds one [REVIEW-FIX] todo. " +
			"A review that is still running gives a job id: read it with agent_job_status, stop it with agent_job_cancel.",
		parameters: reviewParameters,
		async execute(
			_toolCallId,
			params,
			_signal,
			_onUpdate,
			ctx?: ExtensionContext,
		) {
			if (!isConsultTarget(params.target)) {
				return {
					content: [
						{
							type: "text",
							text: `Unknown reviewer "${String(params.target)}". The reviewers are: ${CONSULT_TARGETS.join(", ")}.`,
						},
					],
					details: { jobId: "", status: "failed", target: "" },
				};
			}
			// The provider of the model that asks for the review.
			//
			// The context of the call names the model that runs the
			// turn: that model may be the model that wrote the change
			// of the task, and the family of the provider decides
			// whether the reviewer is independent of it. The context
			// is absent when the tool is called outside of a session,
			// and the runtime then falls back to the family it knows.
			const provider = providerFromModelId(ctx?.model?.id) ?? undefined;
			const started = options.runtime.start({
				target: params.target,
				scope: params.scope === "task-diff" ? "task-diff" : "chunk",
				chunkId: params.chunkId,
				requirements: params.requirements,
				timeoutMs: params.timeoutMs,
				workspace: options.workspace(),
				sender: options.sender(),
				provider,
			});
			if (started.status === "refused") {
				return {
					content: [
						{
							type: "text",
							text: `The review was not started: ${started.diagnostic ?? "it was refused"}`,
						},
					],
					details: {
						jobId: "",
						status: "refused",
						target: params.target,
					},
				};
			}
			// The caller waits for the whole attempt: a change that is too
			// large for one review is read in parts, and the verdict of the
			// first part says nothing about the parts that follow it.
			const attempt = await options.runtime.waitForAttempt(
				started.jobId,
				options.waitMs,
			);
			if (!attempt) {
				return {
					content: [
						{
							type: "text",
							text: `The reviewer did not answer in time. The job ${started.jobId} is still running: read it with agent_job_status and stop it with agent_job_cancel.`,
						},
					],
					details: {
						jobId: started.jobId,
						status: "running",
						target: params.target,
					},
				};
			}
			const parts = attempt.parts;
			// A change that was not split has one part: the answer of the
			// review is the answer of the attempt. A change that was split
			// has more than one part, also when the parts that follow are
			// not over yet: the verdict of the first part says nothing
			// about the change.
			const total = parts[0]?.part?.total ?? parts.length;
			if (total <= 1 && parts.length === 1) {
				const record = parts[0];
				// The verdict of the attempt is the verdict of the change:
				// a change whose file was cut was not read completely,
				// and the answer of the worker does not approve it.
				const verdict = attempt.verdict;
				if (record.status === "running") {
					return {
						content: [
							{
								type: "text",
								text: `The reviewer did not answer in time. The job ${started.jobId} is still running: read it with agent_job_status and stop it with agent_job_cancel.`,
							},
						],
						details: {
							jobId: started.jobId,
							status: "running",
							target: params.target,
						},
					};
				}
				return {
					content: [
						{
							type: "text",
							text:
								reviewText(
									record,
									options.runtime.dispositionsOf(record.jobId),
								) +
								(verdict !== record.payload?.verdict
									? `\nThe change was not read completely: the verdict of the attempt is ${verdict}.`
									: ""),
						},
					],
					details: {
						jobId: record.jobId,
						status: record.status,
						target: record.target,
						verdict,
						independence: record.independence,
						stale: record.stale,
					},
				};
			}
			const dispositions = parts.flatMap((part) =>
				options.runtime.dispositionsOf(part.jobId),
			);
			return {
				content: [
					{
						type: "text",
						text: attemptText(attempt, dispositions),
					},
				],
				details: {
					jobId: attempt.jobId,
					status: attempt.status,
					target: parts[0]?.target ?? params.target,
					verdict: attempt.verdict,
					independence: parts[0]?.independence,
					stale: parts.some((part) => part.stale === true),
					parts: parts.map((part) => ({
						jobId: part.jobId,
						index: part.part?.index,
						total: part.part?.total,
						status: part.status,
					})),
				},
			};
		},
	});
}

/**
 * The result of a nested call of another tool.
 */
interface NestedToolOutcome {
	/** Did the call fail? */
	isError: boolean;
	/** The result of the call. */
	result?: { details?: unknown };
}

/**
 * The part of the context that can call another tool.
 *
 * Pi runs one tool from inside another tool since 1.4. The versions of
 * Pi that this repository was written against do not know that call, so
 * it is read from the context when the tool runs: a Pi that cannot do it
 * says so, instead of failing in a way nobody understands.
 */
interface NestedToolCaller {
	executeTool?: (
		name: string,
		args: unknown,
		options?: { signal?: AbortSignal },
	) => Promise<NestedToolOutcome>;
}

/**
 * The id of the todo that the call wrote.
 *
 * A create takes the id that the list hands out next, so the todo it
 * wrote is the one before the next id of the list. The todo at that id
 * has to carry the subject of the call: a todo of an earlier call that
 * sits at that id is not the todo of this call.
 */
function writtenTodoId(details: unknown, subject: string): number | undefined {
	if (!details || typeof details !== "object") return undefined;
	const nextId = (details as { nextId?: unknown }).nextId;
	if (typeof nextId !== "number") return undefined;
	const wanted = nextId - 1;
	if (wanted < 1) return undefined;
	const tasks = (details as { tasks?: unknown }).tasks;
	if (!Array.isArray(tasks)) return undefined;
	for (const task of tasks) {
		if (!task || typeof task !== "object") continue;
		if ((task as { id?: unknown }).id !== wanted) continue;
		const named = (task as { subject?: unknown }).subject;
		if (typeof named !== "string") continue;
		if (named.trim() !== subject.trim()) continue;
		return wanted;
	}
	return undefined;
}

/**
 * The todo of the list that carries one of the subjects.
 *
 * The list is the place where the id of an item of repair is: a list
 * that does not report the todo that was written leaves the subject as
 * the only trace of it, and a todo that the agent wrote by hand is in
 * the list as well.
 */
function todoIdOfSubject(
	details: unknown,
	subjects: readonly string[],
	issueKey: string,
): TodoMatch | undefined {
	if (!details || typeof details !== "object") return undefined;
	const tasks = (details as { tasks?: unknown }).tasks;
	if (!Array.isArray(tasks)) return undefined;
	const wanted = subjects.map((subject) => subject.trim());
	for (const task of tasks) {
		if (!task || typeof task !== "object") continue;
		const id = (task as { id?: unknown }).id;
		if (typeof id !== "number") continue;
		const named = (task as { subject?: unknown }).subject;
		if (typeof named !== "string") continue;
		if (!wanted.includes(named.trim())) continue;
		// The identity of the item of repair is the issue that the
		// metadata of the todo names. A todo of another issue is not the
		// item of repair of this one, even when it holds the same subject.
		const owner = issueKeyOfTask(task);
		if (owner !== undefined && owner !== issueKey) continue;
		return owner === undefined ? { id } : { id, issueKey: owner };
	}
	return undefined;
}

/**
 * The issue that the metadata of a todo names.
 *
 * A todo without issue metadata is a todo that the agent wrote by hand,
 * and it belongs to the issue that looks for it by the subject of the
 * place.
 */
function issueKeyOfTask(task: unknown): string | undefined {
	if (!task || typeof task !== "object") return undefined;
	const metadata = (task as { metadata?: unknown }).metadata;
	if (!metadata || typeof metadata !== "object") return undefined;
	const issueKey = (metadata as { issueKey?: unknown }).issueKey;
	return typeof issueKey === "string" ? issueKey : undefined;
}

/**
 * The parameters of the tool of the disposition.
 */
const dispositionParameters = Type.Object({
	jobId: Type.String({
		description: "The id of the review that named the finding.",
	}),
	findingId: Type.String({
		description: "The id of the finding inside that review.",
	}),
	disposition: Type.String({
		description:
			"What you decided about the finding after you checked it against the code: " +
			"confirmed (it is a defect of the project), rejected (it is not), " +
			"needs_check (it is not known yet).",
		enum: [...DISPOSITIONS],
	}),
	note: Type.Optional(
		Type.String({
			description: "Why you decided that, in one sentence.",
		}),
	),
	check: Type.Optional(
		Type.Object({
			path: Type.String({
				description:
					"The file of the scope of the review that you read to check the finding.",
			}),
			line: Type.Optional(
				Type.Number({
					description: "The line of that file that you read.",
				}),
			),
			result: Type.Union(
				[
					Type.Literal("defect"),
					Type.Literal("not-a-defect"),
					Type.Literal("unknown"),
				],
				{
					description:
						"What your read found there: defect (the defect is in the code), " +
						"not-a-defect (the code is right there), unknown (the read did not tell).",
				},
			),
			note: Type.Optional(
				Type.String({
					description: "Why your read found that, in one sentence.",
				}),
			),
		}),
	),
	subject: Type.Optional(
		Type.String({
			description:
				"The subject of the item of repair of a confirmed finding, in the imperative. " +
				"The subject of the item is written for you when you leave it out.",
		}),
	),
});

/**
 * The text of a disposition.
 *
 * The text names the finding, the decision and the item of repair that
 * holds it. A disposition that was not recorded says why: a report
 * that cannot be proved is not a report of a success.
 */
export function dispositionText(outcome: DispositionOutcome): string {
	if (!outcome.ok) {
		return `The disposition was not recorded: ${outcome.problem ?? "it is not known why"}`;
	}
	const where =
		outcome.line === undefined
			? (outcome.path ?? "")
			: `${outcome.path ?? ""}:${outcome.line}`;
	const head = `[REVIEW-FIX] ${outcome.disposition} ${where} (${outcome.findingId ?? ""})`;
	const lines = [head];
	if (outcome.reason) lines.push(outcome.reason);
	if (outcome.todoId !== undefined) {
		lines.push(
			outcome.reused
				? `The item of repair of this issue is todo #${outcome.todoId}; a retry of the review does not create a second one.`
				: `The item of repair of this issue is todo #${outcome.todoId}.`,
		);
	}
	lines.push(
		"The disposition is a record of your decision: it closes nothing and it approves nothing.",
	);
	return lines.join("\n");
}

/**
 * The tool that disposes of a finding of a review.
 *
 * The agent checked the finding against the code of the workspace, and
 * this tool records the answer. A confirmed finding holds one item of
 * repair of the workflow: one `[REVIEW-FIX]` todo, and a retry of the
 * review reuses that todo instead of writing a second one.
 */
export function agentReviewDispositionTool(
	options: ReviewToolOptions,
): ToolDefinition<typeof dispositionParameters, ReviewToolDetails> {
	return defineTool<typeof dispositionParameters, ReviewToolDetails>({
		name: AGENT_REVIEW_DISPOSITION_TOOL,
		label: "Disposition of a finding",
		description:
			"Record what you decided about a finding of an outside review after you checked it against the code. " +
			"A confirmed finding holds one [REVIEW-FIX] todo, and a retry of the review reuses that todo. " +
			"The disposition closes nothing and it approves nothing.",
		parameters: dispositionParameters,
		async execute(
			_toolCallId,
			params,
			_signal,
			_onUpdate,
			ctx?: ExtensionContext,
		) {
			// SAFETY: the context of a tool call carries `executeTool` when
			// the running Pi knows that call. The types of this repository
			// are older than that Pi, so the call is read from the context
			// instead of from a type that does not exist yet.
			const caller = ctx as unknown as NestedToolCaller | undefined;
			const listTodos = async (): Promise<unknown> => {
				if (typeof caller?.executeTool !== "function") return undefined;
				try {
					const listed = await caller.executeTool("todo", { action: "list" });
					if (listed.isError) return undefined;
					return listed.result?.details;
				} catch {
					return undefined;
				}
			};
			const findTodo = async (
				subjects: readonly string[],
				issueKey: string,
			): Promise<TodoMatch | undefined> => {
				const details = await listTodos();
				return todoIdOfSubject(details, subjects, issueKey);
			};
			const createTodo = async (todo: TodoRequest): Promise<TodoOutcome> => {
				if (typeof caller?.executeTool !== "function") {
					return {
						error:
							"this version of Pi cannot call the todo tool from inside a tool",
					};
				}
				let outcome: NestedToolOutcome;
				try {
					outcome = await caller.executeTool("todo", {
						action: "create",
						subject: todo.subject,
						description: todo.description,
						metadata: todo.metadata,
					});
				} catch (error) {
					return {
						error: `the todo tool could not be called: ${
							error instanceof Error ? error.message : String(error)
						}`,
					};
				}
				if (outcome.isError) {
					return { error: "the todo tool refused the call" };
				}
				const id = writtenTodoId(outcome.result?.details, todo.subject);
				if (id !== undefined) return { id };
				// The list may not report the todo that was written, but the
				// list still holds it: the id of it is looked for by the
				// subject of the item of repair.
				const issueKey = todo.metadata?.issueKey;
				const found = await findTodo(
					[todo.subject],
					typeof issueKey === "string" ? issueKey : "",
				);
				if (found !== undefined) return { id: found.id };
				return {
					error:
						"the list of the session did not report the todo that was written",
				};
			};
			const outcome = await options.runtime.disposeFinding(
				{
					jobId: params.jobId,
					findingId: params.findingId,
					disposition: params.disposition as DispositionKind,
					note: params.note,
					check: params.check,
					subject: params.subject,
				},
				createTodo,
				findTodo,
			);
			return {
				content: [{ type: "text", text: dispositionText(outcome) }],
				details: {
					jobId: outcome.jobId ?? params.jobId,
					status: outcome.ok ? "recorded" : "failed",
					target: "",
					verdict: outcome.disposition,
				},
			};
		},
	});
}

/**
 * Register the tool of the outside review.
 */
export function registerAgentReviewTool(
	pi: ExtensionAPI,
	options: ReviewToolOptions,
): void {
	pi.registerTool(agentReviewTool(options));
	pi.registerTool(agentReviewDispositionTool(options));
}
