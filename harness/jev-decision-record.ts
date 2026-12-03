/**
 * The record of a decision of the judge.
 *
 * The row of the footer is a transient view: it says what runs now, and it
 * is cleared when the run settles. A decision is not that. It says what the
 * judge decided, why, and whether the action it proposed really started.
 *
 * The record keeps the three apart:
 *
 * - the decision and its reason stay,
 * - the application state says what happened to the action,
 * - and the transient status of the footer never becomes the source of
 *   truth for either of them.
 *
 * The record belongs to the request the judge decided about, so a decision
 * of an older request cannot describe a newer one. The store keeps a bounded
 * number of them: a session keeps the decisions it made, not a history.
 */

import {
	jevOutcomeLabel,
	jevReasonText,
	type JevApplicationState,
	type JevDecisionOutcome,
} from "./jev-decision-feedback.ts";
import type { ReviewFallbackRecommendation } from "../packages/jev-judge/dist/review-fallback.js";

/**
 * The provenance of the option that was selected.
 *
 * The position of the option is carried, so the letter of the option is
 * derived from its place and never from the text of its alternative.
 */
export interface JevChoiceProvenance {
	/** The option that was selected. */
	option?: string;
	/** The position of the option in the evaluated alternatives. */
	index?: number;
	/** How strongly the source recommends the option. */
	kind?: string;
	/** The condition of a conditional recommendation. */
	condition?: string;
	/** The rule that selected the option. */
	preferenceApplied?: string;
}

/**
 * The record of one decision.
 */
export interface JevDecisionRecord {
	/** The request the decision belongs to. */
	requestId: string;
	/** When the judge decided. */
	decidedAt: number;
	/** Who decided. */
	producer: "jev" | "policy" | "human";
	/** What the judge decided. */
	outcome: JevDecisionOutcome;
	/** The bounded reason of the decision. */
	reason: string;
	/** The action the decision proposed, when it names one. */
	action?: string;
	/**
	 * The recommendation of the fallback of an unanswered review.
	 *
	 * The recommendation is not the decision of the judge: it says what
	 * the harness concluded about the missing answer ("continue",
	 * "close_candidate" or "wait_required"). It is kept beside the
	 * decision, so the reader can tell what was decided from what was
	 * concluded about the silence.
	 */
	recommendation?: ReviewFallbackRecommendation;
	/**
	 * The provenance of the option that was selected.
	 *
	 * It is a different judgment from the recommendation above: the
	 * recommendation says what the harness concluded about a missing
	 * answer, this says what the source recommended about the option
	 * that was chosen. A reader has to be able to tell them apart.
	 */
	choice?: JevChoiceProvenance;
	/** What happened to the action. */
	application: {
		/** The state of the action. */
		state: JevApplicationState;
		/** When the state was reached. */
		at: number;
		/** Why the action is blocked, or how it failed. */
		detail?: string;
	};
}

/**
 * The states an action can reach from a state.
 *
 * A decision that was never handed to the host cannot become applied, and
 * an action that already ran cannot run again. The rule keeps the record
 * truthful: the state of an action only moves forward.
 */
function allowedApplications(current: JevApplicationState): JevApplicationState[] {
	switch (current) {
		case "decided":
			return ["dispatched", "blocked", "failed"];
		case "dispatched":
			return ["applied", "failed"];
		default:
			return [];
	}
}

/**
 * The store of the decisions of a session.
 */
/**
 * A transition of a record.
 *
 * The transition says what happened to the action of a decision: the state
 * it was in and the state it reached. The observer is the seam that makes
 * the record visible outside of the store - the log of the harness is one
 * such observer.
 */
export interface JevDecisionTransition {
	/** The record the transition belongs to. */
	record: JevDecisionRecord;
	/** The state the action was in. */
	from: JevApplicationState;
	/** The state the action reached. */
	to: JevApplicationState;
}

