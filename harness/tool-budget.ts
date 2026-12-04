/**
 * The time budget of a tool call.
 *
 * A bash call without a deadline can run forever. The host of the harness
 * (Pi) enforces the timeout of the bash tool, and the timeout is a backstop:
 * a command that is killed by the host is killed from outside, so the child
 * of that command can survive it.
 *
 * The budget therefore comes from the declared facts of the operation and
 * never from the syntax of a command:
 *
 * - the timeout that the call itself declares,
 * - the declared validation plan of the request (the tiers with their
 *   expected duration, and the scale-up of the final tier),
 * - the kind of the operation (a probe, a build, a test), when the caller
 *   knows it.
 *
 * The rules of the budget:
 *
 * - Every call gets a finite budget. A call that declares a longer budget
 *   keeps it: a long legitimate build, a migration or a test follows its
 *   declared validation plan, and there is no universal destructive kill
 *   timeout.
 * - The deadline is absolute. The idle-output timeout is a second, smaller
 *   budget, and output activity never extends the absolute deadline: a
 *   program that repaints forever still ends at the deadline.
 * - The captured output is bounded by bytes, and the bound does not depend
 *   on the deadline.
 * - The host timeout is the backstop. It is set through the timeout field of
 *   the tool input, never by rewriting the text of the command.
 */

/**
 * The kind of the operation that the call performs.
 *
 * The kind is a declared fact, not a guess about the text of the command.
 */
export type OperationKind = "probe" | "build" | "test" | "command";

/**
 * The declared facts of one operation.
 */
export interface OperationFacts {
	/** The kind of the operation. */
	kind?: OperationKind;
	/**
	 * The timeout that the call declares itself, in milliseconds.
	 *
	 * A declared timeout is the strongest fact: the caller that wrote it
	 * knows how long the operation takes. The harness never shortens it and
	 * never extends it.
	 */
	declaredTimeoutMs?: number;
	/**
	 * The expected duration of the validation tier that this call runs, in
	 * milliseconds.
	 *
	 * The tier is the declared budget of the work: the fast tier runs after
	 * every edit, the final tier is the acceptance of the request.
	 */
	declaredTierDurationMs?: number;
	/**
	 * The largest duration that the declared validation plan of the request
	 * names, in milliseconds.
	 *
	 * It is the scale-up of the final tier, so it is the budget of the
	 * longest declared operation of the request.
	 */
	declaredPlanDurationMs?: number;
}

/**
 * The budget of one call.
 */
export interface ToolBudget {
	/** The absolute deadline of the call, in milliseconds. */
	deadlineMs: number;
	/**
	 * The idle-output timeout, in milliseconds.
	 *
	 * It is always smaller than the deadline: the deadline ends the call,
	 * the idle timeout ends a call that stopped producing output.
	 */
	idleTimeoutMs: number;
	/** The bound of the captured output, in bytes. */
	maxOutputBytes: number;
	/** The timeout that the host of the bash tool enforces, in seconds. */
	hostTimeoutSeconds: number;
	/** Which declared fact decided the budget. */
	source: BudgetSource;
	/** The reason of the budget, in plain words. */
	reason: string;
}

/**
 * Which declared fact decided the budget.
 */
export type BudgetSource =
	| "declared-timeout"
	| "declared-tier"
	| "declared-plan"
	| "operation-probe"
	| "default";

/**
 * The default deadline of a call that declares nothing, in milliseconds.
 *
 * Two minutes is long enough for the ordinary commands of the agent and
 * short enough that a call that hangs does not hold the session.
 */
export const DEFAULT_DEADLINE_MS = 120_000;

/**
 * The default idle-output timeout of a call, in milliseconds.
 */
export const DEFAULT_IDLE_TIMEOUT_MS = 30_000;

/**
 * The deadline of a probe, in milliseconds.
 *
 * A probe answers a question about the machine. It does not build and it
 * does not migrate, so it gets a shorter budget than the default.
 */
