/**
 * The startup row of the session diagnostics.
 *
 * The row tells the owner where the trace of the session goes and whether
 * it is really leaving the machine. Three rules keep it truthful:
 *
 *   1. A local-only user gets a healthy row. A machine that never asked
 *      for a server must not see a warning about a missing server.
 *   2. A configured endpoint is not a delivery. The row only claims the
 *      delivery when the server acknowledged a batch.
 *   3. The row never shows a credential, an endpoint address or a private
 *      path. It names the mode, the counts and the reason of a failure.
 *
 * The module is a pure function of a status snapshot, so the row can be
 * checked without a running harness.
 */

import type { HarnessStatus } from "../harness-startup-status.ts";

/** The label of the row. */
export const SESSION_DIAGNOSTICS_LABEL = "Logging";

/**
 * The facts the row is built from.
 *
 * They mirror the status of the runtime; the module does not read the
 * runtime itself, so the row can be tested with a snapshot.
 */
export interface SessionDiagnosticsRowFacts {
	/** The storage mode: off, local, server or both. */
	storage: "off" | "local" | "server" | "both";
	/** Whether the local archive can be written. */
	archiveWritable: boolean;
	/** The number of recorded events. */
	recorded: number;
	/** The number of events written to the archive. */
	archived: number;
	/** The number of events handed to the delivery. */
	shipped: number;
	/** The number of events that failed. */
	failed: number;
	/** The number of events that were dropped. */
	dropped: number;
	/** True when the server confirmed a delivery. */
	deliveryVerified: boolean;
	/**
	 * True when the last delivery attempt succeeded.
	 *
	 * The historical acknowledgement (`deliveryVerified`) and the current
	 * health of the leg are two facts. A leg that was delivered once and
	 * that fails now has to report the failure, not the old success.
	 */
	deliveryHealthy?: boolean;
	/** The reason of the last failed delivery. */
	deliveryLastError?: string;
	/** The number of the deliveries that failed. */
	deliveryFailed?: number;
	/**
	 * The number of the events that wait for the acknowledgement.
	 *
	 * The queue is temporary storage, not an archive: a user has to be
	 * able to see it.
	 */
	spoolDepth?: number;
	/** The time of the last acknowledgement of the server. */
	lastAcknowledgedAt?: string;
	/**
	 * The time of the next automatic retry, when one is armed.
	 *
	 * The queue does not wait for an event of the agent: the retry is
	 * armed on its own, and the row says so.
	 */
	deliveryNextRetryAt?: string;
	/** Why the remote delivery is not available, when it is not. */
	remoteUnavailableReason?: string;
}

/** The row of the startup summary. */
export interface SessionDiagnosticsRow {
	text: string;
	status: HarnessStatus;
	details: string[];
}

/**
 * Build the row of the session diagnostics.
 *
 * The status of the row follows the storage mode:
 *
 *   off     - the trace is disabled on purpose: nothing to report.
 *   local   - the archive is the destination: healthy when it is writable.
 *   server  - the server is the destination: the row waits until the
 *             server acknowledged, and it warns when the destination is
 *             not configured at all.
 *   both    - the archive and the server: the local leg must be healthy
 *             and the remote leg is reported separately.
 */
