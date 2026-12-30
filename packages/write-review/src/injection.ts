/**
 * System Prompt Injection
 *
 * Adds write-review hints to the agent's system prompt.
 */

import { checkBuildGate } from "./gate.js";
import { resolveProjectRoot } from "./project-root.js";

/**
 * Find the project root (directory containing .git)
 *
 * The reader of the gate and the writer of the gate have to mean the
 * same project, so both of them use the same search.
 */
function findProjectRoot(startPath: string): string {
  return resolveProjectRoot(startPath);
}

/**
 * Write-review hint for system prompt
 */
export const WRITE_REVIEW_HINT = `

## Write-Review Loop

When reading a prompt from {project}/wiki/*:

1. You are the **WRITER** agent (Minimax). Read the wiki prompt and write code.
2. After writing code, write "## WRITER_DONE" to signal completion.
3. Do NOT build or commit until you receive "APPROVED" verdict.
4. If you receive "CHANGES_REQUESTED", update the code accordingly.
5. Acknowledge each verdict in your response.

### Blackboard Path
{p}/.write-review/status.json

### Verdict Types
- **APPROVED**: Code is ready. You may build/commit.
- **CHANGES_REQUESTED**: Reviewer found issues. Update code.
- **BLOCKED**: Critical issues. Human intervention needed.
`;

/**
 * Helper agent hint (for worker agent)
 */
export const HELPER_HINT = `

## Helper Agent Task

The writer agent is busy or needs assistance. Your task:

1. Note any pending tasks to the Todos list using the todo tool.
2. Review the changes requested and prepare notes for the writer.
3. Do NOT write code directly - that's the writer's job.
4. Write a summary of pending tasks to the blackboard.
`;

/**
 * Review reminder hint
 */
export const REVIEW_REMINDER_HINT = `

## Review Reminder

Before committing or building, ALWAYS check the write-review status:

\`\`\`bash
cat {project}/.write-review/status.json
\`\`\`

Only build/commit if the status shows "approved" or "phase": "approved".
`;

/**
 * Format hint with project path
 */
export function formatWriteReviewHint(projectPath: string): string {
	return WRITE_REVIEW_HINT.replace("{project}", projectPath).replace(
		"{p}",
		projectPath,
	);
}

/**
 * Format review reminder with project path
 */
export function formatReviewReminder(projectPath: string): string {
	return REVIEW_REMINDER_HINT.replace("{project}", projectPath);
}

/**
 * Get all hints to inject
 */
export function getWriteReviewHints(projectPath: string): {
	writeHint: string;
	reminderHint: string;
} {
	return {
		writeHint: formatWriteReviewHint(projectPath),
		reminderHint: formatReviewReminder(projectPath),
	};
}

/**
 * Register write-review extension with pi
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { BeforeAgentStartEventResult } from "@earendil-works/pi-coding-agent";
import { createBlackboard } from "./blackboard.js";
import { getPingPongEventBus, PingPongEvent } from "./event-bus.js";

export function injectWriterInstructions(
	pi: ExtensionAPI,
	config?: {
		debug?: boolean;
		/**
		 * The digest of the code a build would make.
		 *
		 * The build of the project is a build of the files of the
		 * approval, so the reader of the gate asks the caller for the
		 * digest of these files. The caller knows how the digest of
		 * the code is made; the gate only compares the two sides.
		 */
		candidateDigest?: (files: string[]) => string;
	},
): void {
	let currentProject: string | null = null;
	let blackboard: ReturnType<typeof createBlackboard> | null = null;
	let hintsInjected = false;

	// Initialize event bus with ExtensionAPI
	const eventBus = getPingPongEventBus();
	eventBus.setExtensionAPI(pi);

	// Register event listeners for debugging
	eventBus.on(PingPongEvent.WRITER_DONE, (payload) => {
		if (config?.debug) {
			console.log(`[write-review] Writer done: ${JSON.stringify(payload)}`);
		}
	});

	eventBus.on(PingPongEvent.REVIEW_NEEDED, (payload) => {
		if (config?.debug) {
			console.log(`[write-review] Review needed: ${JSON.stringify(payload)}`);
		}
	});

	// System prompt injection
	pi.on("before_agent_start", async (event): Promise<BeforeAgentStartEventResult | undefined> => {
		const cwd = findProjectRoot(process.cwd?.() ?? "/");
		if (cwd !== currentProject) {
			currentProject = cwd;
			blackboard = createBlackboard(cwd);
			hintsInjected = false;
		}

		if (!hintsInjected && blackboard) {
			const status = blackboard.load();
			if (status && status.phase !== "idle") {
				let systemPrompt = event.systemPrompt;
				systemPrompt += formatWriteReviewHint(cwd);
				if (status.phase !== "approved") {
					systemPrompt += formatReviewReminder(cwd);
				}
				hintsInjected = true;
				if (config?.debug) {
					console.log(
						`[write-review] Hints injected for ${cwd}, phase: ${status.phase}`,
					);
				}
				return { systemPrompt };
			}
		}
		return undefined;
	});

	// Build gate
	pi.on("tool_execution_end", async (event) => {
		const toolName = (event as { tool?: { name?: string } }).tool?.name ?? "";
		if (toolName !== "bash") return;

		const result = event as { result?: { content?: string } };
		const content = result.result?.content ?? "";

		if (!blackboard) return;

		// The decision of the gate is the same decision everywhere: the
		// scope of the approval has to be the whole task, and the
		// digest of the candidate has to be the digest of the code the
		// approval was made of.
		const status = blackboard.load();
		const files = status?.verdictFiles ?? [];
		const candidateDigest = config?.candidateDigest
			? config.candidateDigest(files)
			: undefined;
		const decision = checkBuildGate(content, blackboard, candidateDigest);

		if (!decision.allowed) {
			result.result!.content =
				content +
				"\n\n" +
				"⚠️ BUILD BLOCKED - Review not approved yet.\n" +
				`${decision.message}\n` +
				"Wait for APPROVED verdict before building.";
		}
	});

	if (config?.debug) {
		console.log("[write-review] Extension registered");
	}
}
