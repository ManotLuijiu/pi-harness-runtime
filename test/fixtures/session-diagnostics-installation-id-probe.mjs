/**
 * The probe of the installation id of the trace.
 *
 * It runs in its own process, because the harness keeps the recorder and
 * the transport as singletons: two cases cannot share one module instance.
 *
 * The caller points HOME at a temporary directory that holds the key files
 * of the machine (the credential and the installation id), and the probe
 * starts a local server that captures the batch, records one event of the
 * chain and prints the installation id of that batch as JSON.
 *
 * The environment of the probe decides the case:
 *   PI_PROBE_INSTALLATION_ID  - the value of PI_LOG_INSTALLATION_ID, when
 *                               the case wants the environment to win. The
 *                               value "unset" means: no variable at all.
 */

import { createServer } from "node:http";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

const wanted = process.env.PI_PROBE_INSTALLATION_ID;
if (wanted && wanted !== "unset") {
	process.env.PI_LOG_INSTALLATION_ID = wanted;
} else {
	delete process.env.PI_LOG_INSTALLATION_ID;
}
process.env.PI_SESSION_DIAGNOSTICS = "both";

/** The batches that the server received. */
const batches = [];

const server = createServer((request, response) => {
	const chunks = [];
	request.on("data", (chunk) => chunks.push(chunk));
	request.on("end", () => {
		const body = Buffer.concat(chunks).toString("utf8");
		let parsed = {};
		try {
			parsed = JSON.parse(body);
		} catch {
			parsed = {};
		}
		batches.push(parsed);
		response.writeHead(202, { "content-type": "application/json" });
		response.end(
			JSON.stringify({
				batchId: parsed.batchId,
				queued: true,
				accepted: Array.isArray(parsed.records) ? parsed.records.length : 0,
			}),
		);
	});
});

await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const address = server.address();
process.env.PI_SESSION_DIAGNOSTICS_URL = `http://127.0.0.1:${address.port}/api/logs`;

const { recordSessionDiagnostic } = await import("../../harness/session-diagnostics.ts");
recordSessionDiagnostic("question.detected", { sessionId: "probe-session" });

// The delivery is asynchronous: the probe waits for the batch with a
// bounded deadline instead of guessing a duration.
const deadline = Date.now() + 10_000;
while (batches.length === 0 && Date.now() < deadline) {
	await new Promise((resolve) => setTimeout(resolve, 25));
}
server.close();

const batch = batches[0] ?? {};
process.stdout.write(
	`${JSON.stringify({
		installationId: batch.installationId ?? null,
		batchId: batch.batchId ?? null,
		records: Array.isArray(batch.records) ? batch.records.length : 0,
		delivered: batches.length > 0,
	})}\n`,
);
process.exit(0);
