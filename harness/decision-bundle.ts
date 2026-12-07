/**
 * The bundle of the decisions of a message.
 *
 * A message that mixes a decision with the rest of the work holds more
 * than one decision. The bundle is the plan of those decisions: which one
 * may run now, which one waits for the window of the owner, which one is
 * blocked by a fact or by a rule, and which one is a proposal of new scope.
 *
 * The rules of the bundle are few and they are strict:
 *
 *   - one blocked decision never blocks the other decisions,
 *   - one decision is dispatched at a time, and never twice,
 *   - a decision of an older generation is stale and is never dispatched,
 *   - a dispatch counts as progress only when the work acknowledges it.
 */

import type { DecisionAuthorization } from "./decision-authorization.ts";

/** The facts of a decision that the bundle reads. */
export interface BundleUnit {
	/** The stable id of the unit. */
	id: string;
	/** The concrete action of the decision. */
	action: string;
	/** The sentence that carries the decision. */
	text?: string;
	/** The kind of the decision. */
	kind?: string;
	/** The alternatives the decision offers. */
	alternatives?: string[];
	/** The grounding of the action. */
	grounding?: string;
}

/** What the bundle does with a decision. */
export type BundleDisposition =
	/** The work continues without asking anybody. */
	| "continue"
	/** The owner is notified and the judge decides after the window. */
	| "countdown"
	/**
	 * The decision is eligible and waits for its turn.
	 *
	 * The window of the owner belongs to one decision at a time: a decision
	 * that waits owns no deadline and shows no countdown.
	 */
	| "queued"
	/** The decision waits for a fact or for the approval of the human. */
	| "blocked"
	/** The decision proposes work that the request did not ask for. */
	| "new-scope"
	/** The decision was dispatched and waits for its acknowledgement. */
	| "dispatched"
	/** The decision was acknowledged: the work continues. */
	| "acknowledged"
	/** The dispatch of the decision failed and may be tried again. */
	| "dispatch-failed";

/** Who answers a decision when the window of the owner is over. */
export type BundleAnswer =
	/** The judge decides after the window. */
	| "judge"
	/** A delegation of the workspace decides after the window. */
	| "delegation"
	/** The human has to answer. */
	| "human"
	/** Nobody has to answer: the work continues. */
	| "none";

/** One decision of the bundle. */
export interface BundleEntry {
	/** The id of the unit. */
	unitId: string;
	/** The action of the decision. */
	action: string;
	/** The sentence that carries the decision. */
	text?: string;
	/**
	 * The kind of the decision.
	 *
	 * The question that the judge answers carries the kind of the decision
	 * and not the kind of the question of the message: a decision that
	 * offers alternatives is a choice, and the judge never approves a
	 * clarification.
	 */
	kind?: string;
	/** The alternatives the decision offers. */
	alternatives?: string[];
	/** What the bundle does with the decision. */
	disposition: BundleDisposition;
	/**
	 * Who answers the decision when the window of the owner is over.
	 *
	 * A delegation of the workspace answers instead of the judge, so the
	 * decision never reaches the model.
	 */
	answer: BundleAnswer;
	/** The authorization of the decision. */
	authorization: DecisionAuthorization;
	/** The deadline of the answer of the owner. */
	deadlineAt?: number;
	/** Why the decision has its disposition. */
	reason: string;
	/** The generation of the request the decision belongs to. */
	generation: number;
}

/** The plan of the decisions of a message. */
export interface DecisionBundlePlan {
	/** The generation of the request the plan belongs to. */
	generation: number;
	/** Every decision of the message, in the order of the message. */
	entries: BundleEntry[];
	/** The decision that may be dispatched now, when there is one. */
	dispatch?: BundleEntry;
	/** The decisions that wait for the window of the owner. */
	counting: BundleEntry[];
	/** The decisions that wait for a fact or for the approval of the human. */
	blocked: BundleEntry[];
}

