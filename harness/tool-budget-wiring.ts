/**
 * The wiring of the tool budget into the live tool call path.
 *
 * The budget of a call is decided by `harness/tool-budget.ts` from the
 * declared facts of the operation. This module supplies those facts from
 * the request that the call belongs to, and it decides which budget is
 * allowed to reach the host of the bash tool.
 *
 * The facts come from the Todos of the request: a Todo declares its
 * validation plan in its metadata, and the plan declares the expected
 * duration of its tiers. The scope of the request is read at call time, so
 * a plan that changed while the request runs is the plan that counts.
 *
 * Two rules matter more than the rest:
 *
 * - An unknown scope is unknown. A Todo list that cannot be read is not an
 *   empty plan, so the harness does not conclude that the request declares
 *   no budget. An unknown scope is still eligible for the fallback
 *   deadline: the call is bounded either way.
 * - A declared budget reaches the host. The harness never invents a
 *   deadline for a request that declares one: an invented deadline kills
 *   the legitimate work of a build or a test that takes longer than the
 *   guess. A request that declares nothing gets the configurable fallback
 *   deadline, which is finite and named as a fallback. The default budget
 *   of the module belongs to the operations that the harness manages
 *   itself, such as a probe with its own deadline.
 */

import {
	applyToolBudget,
	declaredTimeoutSeconds,
	decideFallbackBudget,
	decideToolBudget,
	readFallbackDeadlineMs,
	type OperationKind,
	type ToolBudget,
} from "./tool-budget.ts";
import { parseValidationPlan } from "../packages/jev-judge/dist/validation-plan.js";

/**
 * The shape of a Todo item that the budget reads.
 *
 * It is the shape of the request-scoped items of the Todo provider, so the
 * wiring does not depend on the provider itself.
 */
export interface ToolBudgetScopeItem {
	id?: number;
	subject?: string;
	status?: string;
	metadata?: Record<string, unknown>;
}

/**
 * The declared facts that the scope of a request carries.
 */
export interface ToolBudgetScopeFacts {
	/**
	 * The largest duration that a plan of the scope declares, in
	 * milliseconds.
	 *
	 * It is the longest declared operation of the request, so it is the
	 * budget that a call of that request can rely on.
	 */
	declaredPlanDurationMs?: number;
	/**
	 * The duration of the tier that applies while the work changes, in
	 * milliseconds.
	 *
	 * It is the fast tier of the plan: the tier that runs after every edit.
	 * It is a finer fact than the plan, and the plan outranks it.
	 */
	declaredTierDurationMs?: number;
	/** The number of items of the scope that declare a plan. */
	declaredPlans: number;
}

/**
 * The outcome of the wiring of one call.
 */
export interface ToolBudgetApplication {
	/** True when the host timeout of the call was written. */
	applied: boolean;
	/** The budget that decided the call, or null when there is none. */
	budget: ToolBudget | null;
	/** Why the budget is what it is, in plain words. */
	reason: string;
}

/**
 * Read the declared facts of a scope of Todos.
 *
 * An unknown scope returns undefined. It never returns an empty plan: a
 * scope that cannot be read says nothing about the budget of the request.
 */
export function resolveScopeFacts(
	items: readonly ToolBudgetScopeItem[] | undefined,
): ToolBudgetScopeFacts | undefined {
	if (!items) return undefined;

	let declaredPlanDurationMs: number | undefined;
	let declaredTierDurationMs: number | undefined;
	let declaredPlans = 0;

	for (const item of items) {
		// SAFETY: `parseValidationPlan` reads only `item?.metadata`, so any
		// object that carries a metadata record satisfies it. The cast keeps
		// the Todo type of the package out of the contract of the wiring.
		const plan = parseValidationPlan(
			item as unknown as Parameters<typeof parseValidationPlan>[0],
		);
		if (!plan) continue;
		declaredPlans += 1;

		for (const tier of [plan.fast, plan.full]) {
			const duration = tier?.expectedDurationMs;
			if (typeof duration !== "number" || !Number.isFinite(duration) || duration <= 0) {
				continue;
			}
			declaredPlanDurationMs = Math.max(declaredPlanDurationMs ?? 0, duration);
		}

		const fast = plan.fast?.expectedDurationMs;
		if (typeof fast === "number" && Number.isFinite(fast) && fast > 0) {
			declaredTierDurationMs = Math.max(declaredTierDurationMs ?? 0, fast);
		}
	}

	return { declaredPlanDurationMs, declaredTierDurationMs, declaredPlans };
}

