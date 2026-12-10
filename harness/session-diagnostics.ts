/**
 * The session diagnostics runtime of the harness.
 *
 * This module owns the process-wide recorder of the trace and the seams
 * that the rest of the harness uses:
 *
 *   recordSessionDiagnostic(event, options)  - the write path
 *   sessionDiagnosticsStatus()               - the status of the row
 *   inspectSessionDiagnostics(filters)       - the read path
 *
 * The module is deliberately thin. The contract, the policy, the recorder
 * and the transport live in the logging package; this module only owns the
 * singleton and knows how the harness reaches it.
 *
 * Two rules that the module keeps:
 *
 *   1. Nothing leaves the machine that the policy did not allow. The
 *      policy decides, the recorder redacts, and this module adds no
 *      path of its own.
 *   2. A failure of the diagnostics never breaks the work of the agent.
 *      Every entry point swallows its own failure.
 */

import {
	archiveGaps,
	archiveIsWritable,
	readPairingState,
	readSessionArchive,
	resolveInstallationId,
	resolveSessionDiagnosticsConfig,
	SessionDiagnosticsRecorder,
	SessionDiagnosticsTransport,
	resolveSessionDiagnosticsEndpoint,
	type SessionDiagnosticEvent,
	type SessionDiagnosticEventName,
	type SessionDiagnosticFields,
	type SessionDiagnosticInput,
	type SessionDiagnosticsConfig,
} from "../packages/logging/dist/index.js";
import {
	sessionDiagnosticsExportDocument,
	type SessionDiagnosticsExport,
	type SessionDiagnosticsFilters,
} from "./session-diagnostics-report.ts";
import { buildProviderFailureDiagnostic } from "./provider-failure-diagnostic.ts";
import { captureFailure } from "./provider-failure-capture.ts";
import type { ProviderFailureCapture } from "./provider-failure-capture.ts";
import { noteDiagnosticEvent } from "./session-diagnostic-event-tracker.ts";

/** The producer of the trace of the harness. */
export const HARNESS_DIAGNOSTICS_PRODUCER = "harness";

let recorder: SessionDiagnosticsRecorder | undefined;
let transport: SessionDiagnosticsTransport | undefined;
let config: SessionDiagnosticsConfig | undefined;
let remoteReason: string | undefined;

/**
 * The listener of a change of the delivery state.
 *
 * The startup row of the trace has to learn that the server acknowledged
 * a batch, and the acknowledgement arrives long after the row was
 * written. The listener is the seam: the row asks for it, the recorder
 * calls it, and nobody polls.
 */
let deliveryListener: (() => void) | undefined;

/**
 * Register the listener of a change of the delivery state.
 *
 * The listener is called after every delivery attempt, so it sees the
 * first acknowledgement as well as a later failure.
 */
export function setSessionDiagnosticsDeliveryListener(
	listener: (() => void) | undefined,
): void {
	deliveryListener = listener;
}

/**
 * Tell the listener that the delivery state may have changed.
 *
 * The call is best effort: a listener that throws must not break the
 * delivery it observes.
 */
function notifyDeliveryListener(): void {
	try {
		deliveryListener?.();
	} catch {
		// The listener is an observer: its failure is its own.
	}
}

/**
 * Build the recorder of the trace.
 *
 * The remote leg is created only when the policy allows a remote delivery
 * AND an endpoint with a credential is configured. A configured policy
 * without an endpoint is reported, never silently downgraded.
 */