export interface JevDecisionStore {
	/**
	 * Keep the decision of the judge.
	 *
	 * The decision replaces the record of the same request: the newest
	 * decision of a request is the one that describes it.
	 */
	record(input: {
		requestId?: string;
		outcome: JevDecisionOutcome;
		reason?: string;
		action?: string;
		/**
		 * The recommendation of the fallback of an unanswered review.
		 *
		 * It is kept beside the decision: the decision says what the
		 * judge concluded, the recommendation says what the harness
		 * concluded about the missing answer.
		 */
		recommendation?: ReviewFallbackRecommendation;
		/**
		 * The provenance of the option that was selected.
		 *
		 * It is kept beside the recommendation of the fallback: the two
		 * are different judgments and a reader has to be able to tell
		 * them apart.
		 */
		choice?: JevChoiceProvenance;
		producer?: "jev" | "policy" | "human";
		application?: JevApplicationState;
		detail?: string;
	}): JevDecisionRecord;
	/**
	 * Say what happened to the action of a record.
	 *
	 * A state that the action cannot reach is ignored: the record stays
	 * what it was.
	 */
	mark(
		record: JevDecisionRecord,
		state: JevApplicationState,
		detail?: string,
	): JevDecisionRecord | undefined;
	/**
	 * Say what happened to the action of a request.
	 *
	 * A state that the action cannot reach is ignored: the record stays
	 * what it was.
	 */
	markApplication(
		requestId: string,
		state: JevApplicationState,
		detail?: string,
	): JevDecisionRecord | undefined;
	/**
	 * Say what happened to the action of the newest decision.
	 *
	 * The newest decision is the one the session is working on, so the
	 * settlement of its turn belongs to it.
	 */
	markLatest(
		state: JevApplicationState,
		detail?: string,
	): JevDecisionRecord | undefined;
	/** The record of a request. */
	get(requestId: string): JevDecisionRecord | undefined;
	/** The newest record. */
	latest(): JevDecisionRecord | undefined;
	/** Every record, oldest first. */
	list(): JevDecisionRecord[];
	/** Forget every decision. */
	clear(): void;
}

/**
 * The state behind the store.
 */
interface JevDecisionState {
	records: Map<string, JevDecisionRecord>;
	/**
	 * The key of every record the store knows.
	 *
	 * The key of a record does not change when the state of its action
	 * changes, so a caller that keeps an older copy of a record can still
	 * address it.
	 */
	keys: WeakMap<JevDecisionRecord, string>;
	now: () => number;
	limit: number;
	sequence: number;
	/**
	 * The observer of the transitions.
	 *
	 * The observer is optional: a store without one keeps its records
	 * silently.
	 */
	onTransition?: (transition: JevDecisionTransition) => void;
}

/**
 * The identity of a record.
 *
 * A decision without a request still needs an identity of its own, so the
 * records of two such decisions do not overwrite each other.
 */
function decisionKey(state: JevDecisionState, requestId: string | undefined): string {
	const trimmed = requestId?.trim() ?? "";
	if (trimmed) return trimmed;
	state.sequence += 1;
	return `decision-${state.sequence}`;
}

/**
 * The newest record of the store.
 */
function newestRecord(state: JevDecisionState): JevDecisionRecord | undefined {
	let last: JevDecisionRecord | undefined;
	for (const record of state.records.values()) last = record;
	return last;
}

/**
 * The key of a record that is already in the store.
 *
 * A record without a request has a key of its own, so the update of such a
 * record keeps its place in the store instead of moving to a new one.
 */
function keyOfRecord(state: JevDecisionState, record: JevDecisionRecord): string {
	for (const [key, value] of state.records) {
		if (value === record) return key;
	}
	return decisionKey(state, record.requestId);
}

/**
 * The record of the store that is the given one.
 *
 * The key of the record is asked first: a caller that keeps an older copy
 * of a record still addresses the record it belongs to.
 */
function findRecord(
	state: JevDecisionState,
	wanted: JevDecisionRecord,
): JevDecisionRecord | undefined {
	const key = state.keys.get(wanted);
	if (key) {
		const known = state.records.get(key);
		if (known) return known;
	}
	for (const value of state.records.values()) {
		if (value === wanted) return value;
	}
	return undefined;
}

/**
 * Move the action of a record to a new state.
 *
 * A state that the action cannot reach is ignored: the record stays what it
 * was, and the claim of the caller does not become the fact.
 */
function applyApplication(
	state: JevDecisionState,
	record: JevDecisionRecord | undefined,
	application: JevApplicationState,
	detail?: string,
): JevDecisionRecord | undefined {
	if (!record) return undefined;
	const current = record.application.state;
	const allowed =
		current === application ||
		allowedApplications(current).includes(application);
	if (!allowed) return record;
	const updated: JevDecisionRecord = {
		...record,
		application: {
			state: application,
			at: state.now(),
		},
	};
	if (detail) updated.application.detail = jevReasonText(detail);
	// The place of the record in the store does not change: an action
	// that moves forward does not make its decision the newest one.
	const key = state.keys.get(record) ?? keyOfRecord(state, record);
	state.records.set(key, updated);
	state.keys.set(updated, key);
	reportTransition(state, updated, current, application);
	return updated;
}

