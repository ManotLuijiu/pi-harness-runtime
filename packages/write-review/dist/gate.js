/**
 * No-Build Gate
 *
 * Blocks build commands until review is approved.
 */
import { WHOLE_TASK_SCOPE } from "./types.js";
/**
 * Commands that trigger build gate
 */
const BUILD_COMMANDS = [
    "bench build",
    "npm run build",
    "yarn build",
    "pnpm build",
    "bun run build",
    "npm run dev",
    "yarn dev",
    "pnpm dev",
    "./build",
    "make build",
    "gradle build",
    "mvn package",
    "dotnet build",
    "cargo build",
    "go build",
    "python manage.py migrate",
    "bench migrate",
    "bench --site",
];
/**
 * Check if a command is a build command
 */
export function isBuildCommand(command) {
    const lower = command.toLowerCase().trim();
    return BUILD_COMMANDS.some((cmd) => lower.includes(cmd.toLowerCase()));
}
/**
 * The scope of a review that is about the whole task.
 *
 * A review of a part of the task is about that part: the files outside
 * of it were never read, and its approval does not approve the project.
 */
export { WHOLE_TASK_SCOPE };
/**
 * Check if build is allowed
 *
 * An approval is about the code it was given for: the scope of the
 * approval has to be the whole task, and the digest of the candidate
 * has to be the digest of the code the approval was made of. An
 * approval of another candidate or of another scope is not an approval
 * of this build, and an approval that names no code approves nothing.
 */
export function checkBuildGate(command, blackboard, candidateDigest) {
    if (!isBuildCommand(command)) {
        return { allowed: true };
    }
    const status = blackboard.load();
    if (!status) {
        // No review session - allow build
        return { allowed: true };
    }
    if (status.phase !== "approved") {
        return {
            allowed: false,
            reason: "REVIEW_NOT_APPROVED",
            currentPhase: status.phase,
            message: `Build blocked. Current review phase: ${status.phase}. Wait for "APPROVED" verdict.`,
        };
    }
    if (status.verdictScope !== WHOLE_TASK_SCOPE) {
        return {
            allowed: false,
            reason: "REVIEW_SCOPE",
            currentPhase: status.phase,
            message: `Build blocked. The approval is about "${status.verdictScope ?? "an unnamed scope"}" and not about the whole task.`,
        };
    }
    // A part that asks for changes keeps the project from being built:
    // the decision of the project is answered by the parts, and the
    // answer of a part is not an approval.
    const parts = Object.entries(status.partVerdicts ?? {});
    const refused = parts.find(([, part]) => part.verdict !== "approved");
    if (refused) {
        return {
            allowed: false,
            reason: "REVIEW_NOT_APPROVED",
            currentPhase: status.phase,
            message: `Build blocked. The review of the part "${refused[0]}" asks for changes.`,
        };
    }
    if (!status.verdictDigest) {
        return {
            allowed: false,
            reason: "REVIEW_UNVERIFIED",
            currentPhase: status.phase,
            message: "Build blocked. The approval does not name the code it was made of.",
        };
    }
    if (!candidateDigest) {
        return {
            allowed: false,
            reason: "REVIEW_UNVERIFIED",
            currentPhase: status.phase,
            message: "Build blocked. The build does not name the code it would build.",
        };
    }
    if (candidateDigest !== status.verdictDigest) {
        return {
            allowed: false,
            reason: "REVIEW_STALE",
            currentPhase: status.phase,
            message: "Build blocked. The approval is about another version of the code.",
        };
    }
    return {
        allowed: true,
        currentPhase: status.phase,
        message: "Build allowed - review approved.",
    };
}
/**
 * Format gate rejection message
 */
export function formatGateRejection(result) {
    if (result.allowed) {
        return "";
    }
    const lines = [
        "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━",
        "⚠️  BUILD BLOCKED",
        "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━",
        "",
        `Current Phase: ${result.currentPhase}`,
        "",
        "The code is under review. Build is only allowed after APPROVED verdict.",
        "",
        "To check status:",
        `  cat {project}/.write-review/status.json`,
        "",
        "To wait for approval, do nothing. The reviewer will post the verdict.",
        "",
    ];
    if (result.currentPhase === "changes_requested") {
        lines.push("Reviewer requested changes. Writer agent should update the code.");
    }
    else if (result.currentPhase === "reviewing") {
        lines.push("Review is in progress. Please wait...");
    }
    else if (result.currentPhase === "pending_review") {
        lines.push("Review not started yet. Waiting for reviewer...");
    }
    return lines.join("\n");
}
/**
 * Get phase emoji
 */
export function getPhaseEmoji(phase) {
    const emojis = {
        idle: "💤",
        writing: "✍️",
        pending_review: "⏳",
        reviewing: "🔍",
        approved: "✅",
        blocked: "🚫",
        changes_requested: "🔄",
    };
    return emojis[phase] ?? "❓";
}
/**
 * Format status for display
 */
export function formatStatusDisplay(status) {
    const emoji = getPhaseEmoji(status.phase);
    const lines = [
        `${emoji} Write-Review Status`,
        "",
        `Phase: ${status.phase}`,
        `Iteration: ${status.iteration}`,
    ];
    if (status.verdict) {
        lines.push(`Verdict: ${status.verdict}`);
    }
    if (status.verdictMessage) {
        lines.push("");
        lines.push("Message:");
        lines.push(status.verdictMessage);
    }
    if (status.codeFiles && status.codeFiles.length > 0) {
        lines.push("");
        lines.push("Code Files:");
        for (const file of status.codeFiles) {
            lines.push(`  - ${file}`);
        }
    }
    return lines.join("\n");
}
//# sourceMappingURL=gate.js.map