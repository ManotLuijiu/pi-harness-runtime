/**
 * Review Integration
 *
 * Uses pi-subagents review-loop for multi-round code review.
 */

import {
	buildReviewDeadlineInstruction,
	buildReviewDeadlineRequirement,
	resolveReviewLaunch,
} from "../../multi-phase-review/dist/index.js";
import type {
	ReviewLaunchFailure,
	ReviewLaunchKind,
	ReviewLaunchSource,
	ReviewLaunchSuccess,
	ReviewProfile,
} from "../../multi-phase-review/dist/index.js";
import type { WriteReviewStatus } from "./types.js";

/**
 * Review round result
 */
export interface ReviewResult {
	verdict: "approved" | "changes_requested" | "blocked";
	iteration: number;
	message: string;
	changesNeeded?: string[];
	issues?: ReviewIssue[];
}

/**
 * Issue found during review
 */
export interface ReviewIssue {
	severity: "blocker" | "major" | "minor" | "suggestion";
	type: "correctness" | "security" | "performance" | "style" | "test" | "docs";
	location: string;
	description: string;
	suggestion?: string;
}

/**
 * The request of a dispatch, as the boundary of the review states it.
 */
export interface ReviewDispatchRequest {
	/**
	 * The kind of launch: a direct launch, a resume, or one child of a
	 * composite.
	 */
	kind?: ReviewLaunchKind;
	/** The timeout the caller asked for, in milliseconds. */
	requestedTimeoutMs?: number;
	/**
	 * The timeout the effective profile of the reviewer declares, in
	 * milliseconds.
	 */
	profileTimeoutMs?: number;
	/** The profiles of the launch, when the caller has them. */
	profiles?: ReviewProfile[];
	/** The name of the reviewer, when the caller has profiles. */
	agentName?: string;
	/** The timeout the configuration of the run declares, in milliseconds. */
	configTimeoutMs?: number;
	/**
	 * The absolute deadline a resume inherits, in milliseconds since the
	 * epoch.
	 */
	absoluteDeadlineAt?: number;
	/**
	 * Whether the channel of the launch can carry a deadline of its own.
	 *
	 * A child of a composite that is not scripted cannot, so the default
	 * of the guard is `false` for a composite child.
	 */
	channelCarriesDeadline?: boolean;
	/** The current time, in milliseconds since the epoch. */
	now?: number;
	/** The bound of a launch that names none, in milliseconds. */
	defaultTimeoutMs?: number;
	/**
	 * The distance between the checkpoint and the deadline, in
	 * milliseconds.
	 */
	checkpointBeforeDeadlineMs?: number;
}

/**
 * The dispatch that carries a positive, finite deadline.
 */
export interface ReviewDispatchSuccess {
	ok: true;
	/** The launch, as the guard resolved it. */
	launch: ReviewLaunchSuccess;
	/** The instruction that names the effective deadline to the reviewer. */
	instruction: string;
}

/**
 * The dispatch that was refused.
 */
export interface ReviewDispatchFailure {
	ok: false;
	/** The kind of launch that was refused. */
	kind: ReviewLaunchKind;
	/** Why the launch was refused. */
	failure: ReviewLaunchFailure;
	/** What the caller has to repair before the dispatch. */
	message: string;
}

/** The result of the guard at the dispatch boundary. */
export type ReviewDispatchResult = ReviewDispatchSuccess | ReviewDispatchFailure;

/**
 * Resolve the dispatch of a review before it starts.
 *
 * The guard of the shared package decides the bound; this function only
 * turns its answer into the shape of the dispatch boundary. A refused
 * dispatch is never dispatched: the caller reports the gap.
 */
export function resolveReviewDispatch(
	request: ReviewDispatchRequest = {},
): ReviewDispatchResult {
	const resolution = resolveReviewLaunch({
		kind: request.kind ?? "direct",
		requestedTimeoutMs: request.requestedTimeoutMs,
		profileTimeoutMs: request.profileTimeoutMs,
		profiles: request.profiles,
		agentName: request.agentName,
		configTimeoutMs: request.configTimeoutMs,
		absoluteDeadlineAt: request.absoluteDeadlineAt,
		channelCarriesDeadline: request.channelCarriesDeadline,
		now: request.now,
		defaultTimeoutMs: request.defaultTimeoutMs,
		checkpointBeforeDeadlineMs: request.checkpointBeforeDeadlineMs,
	});
	if (!resolution.ok) {
		return {
			ok: false,
			kind: resolution.kind,
			failure: resolution.failure,
			message: resolution.message,
		};
	}
	return {
		ok: true,
		launch: resolution,
		instruction: buildReviewDeadlineInstruction(resolution),
	};
}

