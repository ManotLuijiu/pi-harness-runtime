/**
 * The availability of a worker of another vendor.
 *
 * The owner decided on 2026-12-28: "Not available" means a usage limit,
 * a missing sign-in, no network, or a timeout, and a second try that
 * failed as well. An answer of the worker, `changes_requested` included,
 * is never "not available", and an answer that cannot be read is not an
 * approval: the task waits for the owner.
 *
 * Two facts are read here:
 *
 * - Why the worker could not run. The words of the machine name the
 *   reason, and the reason decides what happens to the task.
 * - When the worker is back. The time is read from the words when they
 *   name one ("try again at Dec 29th, 2026 2:00 AM"), and a time that
 *   cannot be read is unknown: the task waits for the worker, and the
 *   owner decides what happens with the code.
 */

/**
 * Why a worker could not run.
 */
export type UnavailabilityReason =
	| "usage-limit"
	| "not-signed-in"
	| "no-network"
	| "timeout"
	| "unknown";

/**
 * What the harness knows about the availability of a worker.
 */
export interface Availability {
	/**
	 * Whether the worker could not run.
	 *
	 * It is false for a worker that answered: an answer is never a
	 * missing worker.
	 */
	unavailable: boolean;
	/** Why the worker could not run. */
	reason: UnavailabilityReason;
	/** The time the worker is back, when the words of the machine name one. */
	backAt?: string;
	/** The words of the machine. */
	detail: string;
}

/**
 * What a consultation says about the worker.
 *
 * - "answered": the worker was there. An answer is never a missing
 *   worker, not even an answer that cannot be read.
 * - "absent": the worker could not run, and the words of the machine
 *   name a reason the owner knows.
 * - "unknown": the consultation failed and the words name no such
 *   reason. The worker may be there: the review failed, the task waits
 *   for the owner.
 */
export type WorkerOutcome = "answered" | "absent" | "unknown";

/**
 * The states of a consultation that mean the worker could not run.
 *
 * The state of the job is the proof for two of them: a job that was
 * stopped by the quota or by the sign-in, and a job that ran out of
 * time. A plain failure is not one of them: its words have to name a
 * reason the owner knows, because the same state covers an answer that
 * could not be read, and such an answer says nothing about the worker.
 */
const ABSENT_STATUSES = new Set(["blocked-auth-or-quota", "timed-out"]);

/**
 * The codes of the system that name a failure of the transport.
 *
 * A code is a fact of the machine and not a word of a sentence: it
 * cannot appear by accident, and it names the reason even when it
 * travels in a crash of the worker.
 */
const TRANSPORT_CODE =
	/\bE(?:AI_AGAIN|NETDOWN|NETUNREACH|NOTFOUND|CONNREFUSED|CONNRESET|CONNABORTED|HOSTDOWN|HOSTUNREACH)\b/;

/**
 * The phrases that name a failure of the network.
 *
 * The phrase names the network itself. The word "network" alone names
 * nothing: a crash of the worker that reads a property of that name is
 * a crash, and a wrong reason opens the path of the unreviewed push.
 */
const NETWORK_PHRASE =
	/network (?:is )?(?:unreachable|unavailable|error|failure|failed|down|offline|problem)|no network|\boffline\b|dns (?:lookup )?(?:error|failure|failed)|getaddrinfo|socket hang up|connection (?:refused|reset|failed|error|timed out)/i;

/**
 * Whether the words of the machine are a crash of the worker.
 *
 * A crash carries the name of an error of the language and the frames
 * of a stack. A word of a crash says nothing about the worker: the
 * worker may be there, and the owner has to decide what happens with
 * the code. A code of the system and an explicit phrase are still read
 * in a crash: the crash may carry the reason.
 */
const CRASH_SHAPE =
	/(?:^|\n)\s*at\s+\S|\b(?:TypeError|ReferenceError|RangeError|SyntaxError|AssertionError|UnhandledPromiseRejection)\b/;

/**
 * The reason of the words of the machine.
 */