export const PROBE_DEADLINE_MS = 30_000;

/**
 * The idle-output timeout of a probe, in milliseconds.
 */
export const PROBE_IDLE_TIMEOUT_MS = 5_000;

/**
 * The bound of the captured output, in bytes.
 *
 * 64 KiB is enough for the output of a probe and small enough that the
 * spool of the output cannot fill the disk.
 */
export const DEFAULT_MAX_OUTPUT_BYTES = 64 * 1024;

/**
 * The bound of the captured output of a call that produces a lot, in bytes.
 *
 * A build or a test prints more than a probe, and its output is the
 * evidence of the work, so its bound is larger.
 */
export const LARGE_OUTPUT_MAX_BYTES = 1024 * 1024;

/**
 * The factor that a declared duration is multiplied with.
 *
 * The declared duration is the expected cost of the operation, not its
 * bound: the call needs a margin to finish, and the margin has to be a
 * declared number instead of a guess.
 */
export const DURATION_MARGIN = 1.5;

/**
 * The smallest deadline of a call, in milliseconds.
 */
export const MIN_DEADLINE_MS = 1_000;

/**
 * The largest deadline of a call, in milliseconds.
 *
 * The host of the bash tool accepts a timeout of at most 2147483647
 * milliseconds, so the budget stays inside that bound.
 */
export const MAX_DEADLINE_MS = 2_147_483_647;

/**
 * The idle timeout is never longer than this share of the deadline.
 *
 * The idle timeout is the smaller budget, so it can never become the
 * larger one.
 */
export const MAX_IDLE_SHARE = 0.5;

/**
 * The largest timeout that the host of the bash tool accepts, in seconds.
 *
 * The host of Pi rejects a larger timeout, so the backstop of the harness
 * stays inside that bound.
 */
export const MAX_HOST_TIMEOUT_SECONDS = 2_147_483;

/**
 * A number that is a finite, positive duration.
 */
function positiveMs(value: unknown): number | undefined {
	if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
	if (value <= 0) return undefined;
	return value;
}

/**
 * The bound of the deadline.
 */
function clampDeadline(ms: number): number {
	return Math.min(Math.max(Math.round(ms), MIN_DEADLINE_MS), MAX_DEADLINE_MS);
}

/**
 * The idle timeout of a deadline.
 *
 * The idle timeout is the smaller budget: it can never reach the deadline,
 * so a call that keeps producing output still ends at the deadline.
 */
export function idleTimeoutFor(deadlineMs: number, requested?: number): number {
	const deadline = clampDeadline(deadlineMs);
	const ceiling = Math.max(1_000, Math.floor(deadline * MAX_IDLE_SHARE));
	if (requested === undefined) {
		return Math.min(DEFAULT_IDLE_TIMEOUT_MS, ceiling);
	}
	return Math.min(Math.max(1_000, Math.round(requested)), ceiling);
}

/**
 * The host timeout of a deadline, in seconds.
 *
 * The host timeout is the backstop, so it is the deadline rounded up plus a
 * second: the internal deadline has to fire first, so the cleanup of the
 * call happens before the host kills the process.
 */
export function hostTimeoutFor(deadlineMs: number): number {
	const deadline = clampDeadline(deadlineMs);
	return Math.min(
		Math.max(1, Math.ceil(deadline / 1000) + 1),
		MAX_HOST_TIMEOUT_SECONDS,
	);
}

/**
 * The output bound of a kind of operation.
 */
function outputBoundFor(kind: OperationKind): number {
	if (kind === "build" || kind === "test") return LARGE_OUTPUT_MAX_BYTES;
	return DEFAULT_MAX_OUTPUT_BYTES;
}

/**
 * The deadline that a declared duration implies.
 */
function deadlineFromDuration(durationMs: number): number {
	return clampDeadline(durationMs * DURATION_MARGIN);
}