/**
 * The request of a composite dispatch: the run itself and every child.
 */
export interface CompositeReviewDispatchRequest {
	/** The launch of the composite run. */
	composite?: ReviewDispatchRequest;
	/** The launch of every child of the composite. */
	children: ReviewDispatchRequest[];
}

/**
 * A composite dispatch whose run and whose children are all bounded.
 */
export interface CompositeReviewDispatchSuccess {
	ok: true;
	/** The dispatch of the composite run. */
	composite: ReviewDispatchSuccess;
	/** The dispatch of every child, each bounded on its own. */
	children: ReviewDispatchSuccess[];
}

/**
 * The result of a composite dispatch.
 *
 * A composite is only dispatched when the run and every one of its children
 * are bounded, so the result is either the whole dispatch or the gap that
 * stopped it.
 */
export type CompositeReviewDispatchResult =
	| CompositeReviewDispatchSuccess
	| ReviewDispatchFailure;

/**
 * Resolve the dispatch of a composite review.
 *
 * The bound of the composite does not bound its children: every child is
 * resolved on its own, and a child whose channel cannot carry a deadline
 * falls back to the profile of the reviewer or to the configuration of the
 * run. A child that has neither is a configuration gap, and the gap is
 * reported before the dispatch.
 */
export function resolveCompositeReviewDispatch(
	request: CompositeReviewDispatchRequest,
): CompositeReviewDispatchResult {
	const composite = resolveReviewDispatch({
		...(request.composite ?? {}),
		kind: request.composite?.kind ?? "direct",
	});
	if (!composite.ok) return composite;

	const children: ReviewDispatchSuccess[] = [];
	for (const child of request.children) {
		const resolved = resolveReviewDispatch({
			...child,
			kind: child.kind ?? "composite-child",
		});
		if (!resolved.ok) return resolved;
		children.push(resolved);
	}

	return { ok: true, composite, children };
}

/**
 * The name of the place the bound comes from, for a launch whose channel
 * cannot carry the timeout itself.
 *
 * The source decides the name: a bound that the configuration of the run
 * declares does not come from the profile of the reviewer.
 */
function boundSourceName(source: ReviewLaunchSource): string {
	switch (source) {
		case "config":
			return "the configuration of the run";
		case "requested":
			return "the request";
		case "default":
			return "the policy default";
		case "inherited":
			return "the inherited deadline";
		case "profile":
		default:
			return "the profile of the reviewer";
	}
}

/**
 * The launch options of a launch, named with the real source of the bound.
 */
function describeLaunchOptions(launch: ReviewLaunchSuccess): string {
	const timeout = launch.launchOptions.timeoutMs;
	const named =
		timeout === undefined
			? `none (the bound comes from ${boundSourceName(launch.source)})`
			: String(timeout);
	return `timeoutMs=${named}, options.checkpointBeforeDeadlineMs=${launch.checkpointBeforeDeadlineMs}`;
}

/**
 * The block that names the effective deadline of a launch.
 */
function describeLaunch(dispatch: ReviewDispatchSuccess): string {
	const launch = dispatch.launch;
	return [
		`Effective deadline: ${launch.timeoutMs} ms (source: ${launch.source}).`,
		`Deadline at ${launch.deadlineAt}, checkpoint at ${launch.checkpointAt}.`,
		`Launch options: ${describeLaunchOptions(launch)}.`,
		dispatch.instruction,
	].join("\n");
}

/**
 * Build review task for pi-subagents
 *
 * The task carries the resolved launch: the effective deadline of the
 * reviewer, the checkpoint that comes before it, and the options that the
 * launch has to use. A task is only built from a dispatch that the guard
 * accepted, so the prompt never describes an unbounded review.
 */
export function buildReviewTask(
	status: WriteReviewStatus,
	projectPath: string,
	dispatch: ReviewDispatchSuccess,
): string {
	const codeFiles = status.codeFiles ?? [];
	const iteration = status.iteration;

	const task = `## Review Task - Iteration ${iteration}

Review the code written in this iteration.

### Code Files to Review:
${codeFiles.map((f) => `- ${f}`).join("\n") || "No files recorded yet."}

### Project Path: ${projectPath}

### Launch of the review
${describeLaunch(dispatch)}

A launch without a positive finite deadline is refused: resolve the deadline before the dispatch, and report the gap instead of starting the review.

### Review Instructions:
1. Read the code files listed above.
2. Run the review-loop workflow using pi-subagents, with the launch options above.
3. Focus on: correctness, security, performance, tests, and code style.
4. Return a verdict: APPROVED, CHANGES_REQUESTED, or BLOCKED.

### Verdict Format:
\`\`\`
## Verdict: [APPROVED|CHANGES_REQUESTED|BLOCKED]
[Your detailed review message]
\`\`\`

For CHANGES_REQUESTED, list specific changes needed:
\`\`\`
## Changes Needed:
1. [Issue description] - [File:Line]
2. [Issue description] - [File:Line]
\`\`\`
`;

	return task;
}