function reasonOf(status: string, diagnostic: string): UnavailabilityReason {
	// A timeout is a timeout: the state of the job names it, and the
	// words of the machine may be empty.
	if (status === "timed-out") return "timeout";
	// The codes of the system name the reason themselves.
	if (/\b429\b/.test(diagnostic)) return "usage-limit";
	if (/\b401\b/.test(diagnostic)) return "not-signed-in";
	if (TRANSPORT_CODE.test(diagnostic)) return "no-network";
	if (/\bETIMEDOUT\b|\bESOCKETTIMEDOUT\b/.test(diagnostic)) return "timeout";
	// The words of a crash say nothing about the worker, so the words
	// that a sentence would carry are not read there.
	if (!CRASH_SHAPE.test(diagnostic)) {
		if (
			/usage limit|rate limit|too many requests|\bquota\b|allowance (?:is )?(?:used|spent)/i.test(
				diagnostic,
			)
		) {
			return "usage-limit";
		}
		if (
			/not signed in|sign[- ]?in (?:required|needed)|please log ?in|\blogin\b|\blogged in\b|unauthorized/i.test(
				diagnostic,
			)
		) {
			return "not-signed-in";
		}
	}
	// The phrases of the machine name the reason as well, and they name
	// it in a crash too: the phrase names the network itself.
	if (NETWORK_PHRASE.test(diagnostic)) return "no-network";
	if (/timed out|timeout|timed-out|did not answer|no answer/i.test(diagnostic)) {
		return "timeout";
	}
	return "unknown";
}

/**
 * The months of the words of the machine.
 */
const MONTHS =
	"jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec|january|february|march|april|june|july|august|september|october|november|december";

/**
 * The shapes of a time that the words of the machine may name.
 */
const TIME_PATTERNS: readonly RegExp[] = [
	// 2026-12-29T02:00:00Z, 2026-12-29T02:00:00.123Z and 2026-12-29 02:00.
	// The fraction of a second and the zone are part of the time: a
	// time whose zone is dropped is read in the zone of the machine,
	// and the reader of the availability may not move the boundary of
	// the six hours by the offset of the machine.
	/\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?)?(?:Z|[+-]\d{2}:?\d{2})?/,
	// Dec 29th, 2026 2:00 AM and December 29 2026
	new RegExp(
		`\\b(?:${MONTHS})\\.?\\s+\\d{1,2}(?:st|nd|rd|th)?,?\\s+\\d{4}(?:,?\\s+\\d{1,2}:\\d{2}(?::\\d{2})?\\s*(?:AM|PM)?)?`,
		"i",
	),
	// 29 December 2026
	new RegExp(
		`\\b\\d{1,2}\\s+(?:${MONTHS})\\.?\\s+\\d{4}(?:,?\\s+\\d{1,2}:\\d{2}(?::\\d{2})?\\s*(?:AM|PM)?)?`,
		"i",
	),
];

/**
 * The words that introduce a time.
 */
const TIME_LEADS = [
	/\btry again[^.]*?\bon\b\s*/i,
	/\btry again[^.]*?\bat\b\s*/i,
	/\bback (?:on|at)\s+/i,
	/\bresets?(?:\s+(?:on|at))?\s+/i,
	/\buntil\s+/i,
	/\bavailable (?:again )?(?:on|at|from)\s+/i,
];

/**
 * The zones that may follow the time of the words of the machine.
 *
 * The zone belongs to the time: a time whose zone is dropped is read
 * in the zone of the machine, and the reader of the availability may
 * not move the boundary of the six hours by the offset of the machine.
 */
const ZONE_AFTER = /^\s*(?:[uU][tT][cC]|[gG][mM][tT]|Z|[+-]\d{2}:?\d{2}|[A-Z]{2,5})/;

/**
 * The time of the return, when the words of the machine name one.
 *
 * A time that cannot be read is unknown: the words may name a date of
 * the year of the worker, or a number that is not a time at all.
 *
 * A time without a zone is a time of the machine: the worker of the
 * vendor runs on this machine, and it prints its own local time.
 */
export function backAtOf(diagnostic: string): string | undefined {
	const text = diagnostic.trim();
	if (!text) return undefined;
	for (const lead of TIME_LEADS) {
		const match = lead.exec(text);
		if (!match) continue;
		const rest = text.slice(match.index + match[0].length);
		for (const pattern of TIME_PATTERNS) {
			const found = pattern.exec(rest);
			if (!found) continue;
			// The zone that follows the time belongs to the time: the
			// words of the machine name it in words ("UTC", "PST"), and
			// dropping it moves the time by the offset of the machine.
			const zone = ZONE_AFTER.exec(
				rest.slice(found.index + found[0].length),
			);
			const time = found[0].trim();
			const parsed = Date.parse(
				normalizeDate(zone ? `${time} ${zone[0].trim()}` : time),
			);
			if (Number.isNaN(parsed)) continue;
			return new Date(parsed).toISOString();
		}
	}
	return undefined;
}

