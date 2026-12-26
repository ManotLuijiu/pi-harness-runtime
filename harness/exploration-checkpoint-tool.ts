/**
 * The tool that records the exploration checkpoint of the agent.
 *
 * The guard watches the reads of the agent, but it does not know what the
 * agent learned from them. Only the agent can say that: the findings, the
 * questions that are still open, the next concrete action and the hash of
 * the files that were read.
 *
 * The tool records that statement beside the coverage of the request, so a
 * compaction does not make the agent find it again.
 *
 * The tool records evidence and authorises nothing. It never writes a file,
 * never changes a branch and never starts another task.
 */

import { Type } from "typebox";
import {
	defineTool,
	type ExtensionAPI,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { CheckpointInput } from "../packages/exploration-guard/dist/index.js";

/**
 * The recorder of the checkpoint.
 *
 * The runtime of the running request records the checkpoint. The recorder
 * is read when the tool is called, because the request changes while the
 * tool stays registered.
 */
export interface ExplorationCheckpointRecorder {
	/**
	 * Record the checkpoint of the request.
	 *
	 * The result is true when the checkpoint was written.
	 */
	recordCheckpoint(input: CheckpointInput): boolean;
}

/**
 * The options of the tool.
 */
export interface ExplorationCheckpointToolOptions {
	/**
	 * The recorder of the running request.
	 *
	 * There is no recorder when no request is running, and the tool says
	 * so instead of pretending that it recorded something.
	 */
	current: () => ExplorationCheckpointRecorder | null;
	/**
	 * The handoff that the running request works on.
	 *
	 * The identifiers of the handoff are written into the checkpoint, so
	 * the checkpoint says which work it belongs to. They are evidence:
	 * they never change the identity of the request.
	 *
	 * The callback may be asynchronous: the todos of the request are read
	 * from the list of the session, and the list is read asynchronously.
	 */
	link?: () =>
		| { bdIssueId?: string; handoffId?: string; correlationId?: string }
		| null
		| Promise<{ bdIssueId?: string; handoffId?: string; correlationId?: string } | null>;
	/**
	 * The identity of the request the session runs in.
	 *
	 * The identity changes when the request changes. A retry after a
	 * failure waits for the request to change or for an active request to
	 * be confirmed, and the identity is how the change of the request is
	 * seen.
	 */
	requestIdentity?: () => string;
	/**
	 * The bound of the wait of a retry, in milliseconds.
	 *
	 * The wait is bounded: a probe that never ends is not a wait. The
	 * bound is a part of the turn of the agent, so a retry that waits
	 * still leaves the agent a turn to answer.
	 */
	retryWaitMs?: number;
	/**
	 * The interval between two looks of a retry, in milliseconds.
	 */
	retryPollMs?: number;
}

/**
 * The bound of the wait of a retry.
 */
const DEFAULT_RETRY_WAIT_MS = 15_000;

/**
 * The interval between two looks of a retry.
 */
const DEFAULT_RETRY_POLL_MS = 250;

/**
 * The parameters of a checkpoint.
 */
type CheckpointParams = {
	findings?: { statement: string; locations?: string[] }[];
	hypotheses?: { statement: string; rejected?: boolean }[];
	openQuestions?: string[];
	nextAction?: string;
	references?: { path: string; contentHash?: string }[];
};

/**
 * The answer of the tool.
 */
type CheckpointResult = {
	content: { type: "text"; text: string }[];
	details: {
		recorded: boolean;
		reason?: string;
		waited?: boolean;
		bdIssueId?: string;
		handoffId?: string;
		correlationId?: string;
	};
};

/**
 * The outcome of the wait of a retry.
 */
type WaitOutcome =
	| { kind: "recorder"; recorder: ExplorationCheckpointRecorder }
	| { kind: "changed"; identity: string }
	| { kind: "timeout" }
	| { kind: "aborted" };

/**
 * The pause between two looks. The stop of the human ends it at once.
 */
function pause(ms: number, signal: AbortSignal | undefined): Promise<void> {
	return new Promise((resolve) => {
		if (signal?.aborted) {
			resolve();
			return;
		}
		const done = (): void => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", done);
			resolve();
		};
		const timer = setTimeout(done, ms);
		signal?.addEventListener("abort", done, { once: true });
	});
}

/**
 * The wait of a retry.
 *
 * The wait ends when an active request is confirmed, when the request
 * changes, when the human stops the run or when the bound is reached. The
 * change of the request is read first: a new request may bring its recorder
 * in the same look, and the findings of the old one do not belong to it.
 */
