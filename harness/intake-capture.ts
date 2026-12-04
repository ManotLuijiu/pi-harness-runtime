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
	return captured.generation === current.generation && captured.session === current.session;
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

	await options.controller.requestCapture(options.message, {
		customType: "harness:task-capture",
		coverage: fresh,
		reference: shortReferenceOf(canonicalRequest(options.message).request),
	});
	return {
		sent: true,
		reason: "the work of the request has no item",
		missingSteps: fresh.missingSteps,
	};
}
