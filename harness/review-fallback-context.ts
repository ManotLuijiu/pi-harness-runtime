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
 * - The review texts come from the Todos of the request: the title, the
 *   description and the instruction of the request. The question of the
 *   agent is its ask, not a request for a review: a question that
 *   happens to mention a review must not turn an unanswered question into
 *   an unanswered review request.
 * - A Todo that declares its review obligation in a typed way is trusted:
 *   the declaration carries the requirement of the review with its
 *   provenance, and it wins over a reading of a text.
 * - The work of the request is the work of its own Todos. An open Todo of
 *   another request is deferred work, never work of this one.
 * - The validation of the request is the state of the final tier of its
 *   own Todos in the ledger. A request whose Todos declare no validation
 *   plan has an unknown validation, never a passed one, and a Todo whose
 *   state cannot be read keeps the aggregate from being a passed one.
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
	DeclaredReviewObligation,
	ReviewFallbackFacts,
	ReviewObligation,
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
	/**
	 * The instruction of the request, when the runtime knows it.
	 *
	 * The instruction names the scope of the request, and a requirement
	 * that lives in it is a requirement of this request.
	 */
	requestInstruction?: string;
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
	authorized = false,
): ReviewValidationFacts {
	if (!available || !validationOf) {
		return {
			available: false,
			state: "unknown",
			missingIsAuthorized: false,
			unreadable: todos.length,
		};
	}
	let planned = 0;
	let pending = 0;
	let failed = 0;
	// A Todo whose state could not be read is not a Todo without a plan:
	// its validation is unknown, and an unknown state keeps the aggregate
	// from being a passed one.
	let unreadable = 0;
	for (const todo of todos) {
		const state = validationOf(todo);
		if (!state) {
			unreadable += 1;
			continue;
		}
		if (!state.hasPlan) continue;
		planned += 1;
		if (state.finalTierFailed) failed += 1;
		else if (state.finalTierPending) pending += 1;
	}
	if (failed > 0) {
		return {
			available: true,
			state: "failed",
			missingIsAuthorized: false,
			unreadable,
		};
	}
	if (pending > 0) {
		return {
			available: true,
			state: "pending",
			// A pending validation of authorized work is work that may
			// continue: the fallback can ask for it instead of waiting.
			missingIsAuthorized: authorized,
			unreadable,
		};
	}
	if (unreadable > 0) {
		return {
			available: true,
			state: "unknown",
			missingIsAuthorized: false,
			unreadable,
		};
	}
	if (planned === 0) {
		return {
			available: true,
			state: "unknown",
			missingIsAuthorized: false,
			unreadable,
		};
	}
	return {
		available: true,
		state: "passed",
		missingIsAuthorized: false,
		unreadable,
	};
}

/**
 * The obligation that a Todo of the request declares.
 *
 * The declaration lives in the metadata of the Todo and it is typed: a
 * Todo says that its review is optional, mandatory or ambiguous. The
 * strictest declaration wins, so a Todo that requires the review is never
 * overruled by another Todo that calls it a courtesy.
 */
function declaredObligationOf(
	todos: readonly LifecycleTodo[],
): DeclaredReviewObligation | undefined {
	const order: readonly ReviewObligation[] = ["mandatory", "ambiguous", "optional"];
	let found: DeclaredReviewObligation | undefined;
	for (const todo of todos) {
		const declared = todo.metadata?.reviewObligation;
		if (typeof declared !== "string") continue;
		const obligation = order.find((value) => value === declared);
		if (!obligation) continue;
		const source = `the Todo ${todo.id ?? "of the request"} declares the review obligation "${declared}"`;
		if (!found || order.indexOf(obligation) < order.indexOf(found.obligation)) {
			found = { obligation, source };
		}
	}
	return found;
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
	const reviewTexts = [
		...(inputs.requestInstruction ? [inputs.requestInstruction] : []),
		...own.flatMap((todo) => [
			todo.subject ?? "",
			todo.description ?? "",
		]),
	].filter((text) => text.trim().length > 0);
	// A Todo that declares its obligation is trusted: the declaration
	// names the requirement of the review with its provenance.
	const reviewObligation = declaredObligationOf(own);
	// The issue of the request is the issue its own Todos carry.
	const issueId =
		inputs.issueId ??
		own.map((todo) => issueIdOf(todo)).find((id): id is string => Boolean(id));
	return {
		requestId: inputs.requestId,
		issueId,
		questionText: inputs.questionText,
		reviewTexts,
		reviewObligation,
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
			inputs.authorized,
		),
		authorized: inputs.authorized,
		paused: inputs.paused,
		waitedMinutes: inputs.waitedMinutes,
	};
}
