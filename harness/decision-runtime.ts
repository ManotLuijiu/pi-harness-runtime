/**
 * The runtime of the decisions of a session.
 *
 * The runtime holds the plan of the decisions of the last message of the
 * session, so that the countdown, the dispatch and the status read the same
 * state. It reads no model and it never starts a work of its own: it plans
 * the decisions and it keeps the state of their dispatch.
 */

import {
	DecisionBundleScheduler,
	type BundleEntry,
	type DecisionBundlePersistence,
	type DecisionBundlePlan,
} from "./decision-bundle.ts";
import {
	planSessionDecisions,
	authorizedOperationsOfRequest,
	type DecisionUnitPolicy,
	type MessageDecisionUnit,
} from "./decision-facts.ts";
import type { Delegation } from "./delegated-approval-types.ts";

/** The options of the runtime. */
export interface DecisionRuntimeOptions {
	/** The workspace of the session. */
	workspace: string;
	/** The delegations of the workspace, read when a message is planned. */
	delegations?: () => Delegation[];
	/** The clock. */
	now?: () => number;
	/**
	 * The place where the state of the bundle is kept between two runs.
	 *
	 * A session without a place keeps its state in the memory: the
	 * decisions still run, but a reload of the harness forgets which
	 * decision was dispatched already.
	 */
	persistence?: DecisionBundlePersistence;
}

/** A message that may carry decisions. */
export interface DecisionMessage {
	/** The session of the message. */
	sessionId: string;
	/** The generation of the request the message belongs to. */
	generation: number;
	/** The units of the message, as the detector reports them. */
	units: readonly MessageDecisionUnit[];
	/** The text of the request of the human. */
	requestText?: string;
	/** What the caller knows about every decision. */
	policies?: Record<string, DecisionUnitPolicy>;
}

/**
 * The runtime of the decisions of a session.
 *
 * The runtime is the only place that holds the plan of the decisions, so
 * that a decision is never dispatched twice and a decision of an older
 * generation is never dispatched at all.
 */
/**
 * The matching of a question and a decision.
 *
 * The text of the question and the action of the decision are the two facts
 * that match them: the question is a part of the text, the question carries
 * the action, the action carries the question, or the question is a short
 * form of the action ("commit them" is the question of "commit them (with
 * the wiring test)").
 */
import { questionIsAbout } from "./decision-matching.ts";

export class DecisionRuntime {
	/** The scheduler that holds the state of the dispatch. */
	private readonly scheduler: DecisionBundleScheduler;
	/** The plan of the last message of the session. */
	private plan?: DecisionBundlePlan;
	/** The session of the last message of the session. */
	private sessionId = "";
	/** The options of the runtime. */
	private readonly options: DecisionRuntimeOptions;

	constructor(options: DecisionRuntimeOptions) {
		this.options = options;
		this.scheduler = new DecisionBundleScheduler(options.persistence);
	}

	/**
	 * The plan of the decisions of a message.
	 *
	 * The operations that the request of the human named are read from the
	 * text of the request, and the delegations of the workspace are read
	 * when the message is planned.
	 */
	planOf(message: DecisionMessage): DecisionBundlePlan {
		const now = this.options.now?.() ?? Date.now();
		const authorizedKinds = authorizedOperationsOfRequest(message.requestText);
		this.sessionId = message.sessionId;
		this.plan = planSessionDecisions(
			this.scheduler,
			message.units,
			{
				sessionId: message.sessionId,
				generation: message.generation,
				workspace: this.options.workspace,
				now,
				authorizedKinds,
				delegations: this.options.delegations?.() ?? [],
			},
			message.policies ?? {},
		);
		return this.plan;
	}

	/** The plan of the last message of the session. */
	current(): DecisionBundlePlan | undefined {
		return this.plan;
	}

	/**
	 * The decisions that the judge may answer.
	 *
	 * A decision that the request already authorizes is a decision that
	 * nobody has to answer, and a decision that is blocked waits for the
	 * human: neither of them reaches the judge.
	 */
	forTheJudge(): BundleEntry[] {
		if (!this.plan) return [];
		return this.plan.entries.filter((entry) => entry.answer === "judge");
	}

	/**
	 * The decision of the message that a question is about.
	 *
	 * A question of a message carries one decision: the text of the
	 * question and the action of the decision are the two facts that
	 * match them.
	 */
	entryFor(questionText: string): BundleEntry | undefined {
		if (!this.plan) return undefined;
		const question = questionText.trim();
		if (!question) return undefined;
		return this.plan.entries.find((entry) =>
			questionIsAbout(question, entry.text ?? "", entry.action),
		);
	}

	/**
	 * The decision that carries the question, when nobody has to answer it.
	 *
	 * A decision that the request already authorizes is a decision that
	 * nobody has to answer. When the question of the message is that
	 * decision, the judge is not asked about it: the work continues through
	 * the ordinary path.
	 */
	suppressedBy(questionText: string): BundleEntry | undefined {
		const entry = this.entryFor(questionText);
		return entry && entry.answer === "none" ? entry : undefined;
	}

	/** The dispatch of a decision was claimed. */
	claim(unitId: string): boolean {
		if (!this.plan) return false;
		return this.scheduler.claim(this.sessionId, this.plan.generation, unitId);
	}

	/** The work acknowledged the dispatch of a decision. */
	acknowledge(unitId: string): boolean {
		if (!this.plan) return false;
		return this.scheduler.acknowledge(
			this.sessionId,
			this.plan.generation,
			unitId,
		);
	}
}
