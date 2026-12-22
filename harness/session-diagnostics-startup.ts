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
	/**
	 * The state of the pairing of this machine.
	 *
	 * It is a fact of the machine and not of the leg: `paired` means a
	 * verified credential and a selected endpoint, `pending` means a
	 * credential that waits for its verification, `rejected` means that
	 * the receiver refused the last pairing, and `unconfigured` means
	 * that this machine never paired.
	 */
	pairing?: "paired" | "pending" | "rejected" | "unconfigured";
	/** The reason of the last rejected pairing, when it was rejected. */
	pairingReason?: string;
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
	if (facts.storage === "off") return offRow(facts);
	if (
		facts.storage === "both" && facts.archiveWritable &&
		facts.deliveryVerified && !deliveryFailing(facts) &&
		!facts.remoteUnavailableReason && facts.failed === 0 && facts.dropped === 0 &&
		facts.pairing !== "pending" && facts.pairing !== "rejected"
	) {
		return { text: "Local & Global enabled", status: "ok", details: [] };
	}
	const details = rowDetails(facts);
	if (facts.storage === "local") return localRow(facts, details);
	if (facts.storage === "both") return bothRow(facts, details);
	return serverRow(facts, details);
}

/** The row of a machine that turned the trace off. */
function offRow(facts: SessionDiagnosticsRowFacts): SessionDiagnosticsRow {
	return {
		text: "off (the trace of the session is disabled)",
		status: "info",
		details: [
			"The session diagnostics are off (PI_SESSION_DIAGNOSTICS=off).",
			"The chain of a decision is not recorded on this machine.",
			...configurationGuidance(facts),
		],
	};
}

/** The details of the row, in the order the owner reads them. */
function rowDetails(facts: SessionDiagnosticsRowFacts): string[] {
	const details: string[] = [];

	if (facts.storage === "local" || facts.storage === "both") {
		if (!facts.archiveWritable) {
			details.push(
				"The local archive of the chain of the decisions is not writable.",
			);
		} else if (emptySession(facts)) {
			// The local leg of an empty session is ready: the archive waits
			// for the first event like every archive does.
			details.push(
				"The local archive is ready: no diagnostic event was recorded yet.",
			);
		} else {
			details.push(
				`The chain of the decisions is written to the local archive (${facts.archived} event(s) so far).`,
			);
		}
	}

	if (facts.storage === "server" || facts.storage === "both") {
		details.push(...remoteLegDetails(facts));
	}

	if (facts.failed > 0) {
		details.push(`${facts.failed} event(s) could not be written to the local archive.`);
	}
	if (facts.dropped > 0) {
		details.push(`${facts.dropped} event(s) were dropped by the retention of the archive.`);
	}

	// Local logging stays healthy; offer optional server setup without a pairing warning.
	if (facts.storage === "local") {
		details.push(
			"To upload to your global logs server, the environment that launches Pi needs:",
			'export PI_SESSION_DIAGNOSTICS="both"',
			'export PI_SESSION_DIAGNOSTICS_URL="{logs_server_url}"',
			"Authentication: set PI_LOG_WEBHOOK_TOKEN or store the token in ~/.pi-harness-runtime/keys/log-ingest-token.txt. Only one is needed.",
			"Restart Pi after configuring its launch environment.",
			"See README.md: Create your own logs server, or copy its setup prompt to your agent.",
		);
	} else if (facts.remoteUnavailableReason) {
		details.push(...pairingDetailsOf(facts));
		details.push(...configurationGuidance(facts));
	} else if (facts.pairing === "pending" || facts.pairing === "rejected") {
		details.push(...pairingDetailsOf(facts));
	}

	return details;
}

/**
 * The details of the remote leg.
 *
 * The current health of the leg decides: a leg that failed once and
 * that recovered is not a failing leg any more, so the counter of the
 * whole session alone would keep a stale warning on the screen.
 */
function remoteLegDetails(facts: SessionDiagnosticsRowFacts): string[] {
	if (facts.remoteUnavailableReason) {
		return [
			`The chain of the decisions is NOT delivered to the server: ${facts.remoteUnavailableReason}.`,
		];
	}

	if (!deliveryFailing(facts)) {
		if (facts.deliveryVerified) {
			return [
				`The chain of the decisions is delivered to the server (${facts.shipped} event(s) so far).`,
			];
		}
		if (batchPending(facts)) {
			return [
				`${facts.spoolDepth} event(s) wait for the acknowledgement of the server.`,
				"The server has not acknowledged yet.",
			];
		}
		if (emptySession(facts) && hasLocalLeg(facts)) {
			// An empty session is not a failed session: the delivery is
			// checked when the first event reaches the queue.
			return [
				"Server delivery will be checked after the first diagnostic event.",
			];
		}
		return ["The chain of the decisions is waiting for the first acknowledgement of the server."];
	}

	const details = [
		`The chain of the decisions is NOT delivered to the server: ${facts.deliveryLastError ?? "the last delivery failed"}.`,
	];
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
	return details;
}

/** True when the remote leg fails now. */
function deliveryFailing(facts: SessionDiagnosticsRowFacts): boolean {
	return facts.deliveryHealthy === false && (facts.deliveryFailed ?? 0) > 0;
}

/**
 * True when a batch waits for the acknowledgement of the server.
 *
 * The queue is temporary storage: a batch that waits for the
 * acknowledgement is a delivery in flight, not a delivery that failed.
 */
function batchPending(facts: SessionDiagnosticsRowFacts): boolean {
	return (facts.spoolDepth ?? 0) > 0;
}

/**
 * True when the session has no diagnostic event yet.
 *
 * A session without an event has nothing to deliver: the row of such a
 * session is not a warning about a server that did not answer, because
 * the server was never asked.
 */