/** The facts that the plan of a bundle is decided on. */
export interface DecisionBundleFacts {
	/** The session of the request. */
	sessionId: string;
	/** The generation of the request. */
	generation: number;
	/** The decisions of the message. */
	units: BundleUnit[];
	/** The authorization of every decision, by the id of the unit. */
	authorizations: Record<string, DecisionAuthorization>;
	/** The clock. */
	now: number;
	/**
	 * The window of the answer of the owner.
	 *
	 * The window is the time the owner has to answer before the judge
	 * decides. It is the canonical five minutes of the workflow.
	 */
	responseWindowMs?: number;
	/** The decisions that were dispatched already in this generation. */
	dispatched?: string[];
	/** The decisions whose dispatch was acknowledged already. */
	acknowledged?: string[];
	/** The decisions whose dispatch failed and may be tried again. */
	failed?: string[];
	/**
	 * The deadline of every decision that counts down, by the id of the
	 * unit.
	 *
	 * A deadline that is already known keeps its value: the window of the
	 * owner does not start again when the session is reloaded.
	 */
	deadlines?: Record<string, number>;
}

/** The canonical window of the answer of the owner. */
export const DEFAULT_RESPONSE_WINDOW_MS = 5 * 60 * 1000;

/**
 * The disposition of a decision.
 *
 * The authorization decides what happens with the decision: an authorized
 * action continues, a bounded decision waits for the window of the owner, a
 * decision that waits for a fact or for the human is blocked, and a proposal
 * of new scope keeps its own path.
 */
function dispositionOf(
	authorization: DecisionAuthorization,
): { disposition: BundleDisposition; answer: BundleAnswer; reason: string } {
	switch (authorization.outcome) {
		case "already-authorized":
			return {
				disposition: "continue",
				answer: "none",
				reason: authorization.reason,
			};
		case "routine":
			return {
				disposition: "countdown",
				answer: "judge",
				reason: authorization.reason,
			};
		case "delegated":
			return {
				disposition: "countdown",
				answer: "delegation",
				reason: authorization.reason,
			};
		case "blocked":
			return {
				disposition: "blocked",
				answer: "human",
				reason: authorization.reason,
			};
		case "new-scope":
			return {
				disposition: "new-scope",
				answer: "human",
				reason: authorization.reason,
			};
		default: {
			// The outcomes of the authorization are a closed set. The
			// default exists so that a new outcome is a loud failure and
			// not a decision that silently disappears.
			const never: never = authorization;
			throw new Error(`unknown authorization outcome: ${JSON.stringify(never)}`);
		}
	}
}

/**
 * The deadline of a decision that is already known.
 *
 * A deadline that is already known keeps its value: the window of the
 * owner does not start again when the session is reloaded.
 */
function knownDeadlineOf(
	unit: BundleUnit,
	facts: DecisionBundleFacts,
): number | undefined {
	return facts.deadlines?.[unit.id];
}

/**
 * The deadline of a decision.
 *
 * A decision that counts down and whose deadline is not known yet gets the
 * window of the owner from now. A decision that does not count down keeps
 * the deadline it has, when it has one.
 */
function deadlineFor(
	unit: BundleUnit,
	disposition: string,
	facts: DecisionBundleFacts,
	window: number,
): number | undefined {
	const known = knownDeadlineOf(unit, facts);
	if (known !== undefined) return known;
	return disposition === "countdown" ? facts.now + window : undefined;
}

/**
 * The window of the owner belongs to one decision at a time.
 *
 * The decision that may run now owns the window; the other eligible
 * decisions wait for their turn and own no deadline. Two countdowns at the
 * same time would be two windows of the owner.
 */
function narrowTheWindow(
	entries: BundleEntry[],
	candidate: BundleEntry | undefined,
): void {
	for (const entry of entries) {
		if (entry.disposition !== "countdown") continue;
		if (entry === candidate) continue;
		entry.disposition = "queued";
		entry.deadlineAt = undefined;
		entry.reason = `${entry.authorization.reason}; the decision waits for the window of the owner`;
	}
}

