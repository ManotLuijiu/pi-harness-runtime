/**
 * Task Intake - Automatic todo capture from user requests
 *
 * Uses Jev Yes/No judgments to determine:
 * - Whether a user request should be tracked as work
 * - Whether it duplicates existing work
 * - Whether it modifies an existing requirement
 */

import { JevJudge } from "./index.js";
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
export function shortReferenceOf(text: string, limit = MAX_STEP_LENGTH): string {
	// The first line of the text is the reference: a request that carries
	// a diff has the diff in the lines after it, and the reference must
	// not carry the diff of the request.
	const first = text.split("\n").find((line) => line.trim().length > 0) ?? "";
	const flat = first.replace(/\s+/g, " ").trim();
	if (flat.length <= limit) return flat;
	return `${flat.slice(0, limit)}...`;
}

/**
 * The steps that an advisory names.
 *
 * The count is bounded: a reminder that names every step of a long request
 * is a copy of the request.
 */
function namedSteps(steps: string[]): string[] {
	return steps.slice(0, MAX_NAMED_STEPS).map((step) => shortReferenceOf(step));
}

/**
 * The steps that travel with an advisory.
 *
 * The list is bounded in its length and in the length of every step: the
 * metadata of a message is kept in the session file, and a session file
 * does not grow without bound.
 */
function boundedSteps(steps: string[] | undefined): string[] | undefined {
	if (!steps || steps.length === 0) return undefined;
	return steps
		.slice(0, MAX_CARRIED_STEPS)
		.map((step) => step.slice(0, MAX_STEP_LENGTH));
}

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
	dispatch: (
		content: string,
		options?: {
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
		},
	) => Promise<void>;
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
export class TaskIntakeController {
	private jev: JevJudge | null = null;
	private config: Required<TaskIntakeConfig>;
	private lastRequest: string | null = null;
	private lastResult: TaskIntakeResult | null = null;
	// Track recent capture request hashes to prevent self-triggering
	private recentCaptures = new Set<string>();
	private readonly CAPTURE_COOLDOWN_MS = 30000;  // Don't re-trigger for same content within 30s
	/**
	 * The requests that were already reminded.
	 *
	 * The key is the request generation and the text of the request: the
	 * same work of the same request is reminded once, and a new request
	 * of the human may be reminded again.
	 */
	private reminded = new Set<string>();
	// Track stopped state to invalidate pending evaluations on stop

	private _stopped = false;

	constructor(config: TaskIntakeConfig) {
		this.config = {
			actionableThreshold: 0.7,
			...config,
		} as Required<TaskIntakeConfig>;

		// Initialize Jev when a provider is available (an explicit provider
		// chain or a legacy single key)
		if ((config.providers && config.providers.length > 0) || config.apiKey) {
			this.jev = new JevJudge(config as JevJudgeConfig);
		}
	}

	/**
	 * Check if Jev is available
	 */
	isAvailable(): boolean {
		return this.jev !== null;
	}