function emptySession(facts: SessionDiagnosticsRowFacts): boolean {
	return (
		facts.recorded === 0 &&
		facts.archived === 0 &&
		facts.shipped === 0 &&
		!batchPending(facts)
	);
}

/**
 * True when the local archive is part of the row.
 *
 * The wording of an empty session names the local archive, so it belongs
 * to the modes that have one.
 */
function hasLocalLeg(facts: SessionDiagnosticsRowFacts): boolean {
	return facts.storage === "local" || facts.storage === "both";
}

/** True when the server has not acknowledged yet. */
function serverPending(facts: SessionDiagnosticsRowFacts): boolean {
	return (
		(facts.storage === "server" || facts.storage === "both") &&
		!facts.deliveryVerified &&
		!deliveryFailing(facts)
	);
}

/** True when the local archive cannot be written. */
function archiveBroken(facts: SessionDiagnosticsRowFacts): boolean {
	return (
		(facts.storage === "local" || facts.storage === "both") &&
		!facts.archiveWritable
	);
}

/** The row of a machine that archives locally. */
function localRow(
	facts: SessionDiagnosticsRowFacts,
	details: string[],
): SessionDiagnosticsRow {
	return {
		text: facts.archiveWritable
			? `local (${facts.recorded} event(s))`
			: "local (the archive is not writable)",
		status: facts.archiveWritable ? "ok" : "warn",
		details,
	};
}

/** The row of a machine that archives locally and delivers. */
function bothRow(
	facts: SessionDiagnosticsRowFacts,
	details: string[],
): SessionDiagnosticsRow {
	const failing = deliveryFailing(facts);
	let text: string;
	if (facts.remoteUnavailableReason) {
		// The remote leg is unavailable: the row says so instead of
		// waiting for an acknowledgement that cannot arrive. The local
		// archive keeps its own state in the details.
		text = "local + server (the server is not available)";
	} else if (failing) {
		text = "local + server (the last delivery failed)";
	} else if (facts.deliveryVerified) {
		text = `local + server (${facts.recorded} event(s))`;
	} else if (batchPending(facts)) {
		text = `local + server (${facts.spoolDepth} event(s) wait for the acknowledgement of the server)`;
	} else if (emptySession(facts)) {
		// An empty, configured session is not a session in trouble: the
		// local archive is ready and the server is asked after the first
		// diagnostic event.
		text = "Local archive ready. Server delivery will be checked after the first diagnostic event.";
	} else {
		text = "local + server (the server has not acknowledged yet)";
	}
	let status: HarnessStatus = "ok";
	if (archiveBroken(facts) || failing || facts.remoteUnavailableReason) {
		status = "warn";
	} else if (serverPending(facts)) status = "wait";
	return { text, status, details };
}

/** The row of a machine that only delivers. */
function serverRow(
	facts: SessionDiagnosticsRowFacts,
	details: string[],
): SessionDiagnosticsRow {
	let text: string;
	if (facts.remoteUnavailableReason) {
		text = "server (not configured)";
	} else if (deliveryFailing(facts)) {
		text = "server (the last delivery failed)";
	} else if (facts.deliveryVerified) {
		text = `server (${facts.shipped} event(s))`;
	} else {
		text = "server (waiting for the first acknowledgement)";
	}
	let status: HarnessStatus = "ok";
	if (facts.remoteUnavailableReason || deliveryFailing(facts)) status = "warn";
	else if (serverPending(facts)) status = "wait";
	return { text, status, details };
}

/**
 * The details of the pairing of this machine.
 *
 * The row names the state and the command that repairs it. It never
 * names a token, a secret, an address or a private path.
 */
function pairingDetailsOf(facts: SessionDiagnosticsRowFacts): string[] {
	switch (facts.pairing) {
		case "paired":
			return ["This machine is paired with a receiver: its credential was verified."];
		case "pending":
			return [
				"A credential of this machine waits for its verification: run `harness-logs status` to see the state.",
			];
		case "rejected":
			return [
				`The receiver refused the last pairing of this machine${
					facts.pairingReason ? `: ${facts.pairingReason}` : ""
				}. The previous credential keeps working.`,
			];
		case "unconfigured":
			return [
				"This machine is not paired with a receiver yet: run `harness-logs pair --endpoint <url> --invitation <secret>` with the secret of an invitation.",
			];
		default:
			return [];
	}
}

/**
 * The guidance of the configuration.
 *
 * The guidance names the variables of the configuration and never their
 * values: a token or an endpoint address must not appear in the startup
 * summary. It also names the storage mode, because an endpoint and a
 * credential alone leave the trace in its default local mode.
 */
function configurationGuidance(facts: SessionDiagnosticsRowFacts): string[] {
	const lines = [
		"PI_SESSION_DIAGNOSTICS selects where the chain goes: off | local | server | both.",
		"A delivery to your own server also needs PI_LOG_WEBHOOK_URL (or PI_SESSION_DIAGNOSTICS_URL) and PI_LOG_WEBHOOK_TOKEN (or the key file log-ingest-token.txt).",
		"The endpoint and the credential alone do not switch the trace to the server: PI_SESSION_DIAGNOSTICS=server or both is the switch.",
	];
	if (facts.pairing === "paired") {
		// A paired machine needs no invitation: it only needs the state.
		lines.push("harness-logs status shows the state of the pairing of this machine.");
	} else {
		lines.push(
			"harness-logs status shows the state of the pairing of this machine; harness-logs pair --endpoint <url> --invitation <secret> pairs it with the secret of an invitation.",
		);
	}
	return lines;
}
