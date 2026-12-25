/**
 * Review Integration
 *
 * Uses pi-subagents review-loop for multi-round code review.
 */
import { buildReviewDeadlineInstruction, buildReviewDeadlineRequirement, resolveReviewLaunch, } from "../../multi-phase-review/dist/index.js";
/**
 * Resolve the dispatch of a review before it starts.
 *
 * The guard of the shared package decides the bound; this function only
 * turns its answer into the shape of the dispatch boundary. A refused
 * dispatch is never dispatched: the caller reports the gap.
 */
export function resolveReviewDispatch(request = {}) {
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
 * Resolve the dispatch of a composite review.
 *
 * The bound of the composite does not bound its children: every child is
 * resolved on its own, and a child whose channel cannot carry a deadline
 * falls back to the profile of the reviewer or to the configuration of the
 * run. A child that has neither is a configuration gap, and the gap is
 * reported before the dispatch.
 */
export function resolveCompositeReviewDispatch(request) {
    const composite = resolveReviewDispatch({
        ...(request.composite ?? {}),
        kind: request.composite?.kind ?? "direct",
    });
    if (!composite.ok)
        return composite;
    const children = [];
    for (const child of request.children) {
        const resolved = resolveReviewDispatch({
            ...child,
            kind: child.kind ?? "composite-child",
        });
        if (!resolved.ok)
            return resolved;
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
function boundSourceName(source) {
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
function describeLaunchOptions(launch) {
    const timeout = launch.launchOptions.timeoutMs;
    const named = timeout === undefined
        ? `none (the bound comes from ${boundSourceName(launch.source)})`
        : String(timeout);
    return `timeoutMs=${named}, options.checkpointBeforeDeadlineMs=${launch.checkpointBeforeDeadlineMs}`;
}
/**
 * The block that names the effective deadline of a launch.
 */
function describeLaunch(dispatch) {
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
export function buildReviewTask(status, projectPath, dispatch) {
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
export function parseVerdict(output) {
    const lines = output.split("\n");
    let verdict = null;
    let message = "";
    const changes = [];
    let inChanges = false;
    for (const line of lines) {
        const lower = line.toLowerCase();
        if (lower.includes("## verdict:")) {
            if (lower.includes("approved")) {
                verdict = "approved";
            }
            else if (lower.includes("changes_requested") ||
                lower.includes("changes requested")) {
                verdict = "changes_requested";
            }
            else if (lower.includes("blocked")) {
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
    if (!verdict)
        return null;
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
        description: "Verify implementation matches requirements and handles edge cases",
    },
    {
        name: "tests",
        description: "Check test coverage and validity",
    },
    {
        name: "complexity",
        description: "Look for unnecessary complexity and opportunities to simplify",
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
export function buildParallelReviewPrompt(codeFiles, projectPath, dispatch) {
    const children = dispatch.children
        .map((child, index) => `- child ${index + 1}: effective deadline ${child.launch.timeoutMs} ms (source: ${child.launch.source}), launch options ${describeLaunchOptions(child.launch)}.`)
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
export function formatReviewSummary(result) {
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
//# sourceMappingURL=review.js.map