async function waitForRequest(
	options: ExplorationCheckpointToolOptions,
	identity: string,
	signal: AbortSignal | undefined,
): Promise<WaitOutcome> {
	const bound = Math.max(0, options.retryWaitMs ?? DEFAULT_RETRY_WAIT_MS);
	const poll = Math.max(1, options.retryPollMs ?? DEFAULT_RETRY_POLL_MS);
	const deadline = Date.now() + bound;
	while (Date.now() < deadline) {
		await pause(Math.min(poll, Math.max(0, deadline - Date.now())), signal);
		if (signal?.aborted) return { kind: "aborted" };
		const now = options.requestIdentity?.() ?? "";
		if (now !== identity) return { kind: "changed", identity: now };
		const recorder = options.current();
		if (recorder) return { kind: "recorder", recorder };
	}
	return { kind: "timeout" };
}

/**
 * The answer of a call that had no request to record into.
 *
 * The answer says in its details whether the findings were recorded and
 * why they were not, so a reader of the result must not have to guess it
 * from the text.
 */
function nothingRecorded(
	text: string,
	hint: string,
	reason: string,
	waited: boolean,
): CheckpointResult {
	return {
		content: [{ type: "text", text: `${text} ${hint}` }],
		details: { recorded: false, reason, waited },
	};
}

/**
 * The record of a checkpoint in a request that runs.
 */
async function recordCheckpoint(
	options: ExplorationCheckpointToolOptions,
	recorder: ExplorationCheckpointRecorder,
	params: CheckpointParams,
): Promise<CheckpointResult> {
	const link = (await options.link?.()) ?? null;
	const recorded = recorder.recordCheckpoint({
		findings: params.findings,
		hypotheses: params.hypotheses,
		openQuestions: params.openQuestions,
		nextAction: params.nextAction,
		references: params.references,
		bdIssueId: link?.bdIssueId,
		handoffId: link?.handoffId,
		correlationId: link?.correlationId,
	});
	if (!recorded) {
		return {
			content: [
				{
					type: "text",
					text: "The checkpoint of the request could not be recorded.",
				},
			],
			details: { recorded: false, reason: "not-recorded" },
		};
	}
	// The answer names what was recorded: the agent must be able to
	// see that the record holds its findings, and a record of
	// nothing is a record that says nothing.
	const parts: string[] = [];
	if (params.findings?.length) {
		parts.push(`${params.findings.length} finding(s)`);
	}
	if (params.hypotheses?.length) {
		parts.push(`${params.hypotheses.length} hypothesis(es)`);
	}
	if (params.openQuestions?.length) {
		parts.push(`${params.openQuestions.length} open question(s)`);
	}
	if (params.references?.length) {
		parts.push(`${params.references.length} file reference(s)`);
	}
	if (params.nextAction) {
		parts.push("a next action");
	}
	// The result carries the identifiers of the handoff: the
	// checkpoint and the result of a work of a handoff name the
	// same issue.
	const outcome: CheckpointResult["details"] = { recorded: true };
	if (link?.bdIssueId) outcome.bdIssueId = link.bdIssueId;
	if (link?.handoffId) outcome.handoffId = link.handoffId;
	if (link?.correlationId) outcome.correlationId = link.correlationId;
	return {
		content: [
			{
				type: "text",
				text:
					parts.length > 0
						? `The checkpoint of the request was recorded: ${parts.join(", ")}.`
						: "The checkpoint of the request was recorded, but it was empty.",
			},
		],
		details: outcome,
	};
}

/**
 * The name of the tool.
 */
export const EXPLORATION_CHECKPOINT_TOOL = "exploration_checkpoint";

/**
 * The parameters of the tool.
 */
const parameters = Type.Object({
	findings: Type.Optional(
		Type.Array(
			Type.Object({
				statement: Type.String({
					description:
						"What was found, in one sentence. A finding names a location when it has one.",
				}),
				locations: Type.Optional(
					Type.Array(
						Type.String({
							description: "Where the finding was found.",
						}),
					),
				),
			}),
			{ description: "The findings of the investigation so far." },
		),
	),
	hypotheses: Type.Optional(
		Type.Array(
			Type.Object({
				statement: Type.String({
					description: "A hypothesis about the cause of the problem.",
				}),
				rejected: Type.Optional(
					Type.Boolean({
						description: "True when the hypothesis was ruled out.",
					}),
				),
			}),
			{ description: "The hypotheses that were narrowed or ruled out." },
		),
	),
	openQuestions: Type.Optional(
		Type.Array(
			Type.String({ description: "A question that is still open." }),
			{ description: "The questions that are still open." },
		),
	),
	nextAction: Type.Optional(
		Type.String({
			description:
				"The next concrete action, in one sentence. It names what to do next, not what to conclude.",
		}),
	),
	references: Type.Optional(
		Type.Array(
			Type.Object({
				path: Type.String({
					description: "The file the findings refer to.",
				}),
				contentHash: Type.Optional(
					Type.String({
						description:
							"The hash of the content that was observed. A file whose hash changes is read again.",
					}),
				),
			}),
			{ description: "The files the findings refer to." },
		),
	),
});