/**
 * Decide the budget of a call from the declared facts of its operation.
 *
 * The facts are read in the order of their strength: the timeout that the
 * call declares, then the declared plan of the request (the largest duration
 * it names), then the declared tier of the request, then the kind of the
 * operation, then the default. A declared budget that is longer than the
 * default survives: the default is the budget of a call that declares
 * nothing.
 */
export function decideToolBudget(facts: OperationFacts = {}): ToolBudget {
	const declaredTimeout = positiveMs(facts.declaredTimeoutMs);
	if (declaredTimeout !== undefined) {
		return budgetFor(declaredTimeout, "declared-timeout", facts, {
			reason: "the call declares its own timeout",
			exactHostTimeout: true,
		});
	}

	// The largest duration that the plan of the request declares outranks
	// the duration of a single tier: the plan is the bound of the whole
	// work, and a tier of it is one part of that bound.
	const plan = positiveMs(facts.declaredPlanDurationMs);
	if (plan !== undefined) {
		return budgetFor(deadlineFromDuration(plan), "declared-plan", facts, {
			reason: "the declared validation plan of the request is the budget of the call",
		});
	}

	const tier = positiveMs(facts.declaredTierDurationMs);
	if (tier !== undefined) {
		return budgetFor(deadlineFromDuration(tier), "declared-tier", facts, {
			reason: "the declared validation tier of the request is the budget of the call",
		});
	}

	if (facts.kind === "probe") {
		return budgetFor(PROBE_DEADLINE_MS, "operation-probe", facts, {
			reason: "a probe answers a question about the machine and gets the short budget",
			idleTimeoutMs: PROBE_IDLE_TIMEOUT_MS,
		});
	}

	return budgetFor(DEFAULT_DEADLINE_MS, "default", facts, {
		reason: "the call declares no budget, so it gets the default deadline",
	});
}

/**
 * Build the budget of a deadline.
 */
function budgetFor(
	deadlineMs: number,
	source: BudgetSource,
	facts: OperationFacts,
	options: { reason: string; idleTimeoutMs?: number; exactHostTimeout?: boolean },
): ToolBudget {
	const deadline = clampDeadline(deadlineMs);
	const idleTimeoutMs = idleTimeoutFor(deadline, options.idleTimeoutMs);
	const hostTimeoutSeconds = options.exactHostTimeout
		? Math.max(1, Math.ceil(deadline / 1000))
		: hostTimeoutFor(deadline);
	return {
		deadlineMs: deadline,
		idleTimeoutMs,
		maxOutputBytes: outputBoundFor(facts.kind ?? "command"),
		hostTimeoutSeconds,
		source,
		reason: options.reason,
	};
}

/**
 * The declared timeout of a tool input, in seconds.
 *
 * The timeout of the input of the bash tool is in seconds. A declared
 * timeout that is longer than the default survives: the caller that wrote
 * it knows how long the operation takes.
 */
export function declaredTimeoutSeconds(input: unknown): number | undefined {
	if (!input || typeof input !== "object") return undefined;
	const timeout = (input as { timeout?: unknown }).timeout;
	if (typeof timeout !== "number" || !Number.isFinite(timeout) || timeout <= 0) {
		return undefined;
	}
	return timeout;
}

/**
 * Apply the budget to the input of a bash call.
 *
 * The host timeout is set through the timeout field of the input, and the
 * text of the command is never rewritten: the command is the work of the
 * agent, and a budget is not a reason to change it.
 *
 * A call that declares its own timeout keeps it. The harness fills the gap
 * of a call that declares none, and it never shortens and never extends the
 * timeout of a call that declares one.
 */
export function applyToolBudget(input: unknown, budget: ToolBudget): boolean {
	if (!input || typeof input !== "object") return false;
	const target = input as { timeout?: unknown };
	if (declaredTimeoutSeconds(input) !== undefined) return false;
	target.timeout = budget.hostTimeoutSeconds;
	return true;
}