/**
 * Report a transition of a record.
 *
 * A failure of the observer never changes the record: the observation is
 * extra, not a part of the state.
 */
function reportTransition(
	state: JevDecisionState,
	record: JevDecisionRecord,
	from: JevApplicationState,
	to: JevApplicationState,
): void {
	if (!state.onTransition) return;
	try {
		state.onTransition({ record, from, to });
	} catch {
		// The observer is not allowed to break the record.
	}
}

/**
 * Keep a decision and forget the oldest one when the store is full.
 */
function recordDecision(
	state: JevDecisionState,
	input: Parameters<JevDecisionStore["record"]>[0],
): JevDecisionRecord {
	const key = decisionKey(state, input.requestId);
	const at = state.now();
	const record: JevDecisionRecord = {
		requestId: input.requestId?.trim() ?? "",
		decidedAt: at,
		producer: input.producer ?? "jev",
		outcome: input.outcome,
		reason: jevReasonText(input.reason),
		application: {
			state: input.application ?? "decided",
			at,
		},
	};
	if (input.action) record.action = input.action;
	if (input.recommendation) record.recommendation = input.recommendation;
	if (input.choice) record.choice = input.choice;
	if (input.detail) record.application.detail = jevReasonText(input.detail);
	state.records.delete(key);
	state.records.set(key, record);
	state.keys.set(record, key);
	reportTransition(state, record, "decided", record.application.state);
	while (state.records.size > state.limit) {
		const oldest = state.records.keys().next();
		if (oldest.done) break;
		state.records.delete(oldest.value);
	}
	return record;
}

/**
 * Create the store of the decisions.
 */
export function createJevDecisionStore(
	options: {
		now?: () => number;
		limit?: number;
		/**
		 * The observer of the transitions.
		 *
		 * Every transition of every record is reported, after the record
		 * changed, so the observer sees the state it reached.
		 */
		onTransition?: (transition: JevDecisionTransition) => void;
	} = {},
): JevDecisionStore {
	const state: JevDecisionState = {
		records: new Map<string, JevDecisionRecord>(),
		keys: new WeakMap<JevDecisionRecord, string>(),
		now: options.now ?? (() => Date.now()),
		limit: options.limit ?? 50,
		sequence: 0,
		onTransition: options.onTransition,
	};
	return {
		record: (input) => recordDecision(state, input),
		mark: (record, application, detail) =>
			applyApplication(state, findRecord(state, record), application, detail),
		markApplication: (requestId, application, detail) =>
			applyApplication(state, state.records.get(requestId?.trim() ?? ""), application, detail),
		markLatest: (application, detail) =>
			applyApplication(state, newestRecord(state), application, detail),
		get: (requestId) => state.records.get(requestId?.trim() ?? ""),
		latest: () => newestRecord(state),
		list: () => Array.from(state.records.values()),
		clear: () => state.records.clear(),
	};
}

/**
 * The line of the footer that shows a retained decision.
 *
 * The line says what was decided, which request it belongs to, why, and
 * what happened to the action of the decision.
 */
export function jevDecisionRecordLabel(record: JevDecisionRecord): string {
	const parts = [jevOutcomeLabel(record.outcome, record.application.state)];
	if (record.requestId) parts.push(`request ${record.requestId}`);
	// The option that was selected and the provenance of that option.
	// The line says nothing about them when they are unknown, so the
	// output of a decision without a choice stays what it was.
	const choice = jevChoiceText(record.choice);
	if (choice) parts.push(choice);
	const reason = jevReasonText(record.reason).slice(0, 120);
	if (reason) parts.push(reason);
	const detail = jevReasonText(record.application.detail).slice(0, 80);
	if (detail) parts.push(detail);
	return parts.join(" | ");
}

/**
 * The option that was selected and the provenance of that option.
 *
 * The position of the option is the place of the option in the
 * alternatives that reached the evaluation, so the label never has to
 * guess it from the text of the alternative.
 */
function jevChoiceText(choice: JevChoiceProvenance | undefined): string {
	if (!choice) return "";
	const parts: string[] = [];
	if (choice.option) {
		parts.push(
			choice.index === undefined
				? `selected ${choice.option}`
				: `selected ${choice.option} (option ${choice.index + 1})`,
		);
	}
	if (choice.kind && choice.kind !== "none") {
		parts.push(
			choice.kind === "conditional"
				? `conditionally recommended${
						choice.condition ? `: ${choice.condition}` : ""
					}`
				: "explicitly recommended",
		);
	}
	if (choice.preferenceApplied) parts.push(choice.preferenceApplied);
	return parts.join(" | ");
}