/**
 * The words of a date without the ordinal suffix.
 *
 * The machine of the vendor writes "Dec 29th, 2026", and the parser of
 * the runtime does not read the suffix: the day is the day.
 */
function normalizeDate(text: string): string {
	return text.replace(/(\d{1,2})(?:st|nd|rd|th)\b/gi, "$1");
}

/**
 * The availability of a worker, after one consultation.
 *
 * The fact of one job is not the fact of the machine: the plan of the
 * owner asks for a second try that failed as well. The tracker below
 * holds that count.
 */
export function availabilityOf(
	status: string,
	diagnostic?: string,
): Availability {
	const detail = (diagnostic ?? "").trim();
	if (outcomeOf(status, detail) !== "absent") {
		return {
			unavailable: false,
			reason: "unknown",
			detail:
				detail ||
				(status === "failed"
					? `the failure names no reason the owner knows (${status})`
					: `the worker answered (${status})`),
		};
	}
	const backAt = backAtOf(detail);
	return {
		unavailable: true,
		reason: reasonOf(status, detail),
		...(backAt ? { backAt } : {}),
		detail: detail || `the worker could not run (${status})`,
	};
}

/**
 * What a consultation says about the worker.
 *
 * The state of the job names an absence for the jobs that were stopped
 * by the quota or by the sign-in, and for the jobs that ran out of
 * time. A plain failure is an absence only when its words name one of
 * the reasons the owner knows: the same state covers a crash of the
 * worker and an answer that could not be read, and only the first of
 * them is a missing worker.
 */
export function outcomeOf(
	status: string,
	diagnostic?: string,
): WorkerOutcome {
	if (ABSENT_STATUSES.has(status)) return "absent";
	if (status === "failed") {
		return reasonOf(status, (diagnostic ?? "").trim()) === "unknown"
			? "unknown"
			: "absent";
	}
	// A worker that answered, and a job that was stopped on purpose,
	// are a worker that was there.
	return "answered";
}

/**
 * The availability of every worker.
 *
 * The tracker counts the failures of a worker: the first failure is not
 * a missing worker, and the second one that failed as well is.
 */
export class AvailabilityTracker {
	private readonly failures = new Map<string, number>();
	private readonly states = new Map<string, Availability>();

	/**
	 * The result of a consultation that is over.
	 *
	 * The counter of the worker grows when the worker could not run, and
	 * the worker is not available from the second failure on.
	 */
	observe(target: string, status: string, diagnostic?: string): Availability {
		const outcome = outcomeOf(status, diagnostic);
		const fact = availabilityOf(status, diagnostic);
		if (outcome === "unknown") {
			// The failure names no reason the owner knows: it says
			// nothing about the worker. The counter of the failures does
			// not move, so a failure of the review cannot poison a later
			// try of the same worker, and the last known state of the
			// worker stays what it was: the worker may be there, and the
			// owner may know more than this failure says.
			return this.states.get(target) ?? fact;
		}
		if (outcome === "answered") {
			// A worker that answered is available: the counter of the
			// failures starts again.
			this.failures.set(target, 0);
			this.states.set(target, fact);
			return fact;
		}
		const count = (this.failures.get(target) ?? 0) + 1;
		this.failures.set(target, count);
		const state: Availability = {
			...fact,
			unavailable: count >= 2,
			detail:
				count >= 2
					? `${fact.detail} (the second try failed as well)`
					: `${fact.detail} (the first try failed: the worker is tried again)`,
		};
		this.states.set(target, state);
		return state;
	}

	/**
	 * What the tracker knows about a worker.
	 */
	of(target: string): Availability | undefined {
		return this.states.get(target);
	}

	/**
	 * Has the worker been away?
	 */
	isUnavailable(target: string): boolean {
		return this.states.get(target)?.unavailable === true;
	}

	/**
	 * Forget the failures of a worker: the owner says that it is back.
	 */
	reset(target: string): void {
		this.failures.set(target, 0);
		this.states.delete(target);
	}
}