/**
 * The plan of the decisions of a message.
 *
 * The plan is a pure function of the facts: the same facts always give the
 * same plan, so the fixtures can assert the decisions of a mixed handoff
 * without a clock of its own and without a model.
 *
 * At most one decision is dispatched now. The decisions that wait for the
 * window of the owner keep their deadline, and the blocked decisions never
 * hold them.
 */
export function planDecisionBundle(
	facts: DecisionBundleFacts,
): DecisionBundlePlan {
	const window = facts.responseWindowMs ?? DEFAULT_RESPONSE_WINDOW_MS;
	const dispatched = new Set(facts.dispatched ?? []);
	const acknowledged = new Set(facts.acknowledged ?? []);
	const failed = new Set(facts.failed ?? []);

	const entries: BundleEntry[] = [];
	for (const unit of facts.units) {
		const authorization =
			facts.authorizations[unit.id] ??
			({
				outcome: "blocked",
				authority: "human",
				blocker: "the authorization of the decision is unknown",
				reason: "no authorization was resolved for the decision",
			} satisfies DecisionAuthorization);
		const { disposition, answer, reason } = dispositionOf(authorization);
		const text = unit.text;
		// The kind and the alternatives of the decision travel with it: the
		// question that the judge answers is the question of the decision,
		// and it has to know what kind of decision it is.
		const kind = unit.kind;
		const alternatives = unit.alternatives;

		if (acknowledged.has(unit.id)) {
			entries.push({
				unitId: unit.id,
				action: unit.action,
				text,
				kind,
				alternatives,
				disposition: "acknowledged",
				answer: "none",
				authorization,
				deadlineAt: knownDeadlineOf(unit, facts),
				reason: "the work acknowledged the dispatch of the decision",
				generation: facts.generation,
			});
			continue;
		}
		if (dispatched.has(unit.id) && !failed.has(unit.id)) {
			entries.push({
				unitId: unit.id,
				action: unit.action,
				text,
				kind,
				alternatives,
				disposition: "dispatched",
				answer: "none",
				authorization,
				deadlineAt: knownDeadlineOf(unit, facts),
				reason: "the decision was dispatched and waits for its acknowledgement",
				generation: facts.generation,
			});
			continue;
		}
		if (disposition === "blocked" || disposition === "new-scope") {
			entries.push({
				unitId: unit.id,
				action: unit.action,
				text,
				kind,
				alternatives,
				disposition,
				answer: "human",
				authorization,
				reason,
				generation: facts.generation,
			});
			continue;
		}
		entries.push({
			unitId: unit.id,
			action: unit.action,
			text,
			kind,
			alternatives,
			disposition,
			answer,
			authorization,
			deadlineAt: deadlineFor(unit, disposition, facts, window),
			// A dispatch that failed is visible: the decision was not taken
			// and it waits for its turn again.
			reason: failed.has(unit.id)
				? "the dispatch of the decision failed and it waits for its turn again"
				: reason,
			generation: facts.generation,
		});
	}

	// One decision is dispatched at a time: the first one of the message
	// that may run now. A blocked decision never holds it.
	const candidate = entries.find(
		(entry) =>
			entry.disposition === "continue" || entry.disposition === "countdown",
	);

	// The window of the owner belongs to one decision at a time: the
	// decision that may run now owns the window, the other eligible
	// decisions wait for their turn and own no deadline. Two countdowns
	// at the same time would be two windows of the owner.
	narrowTheWindow(entries, candidate);

	const counting = entries.filter((entry) => entry.disposition === "countdown");
	const blocked = entries.filter(
		(entry) =>
			entry.disposition === "blocked" || entry.disposition === "new-scope",
	);

	return {
		generation: facts.generation,
		entries,
		dispatch: candidate,
		counting,
		blocked,
	};
}

