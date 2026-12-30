/**
 * Write-Review Blackboard
 *
 * File-based coordination between writer and reviewer agents.
 * Location: {project}/.write-review/status.json
 */
import type { WriteReviewStatus, ReviewPhase, Verdict, VerdictSource, OwnerRelease, PartVerdict, PingPongDecisionSnapshot } from "./types.js";
export declare class WriteReviewBlackboard {
    private readonly projectPath;
    private readonly dir;
    private status;
    constructor(projectPath: string, dir?: string);
    /**
     * Initialize a new write-review session
     */
    init(): void;
    /**
     * Load status from disk
     */
    load(): WriteReviewStatus | null;
    /**
     * Save status to disk
     */
    save(): void;
    /**
     * Get current status
     */
    getStatus(): WriteReviewStatus | null;
    /**
     * Record the automatic decision that selected or skipped PING-PONG.
     * This is the durable middleware state shared by separate agent terminals.
     */
    recordPingPongDecision(snapshot: PingPongDecisionSnapshot): void;
    /**
     * Start a new write session
     */
    startWriting(): void;
    /**
     * Mark writer as done
     */
    writerDone(message?: string): void;
    /**
     * Start reviewing
     */
    startReview(): void;
    /**
     * Record verdict
     *
     * The verdict of the reviewer is copied by the code and never
     * written by the agent: the source, the job of the review and the
     * digest of the code say where the verdict comes from.
     *
     * The verdict and its provenance are written together: a verdict
     * that names no job and no digest has no provenance, and never the
     * provenance of an earlier verdict.
     *
     * A verdict about a part of the task is not the decision of the
     * project. The part was read, the project was not, so the verdict
     * of the part is recorded beside the decision of the project and
     * never replaces it.
     */
    setVerdict(verdict: Verdict, message?: string, meta?: {
        source?: VerdictSource;
        jobId?: string;
        digest?: string;
        scope?: string;
        files?: string[];
    }): void;
    /**
     * The verdicts of the parts of the task, keyed by their scope.
     */
    getPartVerdicts(): Record<string, PartVerdict>;
    /**
     * Write the provenance of a verdict, and clear what is not there.
     *
     * The fields that the caller leaves out are removed: a verdict
     * without a digest has no digest, and never the digest of an
     * earlier verdict.
     */
    private setProvenance;
    /**
     * Record a release by the rule of the owner.
     *
     * The release is not a verdict: the reviewer did not approve the
     * code, the owner allowed it after the third round. The phase of the
     * review stays what the reviewer left it at, so that nothing is
     * approved by this call.
     */
    recordOwnerRelease(release: OwnerRelease): void;
    /**
     * The release by the rule of the owner, when there was one.
     */
    getOwnerRelease(): OwnerRelease | undefined;
    /**
     * Record code files written
     */
    setCodeFiles(files: string[]): void;
    /**
     * Record requested changes
     */
    setChangesRequested(changes: string[]): void;
    /**
     * Get current phase
     */
    getPhase(): ReviewPhase;
    /**
     * Get iteration number
     */
    getIteration(): number;
    /**
     * Check if build is allowed
     */
    canBuild(): boolean;
    /**
     * Get blackboard directory path
     */
    getPath(): string;
    /**
     * Reset to idle
     *
     * The reset clears the decision of the project: the verdict, its
     * provenance, the files it was about, the verdicts of the parts and
     * the release of the owner. A state that keeps them belongs to the
     * work that is done, and the work that starts again has no
     * decision yet.
     */
    reset(): void;
    /**
     * Check if a review session exists for this project
     */
    exists(): boolean;
    /**
     * Export status as markdown for display.
     * Injected into every agent prompt so each agent sees the shared scoreboard.
     * Matches the pi-lens pattern: persistent artifact encountered naturally.
     */
    toMarkdown(): string;
    /**
     * The lines of the verdicts of the parts of the task.
     */
    private partVerdictLines;
    /**
     * Extract file paths from a fenced code block string.
     * Looks for common patterns: ```path/to/file
     */
    extractFilePaths(code: string): string[];
}
/**
 * Create or get blackboard for project
 */
export declare function createBlackboard(projectPath: string, dir?: string): WriteReviewBlackboard;
//# sourceMappingURL=blackboard.d.ts.map