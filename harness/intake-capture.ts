/**
 * The capture of the work of a request.
 *
 * The intake asks the judge whether a request is work, and the capture asks
 * the agent to record it. Between the question and the capture the request
 * can end, another request can begin and the session can change. A capture
 * that is sent after its request is over is a follow-up of work that nobody
 * asked for any more, and it arrives as a new request of that work.
 *
 * The module owns the boundary:
 *
 * - it captures the identity of the request when the evaluation is
 *   scheduled, and it revalidates that identity after every wait,
 * - it reads a fresh coverage of the request before the capture is sent,
 * - an unknown coverage creates nothing: it is neither a recorded work nor
 *   a missing one,
 * - a stale evaluation sends nothing at all.
 *
 * The coverage of the request is the authority on the work that is recorded
 * already. The caller owns the request: it knows the scope of the request
 * and the steps of it, so a completed item of the request is an item and a
 * completed item of an earlier request is nothing.
 */

import { canonicalRequest } from "./request-capture.ts";
import { ownersDiffer } from "./intake-ownership.ts";
import type { IntakeOwner } from "./intake-ownership.ts";
import { shortReferenceOf } from "../packages/jev-judge/dist/task-intake.js";
import type { TaskIntakeCoverage } from "../packages/jev-judge/dist/task-intake.js";

/**
 * The host of the session that receives the advisory.
 *
 * The host is the extension of the session: it can carry a custom message
 * of the session, and it can carry a request of the human.
 */
export interface IntakeMessageHost {
	sendUserMessage(
		content: unknown,
		options?: { deliverAs?: "steer" | "followUp" },
	): void | Promise<void>;
	sendMessage(
		message: {
			customType: string;
			content: string;
			display: boolean;
			details?: unknown;
		},
		options?: {
			triggerTurn?: boolean;
			deliverAs?: "steer" | "followUp" | "nextTurn";
		},
	): void | Promise<void>;
}

/**
 * Send the advisory of the capture to the session.
 *
 * The advisory is a custom message of the session, not a request of the
 * human: it does not enter the editable input of the owner, it does not
 * arrive as something the owner wrote, and it starts no turn of its own.
 * It waits for the next turn, because an internal instruction must never
 * start a turn by itself.
 *
 * The note keeps the provenance of the message in the session: the owner
 * and the harness stay distinguishable after the message was sent.
 */
export async function sendIntakeAdvisory(
	pi: IntakeMessageHost,
	content: string,
	options: {
		customType?: string;
		details?: Record<string, unknown>;
		note?: (text: string) => void;
	} = {},
): Promise<void> {
	options.note?.(content);
	await pi.sendMessage(
		{
			customType: options.customType ?? "harness:task-capture",
			content,
			display: false,
			details: options.details,
		},
		{ deliverAs: "nextTurn" },
	);
}

/** The identity of the request that is running. */
export interface IntakeIdentity {
	/** The generation of the request that is running. */
	generation: number | undefined;
	/** The identity of the session that is running. */
	session: string | undefined;
	/**
	 * The token of the request that is running.
	 *
	 * The token identifies the request beyond the counter, so a request
	 * of another process is never the request that runs now.
	 */
	request?: string | undefined;
}

/** The snapshot of the task list that the judge reads. */
export interface IntakeSnapshot {
	items: Array<{ id: number; subject: string; status: string }>;
}

/** The result of the evaluation of the intake. */
export interface IntakeEvaluation {
	actionable: boolean;
	probability: number;
	isDuplicate: boolean;
	modifiesExisting: boolean;
	action: "create" | "skip" | "amend" | "investigate";
	existingTodoId?: number;
	/** Is the coverage of the request unknown? */
	coverageUnknown?: boolean;
}

/** The controller of the intake that the capture uses. */
export interface IntakeController {
	evaluateWithTodos(
		userMessage: string,
		controller: { getSnapshot: () => Promise<IntakeSnapshot> },
		coverage?: TaskIntakeCoverage | null,
	): Promise<IntakeEvaluation>;
	requestCapture(
		userMessage: string,
		options?: {
			customType?: string;
			coverage?: TaskIntakeCoverage;
			reference?: string;
			/**
			 * The generation of the request that was captured.
			 *
			 * The identity of the request travels with the capture: a
			 * capture that was decided for one request must not be
			 * attributed to the request that runs when it is sent.
			 */
			generation?: number | undefined;
			/** The session that was running when the request was captured. */
			session?: string | undefined;
			/**
			 * The token of the request that was captured.
			 *
			 * The token travels with the capture: it is the part of the
			 * identity of the request that no counter of another process
			 * can repeat.
			 */
			request?: string | undefined;
			/**
			 * The steps of the request that the advisory names.
			 *
			 * The steps travel with the advisory so that the boundary
			 * can tell whether the work of the advisory is still missing
			 * when the advisory is consumed.
			 */
			steps?: string[] | undefined;
		},
	): Promise<void>;
	isStopped(): boolean;
}

