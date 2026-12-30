/**
 * Write-Review Blackboard
 *
 * File-based coordination between writer and reviewer agents.
 * Location: {project}/.write-review/status.json
 */
import type { WriteReviewStatus, ReviewPhase, Verdict, VerdictSource, OwnerRelease, PingPongDecisionSnapshot } from "./types.js";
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
     */
    setVerdict(verdict: Verdict, message?: string, meta?: {
        source?: VerdictSource;
        jobId?: string;
        digest?: string;
        scope?: string;
    }): void;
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