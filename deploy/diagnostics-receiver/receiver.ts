/**
 * The receiver of the centralized application logs for the target server.
 *
 * It is the receiver that the repository ships, built from the commit that
 * carries the repair of the duplicate views (`c855e864`) and the repair of
 * the order of the tool budget (`412a01ec`): the deployed code is the code
 * of the repository, not a copy of it.
 *
 * The receiver runs as its own process on its own loopback port, so the
 * production webhook server on 8443 is not touched and no root is needed.
 * The durable outbox, the metadata index and the derived incidents live
 * under ~/.pi-harness-runtime/logs, exactly like the production paths.
 *
 * The archive to Cloudflare R2 is not uploaded from here: the target has no
 * R2 credentials, so the accepted batches stay in the durable outbox until
 * the R2 credentials are provisioned. The ingest path is complete without
 * them - a batch is durable before the endpoint answers 202.
 */
import { createServer } from "node:http";
import { join } from "node:path";
import { homedir } from "node:os";

/**
 * The shipped components of the receiver.
 *
 * The import is resolved at RUNTIME, because the deployment vendors the
 * built package next to this file, while the repository keeps the same
 * components in its own tracked build. The type-only query below gives the
 * components their types without a runtime dependency on the path of the
 * repository: it is erased when this file is compiled.
 */
type LoggingServer = typeof import("../../packages/logging/dist/server/index.js");
const ENTRY = process.env.LOG_RECEIVER_ENTRY ?? "./vendor/logging/dist/server/index.js";
const {
	IncidentStore,
	LogCredentialStore,
	LogIndexStore,
	LogIngestService,
	LogOutbox,
	createLogHttpHandler,
} = (await import(ENTRY)) as LoggingServer;

/** Writes a line of the boot report of the receiver. */
function report(line: string): void {
	process.stdout.write(`[LogIngest] ${line}\n`);
}

const HOME = homedir();
const PORT = Number.parseInt(process.env.PORT || "18099", 10);
const HOST = process.env.HOST || "127.0.0.1";

/** The human readable copy of the accepted batches. */
const LOG_INGEST_DIR = join(HOME, ".pi-harness-runtime", "logs", "inbound");
/** The durable queue of the accepted batches. */
const LOG_OUTBOX_DIR = join(HOME, ".pi-harness-runtime", "logs", "outbox");
/** The metadata index that the query endpoint reads. */
const LOG_INDEX_DIR = join(HOME, ".pi-harness-runtime", "logs", "index");
/** The derived incidents, one file per tenant and day. */
const LOG_INCIDENT_DIR = join(HOME, ".pi-harness-runtime", "logs", "incidents");

/**
 * The credential store decides whether the endpoint exists at all: without a
 * credential the endpoint refuses every write (fail closed) instead of
 * accepting anonymous batches.
 */
const credentials = LogCredentialStore.load();
const outbox = new LogOutbox({ dir: LOG_OUTBOX_DIR });
const index = new LogIndexStore({ dir: LOG_INDEX_DIR });
const incidents = new IncidentStore({ dir: LOG_INCIDENT_DIR });
const service = new LogIngestService({
	credentials,
	outbox,
	index,
	incidents,
});
const handler = createLogHttpHandler({
	service,
	outbox,
	index,
	localCopyDir: LOG_INGEST_DIR,
});

const server = createServer((req, res) => {
	handler(req, res).catch(() => {
		res.writeHead(500, { "Content-Type": "application/json" });
		res.end(JSON.stringify({ error: "the request could not be handled" }));
	});
});

server.listen(PORT, HOST, () => {
	const stats = outbox.stats();
	report(`the receiver listens on http://${HOST}:${PORT}`);
	report(
		`configured=${service.configured} tenant=${process.env.LOG_INGEST_TENANT || "default"}`,
	);
	report(
		`outbox at ${LOG_OUTBOX_DIR} (${stats.pending} pending, ${stats.failures} failures)`,
	);
	if (!service.configured) {
		process.stderr.write(
			"[LogIngest] no ingest credential configured - every write is refused\n",
		);
	}
});

const shutdown = (): void => {
	server.close();
	process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
