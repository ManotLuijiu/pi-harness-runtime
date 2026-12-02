/**
 * The facts of a review that nobody answered.
 *
 * The fallback of the review (packages/jev-judge/src/review-fallback.ts)
 * is a pure function: it needs facts, and this module gathers them from
 * the runtime. The gatherer is separate so that the expiry path of the
 * harness stays small and so that the rules of the assessment can be
 * tested without a session.
 *
 * The rules of the gathering:
 *
 * - The review texts come from the Todos of the request. The question of
 *   the agent is its ask, not a request for a review: a question that
 *   happens to mention a review must not turn an unanswered question into
 *   an unanswered review request.
 * - The work of the request is the work of its own Todos. An open Todo of
 *   another request is deferred work, never work of this one.
 * - The validation of the request is the state of the final tier of its
 *   own Todos in the ledger. A request whose Todos declare no validation
 *   plan has an unknown validation, never a passed one.
 * - The issue of the request is the issue its own Todos carry. An
 *   unrelated issue is never the issue of the request.
 */

import { issueIdOf } from "./bd-request-issues.ts";
import {
	readRequestWork,
	type LifecycleTodo,
	type RequestWorkSnapshot,
} from "./request-lifecycle.ts";
import type {
	ReviewFallbackFacts,
	ReviewRiskFacts,
	ReviewValidationFacts,
} from "../packages/jev-judge/dist/review-fallback.js";

/** The state of the validation of one Todo, as the ledger reports it. */
export interface TodoValidationState {
	/** Does the Todo declare a validation plan? */
	hasPlan: boolean;
	/** Is the final tier still pending? */
	finalTierPending: boolean;
	/** Did the final tier fail? */
	finalTierFailed: boolean;
}

/** The inputs of the gathering. */
export interface ReviewFallbackInputs {
	/** The request the review belongs to. */
	requestId: string;
	/** The text of the question that waits for the answer. */
	questionText?: string;
	/** The risk facts of the action the question is about. */
	risk: ReviewRiskFacts;
	/** The scoped snapshot of the task list. */
	snapshot?: RequestWorkSnapshot | null;
	/**
	 * The validation state of every Todo of the request.
	 *
	 * A Todo without a state was not read: its validation is unknown.
	 */
	validationOf?: (todo: LifecycleTodo) => TodoValidationState | undefined;
	/** Is the ledger of the validation readable? */
	validationAvailable?: boolean;
	/** The issue of the request, when it is known. */
	issueId?: string;
	/** Is the remaining work of the request authorized? */
	authorized: boolean;
	/** Is the work of the request paused? */
	paused?: boolean;
	/** How many minutes the human had to answer. */
	waitedMinutes?: number;
}

/**
 * The state of the validation of the request.
 *
 * A Todo without a plan needs no validation, and a Todo whose final tier
 * passed is done. A request whose Todos declare no plan at all has an
 * unknown validation: the absence of a requirement is not the evidence
 * that a requirement was met.
 */
export function validationStateOf(
	todos: readonly LifecycleTodo[],
	validationOf:
		| ((todo: LifecycleTodo) => TodoValidationState | undefined)
		| undefined,
	available: boolean,
): ReviewValidationFacts {
	if (!available || !validationOf) {
		return {
			available: false,
			state: "unknown",
			missingIsAuthorized: false,
		};
	}
	let planned = 0;
	let pending = 0;
	let failed = 0;
	for (const todo of todos) {
		const state = validationOf(todo);
		if (!state || !state.hasPlan) continue;
		planned += 1;
		if (state.finalTierFailed) failed += 1;
		else if (state.finalTierPending) pending += 1;
	}
	if (planned === 0) {
		return {
			available: true,
			state: "unknown",
			missingIsAuthorized: false,
		};
	}
	if (failed > 0) {
		return { available: true, state: "failed", missingIsAuthorized: false };
	}
	if (pending > 0) {
		return { available: true, state: "pending", missingIsAuthorized: false };
	}
	return { available: true, state: "passed", missingIsAuthorized: false };
}

/**
 * The state of the work of the request.
 *
 * The view of the request already knows it: "complete", "unfinished" or
 * "unknown". An unreadable list is not an empty list.
 */
function workStateOf(work: string): ReviewFallbackFacts["work"]["state"] {
	if (work === "complete") return "complete";
	if (work === "unfinished") return "unfinished";
	return "unknown";
}

/**
 * Gather the facts of the review that nobody answered.
 *
 * The work of the request comes from the scoped snapshot: an open Todo of
 * the request is work that remains, and the work of another request is
 * deferred.
 */
export function gatherReviewFallbackFacts(
	inputs: ReviewFallbackInputs,
): ReviewFallbackFacts {
	const snapshot = inputs.snapshot ?? null;
	const view = readRequestWork(snapshot);
	const own = (snapshot?.ownItems ?? snapshot?.items ?? []) as LifecycleTodo[];
	// The review texts are the Todos of the request: a Todo that asks for
	// a review names the obligation of the review.
	const reviewTexts = own
		.map((todo) => todo.subject ?? "")
		.filter((text) => text.trim().length > 0);
	// The issue of the request is the issue its own Todos carry.
	const issueId =
		inputs.issueId ??
		own.map((todo) => issueIdOf(todo)).find((id): id is string => Boolean(id));
	return {
		requestId: inputs.requestId,
		issueId,
		questionText: inputs.questionText,
		reviewTexts,
		risk: inputs.risk,
		work: {
			available: view.available,
			state: workStateOf(view.work),
			openTodos: view.open.length,
			doneTodos: own.length - view.open.length,
		},
		validation: validationStateOf(
			own,
			inputs.validationOf,
			inputs.validationAvailable ?? false,
		),
		authorized: inputs.authorized,
		paused: inputs.paused,
		waitedMinutes: inputs.waitedMinutes,
	};
}
