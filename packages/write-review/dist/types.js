/**
 * Write-Review Loop Types
 *
 * State machine for two-agent write-review coordination.
 */
/**
 * The scope of a review that is about the whole task.
 *
 * A review of a part of the task is about that part: the files outside
 * of it were never read, and its approval does not approve the project.
 */
export const WHOLE_TASK_SCOPE = "task-diff";
/**
 * Agent roles
 */
export const AGENT_ROLES = {
    WRITER: "writer", // Minimax - reads wiki, writes code
    REVIEWER: "reviewer", // Uses pi-subagents review-loop
    HELPER: "helper", // worker - notes tasks to todo
};
/**
 * State transition helpers
 */
export function isTerminalPhase(phase) {
    return phase === "approved" || phase === "blocked";
}
export function needsReview(phase) {
    return phase === "pending_review" || phase === "reviewing";
}
export function canWrite(phase) {
    return (phase === "idle" || phase === "writing" || phase === "changes_requested");
}
//# sourceMappingURL=types.js.map