function ensureRecorder(): SessionDiagnosticsRecorder {
	if (recorder) return recorder;
	config = resolveSessionDiagnosticsConfig();
	remoteReason = undefined;

	// The installation id is a fact that the ingest schema validates: it
	// wants 8 to 64 characters. The literal "unknown" was 7, so every
	// batch of the trace was refused with 400 and no trace ever left the
	// machine. The id of the machine is already stored in its key file, and
	// the log pipeline reads it from there (config.ts). The environment
	// still wins, so a deployment that names its own id keeps it.
	//
	// The id is resolved once and given to the transport and to the
	// recorder, so the batch on the wire and the events in the local
	// archive never disagree about the machine they come from.
	const installationId =
		process.env.PI_LOG_INSTALLATION_ID ?? resolveInstallationId();

	let ship: ((event: SessionDiagnosticEvent) => void) | undefined;
	if (config.remoteEnabled) {
		const endpoint = resolveSessionDiagnosticsEndpoint({});
		if (endpoint.url && endpoint.token) {
			transport = new SessionDiagnosticsTransport({
				url: endpoint.url,
				token: endpoint.token,
				installationId,
				appVersion: process.env.PI_LOG_APP_VERSION,
				// The spool is the temporary home of the events that the
				// server has not acknowledged. It is bounded, and it is
				// disclosed in the status.
				spoolDir: config.spoolDir,
				maxSpoolEvents: config.maxSpoolEvents,
				// The row of the startup has to learn about a recovery
				// that happens without an event of the agent, so the
				// transport tells the listener after EVERY attempt.
				onStateChange: notifyDeliveryListener,
			});
			// The events that waited for a receiver that was down go
			// out as soon as the process starts again: a chain that is
			// still waiting when the session ends would never arrive.
			void transport.send([]).catch(() => undefined);
			ship = (event) => {
				// The delivery is asynchronous: the work of the agent
				// never waits for the network. The listener is told when
				// the attempt is over, so the startup row can learn that
				// the server answered.
				void transport
					?.send([event])
					.catch(() => undefined)
					.finally(() => notifyDeliveryListener());
			};
		} else {
			remoteReason = endpoint.reason ?? "the remote delivery is not configured";
		}
	}

	recorder = new SessionDiagnosticsRecorder({
		config,
		installationId,
		appVersion: process.env.PI_LOG_APP_VERSION,
		ship,
	});
	return recorder;
}

/**
 * Stop the transport of the trace.
 *
 * The disposal cancels the armed automatic retry: a session that ends
 * does not leave a timer behind that would send the queue of a session
 * that is over. The queue itself stays on the disk, so the next process
 * continues it.
 */
export function disposeSessionDiagnostics(): void {
	try {
		transport?.dispose();
	} catch {
		// The disposal of the diagnostics never breaks the shutdown.
	}
}

/**
 * Record one event of the trace.
 *
 * Never throws: a failure of the diagnostics must never break the work of
 * the agent.
 */
export function recordSessionDiagnostic(
	event: SessionDiagnosticEventName,
	options: {
		sessionId: string;
		requestId?: string;
		questionId?: string;
		actionId?: string;
		fields?: SessionDiagnosticFields;
	} = { sessionId: "unknown" },
): SessionDiagnosticEvent | undefined {
	try {
		const active = ensureRecorder();
		const input: SessionDiagnosticInput = {
			event,
			producer: HARNESS_DIAGNOSTICS_PRODUCER,
			sessionId: options.sessionId,
			fields: options.fields ?? {},
		};
		if (options.requestId) input.requestId = options.requestId;
		if (options.questionId) input.questionId = options.questionId;
		if (options.actionId) input.actionId = options.actionId;
		const recorded = active.record(input);
		// The chain remembers its own last link: a failure that arrives
		// later has to know what the harness had observed before it. The
		// tracker keeps the NAME of the link and nothing else, and the
		// failure of a provider never becomes the context of a failure.
		if (recorded) noteDiagnosticEvent(options.sessionId, event);
		return recorded;
	} catch {
		return undefined;
	}
}

/**
 * Record a failure of a boundary the harness owns.
 *
 * The provider boundary of Pi hands over the MESSAGE of an error and
 * never its stack, so the record of a failure of a provider carries a
 * text and claims no frame. A boundary that the harness owns receives a
 * real Error, so the stack exists and the function that threw can be
 * named: the record then says that its evidence is a stack and carries
 * the sanitized frames.
 *
 * The two evidence kinds never mix in one record: a text is never read as
 * if it were a stack, and a stack is never claimed where only a text
 * exists. The site of the failure is the frame that named it, so a reader
 * of the archive sees the component that failed.
 *
 * Nothing here ever throws: a failure of the diagnostics must never break
 * the work of the agent.
 */