/**
 * The tool that records the exploration checkpoint.
 *
 * The tool never throws: a checkpoint that cannot be written is reported
 * as a failure of the record, and the agent continues.
 */
export function explorationCheckpointTool(
	options: ExplorationCheckpointToolOptions,
): ToolDefinition<typeof parameters> {
	// The failure of the last call, when no request was running. The
	// identity is the identity of the request that had none: a retry
	// waits for the request to change or for a request to be confirmed.
	// A wait that ended without a request is not repeated for the same
	// request: the calls that follow answer at once.
	let lastFailure: { identity: string; waited?: boolean } | null = null;
	return defineTool({
		name: EXPLORATION_CHECKPOINT_TOOL,
		label: "Exploration checkpoint",
		description:
			"Record the exploration checkpoint of the current request: the findings, the hypotheses that were ruled out, the questions that are still open, the next concrete action and the hash of the files that were read. " +
			"Use it when the investigation has produced an answer that a compaction or a later turn would otherwise lose, and when the guard asks for a checkpoint. " +
			"It records evidence: it does not authorise a change, it does not write anything and it does not start another task.",
		parameters,
		async execute(_toolCallId, params, signal) {
			const identity = options.requestIdentity?.() ?? "";
			const recorder = options.current();
			if (recorder && lastFailure && lastFailure.identity !== identity) {
				// The request changed while the findings waited: the
				// recorder that is there now belongs to another request,
				// and the findings of the request that ended are not the
				// evidence of the request that replaced it.
				lastFailure = { identity };
				return nothingRecorded(
					"The request changed, so the findings belong to a request that no longer runs and were not recorded.",
					"Record the findings of the running request again.",
					"request-changed",
					false,
				);
			}
			if (!recorder) {
				if (!lastFailure) {
					// The first failure answers at once: the agent learns
					// that there is nothing to record. The retry that
					// follows waits instead of failing the same way.
					lastFailure = { identity };
					return nothingRecorded(
						"There is no running request, so there is no exploration to record.",
						"A retry waits for the request to change or for an active request to be confirmed.",
						"no-running-request",
						false,
					);
				}
				if (lastFailure.identity !== identity) {
					// The request changed: the findings belong to the
					// request that no longer runs, and recording them
					// into another request would be false evidence.
					lastFailure = { identity };
					return nothingRecorded(
						"The request changed, so the findings belong to a request that no longer runs and were not recorded.",
						"A retry waits for an active request to be confirmed.",
						"request-changed",
						false,
					);
				}
				if (lastFailure.waited) {
					return nothingRecorded(
						"There is still no running request, so there is no exploration to record.",
						"Do not call this tool again for this request; keep the findings in the todo of the request instead.",
						"no-running-request",
						false,
					);
				}
				// The first retry waits: the request may start while the
				// agent waits, and the wait ends when it does.
				const outcome = await waitForRequest(options, identity, signal);
				if (outcome.kind === "aborted") {
					return nothingRecorded(
						"The run was stopped while the retry waited, so nothing was recorded.",
						"The findings were not saved.",
						"aborted",
						true,
					);
				}
				if (outcome.kind === "changed") {
					lastFailure = { identity: outcome.identity };
					return nothingRecorded(
						"The request changed while the retry waited, so the findings belong to a request that no longer runs and were not recorded.",
						"A retry waits for an active request to be confirmed.",
						"request-changed",
						true,
					);
				}
				if (outcome.kind === "timeout") {
					lastFailure = { identity, waited: true };
					return nothingRecorded(
						"No request ran while the retry waited, so there is no exploration to record.",
						"The findings belong to the request that had no recorder; keep them in the todo of the request instead.",
						"no-running-request",
						true,
					);
				}
				// The active request is confirmed: the findings belong to
				// it, and the wait is over.
				lastFailure = null;
				return recordCheckpoint(options, outcome.recorder, params);
			}
			lastFailure = null;
			return recordCheckpoint(options, recorder, params);
		},
	});
}

/**
 * Register the tool of the exploration checkpoint.
 */
export function registerExplorationCheckpointTool(
	pi: ExtensionAPI,
	options: ExplorationCheckpointToolOptions,
): void {
	pi.registerTool(explorationCheckpointTool(options));
}