export function sessionDiagnosticsRow(
	facts: SessionDiagnosticsRowFacts,
): SessionDiagnosticsRow {
	if (facts.storage === "off") {
		return {
			text: "off (the trace of the session is disabled)",
			status: "info",
			details: [
				"The session diagnostics are off (PI_SESSION_DIAGNOSTICS=off).",
				"The chain of a decision is not recorded on this machine.",
				...configurationGuidance(),
			],
		};
	}

	const details: string[] = [];

	// The current health of the remote leg. The historical acknowledgement
	// is a fact of the past; a failure now is the fact of the present.
	// The CURRENT health decides: a leg that failed once and that
	// recovered is not a failing leg any more, so the counter of the
	// whole session alone would keep a stale warning on the screen.
	const deliveryFailing =
		facts.deliveryHealthy === false && (facts.deliveryFailed ?? 0) > 0;

	if (facts.storage === "local" || facts.storage === "both") {
		details.push(
			facts.archiveWritable
				? `The chain of the decisions is written to the local archive (${facts.archived} event(s) so far).`
				: "The local archive of the chain of the decisions is not writable.",
		);
	}

	if (facts.storage === "server" || facts.storage === "both") {
		if (facts.remoteUnavailableReason) {
			details.push(
				`The chain of the decisions is NOT delivered to the server: ${facts.remoteUnavailableReason}.`,
			);
		} else if (deliveryFailing) {
			// A leg that fails now reports the failure, even when it was
			// delivered before: the old acknowledgement is history.
			details.push(
				`The chain of the decisions is NOT delivered to the server: ${facts.deliveryLastError ?? "the last delivery failed"}.`,
			);
			if (facts.spoolDepth && facts.spoolDepth > 0) {
				details.push(
					`${facts.spoolDepth} event(s) wait in the queue for the acknowledgement of the server.`,
				);
			}
			if (facts.deliveryNextRetryAt) {
				details.push(
					`The next attempt is at ${facts.deliveryNextRetryAt}: the queue does not wait for an event of the session.`,
				);
			}
			if (facts.lastAcknowledgedAt) {
				details.push(
					`The last acknowledgement of the server was at ${facts.lastAcknowledgedAt}.`,
				);
			}
		} else if (facts.deliveryVerified) {
			details.push(
				`The chain of the decisions is delivered to the server (${facts.shipped} event(s) so far).`,
			);
		} else {
			details.push(
				"The chain of the decisions is waiting for the first acknowledgement of the server.",
			);
		}
	}

	if (facts.failed > 0) {
		details.push(`${facts.failed} event(s) could not be written to the local archive.`);
	}
	if (facts.dropped > 0) {
		details.push(`${facts.dropped} event(s) were dropped by the retention of the archive.`);
	}

	// A local-only machine sees nothing about a server: it never asked
	// for one. The guidance belongs to the modes that involve the
	// remote leg.
	if (facts.storage !== "local") {
		details.push(...configurationGuidance());
	}

	const serverPending =
		(facts.storage === "server" || facts.storage === "both") &&
		!facts.deliveryVerified &&
		!deliveryFailing;

	const archiveBroken =
		(facts.storage === "local" || facts.storage === "both") &&
		!facts.archiveWritable;

	if (facts.storage === "local") {
		return {
			text: facts.archiveWritable
				? `local (${facts.recorded} event(s))`
				: "local (the archive is not writable)",
			status: facts.archiveWritable ? "ok" : "warn",
			details,
		};
	}

	if (facts.storage === "both") {
		let text: string;
		if (deliveryFailing) {
			text = "local + server (the last delivery failed)";
		} else if (facts.deliveryVerified) {
			text = `local + server (${facts.recorded} event(s))`;
		} else {
			text = "local + server (the server has not acknowledged yet)";
		}
		let status: HarnessStatus = "ok";
		if (archiveBroken || deliveryFailing) status = "warn";
		else if (serverPending) status = "wait";
		return { text, status, details };
	}

	// server only
	let text: string;
	if (facts.remoteUnavailableReason) {
		text = "server (not configured)";
	} else if (deliveryFailing) {
		text = "server (the last delivery failed)";
	} else if (facts.deliveryVerified) {
		text = `server (${facts.shipped} event(s))`;
	} else {
		text = "server (waiting for the first acknowledgement)";
	}
	let status: HarnessStatus = "ok";
	if (facts.remoteUnavailableReason || deliveryFailing) status = "warn";
	else if (serverPending) status = "wait";
	return { text, status, details };
}

/**
 * The guidance of the configuration.
 *
 * The guidance names the variables of the configuration and never their
 * values: a token or an endpoint address must not appear in the startup
 * summary. It also names the storage mode, because an endpoint and a
 * credential alone leave the trace in its default local mode.
 */
function configurationGuidance(): string[] {
	return [
		"PI_SESSION_DIAGNOSTICS selects where the chain goes: off | local | server | both.",
		"A delivery to your own server also needs PI_LOG_WEBHOOK_URL (or PI_SESSION_DIAGNOSTICS_URL) and PI_LOG_WEBHOOK_TOKEN (or the key file log-ingest-token.txt).",
		"The endpoint and the credential alone do not switch the trace to the server: PI_SESSION_DIAGNOSTICS=server or both is the switch.",
	];
}