/** The options of the capture. */
export interface IntakeCaptureOptions {
	/** The controller of the intake. */
	controller: IntakeController;
	/**
	 * The coverage of the request that is captured.
	 *
	 * The callback reads the task list of the request and names the steps
	 * that have no item. `undefined` is an unknown coverage: the list could
	 * not be read, or the scope of the request is unknown.
	 */
	coverage: (message: string) => Promise<TaskIntakeCoverage | undefined>;
	/**
	 * The identity of the request that was captured when the evaluation was
	 * scheduled.
	 */
	identity: IntakeIdentity;
	/** The identity of the request that is running now. */
	currentIdentity: () => IntakeIdentity;
	/** The text of the request that is captured. */
	message: string;
	/** The snapshot of the task list for the judge. */
	snapshot: () => Promise<IntakeSnapshot>;
}

/** The outcome of the capture. */
export interface IntakeCaptureOutcome {
	/** Was the advisory sent? */
	sent: boolean;
	/** Why the advisory was sent, or why it was not. */
	reason: string;
	/** The steps of the request that have no item. */
	missingSteps: string[];
}

/**
 * Is the identity of the request the same as the one that was captured?
 *
 * A request that was replaced by another one, or a session that changed,
 * is not the request that the evaluation was about.
 */
function sameRequest(
	captured: IntakeIdentity,
	current: IntakeIdentity,
): boolean {
	if (captured.generation !== current.generation) return false;
	if (captured.session !== current.session) return false;
	// The token is the part of the identity that no counter repeats. When
	// both sides know it, it decides.
	if (
		captured.request !== undefined &&
		current.request !== undefined &&
		captured.request !== current.request
	) {
		return false;
	}
	return true;
}

/**
 * The capture of the work of a request.
 *
 * The advisory is sent only when the work of the request is missing now:
 * the coverage is read again after the judgment, and a request whose work
 * was recorded while the judge thought needs no reminder.
 */
export async function captureRequestWork(
	options: IntakeCaptureOptions,
): Promise<IntakeCaptureOutcome> {
	const captured = options.identity;

	// The request can be replaced before the evaluation even starts: the
	// judgment of another request is not the judgment of this one.
	if (!sameRequest(captured, options.currentIdentity())) {
		return { sent: false, reason: "another request is running now", missingSteps: [] };
	}

	const coverage = await options.coverage(options.message);
	// The request can be replaced while the coverage is read: the
	// judgment that follows would be about a request that nobody asks
	// for any more.
	if (!sameRequest(captured, options.currentIdentity())) {
		return { sent: false, reason: "another request is running now", missingSteps: [] };
	}
	if (options.controller.isStopped()) {
		return { sent: false, reason: "the intake is stopped", missingSteps: [] };
	}
	const result = await options.controller.evaluateWithTodos(
		options.message,
		{ getSnapshot: options.snapshot },
		coverage ?? null,
	);

	if (result.coverageUnknown) {
		return { sent: false, reason: "the coverage of the request is unknown", missingSteps: [] };
	}
	if (!result.actionable || result.action === "skip") {
		return { sent: false, reason: "the request asks for no work that needs a record", missingSteps: [] };
	}

	// The request can end while the judge thinks: the identity of the
	// request and of the session must still be the one that was captured.
	if (!sameRequest(captured, options.currentIdentity())) {
		return { sent: false, reason: "another request is running now", missingSteps: [] };
	}
	if (options.controller.isStopped()) {
		return { sent: false, reason: "the intake is stopped", missingSteps: [] };
	}

	// The work of the request can be recorded while the judge thinks: a
	// fresh coverage says whether the work still misses an item.
	const fresh = await options.coverage(options.message);
	if (!fresh) {
		return { sent: false, reason: "the coverage of the request is unknown", missingSteps: [] };
	}
	if (fresh.missingSteps.length === 0) {
		return { sent: false, reason: "the work of the request is recorded", missingSteps: [] };
	}
	// The request can be replaced while the last coverage is read: the
	// advisory of a request that nobody asks for any more must not go
	// out, and it must not take the reminder of the new request.
	if (!sameRequest(captured, options.currentIdentity())) {
		return { sent: false, reason: "another request is running now", missingSteps: [] };
	}
	if (options.controller.isStopped()) {
		return { sent: false, reason: "the intake is stopped", missingSteps: [] };
	}

	await options.controller.requestCapture(options.message, {
		customType: INTAKE_ADVISORY_TYPE,
		coverage: fresh,
		reference: shortReferenceOf(canonicalRequest(options.message).request),
		// The identity of the request travels with the capture: the
		// advisory belongs to the request that was captured, not to the
		// request that happens to run when it is sent.
		generation: captured.generation,
		session: captured.session,
		request: captured.request,
		// The steps of the request travel with the advisory: the boundary
		// tells from them whether the work of the advisory is still
		// missing when the advisory is consumed.
		steps: fresh.missingSteps,
	});
	return {
		sent: true,
		reason: "the work of the request has no item",
		missingSteps: fresh.missingSteps,
	};
}

/**
 * The type of the custom message that carries the advisory of the intake.
 */
export const INTAKE_ADVISORY_TYPE = "harness:task-capture";

