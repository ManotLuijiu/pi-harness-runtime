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
	/** The message that was planned last. */
	private last?: DecisionMessage;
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
		this.last = message;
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
	entryFor(questionText?: string): BundleEntry | undefined {
		if (!this.plan) return undefined;
		const question = questionText?.trim();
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
	suppressedBy(questionText?: string): BundleEntry | undefined {
		const entry = this.entryFor(questionText);
		return entry && entry.answer === "none" ? entry : undefined;
	}

	/**
	 * The decision of the message that the judge may answer now.
	 *
	 * One decision is dispatched at a time: the first decision of the
	 * message that the judge may answer and that was not dispatched
	 * already. A decision that waits for the human is never the one, and a
	 * decision that was dispatched already waits for its acknowledgement.
	 */
	dispatchable(): BundleEntry | undefined {
		if (!this.plan) return undefined;
		const candidate = this.plan.dispatch;
		if (!candidate) return undefined;
		if (candidate.answer !== "judge") return undefined;
		return candidate;
	}

	/** The dispatch of a decision was claimed. */
	claim(unitId: string): boolean {
		if (!this.plan) return false;
		const claimed = this.scheduler.claim(
			this.sessionId,
			this.plan.generation,
			unitId,
		);
		// The plan is read again: the decision is dispatched now and the
		// state of the session shows it.
		if (claimed) this.replan();
		return claimed;
	}

	/**
	 * The dispatch of a decision failed.
	 *
	 * The decision stays visible and may be dispatched again: a dispatch
	 * that failed is not a decision that was taken.
	 */
	failDispatch(unitId: string): boolean {
		if (!this.plan) return false;
		const failed = this.scheduler.failDispatch(
			this.sessionId,
			this.plan.generation,
			unitId,
		);
		// The plan is read again: the decision is visible again and waits
		// for its turn.
		if (failed) this.replan();
		return failed;
	}

	/**
	 * The decision that waits for its acknowledgement.
	 *
	 * A dispatch that no work acknowledged is the one progress that is
	 * missing: the decision was handed to the work, and the work has not
	 * said that it took it.
	 */
	pendingDispatch(): BundleEntry | undefined {
		if (!this.plan) return undefined;
		return this.plan.entries.find(
			(entry) => entry.disposition === "dispatched",
		);
	}

	/** The work acknowledged the dispatch of a decision. */
	acknowledge(unitId: string): boolean {
		if (!this.plan) return false;
		const acknowledged = this.scheduler.acknowledge(
			this.sessionId,
			this.plan.generation,
			unitId,
		);
		// The plan is read again: the decision is settled now.
		if (acknowledged) this.replan();
		return acknowledged;
	}

	/**
	 * The plan of the last message, read again.
	 *
	 * The plan is a function of the facts and of the state of the session:
	 * a claim or an acknowledgement changes the state, so the plan of the
	 * last message is read again with the same facts.
	 */
	private replan(): void {
		if (!this.last) return;
		this.planOf(this.last);
	}
}

/**
 * The question that the judge answers for the decisions of a message.
 */
export interface JudgeQuestion {
	/** The text of the question. */
	text: string;
	/** The decision the question is about. */
	decision: BundleEntry;
	/**
	 * The kind of the question.
	 *
	 * It is the kind of the DECISION and not the kind of the question of
	 * the message: a decision that offers alternatives is a choice, and
	 * the judge never approves a clarification.
	 */
	kind: "approval" | "choice" | "clarification";
	/**
	 * The ask type of the question.
	 *
	 * It follows the kind of the decision: a decision that offers
	 * alternatives is asked as a choice, and the judge never approves a
	 * clarification.
	 */
	askType:
		| "approval"
		| "choice"
		| "clarification"
		| "explicit_authorization"
		| "routine";
	/** The alternatives of the decision. */
	alternatives?: string[];
}

/**
 * The question of the decision that the judge may answer.
 *
 * A message that mixes work and decisions carries more than one decision,
 * and the single question of the controller is the question of one of them.
 * The judge answers the decision that may run now: the decision of the
 * question of the message when the judge may answer it, and the decision
 * that the bundle dispatched otherwise. A decision that waits for the
 * human never becomes the question of the judge.
 */
export function judgeQuestionOf(
	questionText: string | undefined,
	runtime: DecisionRuntime | undefined,
): JudgeQuestion | undefined {
	if (!runtime) return undefined;
	const entry = runtime.entryFor(questionText ?? "");
	if (entry?.answer === "judge") {
		return judgeQuestionOfDecision(entry, questionText ?? "");
	}
	const dispatchable = runtime.dispatchable();
	if (!dispatchable) return undefined;
	return judgeQuestionOfDecision(
		dispatchable,
		dispatchable.text ?? dispatchable.action,
	);
}

/** The kind of the question of a decision. */
function judgeQuestionKind(
	decision: BundleEntry,
	alternatives: string[],
): "approval" | "choice" | "clarification" {
	// A decision that offers alternatives is a choice, whatever its own
	// kind says: the judge has to pick one of them.
	if (alternatives.length >= 2) return "choice";
	if (decision.kind === "choice") return "choice";
	if (decision.kind === "clarification") return "clarification";
	return "approval";
}

/** The question of one decision. */
function judgeQuestionOfDecision(
	decision: BundleEntry,
	text: string,
): JudgeQuestion {
	const alternatives = decision.alternatives ?? [];
	const kind = judgeQuestionKind(decision, alternatives);
	return {
		text,
		decision,
		kind,
		askType: kind,
		alternatives: alternatives.length >= 2 ? alternatives : undefined,
	};
}
