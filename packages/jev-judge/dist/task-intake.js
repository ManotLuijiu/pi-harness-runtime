/**
 * Task Intake - Automatic todo capture from user requests
 *
 * Uses Jev Yes/No judgments to determine:
 * - Whether a user request should be tracked as work
 * - Whether it duplicates existing work
 * - Whether it modifies an existing requirement
 */
import { JevJudge } from "./index.js";
/**
 * The maximum number of steps that an advisory names.
 *
 * The advisory is a reminder, not a copy of the request.
 */
const MAX_NAMED_STEPS = 10;
/** The maximum length of one named step. */
const MAX_STEP_LENGTH = 200;
/**
 * The number of steps that travel with an advisory.
 *
 * The steps are metadata: they tell the boundary whether the work of the
 * advisory is still missing. The list is bounded, so the metadata of a
 * message cannot grow without end.
 */
const MAX_CARRIED_STEPS = 50;
/**
 * A short reference of a text.
 *
 * The advisory names the request by a short reference and never by its
 * whole text: a request of six hundred lines does not belong in a message
 * that asks for a reminder.
 */
export function shortReferenceOf(text, limit = MAX_STEP_LENGTH) {
    // The first line of the text is the reference: a request that carries
    // a diff has the diff in the lines after it, and the reference must
    // not carry the diff of the request.
    const first = text.split("\n").find((line) => line.trim().length > 0) ?? "";
    const flat = first.replace(/\s+/g, " ").trim();
    if (flat.length <= limit)
        return flat;
    return `${flat.slice(0, limit)}...`;
}
/**
 * The steps that an advisory names.
 *
 * The count is bounded: a reminder that names every step of a long request
 * is a copy of the request.
 */
function namedSteps(steps) {
    return steps.slice(0, MAX_NAMED_STEPS).map((step) => shortReferenceOf(step));
}
/**
 * The steps that travel with an advisory.
 *
 * The list is bounded in its length and in the length of every step: the
 * metadata of a message is kept in the session file, and a session file
 * does not grow without bound.
 */
function boundedSteps(steps) {
    if (!steps || steps.length === 0)
        return undefined;
    return steps
        .slice(0, MAX_CARRIED_STEPS)
        .map((step) => step.slice(0, MAX_STEP_LENGTH));
}
/**
 * Task Intake Controller
 *
 * Evaluates user requests with Jev to determine if they should be
 * captured as todos for automatic tracking.
 */
