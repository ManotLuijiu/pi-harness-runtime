/**
 * Task Intake - Automatic todo capture from user requests
 *
 * Uses Jev Yes/No judgments to determine:
 * - Whether a user request should be tracked as work
 * - Whether it duplicates existing work
 * - Whether it modifies an existing requirement
 */
import type { JevJudgeConfig } from "./types.js";
/**
 * The coverage of the request that is running.
 *
 * The caller owns the request: it knows the scope of the request and the
 * steps of it. A completed item of the request is an item, so it proves
 * that the work was recorded, and a completed item of an earlier request
 * is nothing at all.
 */
export interface TaskIntakeCoverage {
    /** The steps of the request that have no item of the task list yet. */
    missingSteps: string[];
    /** The identifiers of the items that belong to the request. */
    itemIds: number[];
}
/**
 * A short reference of a text.
 *
 * The advisory names the request by a short reference and never by its
 * whole text: a request of six hundred lines does not belong in a message
 * that asks for a reminder.
 */
export declare function shortReferenceOf(text: string, limit?: number): string;
/**
 * Task intake configuration
 */
export interface TaskIntakeConfig extends JevJudgeConfig {
    /** Minimum noul threshold for capturing as actionable */
    actionableThreshold?: number;
    /**
     * Dispatch function to send messages to the agent.
     *
     * The type of the message travels with it: the transport needs it to
     * carry the origin of the message.
     */
    dispatch: (content: string, options?: {
        customType?: string;
        /**
         * The generation of the request that the capture belongs to.
         *
         * The capture travels with the identity of the request it was
         * decided for: an advisory of a replaced request must not be
         * attributed to the request that runs when it is sent.
         */
        generation?: number | undefined;
        /** The session that the capture belongs to. */
        session?: string | undefined;
        /**
         * The token of the request that the capture belongs to.
         *
         * The token is the part of the identity of the request that
         * no counter of another process can repeat, so it is what
         * tells a resumed session from a new one.
         */
        request?: string | undefined;
        /**
         * The steps of the request that the advisory names.
         *
         * The steps are metadata of the message: they tell the
         * boundary whether the work of the advisory is still missing
         * when the advisory is consumed.
         */
        steps?: string[] | undefined;
    }) => Promise<void>;
    /**
     * The name of the tool that records the work.
     *
     * The harness knows which tool records the work of a request: the
     * plain todo tool, or the tool of a handoff that writes the
     * identifiers of the handoff into the todo. The name is asked for
     * when the instruction is written, so a request that belongs to a
     * handoff is not recorded with a tool that knows nothing of it.
     *
     * The message that is captured is given to the asker: the tool of a
     * handoff is named for the request that is captured, not for every
     * handoff of the session. A request that works on something else is
     * recorded with the plain tool, and its todo names no issue.
     */
    todoToolName?: (userMessage: string) => string;
    /**
     * The number of the request that is running.
     *
     * The reminder is sent once per request: a request that is reminded
     * twice produces a second reminder, and the second one arrives as a
     * new request of the work. A new request of the human may be reminded
     * again.
     */
    requestGeneration?: () => number | undefined;
}
/**
 * Result of task intake evaluation
 */
export interface TaskIntakeResult {
    /** Whether the request should be captured as actionable work */
    actionable: boolean;
    /** Probability that it's actionable (0-1) */
    probability: number;
    /** Whether it duplicates existing work */
    isDuplicate: boolean;
    /** Whether it modifies an existing requirement */
    modifiesExisting: boolean;
    /** Recommended action */
    action: "create" | "skip" | "amend" | "investigate";
    /** Existing todo ID if duplicate/modifies */
    existingTodoId?: number;
    /**
     * Is the coverage of the request unknown?
     *
     * The coverage of the request is the authority on the work that is
     * recorded already. An unknown coverage is neither a recorded work nor
     * a missing one, so nothing is created from it.
     */
    coverageUnknown?: boolean;
}
/**
 * Task Intake Controller
 *
 * Evaluates user requests with Jev to determine if they should be
 * captured as todos for automatic tracking.
 */