export function recordHarnessFailureDiagnostic(options: {
	sessionId: string;
	error: unknown;
}): SessionDiagnosticEvent | undefined {
	try {
		const capture = captureFailure(options.error);
		if (!capture) return undefined;
		return recordProviderFailureDiagnostic({
			sessionId: options.sessionId,
			capture,
		});
	} catch {
		return undefined;
	}
}

/**
 * Record the failure of a provider.
 *
 * The boundary of the provider hands over the TEXT of the error and never
 * its stack, so the record says `text` and never claims a frame. The
 * context of the failure is the last link of the chain that was written
 * before the failure arrived, and it is read before the failure is
 * written: a failure never describes itself.
 *
 * Nothing here ever throws: a failure of the diagnostics must never break
 * the work of the agent.
 */
export function recordProviderFailureDiagnostic(options: {
	sessionId: string;
	text?: string;
	capture?: ProviderFailureCapture;
}): SessionDiagnosticEvent | undefined {
	try {
		const diagnostic = buildProviderFailureDiagnostic(options);
		if (!diagnostic) return undefined;
		const fields: SessionDiagnosticFields = diagnostic.fields;
		return recordSessionDiagnostic(diagnostic.event, {
			sessionId: options.sessionId,
			fields,
		});
	} catch {
		return undefined;
	}
}

/**
 * The status of the trace.
 *
 * The status names the facts apart: the storage mode, whether the local
 * archive can be written, and whether the server has confirmed a
 * delivery. A configured endpoint is not a delivery, so the last fact
 * stays false until the server answered.
 */
export interface SessionDiagnosticsStatus {
	/** The storage mode. */
	storage: SessionDiagnosticsConfig["storage"];
	/** Whether the local archive is writable. */
	archiveWritable: boolean;
	/** The directory of the local archive, when there is one. */
	archiveDir?: string;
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
	 * health of the leg are two facts: a leg that was delivered once and
	 * that fails now has to report the failure, not the old success.
	 */
	deliveryHealthy?: boolean;
	/**
	 * The number of the deliveries that failed.
	 *
	 * The counter of the transport, not the counter of the recorder: the
	 * recorder counts the events whose WRITE failed, the transport counts
	 * the attempts that the server refused.
	 */
	deliveryFailed?: number;
	/** The time of the last delivery attempt. */
	deliveryLastAttemptAt?: string;
	/**
	 * The time of the next automatic retry, when one is armed.
	 *
	 * The fact is the truth of the queue: an armed retry means that the
	 * queue goes out again even if the session stays quiet.
	 */
	deliveryNextRetryAt?: string;
	/** The time of the last acknowledgement. */
	lastAcknowledgedAt?: string;
	/** The reason of the last failure. */
	lastError?: string;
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
	/** The code of the last rejected pairing. */
	pairingReason?: string;
	/** The notes of the configuration. */
	notes: string[];
	/**
	 * The number of events that wait in the retry spool.
	 *
	 * The spool is temporary storage, not an archive: a user has to be
	 * able to see it.
	 */
	spoolDepth?: number;
	/**
	 * The number of events that the spool had to drop.
	 */
	spoolDropped?: number;
	/**
	 * The age of the oldest event in the spool.
	 */
	spoolOldestAgeMs?: number;
}