export class TaskIntakeController {
    jev = null;
    config;
    lastRequest = null;
    lastResult = null;
    // Track recent capture request hashes to prevent self-triggering
    recentCaptures = new Set();
    CAPTURE_COOLDOWN_MS = 30000; // Don't re-trigger for same content within 30s
    /**
     * The requests that were already reminded.
     *
     * The key is the request generation and the text of the request: the
     * same work of the same request is reminded once, and a new request
     * of the human may be reminded again.
     */
    reminded = new Set();
    // Track stopped state to invalidate pending evaluations on stop
    _stopped = false;
    constructor(config) {
        this.config = {
            actionableThreshold: 0.7,
            ...config,
        };
        // Initialize Jev when a provider is available (an explicit provider
        // chain or a legacy single key)
        if ((config.providers && config.providers.length > 0) || config.apiKey) {
            this.jev = new JevJudge(config);
        }
    }
    /**
     * Check if Jev is available
     */
    isAvailable() {
        return this.jev !== null;
    }
    /**
     * Evaluate a user request for task capture
     */
    async evaluate(userMessage, existingTodos = []) {
        return this._evaluate(userMessage, existingTodos);
    }
    /**
     * Evaluate with actual todo items from continuation controller
     *
     * The coverage of the request is the authority on the work that is
     * recorded already. The caller owns the request: it knows the scope of
     * the request and the steps of it. `null` is an unknown coverage, and
     * an unknown coverage is neither a recorded work nor a missing one.
     */
    async evaluateWithTodos(userMessage, controller, coverage) {
        // Check if stopped - invalidatePending() was called
        if (this._stopped) {
            return this.skipped();
        }
        // Check for harness-internal messages (prevent self-triggering)
        if (userMessage.includes("[harness:task-capture]")) {
            return this.skipped();
        }
        // Check recent captures to prevent rapid re-triggering
        const hash = this.hashMessage(userMessage);
        if (this.recentCaptures.has(hash)) {
            return this.skipped();
        }
        // The work of the request that is recorded already decides whether a
        // capture is needed at all. A request whose steps all have an item
        // needs no capture, and a capture of it would be a duplicate.
        if (coverage !== undefined) {
            if (!coverage) {
                // The coverage could not be read: it is unknown, and an
                // unknown coverage is not an absent tracking.
                return this.unknownCoverage();
            }
            if (coverage.missingSteps.length === 0) {
                return this.skipped();
            }
        }
        // Get actual todos from the continuation controller
        let existingTodos = [];
        try {
            const snapshot = await controller.getSnapshot();
            existingTodos = snapshot.items
                .filter((i) => i.status !== "completed" && i.status !== "deleted")
                .map((i) => i.subject);
        }
        catch {
            // Ignore errors, use empty list
        }
        return this._evaluate(userMessage, existingTodos);
    }
    /**
     * Hash a message for deduplication using full content
     */
    hashMessage(msg) {
        // Use a simple hash of the full content to avoid collisions
        // Simple DJB2-style hash for strings of any length
        let hash = 5381;
        for (let i = 0; i < msg.length; i++) {
            hash = ((hash << 5) + hash) ^ msg.charCodeAt(i);
        }
        return String(hash >>> 0); // Convert to positive integer string
    }
    /**
     * Record that a capture was requested, to prevent re-triggering.
     *
     * The record is the state of the attempt. It is not the state of the
     * work: an item of the task list is what says that the work was
     * recorded, and only a read of the list says that.
     */
    _recordCapture(userMessage) {
        const hash = this.hashMessage(userMessage);
        this.recentCaptures.add(hash);
        // Clean up old entries after cooldown
        setTimeout(() => {
            this.recentCaptures.delete(hash);
        }, this.CAPTURE_COOLDOWN_MS);
    }
    /**
     * Invalidate any pending evaluations (call when paused/stopped)
     */
    invalidatePending() {
        this._stopped = true;
    }
    /**
     * Check if stopped
     */
    isStopped() {
        return this._stopped;
    }
    /**
     * Resume intake - clear stopped flag to re-enable processing
     */
    resumeIntake() {
        this._stopped = false;
    }
    /**
     * The result of a request that needs no capture.
     */
    skipped() {
        return {
            actionable: false,
            probability: 0,
            isDuplicate: false,
            modifiesExisting: false,
            action: "skip",
        };
    }
    /**
     * The result of a request whose coverage is unknown.
     *
     * An unknown coverage is neither a recorded work nor a missing one, so
     * nothing is created from it.
     */
    unknownCoverage() {
        return { ...this.skipped(), coverageUnknown: true };
    }
    /**
     * Internal evaluation logic
     */
    async _evaluate(userMessage, existingTodos) {
        // Deduplicate identical requests
        if (userMessage === this.lastRequest && this.lastResult) {
            return this.lastResult;
        }
        // Build state for Jev evaluation
        const state = {
            userMessage,
            existingTodos,
            requestCount: existingTodos.length,
        };
        // If Jev is not available, use simple heuristic
        if (!this.jev) {
            const result = this.simpleHeuristic(userMessage, existingTodos);
            this.lastRequest = userMessage;
            this.lastResult = result;
            return result;
        }
        try {
            // Ask Jev multiple questions
            const result = await this.jev.evaluate(state, {
                is_actionable: {
                    type: "noul",
                    instructions: "Does the user message request concrete work or a specific outcome? Ignore greetings, thanks, or status questions.",
                },
                is_duplicate: {
                    type: "noul",
                    instructions: "Does the user message duplicate work already listed in existingTodos? Check for similar task names or goals.",
                },
                modifies_existing: {
                    type: "noul",
                    instructions: "Does the user message modify or clarify an existing requirement rather than add new work?",
                },
            });
            const actionable = result.decisions.is_actionable.response.type === "noul"
                ? result.decisions.is_actionable.response.noul >= this.config.actionableThreshold
                : false;
            const isDuplicate = result.decisions.is_duplicate.response.type === "noul"
                ? result.decisions.is_duplicate.response.noul >= 0.5
                : false;
            const modifiesExisting = result.decisions.modifies_existing.response.type === "noul"
                ? result.decisions.modifies_existing.response.noul >= 0.5
                : false;
            // Determine recommended action
            let action;
            if (!actionable) {
                action = "skip";
            }
            else if (modifiesExisting) {
                action = "amend";
            }
            else if (isDuplicate) {
                action = "skip";
            }
            else {
                action = "create";
            }
            const finalResult = {
                actionable,
                probability: result.decisions.is_actionable.response.type === "noul"
                    ? result.decisions.is_actionable.response.noul
                    : 0,
                isDuplicate,
                modifiesExisting,
                action,
            };
            this.lastRequest = userMessage;
            this.lastResult = finalResult;
            return finalResult;
        }
        catch (err) {
            // On Jev error, fall back to simple heuristic
            const result = this.simpleHeuristic(userMessage, existingTodos);
            this.lastRequest = userMessage;
            this.lastResult = result;
            return result;
        }
    }
    /**
     * Simple heuristic when Jev is not available
     */
    simpleHeuristic(userMessage, existingTodos) {
        const lower = userMessage.toLowerCase();
        // Check for non-actionable patterns
        const nonActionable = [
            /^(hi|hello|hey|thanks?|thank you)/i,
            /how are you/i,
            /what('s| is) the status/i,
            /can you help me/i,
            /just checking/i,
        ];
        for (const pattern of nonActionable) {
            if (pattern.test(lower)) {
                return {
                    actionable: false,
                    probability: 0,
                    isDuplicate: false,
                    modifiesExisting: false,
                    action: "skip",
                };
            }
        }
        // Check for actionable patterns
        const actionablePatterns = [
            /\bfix\b/i,
            /\bimplement\b/i,
            /\badd\b/i,
            /\bremove\b/i,
            /\bcreate\b/i,
            /\bupdate\b/i,
            /\bchange\b/i,
            /\bplease\b/i,
            /\bi need\b/i,
            /\bi want\b/i,
            /\bcan you\b/i,
            /\bcould you\b/i,
        ];
        let probability = 0;
        for (const pattern of actionablePatterns) {
            if (pattern.test(lower)) {
                probability = Math.min(probability + 0.2, 0.8);
            }
        }
        // Check for duplicates
        let isDuplicate = false;
        for (const todo of existingTodos) {
            const todoLower = todo.toLowerCase();
            // Simple word overlap check
            const words = lower.split(/\s+/).filter(w => w.length > 3);
            const overlap = words.filter(w => todoLower.includes(w)).length;
            if (overlap >= 2) {
                isDuplicate = true;
                break;
            }
        }
        const actionable = probability >= 0.3 && !isDuplicate;
        return {
            actionable,
            probability,
            isDuplicate,
            modifiesExisting: false,
            action: actionable ? "create" : "skip",
        };
    }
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
    async requestCapture(userMessage, options = {}) {
        // Check if stopped - don't dispatch after stop
        if (this._stopped) {
            return;
        }
        // The reminder of a request is sent once. The key is the request
        // and the text of the request: the same work of the same request
        // must not produce a second reminder, and that reminder would
        // arrive as a new request of the work.
        // The generation of the request that was captured wins over the
        // generation that is current now: the reminder belongs to the
        // request it was decided for.
        const generation = options.generation ?? this.config.requestGeneration?.();
        const key = generation === undefined
            ? ""
            : `${generation}:${this.hashMessage(userMessage)}`;
        if (key && this.reminded.has(key)) {
            return;
        }
        if (key) {
            this.reminded.add(key);
            // The set is bounded: the old keys are dropped, because a
            // request that is long past cannot be reminded now.
            if (this.reminded.size > 50) {
                const oldest = this.reminded.values().next();
                if (!oldest.done)
                    this.reminded.delete(oldest.value);
            }
        }
        // Record that a capture was requested. The record is the state of
        // the attempt, not the state of the work: the work is captured
        // when an item of the task list stands for it, and that is
        // observed from the list, not from this record.
        this._recordCapture(userMessage);
        // The instruction names the request, so the agent knows what to
        // record. An instruction that asks for "all tasks" leaves the
        // agent to guess, and the work it leaves out is the work that is
        // lost when the context window fills.
        //
        // The name of the tool is the one the harness names: a request
        // that belongs to a handoff is recorded with the tool of the
        // handoff, so the todo of the work names the issue it belongs
        // to. Two names in one message would leave the agent to choose,
        // and the plain one writes a todo without the link.
        const message = this.captureMessage(userMessage, options.coverage, options.reference);
        try {
            await this.config.dispatch(message, {
                customType: options.customType ?? "harness:task-capture",
                generation,
                session: options.session,
                request: options.request,
                steps: boundedSteps(options.steps),
            });
        }
        catch (error) {
            // The reminder was not sent. The key is released, so the next
            // attempt of the same request can send it again: a failed
            // dispatch must not cost the request its reminder.
            if (key)
                this.reminded.delete(key);
            throw error;
        }
    }
    /**
     * The advisory that asks the agent to record the work.
     *
     * The advisory names the steps that have no item and the items that
     * belong to the request. It never names the whole request.
     */
    captureMessage(userMessage, coverage, reference) {
        const tool = this.config.todoToolName?.(userMessage) || "todo";
        const lines = [
            `Please record the work of this request in the task list (${tool}).`,
            `Request: ${reference?.trim() || shortReferenceOf(userMessage)}`,
        ];
        const steps = coverage?.missingSteps ?? [];
        if (steps.length > 0) {
            const named = namedSteps(steps);
            lines.push(`The steps that have no item yet (${steps.length}):`);
            for (const step of named)
                lines.push(`- ${step}`);
            if (steps.length > named.length) {
                lines.push(`- ... and ${steps.length - named.length} more steps`);
            }
        }
        const ids = coverage?.itemIds ?? [];
        if (ids.length > 0) {
            lines.push(`The items of this request: ${ids.map((id) => `#${id}`).join(", ")}.`);
        }
        lines.push(`Use ${tool} (the local Todos list, not bd). Read the pending and the in_progress items first;`, "reuse the existing items and avoid duplicates. Add one item per missing step, the subject in", "the imperative, and the description with what the step is and how it is checked. Update progress,", "blockers and the exact next action, and mark an item completed only when its required validation", "has passed. Do not start unrelated backlog work.");
        return lines.join("\n");
    }
    /**
     * Reset state
     */
    reset() {
        this.lastRequest = null;
        this.lastResult = null;
    }
}
/**
 * Create a task intake controller
 */
export function createTaskIntake(config) {
    return new TaskIntakeController(config);
}
//# sourceMappingURL=task-intake.js.map