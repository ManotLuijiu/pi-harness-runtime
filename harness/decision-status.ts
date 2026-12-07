/**
 * The status of the decisions of a session.
 *
 * The status shows what happened with every decision of the message: the
 * decision itself, the window that is left, the authority that decides, the
 * blocker of a decision that waits and the state of the dispatch. A reader
 * sees why a decision is where it is, and a decision that nobody has to
 * answer is visible as such.
 *
 * The status is a pure function of the plan of the bundle: the same plan
 * always gives the same status, so the fixtures can assert it without a
 * session and without a clock of its own.
 */

import type { BundleEntry, DecisionBundlePlan } from "./decision-bundle.ts";

/** The facts of one decision that the status shows. */
export interface DecisionStatusRow {
	/** The id of the unit. */
	unitId: string;
	/** The action of the decision. */
	action: string;
	/** The state of the decision. */
	state: BundleEntry["disposition"];
	/** Who answers the decision when the window of the owner is over. */
	answer: BundleEntry["answer"];
	/** The outcome of the authorization of the decision. */
	outcome: string;
	/** Where the authorization comes from. */
	authority: string;
	/** The blocker of the decision, when it waits for one. */
	blocker?: string;
	/** The milliseconds that are left of the window of the owner. */
	remainingMs?: number;
	/** The deadline of the window of the owner. */
	deadlineAt?: number;
	/** The reason of the state of the decision. */
	reason: string;
}

/** The status of the decisions of a session. */
export interface DecisionStatus {
	/** The rows of the decisions, in the order of the message. */
	rows: DecisionStatusRow[];
	/** The decision that is dispatched at the moment. */
	active?: string;
	/** The number of the decisions that wait for the judge. */
	counting: number;
	/** The number of the decisions that wait for a blocker. */
	blocked: number;
	/** The number of the decisions that nobody has to answer. */
	settled: number;
}

/**
 * The row of a decision.
 *
 * The authorization is the fact that says why the decision is where it is:
 * the outcome names what was decided, the authority names who decided it
 * and the blocker names what is missing.
 */
function rowOf(entry: BundleEntry, now: number): DecisionStatusRow {
	const authorization = entry.authorization;
	const blocker =
		authorization.outcome === "blocked" ? authorization.blocker : undefined;
	const remainingMs =
		entry.deadlineAt === undefined
			? undefined
			: Math.max(0, entry.deadlineAt - now);
	return {
		unitId: entry.unitId,
		action: entry.action,
		state: entry.disposition,
		answer: entry.answer,
		outcome: authorization.outcome,
		authority: authorization.authority,
		blocker,
		remainingMs,
		deadlineAt: entry.deadlineAt,
		reason: entry.reason,
	};
}

/**
 * The status of the plan of the bundle.
 *
 * An empty plan is an empty status: a message without a decision is a real
 * outcome and not a failure.
 */
export function decisionStatusOf(
	plan: DecisionBundlePlan | undefined,
	now: number,
): DecisionStatus {
	if (!plan) {
		return { rows: [], counting: 0, blocked: 0, settled: 0 };
	}
	const rows = plan.entries.map((entry) => rowOf(entry, now));
	return {
		rows,
		active: plan.dispatch?.unitId,
		counting: rows.filter((row) => row.state === "countdown").length,
		blocked: rows.filter((row) => row.state === "blocked").length,
		settled: rows.filter(
			(row) => row.state === "continue" || row.state === "acknowledged",
		).length,
	};
}

/** The window that is left, as minutes and seconds. */
export function countdownLabel(remainingMs: number | undefined): string {
	const total = Math.max(0, Math.floor((remainingMs ?? 0) / 1000));
	const minutes = Math.floor(total / 60);
	const seconds = total % 60;
	return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

/**
 * The state of a decision in one line.
 *
 * The line names what happened: the decision was approved and it runs, the
 * window of the owner is counting down, the work is queued, the decision
 * waits for the approval of the owner, or the dispatch failed.
 */
export function decisionStateLabel(row: DecisionStatusRow): string {
	switch (row.state) {
		case "continue":
			return "approved";
		case "countdown":
			return row.answer === "delegation"
				? `countdown ${countdownLabel(row.remainingMs)}, answered by the delegation`
				: `countdown ${countdownLabel(row.remainingMs)}`;
		case "dispatched":
			return "approved, dispatched";
		case "queued":
			return "approved, queued";
		case "acknowledged":
			return "approved, applied";
		case "blocked":
			return row.blocker
				? `waiting for owner approval (${row.blocker})`
				: "waiting for owner approval";
		case "new-scope":
			return "proposed: new scope";
		case "dispatch-failed":
			return "dispatch failed";
		default:
			return row.state;
	}
}

/**
 * The lines of the status of the decisions.
 *
 * One line per decision, in the order of the message. A session without a
 * decision has no line.
 */
export function decisionStatusLines(status: DecisionStatus): string[] {
	return status.rows.map(
		(row) => `Jev: ${row.action} - ${decisionStateLabel(row)}`,
	);
}

/**
 * The line of the status of the decisions.
 *
 * The row of the TUI holds one line, so the lines of the decisions are
 * joined. The empty line is the status of a session without a decision.
 */
export function decisionStatusLine(status: DecisionStatus): string {
	return decisionStatusLines(status).join(" | ");
}