/**
 * The state of a bundle that survives a reload of the session.
 *
 * The state holds what the plan cannot know: which decision was dispatched,
 * which one was acknowledged, which dispatch failed and when the window of
 * the owner ends. It is the guard against a duplicate dispatch and against
 * the replay of a stale decision, also when the session is reloaded.
 */
export interface DecisionBundlePersistedState {
	/** The generation of the request the state belongs to. */
	generation: number;
	/** The decisions that were dispatched already in this generation. */
	dispatched: string[];
	/** The decisions whose dispatch was acknowledged already. */
	acknowledged: string[];
	/** The decisions whose dispatch failed and may be tried again. */
	failed: string[];
	/** The deadline of every decision that counts down, by the id of the unit. */
	deadlines: Record<string, number>;
}

/**
 * The place where the state of a bundle is kept between two runs.
 *
 * The store is optional: a session without a store keeps its state in the
 * memory, and a session with one survives a reload.
 */
export interface DecisionBundlePersistence {
	/** The state of the session, when it is known. */
	load(sessionId: string): DecisionBundlePersistedState | undefined;
	/** The state of the session is kept. */
	save(sessionId: string, state: DecisionBundlePersistedState): void;
}

/**
 * The state of the bundle of a session.
 *
 * The state holds what the plan cannot know: which decision was dispatched,
 * which one was acknowledged and which dispatch failed. The state is the
 * guard against a duplicate dispatch and against the replay of a stale
 * decision.
 */
/**
 * The state of the bundle of one session.
 *
 * The state holds what the plan cannot know: which decision was dispatched,
 * which one was acknowledged, which dispatch failed and when the window of
 * the owner ends.
 */
class DecisionBundleSessionState {
	/** The generation of the request the state belongs to. */
	generation: number;
	/** The decisions that were dispatched already in this generation. */
	readonly dispatched = new Set<string>();
	/** The decisions whose dispatch was acknowledged already. */
	readonly acknowledged = new Set<string>();
	/** The decisions whose dispatch failed and may be tried again. */
	readonly failed = new Set<string>();
	/** The deadline of every decision that counts down, by the id of the unit. */
	readonly deadlines = new Map<string, number>();

	constructor(generation: number) {
		this.generation = generation;
	}

	/** The state of a session that is kept between two runs. */
	static fromStored(
		stored: DecisionBundlePersistedState | undefined,
		generation: number,
	): DecisionBundleSessionState {
		const state = new DecisionBundleSessionState(
			stored?.generation ?? generation,
		);
		for (const id of stored?.dispatched ?? []) state.dispatched.add(id);
		for (const id of stored?.acknowledged ?? []) state.acknowledged.add(id);
		for (const id of stored?.failed ?? []) state.failed.add(id);
		for (const [id, deadline] of Object.entries(stored?.deadlines ?? {})) {
			state.deadlines.set(id, deadline);
		}
		return state;
	}

	/** The state of the session, for the place that keeps it. */
	toStored(): DecisionBundlePersistedState {
		return {
			generation: this.generation,
			dispatched: [...this.dispatched],
			acknowledged: [...this.acknowledged],
			failed: [...this.failed],
			deadlines: Object.fromEntries(this.deadlines),
		};
	}

	/** The state of a generation that was replaced: it starts over. */
	resetTo(generation: number): void {
		this.generation = generation;
		this.dispatched.clear();
		this.acknowledged.clear();
		this.failed.clear();
		this.deadlines.clear();
	}
}

export class DecisionBundleScheduler {
	/** The state of every session, by the session id. */
	private readonly states = new Map<string, DecisionBundleSessionState>();
	/** The place where the state of a session is kept between two runs. */
	private readonly persistence?: DecisionBundlePersistence;

