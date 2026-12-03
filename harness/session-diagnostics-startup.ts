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
export const SESSION_DIAGNOSTICS_LABEL = "Diagnostics";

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
			],
		};
	}

	const details: string[] = [];

	if (facts.storage === "local" || facts.storage === "both") {
		details.push(
			facts.archiveWritable
				? `The chain of the decisions is written to the local archive (${facts.archived} event(s) so far).`
				: "The local archive of the chain of the decisions is not writable.",
		);
	}

	if (facts.storage === "server" || facts.storage === "both") {
		if (facts.deliveryVerified) {
			details.push(
				`The chain of the decisions is delivered to the server (${facts.shipped} event(s) so far).`,
			);
		} else if (facts.remoteUnavailableReason) {
			details.push(
				`The chain of the decisions is NOT delivered to the server: ${facts.remoteUnavailableReason}.`,
			);
		} else {
			details.push(
				"The chain of the decisions is waiting for the first acknowledgement of the server.",
			);
		}
	}

	if (facts.failed > 0) {
		details.push(`${facts.failed} event(s) failed to be delivered.`);
	}
	if (facts.dropped > 0) {
		details.push(`${facts.dropped} event(s) were dropped by the retention of the archive.`);
	}

	const serverPending =
		(facts.storage === "server" || facts.storage === "both") &&
		!facts.deliveryVerified;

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
		return {
			text: facts.deliveryVerified
				? `local + server (${facts.recorded} event(s))`
				: `local + server (the server has not acknowledged yet)`,
			status: archiveBroken ? "warn" : serverPending ? "wait" : "ok",
			details,
		};
	}

	// server only
	let text: string;
	if (facts.deliveryVerified) {
		text = `server (${facts.shipped} event(s))`;
	} else if (facts.remoteUnavailableReason) {
		text = "server (not configured)";
	} else {
		text = "server (waiting for the first acknowledgement)";
	}
	return {
		text,
		status: facts.remoteUnavailableReason ? "warn" : serverPending ? "wait" : "ok",
		details,
	};
}