export declare class TaskIntakeController {
    private jev;
    private config;
    private lastRequest;
    private lastResult;
    private recentCaptures;
    private readonly CAPTURE_COOLDOWN_MS;
    /**
     * The requests that were already reminded.
     *
     * The key is the request generation and the text of the request: the
     * same work of the same request is reminded once, and a new request
     * of the human may be reminded again.
     */
    private reminded;
    private _stopped;
    constructor(config: TaskIntakeConfig);
    /**
     * Check if Jev is available
     */
    isAvailable(): boolean;
    /**
     * Evaluate a user request for task capture
     */
    evaluate(userMessage: string, existingTodos?: string[]): Promise<TaskIntakeResult>;
    /**
     * Evaluate with actual todo items from continuation controller
     *
     * The coverage of the request is the authority on the work that is
     * recorded already. The caller owns the request: it knows the scope of
     * the request and the steps of it. `null` is an unknown coverage, and
     * an unknown coverage is neither a recorded work nor a missing one.
     */
    evaluateWithTodos(userMessage: string, controller: {
        getSnapshot: () => Promise<{
            items: Array<{
                id: number;
                subject: string;
                status: string;
            }>;
        }>;
    }, coverage?: TaskIntakeCoverage | null): Promise<TaskIntakeResult>;
    /**
     * Hash a message for deduplication using full content
     */
    private hashMessage;
    /**
     * Record that a capture was requested, to prevent re-triggering.
     *
     * The record is the state of the attempt. It is not the state of the
     * work: an item of the task list is what says that the work was
     * recorded, and only a read of the list says that.
     */
    private _recordCapture;
    /**
     * Invalidate any pending evaluations (call when paused/stopped)
     */
    invalidatePending(): void;
    /**
     * Check if stopped
     */
    isStopped(): boolean;
    /**
     * Resume intake - clear stopped flag to re-enable processing
     */
    resumeIntake(): void;
    /**
     * The result of a request that needs no capture.
     */
    private skipped;
    /**
     * The result of a request whose coverage is unknown.
     *
     * An unknown coverage is neither a recorded work nor a missing one, so
     * nothing is created from it.
     */
    private unknownCoverage;
    /**
     * Internal evaluation logic
     */
    private _evaluate;
    /**
     * Simple heuristic when Jev is not available
     */
    private simpleHeuristic;
    /**
     * Dispatch a capture request to the agent
     *
     * The advisory names the steps that have no item, never the whole
     * request: a request of six hundred lines does not belong in a message
     * that asks for a reminder.
     *
     * @param userMessage - The original user message to capture
     * @param options - The coverage of the request, a short reference of it
     *   and the type of the message that the host carries
     */
    requestCapture(userMessage: string, options?: {
        /** The type of the message that the host carries. */
        customType?: string;
        /** The coverage of the request that is captured. */
        coverage?: TaskIntakeCoverage;
        /** A short reference of the request that is captured. */
        reference?: string;
        /**
         * The generation of the request that was captured.
         *
         * The identity of the request travels with the capture: the
         * reminder of a request belongs to that request, and the
         * reminder of a request that was replaced must not take the
         * reminder of the request that replaced it.
         */
        generation?: number | undefined;
        /** The session that was running when the request was captured. */
        session?: string | undefined;
        /**
         * The token of the request that was captured.
         *
         * The token travels with the capture: it is the part of the
         * identity of the request that no counter of another process
         * can repeat.
         */
        request?: string | undefined;
        /**
         * The steps of the request that the advisory names.
         *
         * The steps travel with the advisory so that the boundary can
         * tell whether the work of the advisory is still missing when
         * the advisory is consumed.
         */
        steps?: string[] | undefined;
    }): Promise<void>;
    /**
     * The advisory that asks the agent to record the work.
     *
     * The advisory names the steps that have no item and the items that
     * belong to the request. It never names the whole request.
     */
    private captureMessage;
    /**
     * Reset state
     */
    reset(): void;
}
/**
 * Create a task intake controller
 */
export declare function createTaskIntake(config: TaskIntakeConfig): TaskIntakeController;
//# sourceMappingURL=task-intake.d.ts.map