/** The status of the trace. */
export function sessionDiagnosticsStatus(): SessionDiagnosticsStatus {
	try {
		const active = ensureRecorder();
		const resolved = active.getConfig();
		const counters = active.getCounters();
		const delivery = transport?.getState();
		const status: SessionDiagnosticsStatus = {
			storage: resolved.storage,
			archiveWritable: false,
			recorded: counters.recorded,
			archived: counters.archived,
			shipped: counters.shipped,
			failed: counters.failed,
			dropped: counters.dropped,
			deliveryVerified: delivery?.verified ?? false,
			deliveryHealthy: delivery?.healthy ?? false,
			deliveryFailed: delivery?.failed ?? 0,
			notes: resolved.notes,
		};
		if (resolved.archiveDir) {
			status.archiveDir = resolved.archiveDir;
			status.archiveWritable = archiveIsWritableSafe(resolved.archiveDir);
		}
		if (delivery?.lastAcknowledgedAt) status.lastAcknowledgedAt = delivery.lastAcknowledgedAt;
		if (delivery?.lastAttemptAt) status.deliveryLastAttemptAt = delivery.lastAttemptAt;
		if (delivery?.nextRetryAt) status.deliveryNextRetryAt = delivery.nextRetryAt;
		if (delivery?.lastError) status.lastError = delivery.lastError;
		if (remoteReason) status.remoteUnavailableReason = remoteReason;
		const pairing = pairingStateSafe();
		if (pairing) {
			status.pairing = pairing.state;
			if (pairing.reason) status.pairingReason = pairing.reason;
		}
		if (delivery) {
			status.spoolDepth = delivery.spoolDepth;
			status.spoolDropped = delivery.spoolDropped;
			status.spoolOldestAgeMs = delivery.spoolOldestAgeMs;
		}
		return status;
	} catch {
		return {
			storage: "off",
			archiveWritable: false,
			recorded: 0,
			archived: 0,
			shipped: 0,
			failed: 0,
			dropped: 0,
			deliveryVerified: false,
			notes: ["the session diagnostics are unavailable"],
		};
	}
}

/**
 * The state of the pairing of this machine.
 *
 * It is read from the files of the pairing, and a failure of the read
 * never breaks the diagnostics: the row then knows nothing about a
 * pairing instead of claiming a state it did not measure.
 *
 * A rejected pairing is reported before a working credential, because
 * the owner has to know that the last attempt failed even when the
 * previous credential still delivers.
 */
function pairingStateSafe():
	| { state: "paired" | "pending" | "rejected" | "unconfigured"; reason?: string }
	| undefined {
	try {
		const pairing = readPairingState();
		if (pairing.lastOutcome === "failed") {
			return {
				state: "rejected",
				...(pairing.lastCode ? { reason: pairing.lastCode } : {}),
			};
		}
		if (pairing.hasPendingToken) return { state: "pending" };
		if (pairing.hasToken && pairing.endpoint) return { state: "paired" };
		return { state: "unconfigured" };
	} catch {
		return undefined;
	}
}

function archiveIsWritableSafe(dir: string): boolean {
	try {
		return archiveIsWritable(dir);
	} catch {
		return false;
	}
}

/**
 * The events of the local archive that match the filters.
 *
 * The read path is the mirror of the write path: the same filters, the
 * same redaction, the same shape of event.
 */
export function inspectSessionDiagnostics(
	filters: SessionDiagnosticsFilters = {},
): { events: SessionDiagnosticEvent[]; gaps: { sessionId: string; from: number; to: number }[] } {
	try {
		const active = ensureRecorder();
		const dir = active.getConfig().archiveDir;
		if (!dir) return { events: [], gaps: [] };
		const events = readSessionArchive(dir, filters);
		return { events, gaps: archiveGaps(events) };
	} catch {
		return { events: [], gaps: [] };
	}
}

/**
 * The export of a chain of the trace.
 *
 * The export is a structured, sanitized document: the events with their
 * fields, the intervals that are missing, and the limits that shaped the
 * archive. It is NOT the raw archive: an owner shares the export, not
 * the file of the session.
 *
 * The export is bounded: a chain of a long session must not become a
 * file that nobody can read.
 */
export function exportSessionDiagnostics(
	filters: SessionDiagnosticsFilters = {},
	options: { maxEvents?: number } = {},
): SessionDiagnosticsExport | undefined {
	try {
		const active = ensureRecorder();
		const dir = active.getConfig().archiveDir;
		if (!dir) return undefined;
		const limit = options.maxEvents ?? 2000;
		const events = readSessionArchive(dir, { ...filters, limit });
		return sessionDiagnosticsExportDocument(events, archiveGaps(events), {
			...filters,
			limit,
		});
	} catch {
		return undefined;
	}
}
