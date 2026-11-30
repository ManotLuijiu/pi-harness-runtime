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
	return updated;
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
	if (input.detail) record.application.detail = jevReasonText(input.detail);
	state.records.delete(key);
	state.records.set(key, record);
	state.keys.set(record, key);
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
	options: { now?: () => number; limit?: number } = {},
): JevDecisionStore {
	const state: JevDecisionState = {
		records: new Map<string, JevDecisionRecord>(),
		keys: new WeakMap<JevDecisionRecord, string>(),
		now: options.now ?? (() => Date.now()),
		limit: options.limit ?? 50,
		sequence: 0,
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
	const reason = jevReasonText(record.reason).slice(0, 120);
	if (reason) parts.push(reason);
	const detail = jevReasonText(record.application.detail).slice(0, 80);
	if (detail) parts.push(detail);
	return parts.join(" | ");
}