	/**
	 * Evaluate a user request for task capture
	 */
	async evaluate(
		userMessage: string,
		existingTodos: string[] = []
	): Promise<TaskIntakeResult> {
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
	async evaluateWithTodos(
		userMessage: string,
		controller: { getSnapshot: () => Promise<{ items: Array<{ id: number; subject: string; status: string }> }> },
		coverage?: TaskIntakeCoverage | null,
	): Promise<TaskIntakeResult> {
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
		let existingTodos: string[] = [];
		try {
			const snapshot = await controller.getSnapshot();
			existingTodos = snapshot.items
				.filter((i) => i.status !== "completed" && i.status !== "deleted")
				.map((i) => i.subject);
		} catch {
			// Ignore errors, use empty list
		}

		return this._evaluate(userMessage, existingTodos);
	}

	/**
	 * Hash a message for deduplication using full content
	 */
	private hashMessage(msg: string): string {
		// Use a simple hash of the full content to avoid collisions
		// Simple DJB2-style hash for strings of any length
		let hash = 5381;
		for (let i = 0; i < msg.length; i++) {
			hash = ((hash << 5) + hash) ^ msg.charCodeAt(i);
		}
		return String(hash >>> 0);  // Convert to positive integer string
	}

	/**
	 * Record that a capture was requested, to prevent re-triggering.
	 *
	 * The record is the state of the attempt. It is not the state of the
	 * work: an item of the task list is what says that the work was
	 * recorded, and only a read of the list says that.
	 */
	private _recordCapture(userMessage: string): void {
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
	invalidatePending(): void {
		this._stopped = true;
	}

	/**
	 * Check if stopped
	 */
	isStopped(): boolean {
		return this._stopped;
	}

	/**
	 * Resume intake - clear stopped flag to re-enable processing
	 */
	resumeIntake(): void {
		this._stopped = false;
	}

	/**
	 * The result of a request that needs no capture.
	 */
	private skipped(): TaskIntakeResult {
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
	private unknownCoverage(): TaskIntakeResult {
		return { ...this.skipped(), coverageUnknown: true };
	}

	/**
	 * Internal evaluation logic
	 */
	private async _evaluate(
		userMessage: string,
		existingTodos: string[]
	): Promise<TaskIntakeResult> {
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
					instructions:
						"Does the user message request concrete work or a specific outcome? Ignore greetings, thanks, or status questions.",
				},
				is_duplicate: {
					type: "noul",
					instructions:
						"Does the user message duplicate work already listed in existingTodos? Check for similar task names or goals.",
				},
				modifies_existing: {
					type: "noul",
					instructions:
						"Does the user message modify or clarify an existing requirement rather than add new work?",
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
			let action: TaskIntakeResult["action"];
			if (!actionable) {
				action = "skip";
			} else if (modifiesExisting) {
				action = "amend";
			} else if (isDuplicate) {
				action = "skip";
			} else {
				action = "create";
			}

			const finalResult: TaskIntakeResult = {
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
		} catch (err) {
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
	private simpleHeuristic(
		userMessage: string,
		existingTodos: string[]
	): TaskIntakeResult {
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
	async requestCapture(
		userMessage: string,
		options: {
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
		} = {},
	): Promise<void> {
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
		const key =
			generation === undefined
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
				if (!oldest.done) this.reminded.delete(oldest.value);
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
		} catch (error) {
			// The reminder was not sent. The key is released, so the next
			// attempt of the same request can send it again: a failed
			// dispatch must not cost the request its reminder.
			if (key) this.reminded.delete(key);
			throw error;
		}
	}

	/**
	 * The advisory that asks the agent to record the work.
	 *
	 * The advisory names the steps that have no item and the items that
	 * belong to the request. It never names the whole request.
	 */
	private captureMessage(
		userMessage: string,
		coverage?: TaskIntakeCoverage,
		reference?: string,
	): string {
		const tool = this.config.todoToolName?.(userMessage) || "todo";
		const lines = [
			`Please record the work of this request in the task list (${tool}).`,
			`Request: ${reference?.trim() || shortReferenceOf(userMessage)}`,
		];
		const steps = coverage?.missingSteps ?? [];
		if (steps.length > 0) {
			const named = namedSteps(steps);
			lines.push(`The steps that have no item yet (${steps.length}):`);
			for (const step of named) lines.push(`- ${step}`);
			if (steps.length > named.length) {
				lines.push(`- ... and ${steps.length - named.length} more steps`);
			}
		}
		const ids = coverage?.itemIds ?? [];
		if (ids.length > 0) {
			lines.push(`The items of this request: ${ids.map((id) => `#${id}`).join(", ")}.`);
		}
		lines.push(
			`Use ${tool} (the local Todos list, not bd). Read the pending and the in_progress items first;`,
			"reuse the existing items and avoid duplicates. Add one item per missing step, the subject in",
			"the imperative, and the description with what the step is and how it is checked. Update progress,",
			"blockers and the exact next action, and mark an item completed only when its required validation",
			"has passed. Do not start unrelated backlog work.",
		);
		return lines.join("\n");
	}

	/**
	 * Reset state
	 */
	reset(): void {
		this.lastRequest = null;
		this.lastResult = null;
	}
}

/**
 * Create a task intake controller
 */
export function createTaskIntake(config: TaskIntakeConfig): TaskIntakeController {
	return new TaskIntakeController(config);
}