	constructor(persistence?: DecisionBundlePersistence) {
		this.persistence = persistence;
	}

	/** The state of the session, created when it is not there yet. */
	private stateOf(sessionId: string, generation: number) {
		let state = this.states.get(sessionId);
		if (!state) {
			state = DecisionBundleSessionState.fromStored(
				this.persistence?.load(sessionId),
				generation,
			);
			this.states.set(sessionId, state);
		}
		return state;
	}

	/** The state of the session is kept, when there is a place to keep it. */
	private persist(sessionId: string, state: DecisionBundleSessionState) {
		if (!this.persistence) return;
		this.persistence.save(sessionId, state.toStored());
	}

	/**
	 * The plan of the decisions of a message.
	 *
	 * A request of an older generation drops the decisions of the older
	 * generations: a decision of a request that was replaced is stale and
	 * must never be dispatched.
	 */
	plan(facts: DecisionBundleFacts): DecisionBundlePlan {
		const state = this.stateOf(facts.sessionId, facts.generation);
		if (facts.generation > state.generation) {
			// The request was replaced: the decisions of the older
			// generation are stale.
			state.resetTo(facts.generation);
		}
		const plan = planDecisionBundle({
			...facts,
			dispatched: [...state.dispatched],
			acknowledged: [...state.acknowledged],
			failed: [...state.failed],
			deadlines: Object.fromEntries(state.deadlines),
		});
		// The deadlines of the decisions that count down are kept: the
		// window of the owner does not start again after a reload.
		for (const entry of plan.entries) {
			if (entry.deadlineAt === undefined) continue;
			state.deadlines.set(entry.unitId, entry.deadlineAt);
		}
		this.persist(facts.sessionId, state);
		return plan;
	}

	/**
	 * The dispatch of a decision was claimed.
	 *
	 * A decision that was dispatched already is never dispatched again: the
	 * claim is what guards the duplicate work. A failed dispatch may be
	 * tried again, and the claim is free for it.
	 */
	claim(sessionId: string, generation: number, unitId: string): boolean {
		const state = this.stateOf(sessionId, generation);
		if (state.generation !== generation) return false;
		if (state.dispatched.has(unitId) && !state.failed.has(unitId)) return false;
		state.dispatched.add(unitId);
		state.failed.delete(unitId);
		state.acknowledged.delete(unitId);
		this.persist(sessionId, state);
		return true;
	}

	/**
	 * The work acknowledged the dispatch of a decision.
	 *
	 * The acknowledgement is what makes a dispatch a progress: a dispatch
	 * without an acknowledgement stays recoverable and visible.
	 */
	acknowledge(sessionId: string, generation: number, unitId: string): boolean {
		const state = this.stateOf(sessionId, generation);
		if (state.generation !== generation) return false;
		if (!state.dispatched.has(unitId)) return false;
		state.acknowledged.add(unitId);
		this.persist(sessionId, state);
		return true;
	}

	/**
	 * The dispatch of a decision failed.
	 *
	 * The decision stays visible and may be dispatched again.
	 */
	failDispatch(sessionId: string, generation: number, unitId: string): boolean {
		const state = this.stateOf(sessionId, generation);
		if (state.generation !== generation) return false;
		state.failed.add(unitId);
		state.dispatched.delete(unitId);
		this.persist(sessionId, state);
		return true;
	}

	/**
	 * The decisions of an older generation are dropped.
	 *
	 * The count of the dropped decisions is the evidence that the stale
	 * work was not replayed.
	 */
	invalidateOlderGenerations(sessionId: string, generation: number): number {
		const state = this.states.get(sessionId);
		if (!state) return 0;
		if (state.generation >= generation) return 0;
		const dropped =
			state.dispatched.size + state.acknowledged.size + state.failed.size;
		state.generation = generation;
		state.dispatched.clear();
		state.acknowledged.clear();
		state.failed.clear();
		return dropped;
	}
}