/**
 * The generation of the request that an advisory belongs to.
 *
 * `undefined` is a message that is no advisory of the intake, or an
 * advisory whose request cannot be told. An advisory whose request
 * cannot be told stays: unknown stays unknown.
 */
export function intakeAdvisoryGeneration(message: unknown): number | undefined {
	return intakeAdvisoryOwner(message)?.generation;
}

/**
 * The owner of the request that an advisory belongs to.
 *
 * The owner is the session, the token of the request and the number of
 * the request. The token is the part that no counter of another process
 * can repeat, so it is what tells a resumed session from a new one.
 *
 * `undefined` is a message that is no advisory of the intake, or an
 * advisory whose owner cannot be told. An advisory whose owner cannot be
 * told stays: unknown stays unknown.
 */
export function intakeAdvisoryOwner(
	message: unknown,
): (IntakeOwner & { steps?: string[] }) | undefined {
	if (!message || typeof message !== "object") return undefined;
	const candidate = message as {
		role?: unknown;
		customType?: unknown;
		details?: unknown;
	};
	if (candidate.role !== "custom") return undefined;
	if (candidate.customType !== INTAKE_ADVISORY_TYPE) return undefined;
	if (!candidate.details || typeof candidate.details !== "object") return undefined;
	return decodeAdvisoryOwner(candidate.details);
}

/**
 * Decode the owner that the details of an advisory carry.
 *
 * The details are written by the harness, but they are read back from the
 * queue of the session, so their shape is decoded and not assumed.
 */
function decodeAdvisoryOwner(
	details: unknown,
): (IntakeOwner & { steps?: string[] }) | undefined {
	const fields = details as {
		generation?: unknown;
		session?: unknown;
		request?: unknown;
		steps?: unknown;
	};
	const owner: IntakeOwner & { steps?: string[] } = {};
	if (typeof fields.session === "string" && fields.session) {
		owner.session = fields.session;
	}
	if (typeof fields.request === "string" && fields.request) {
		owner.request = fields.request;
	}
	if (
		typeof fields.generation === "number" &&
		Number.isFinite(fields.generation)
	) {
		owner.generation = fields.generation;
	}
	if (Array.isArray(fields.steps)) {
		const steps = fields.steps.filter(
			(step): step is string => typeof step === "string",
		);
		if (steps.length > 0) owner.steps = steps;
	}
	if (
		owner.session === undefined &&
		owner.request === undefined &&
		owner.generation === undefined
	) {
		return undefined;
	}
	return owner;
}

/**
 * Remove the advisories of the intake that belong to a replaced request.
 *
 * An advisory is queued for the next turn: it can wait there while the
 * request that asked for it is replaced. When the turn comes, the
 * advisory must not instruct the agent about a request that nobody asks
 * for any more.
 *
 * The owner of the advisory is compared with the owner of the request
 * that runs now. The session, the token of the request and the number of
 * the request are compared, and a field that only one of them knows is
 * unknown: an unknown field is not a difference.
 *
 * Only the messages that the harness owns are removed: the typed input of
 * the owner and every other queued message stay untouched. An advisory
 * whose owner cannot be told stays, because unknown stays unknown.
 *
 * The run is not aborted: the advisory never starts a turn of its own, so
 * the run has a reason of its own.
 */
export function filterObsoleteIntakeAdvisories(
	messages: readonly unknown[] | null | undefined,
	current: IntakeOwner | null | undefined,
): { messages: unknown[]; removed: number } {
	const list = Array.isArray(messages) ? [...messages] : [];
	if (!current) return { messages: list, removed: 0 };
	const kept: unknown[] = [];
	let removed = 0;
	for (const message of list) {
		const owner = intakeAdvisoryOwner(message);
		if (owner && ownersDiffer(owner, current)) {
			removed += 1;
			continue;
		}
		kept.push(message);
	}
	return { messages: kept, removed };
}

/**
 * Remove the advisories whose work is recorded already.
 *
 * The advisory asks the agent to record the work of the request. When the
 * work is recorded before the advisory is consumed, the advisory asks for
 * a record that exists, and it is removed.
 *
 * The steps of the advisory are the steps that had no item when the
 * advisory was made. The caller tells whether they still miss one: an
 * unknown answer keeps the advisory, because unknown stays unknown.
 */
export async function dropRecordedIntakeAdvisories(
	messages: readonly unknown[] | null | undefined,
	isRecorded: (steps: string[]) => boolean | Promise<boolean>,
): Promise<{ messages: unknown[]; dropped: number }> {
	const list = Array.isArray(messages) ? [...messages] : [];
	const kept: unknown[] = [];
	let dropped = 0;
	for (const message of list) {
		const owner = intakeAdvisoryOwner(message);
		if (owner?.steps && owner.steps.length > 0) {
			let recorded = false;
			try {
				recorded = await isRecorded(owner.steps);
			} catch {
				recorded = false;
			}
			if (recorded) {
				dropped += 1;
				continue;
			}
		}
		kept.push(message);
	}
	return { messages: kept, dropped };
}
