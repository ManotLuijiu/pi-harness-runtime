/**
 * The service that starts the review when the writer is satisfied.
 *
 * The service gathers the facts of the satisfaction, asks the decision
 * and starts the review of the task when the decision allows it. The
 * facts are read from the world: the list of the session holds the work
 * items, the ledger of the validation holds the run of the final tier
 * and the digest of the code it measured, the runtime of the reviews
 * holds the findings of the own reviewer, and the job store of the
 * consultations holds the work that still runs.
 *
 * The service never decides. It reads the facts and it lets the
 * decision of `evaluateSatisfaction` decide, and the reason of a
 * refusal names the fact that is missing.
 */

import type { ConsultSender, ConsultTarget } from "../types.ts";
import type { ReviewRuntime } from "./runtime.ts";
import {
	evaluateSatisfaction,
	type FinalRun,
	type OpenWorkItem,
	type SatisfactionDecision,
	type SatisfactionValidation,
} from "./auto-start.ts";

/**
 * The scope of the task, as the runtime reads it.
 */
export interface AutoStartScope {
	/** The task the review is about. */
	taskId: string;
	/** The chunks of the task. */
	chunks?: { id: string; files: string[] }[];
}

/**
 * What the service needs from the world.
 */
export interface AutoStartOptions {
	/** The runtime of the reviews. */
	review: ReviewRuntime;
	/** The workspace of the project. */
	workspace: () => string;
	/** The scope of the task, or nothing when there is no task. */
	scope: () => AutoStartScope | undefined;
	/** The work items of the task that are still open. */
	openWorkItems: () => Promise<OpenWorkItem[]>;
	/** The state of the validation of the task. */
	validation: (taskId: string) => Promise<SatisfactionValidation>;
	/** The last run of the final tier of the task. */
	finalRun: (taskId: string) => Promise<FinalRun | undefined>;
	/** The digest of the code now. */
	/**
	 * The digest of the code of the workspace now.
	 *
	 * The digest is unknown when the code cannot be read, and an unknown
	 * digest is never the digest of the code that was validated.
	 */
	codeDigest: () => string | undefined;
	/** The findings of the own reviewer that are still open. */
	openFindings: (taskId: string) => string[];
	/** Whether a test or a subagent still runs. */
	running: () => boolean;
	/** Who asks for the review. */
	sender: () => ConsultSender;
	/** The requirements of the task. */
	requirements: () => string | Promise<string>;
	/**
	 * The reviewer.
	 *
	 * Codex by default: the harness never starts Claude on its own.
	 */
	target?: ConsultTarget;
}

/**
 * The result of an attempt.
 */
export interface AutoStartOutcome {
	/** Whether a review was started. */
	started: boolean;
	/** The id of the job of the review, when it was started. */
	jobId?: string;
	/** The number of the round, when it was started. */
	round?: number;
	/** The reason, in one line. */
	reason: string;
}

/**
 * The starter.
 */
export class ReviewAutoStarter {
	private readonly options: AutoStartOptions;

	constructor(options: AutoStartOptions) {
		this.options = options;
	}

	/**
	 * The facts of the satisfaction of a task.
	 */
	private async facts(taskId: string) {
		return {
			openWorkItems: await this.options.openWorkItems(),
			validation: await this.options.validation(taskId),
			finalRun: await this.options.finalRun(taskId),
			codeDigest: this.options.codeDigest(),
			openFindings: this.options.openFindings(taskId),
			running: this.options.running(),
		};
	}

	/**
	 * The decision of the satisfaction of a task.
	 *
	 * The decision is written into the runtime, so that a review that is
	 * asked by hand before the writer is satisfied is refused with the
	 * same reason.
	 */
	async decide(taskId: string): Promise<SatisfactionDecision> {
		const decision = evaluateSatisfaction(await this.facts(taskId));
		this.options.review.setSatisfaction(taskId, decision);
		return decision;
	}

	/**
	 * Start the review of the task, when the writer is satisfied.
	 */
	async startIfSatisfied(): Promise<AutoStartOutcome> {
		const scope = this.options.scope();
		if (!scope) {
			return { started: false, reason: "the scope of the task is not known" };
		}
		// The requirements are awaited before the decision: a decision
		// that is made before the await is a decision about a code that
		// the writer may have changed while the session waited.
		const requirements = await this.options.requirements();
		const decision = await this.decide(scope.taskId);
		if (!decision.satisfied) {
			return { started: false, reason: decision.reason };
		}
		const started = this.options.review.start({
			target: this.options.target ?? "codex",
			scope: "task-diff",
			requirements,
			workspace: this.options.workspace(),
			sender: this.options.sender(),
			// The review that the harness starts by itself reads code
			// that nobody read yet: the runtime refuses it when the code
			// of the task was reviewed already and did not change since,
			// and when the reviewer is away.
			automatic: true,
		});
		if (started.status === "refused") {
			return {
				started: false,
				reason: started.diagnostic ?? "the review was refused",
			};
		}
		return {
			started: true,
			jobId: started.jobId,
			round: started.record?.round,
			reason: "the writer is satisfied: the review started by itself",
		};
	}
}
