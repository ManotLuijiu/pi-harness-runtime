/**
 * The probe of the client of the trace of the session.
 *
 * It records one event of the chain with the harness module it is given and
 * prints what the delivery did. The caller owns the environment: the mode,
 * the endpoint, the archive and the spool of the probe live in a temporary
 * directory, and the credential and the installation id come from the key
 * files of the machine.
 *
 * The probe never carries an installation id in the environment: the point
 * of the probe is the fallback of the client, the id of the key file of the
 * machine.
 *
 *   bun probe-client.mjs <path of harness/session-diagnostics.ts>
 */

import { pathToFileURL } from "node:url";

const harness = process.argv[2];
if (!harness) {
	process.stderr.write("the probe needs the path of the harness module\n");
	process.exit(2);
}

// The fallback of the client is what the probe measures, so the variable of
// the machine must not answer it.
delete process.env.PI_LOG_INSTALLATION_ID;

const { recordSessionDiagnostic, sessionDiagnosticsStatus } = await import(
	pathToFileURL(harness).href
);

recordSessionDiagnostic("question.detected", { sessionId: "probe-session" });

/** True when the first attempt of the delivery has settled. */
function settled(status) {
	return status.deliveryVerified === true || (status.deliveryFailed ?? 0) > 0;
}

// The delivery is asynchronous: the probe waits for the attempt with a
// bounded deadline instead of guessing a duration.
const deadline = Date.now() + 20_000;
let status = sessionDiagnosticsStatus();
while (Date.now() < deadline && !settled(status)) {
	await new Promise((resolve) => setTimeout(resolve, 100));
	status = sessionDiagnosticsStatus();
}

process.stdout.write(
	`${JSON.stringify({
		deliveryVerified: status.deliveryVerified === true,
		deliveryHealthy: status.deliveryHealthy === true,
		deliveryFailed: status.deliveryFailed ?? 0,
		shipped: status.shipped ?? 0,
		recorded: status.recorded ?? 0,
		archived: status.archived ?? 0,
		spoolDepth: status.spoolDepth ?? 0,
		lastError: status.lastError ?? "",
	})}\n`,
);
process.exit(0);