/**
 * Parse verdict from review output
 */
export function parseVerdict(output: string): {
	verdict: "approved" | "changes_requested" | "blocked";
	message: string;
	changes?: string[];
} | null {
	const lines = output.split("\n");
	let verdict: "approved" | "changes_requested" | "blocked" | null = null;
	let message = "";
	const changes: string[] = [];
	let inChanges = false;

	for (const line of lines) {
		const lower = line.toLowerCase();

		if (lower.includes("## verdict:")) {
			if (lower.includes("approved")) {
				verdict = "approved";
			} else if (
				lower.includes("changes_requested") ||
				lower.includes("changes requested")
			) {
				verdict = "changes_requested";
			} else if (lower.includes("blocked")) {
				verdict = "blocked";
			}
			continue;
		}

		if (lower.includes("## changes needed:") || lower.includes("changes:")) {
			inChanges = true;
			continue;
		}

		if (inChanges && line.trim().match(/^\d+\./)) {
			changes.push(line.trim());
			continue;
		}

		if (verdict && line.trim()) {
			message += line + "\n";
		}
	}

	if (!verdict) return null;

	return {
		verdict,
		message: message.trim(),
		changes: changes.length > 0 ? changes : undefined,
	};
}

/**
 * Review angles for parallel review
 */
export const REVIEW_ANGLES = [
	{
		name: "correctness",
		description:
			"Verify implementation matches requirements and handles edge cases",
	},
	{
		name: "tests",
		description: "Check test coverage and validity",
	},
	{
		name: "complexity",
		description:
			"Look for unnecessary complexity and opportunities to simplify",
	},
];

/**
 * Build parallel review prompt
 *
 * The composite and every one of its children are named with their own
 * deadline. The bound of the composite does not bound its children, so a
 * child that cannot carry a deadline is a configuration gap that is
 * reported before the dispatch.
 */
export function buildParallelReviewPrompt(
	codeFiles: string[],
	projectPath: string,
	dispatch: CompositeReviewDispatchSuccess,
): string {
	const children = dispatch.children
		.map(
			(child, index) =>
				`- child ${index + 1}: effective deadline ${child.launch.timeoutMs} ms (source: ${child.launch.source}), launch options ${describeLaunchOptions(child.launch)}.`,
		)
		.join("\n");

	return `Run parallel reviewers on this code:

1. **correctness** - Verify implementation matches requirements and handles edge cases
2. **tests** - Check test coverage and validity
3. **complexity** - Look for unnecessary complexity

Files: ${codeFiles.join(", ")}
Project: ${projectPath}

Use pi-subagents to spawn 3 parallel reviewers. Wait for all results, then synthesize into a final verdict.

### Launch of the composite
${describeLaunch(dispatch.composite)}

The bound of the composite does not bound its children: every child carries its own deadline.
A child whose channel cannot carry a deadline and whose profile declares none is a configuration gap: report it before the dispatch instead of starting an unbounded run.

### Launch of every child
${children}

${buildReviewDeadlineRequirement()}`;
}

/**
 * Format review summary for blackboard
 */
export function formatReviewSummary(result: ReviewResult): string {
	const lines = [
		`## Review Result - Iteration ${result.iteration}`,
		"",
		`**Verdict:** ${result.verdict.toUpperCase()}`,
		"",
	];

	if (result.message) {
		lines.push("### Message");
		lines.push(result.message);
		lines.push("");
	}

	if (result.changesNeeded && result.changesNeeded.length > 0) {
		lines.push("### Changes Needed");
		for (const change of result.changesNeeded) {
			lines.push(`- ${change}`);
		}
		lines.push("");
	}

	if (result.issues && result.issues.length > 0) {
		lines.push("### Issues Found");
		for (const issue of result.issues) {
			lines.push(`- [${issue.severity}] ${issue.type}: ${issue.description}`);
			if (issue.location) {
				lines.push(`  Location: ${issue.location}`);
			}
			if (issue.suggestion) {
				lines.push(`  Suggestion: ${issue.suggestion}`);
			}
		}
	}

	return lines.join("\n");
}
