/**
 * No-Build Gate
 *
 * Blocks build commands until review is approved.
 */
import type { WriteReviewBlackboard } from "./blackboard.js";
import type { WriteReviewStatus } from "./types.js";
import { WHOLE_TASK_SCOPE } from "./types.js";
/**
 * Check if a command is a build command
 */
export declare function isBuildCommand(command: string): boolean;
/**
 * Gate result
 */
export interface GateResult {
    allowed: boolean;
    reason?: string;
    currentPhase?: string;
    message?: string;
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
export declare function checkBuildGate(command: string, blackboard: WriteReviewBlackboard, candidateDigest?: string): GateResult;
/**
 * Format gate rejection message
 */
export declare function formatGateRejection(result: GateResult): string;
/**
 * Get phase emoji
 */
export declare function getPhaseEmoji(phase: string): string;
/**
 * Format status for display
 */
export declare function formatStatusDisplay(status: WriteReviewStatus): string;
//# sourceMappingURL=gate.d.ts.map