/**
 * Apply the budget of a request to the input of a bash call.
 *
 * The rules of the application:
 *
 * - A call that declares its own timeout keeps it. The harness neither
 *   shortens it nor extends it.
 * - A call of a request that declares a plan gets the budget of that plan.
 * - A call of a request that declares nothing, or of a request whose scope
 *   is unknown, gets the configurable fallback deadline. A call without a
 *   deadline can run for hours, so the harness gives it a finite one and
 *   names it as a fallback. The fallback is turned off by a configuration
 *   of zero, and then the call keeps the timeout of the host.
 *
 * The text of the command is never rewritten.
 */
export function applyToolCallBudget(
	input: unknown,
	facts: ToolBudgetScopeFacts | undefined,
	options: {
		kind?: OperationKind;
		/**
		 * The fallback deadline of the call, in milliseconds.
		 *
		 * The value is read from the configuration of the harness when it
		 * is not given here.
		 */
		fallbackDeadlineMs?: number;
	} = {},
): ToolBudgetApplication {
	const declared = declaredTimeoutSeconds(input);
	if (declared !== undefined) {
		return {
			applied: false,
			budget: decideToolBudget({ declaredTimeoutMs: declared * 1000, kind: options.kind }),
			reason: "the call declares its own timeout, so the harness keeps it",
		};
	}

	const budget = decideToolBudget({
		kind: options.kind,
		declaredPlanDurationMs: facts?.declaredPlanDurationMs,
		declaredTierDurationMs: facts?.declaredTierDurationMs,
	});

	// A declared budget outranks the fallback: the plan of the request is
	// the bound of its work.
	if (budget.source !== "default") {
		return {
			applied: applyToolBudget(input, budget),
			budget,
			reason: budget.reason,
		};
	}

	// The request declares no budget (or its scope cannot be read). The
	// call still gets a finite deadline, because a call without a deadline
	// can hold the session for hours.
	//
	// The configured value is read once: a value that says "off" (the
	// fallback is turned off) is not the same as a value that is absent.
	const configuredFallbackMs = Object.prototype.hasOwnProperty.call(
		options,
		"fallbackDeadlineMs",
	)
		? options.fallbackDeadlineMs
		: readFallbackDeadlineMs();
	const fallback = decideFallbackBudget({
		deadlineMs: configuredFallbackMs,
		kind: options.kind,
	});
	if (!fallback) {
		return {
			applied: false,
			budget: null,
			reason: "the fallback deadline is turned off, so the call keeps the timeout of the host",
		};
	}
	return {
		applied: applyToolBudget(input, fallback),
		budget: fallback,
		reason: facts
			? "the request declares no budget, so the call gets the configurable fallback deadline"
			: "the scope of the request is unknown, so the call gets the configurable fallback deadline",
	};
}

/**
 * Apply the budget of a request to the input of a tool call.
 *
 * Only the bash tool has a host timeout, so the other tools are untouched.
 */
export function applyToolCallBudgetForTool(
	toolName: string | undefined,
	input: unknown,
	facts: ToolBudgetScopeFacts | undefined,
	options: {
		kind?: OperationKind;
		fallbackDeadlineMs?: number;
	} = {},
): ToolBudgetApplication {
	if (toolName !== "bash") {
		return {
			applied: false,
			budget: null,
			reason: "only the bash tool has a host timeout",
		};
	}
	return applyToolCallBudget(input, facts, options);
}
