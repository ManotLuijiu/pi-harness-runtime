/**
 * HTTP surface of the log service.
 *
 * The handlers live here (not in the server script) so the whole request
 * path - authentication, size limits, validation, durable acceptance - can
 * be tested over a real socket.
 *
 * Routes:
 *   POST /api/logs              accept a batch (202 after the durable write)
 *   POST /api/logs/query        read-only, tenant scoped metadata query
 *   POST /api/logs/incidents    read-only, tenant scoped incident query
 *   GET  /api/logs/health       queue depth, oldest pending age, failure count
 */

import { appendFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { readBearerToken } from "./credentials.js";
import type { LogIndexStore, LogQueryParams } from "./index-store.js";
import type { IncidentQueryParams } from "./incident-store.js";
import type { LogOutbox } from "./outbox.js";
import type { LogIngestService } from "./service.js";
import {
	pruneLogDirectoryThrottled,
	trimLogFile,
	type ServerRetentionLimits,
} from "./retention.js";

export interface LogHttpOptions {
	service: LogIngestService;
	outbox: LogOutbox;
	index: LogIndexStore;
	/** Largest accepted ingest body. Default 2 MB. */
	maxBodyBytes?: number;
	/** Largest accepted query body. Default 64 KB. */
	maxQueryBytes?: number;
	/**
	 * Directory for a human readable copy of the accepted batches
	 * (`logs-<day>.ndjson`). Optional.
	 */
	localCopyDir?: string;
	/**
	 * The bounds of the archive of the receiver.
	 *
	 * The local copy is a convenience, so it may be pruned: without the
	 * bounds it would grow for ever.
	 */
	limits?: ServerRetentionLimits;
	/**
	 * The interval between two prunes of the archive.
	 *
	 * The prune walks the directory, so it runs at most once per interval.
	 */
	pruneIntervalMs?: number;
}

export type LogHttpHandler = (req: IncomingMessage, res: ServerResponse) => Promise<void>;

function sendJson(res: ServerResponse, status: number, body: unknown): void {
	res.writeHead(status, { "Content-Type": "application/json" });
	res.end(JSON.stringify(body));
}

async function readBody(req: IncomingMessage, maxBytes: number): Promise<Buffer | null> {
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of req) {
		size += (chunk as Buffer).length;
		if (size > maxBytes) return null;
		chunks.push(chunk as Buffer);
	}
	return Buffer.concat(chunks);
}

/**
 * Write a human readable copy of the accepted records next to the other
 * server logs. Best effort: a failing copy never affects the request.
 */
function writeLocalCopy(
	dir: string | undefined,
	payload: unknown,
	limits?: ServerRetentionLimits,
	pruneIntervalMs: number = 60_000,
): void {
	if (!dir) return;
	const records = (payload as { records?: unknown[] }).records;
	if (!Array.isArray(records) || records.length === 0) return;
	try {
		if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
		const day = new Date().toISOString().slice(0, 10);
		const file = join(dir, `logs-${day}.ndjson`);
		appendFileSync(file, `${records.map((record) => JSON.stringify(record)).join("\n")}\n`);
		// The archive of the receiver is bounded like the client spool: the
		// day file is trimmed to the size bound and the old day files expire.
		if (limits) {
			trimLogFile(file, limits.maxFileBytes);
			pruneLogDirectoryThrottled(dir, limits, Date.now(), pruneIntervalMs);
		}
	} catch {
		// The copy is a convenience, not a requirement.
	}
}

/**
 * Build the HTTP handler for the log routes.
 */
export function createLogHttpHandler(options: LogHttpOptions): LogHttpHandler {
	const maxBodyBytes = options.maxBodyBytes ?? 2 * 1024 * 1024;
	const maxQueryBytes = options.maxQueryBytes ?? 64 * 1024;

	return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
		const url = new URL(req.url ?? "/", "http://localhost");
		const token = readBearerToken(req.headers.authorization);

		if (url.pathname === "/api/logs" && req.method === "POST") {
			// Fail closed: without a credential the endpoint does not exist.
			if (!options.service.configured) {
				sendJson(res, 503, { error: "log ingest is not configured", code: "ingest_unconfigured" });
				return;
			}
			if (!options.service.authenticate(token)) {
				sendJson(res, 401, { error: "unauthorized", code: "unauthorized" });
				return;
			}

			const raw = await readBody(req, maxBodyBytes);
			if (!raw) {
				sendJson(res, 413, { error: "payload too large", code: "payload_too_large" });
				return;
			}

			let payload: unknown;
			try {
				payload = JSON.parse(raw.toString());
			} catch {
				sendJson(res, 400, { error: "invalid json", code: "invalid_json" });
				return;
			}

			const result = options.service.ingest(payload, token);
			sendJson(res, result.status, result.body);
			if (result.status === 202) {
				writeLocalCopy(options.localCopyDir, payload, options.limits, options.pruneIntervalMs);
			}
			return;
		}

		if (url.pathname === "/api/logs/query" && req.method === "POST") {
			if (!options.service.configured) {
				sendJson(res, 503, { error: "log ingest is not configured", code: "ingest_unconfigured" });
				return;
			}

			const raw = await readBody(req, maxQueryBytes);
			if (!raw) {
				sendJson(res, 413, { error: "payload too large", code: "payload_too_large" });
				return;
			}

			let params: Partial<LogQueryParams> = {};
			if (raw.length > 0) {
				try {
					params = JSON.parse(raw.toString()) as Partial<LogQueryParams>;
				} catch {
					sendJson(res, 400, { error: "invalid json", code: "invalid_json" });
					return;
				}
			}

			const result = options.service.query(
				{
					installationId: params.installationId,
					sessionId: params.sessionId,
					since: params.since,
					until: params.until,
					levels: params.levels,
					source: params.source,
					event: params.event,
					limit: params.limit,
					cursor: params.cursor,
				},
				token,
			);
			sendJson(res, result.status, result.body);
			return;
		}

		if (url.pathname === "/api/logs/incidents" && req.method === "POST") {
			if (!options.service.configured) {
				sendJson(res, 503, { error: "log ingest is not configured", code: "ingest_unconfigured" });
				return;
			}

			const raw = await readBody(req, maxQueryBytes);
			if (!raw) {
				sendJson(res, 413, { error: "payload too large", code: "payload_too_large" });
				return;
			}

			let params: Partial<IncidentQueryParams> = {};
			if (raw.length > 0) {
				try {
					params = JSON.parse(raw.toString()) as Partial<IncidentQueryParams>;
				} catch {
					sendJson(res, 400, { error: "invalid json", code: "invalid_json" });
					return;
				}
			}

			const result = options.service.queryIncidents(
				{
					severity: params.severity,
					source: params.source,
					event: params.event,
					since: params.since,
					until: params.until,
					limit: params.limit,
				},
				token,
			);
			sendJson(res, result.status, result.body);
			return;
		}

		if (url.pathname === "/api/logs/health" && req.method === "GET") {
			if (!options.service.configured) {
				sendJson(res, 503, { configured: false });
				return;
			}
			if (!options.service.authenticate(token)) {
				sendJson(res, 401, { error: "unauthorized", code: "unauthorized" });
				return;
			}
			sendJson(res, 200, {
				configured: true,
				outbox: options.outbox.stats(),
				// The state of the metadata index. A batch that never reached
				// the index is invisible to the query, so the failure of the
				// write has to be visible somewhere. The report carries the
				// code of the failure and never a path.
				index: options.index.stats(),
			});
			return;
		}

		// The management of the credentials and the pairing. The handler
		// answers the request when it knows the route.
		if (await handleManagementRoutes({ options, req, res, url, token })) return;

		sendJson(res, 404, { error: "not found" });
	};
}

/** What a route of the management needs. */
interface ManagementRouteContext {
	options: LogHttpOptions;
	req: IncomingMessage;
	res: ServerResponse;
	url: URL;
	token: string | undefined;
}

/**
 * The routes of the management of the credentials and of the pairing.
 *
 * Returns true when the request was answered.
 */
async function handleManagementRoutes(context: ManagementRouteContext): Promise<boolean> {
	if (await handleCredentialRoutes(context)) return true;
	if (await handleCredentialActionRoutes(context)) return true;
	if (await handleIndexRoutes(context)) return true;
	return handlePairingRoutes(context);
}

/**
 * The route that repairs the metadata index.
 *
 * The repair reads the durable queue of the receiver, so it needs the
 * admin scope: a machine write token may not rebuild the index of a
 * tenant. The request has no body: the queue is the truth.
 *
 * Returns true when the request was answered.
 */
async function handleIndexRoutes(context: ManagementRouteContext): Promise<boolean> {
	const { options, req, res, url, token } = context;

	if (url.pathname === "/api/logs/admin/rebuild-index" && req.method === "POST") {
		const result = options.service.rebuildIndex(token);
		sendJson(res, result.status, result.body);
		return true;
	}

	return false;
}

/**
 * The routes that issue and that list the credentials.
 *
 * Returns true when the request was answered.
 */
async function handleCredentialRoutes(context: ManagementRouteContext): Promise<boolean> {
	const { options, req, res, url, token } = context;

	if (url.pathname === "/api/logs/credentials" && req.method === "POST") {
		const body = await readJsonBody(req, res, options.maxQueryBytes ?? 64 * 1024);
		if (!body.ok) return true;
		const result = options.service.issueCredential(body.body, token);
		sendJson(res, result.status, result.body);
		return true;
	}

	if (url.pathname === "/api/logs/credentials" && req.method === "GET") {
		const result = options.service.listCredentials(token);
		sendJson(res, result.status, result.body);
		return true;
	}

	return false;
}

/**
 * The routes that revoke and that rotate a credential.
 *
 * Returns true when the request was answered.
 */
async function handleCredentialActionRoutes(context: ManagementRouteContext): Promise<boolean> {
	const { options, req, res, url, token } = context;

	if (url.pathname === "/api/logs/credentials/revoke" && req.method === "POST") {
		const body = await readJsonBody(req, res, options.maxQueryBytes ?? 64 * 1024);
		if (!body.ok) return true;
		const result = options.service.revokeCredential(body.body, token);
		sendJson(res, result.status, result.body);
		return true;
	}

	if (url.pathname === "/api/logs/credentials/rotate" && req.method === "POST") {
		const body = await readJsonBody(req, res, options.maxQueryBytes ?? 64 * 1024);
		if (!body.ok) return true;
		const result = options.service.rotateCredential(body.body, token);
		sendJson(res, result.status, result.body);
		return true;
	}

	return false;
}

/**
 * The routes of the pairing.
 *
 * The invitation is issued by an administrator and redeemed by the
 * machine it is bound to.
 *
 * Returns true when the request was answered.
 */
async function handlePairingRoutes(context: ManagementRouteContext): Promise<boolean> {
	const { options, req, res, url } = context;

	if (url.pathname === "/api/logs/pairing/invitations" && req.method === "POST") {
		const body = await readJsonBody(req, res, options.maxQueryBytes ?? 64 * 1024);
		if (!body.ok) return true;
		const result = options.service.issueInvitation(body.body, context.token);
		sendJson(res, result.status, result.body);
		return true;
	}

	if (url.pathname === "/api/logs/pairing/redeem" && req.method === "POST") {
		const body = await readJsonBody(req, res, options.maxQueryBytes ?? 64 * 1024);
		if (!body.ok) return true;
		// The invitation is the credential of this route, so it does not
		// need a token - but it is rate limited per source, and the
		// source is the peer of the connection.
		const source = req.socket.remoteAddress ?? "unknown";
		const result = options.service.redeemInvitation(body.body, source);
		sendJson(res, result.status, result.body);
		return true;
	}

	return false;
}

/**
 * Read a JSON body.
 *
 * The helper answers the request itself when the body is unusable, so the
 * caller only has to know whether the body arrived.
 */
async function readJsonBody(
	req: IncomingMessage,
	res: ServerResponse,
	maxBytes: number,
): Promise<{ ok: true; body: unknown } | { ok: false }> {
	const raw = await readBody(req, maxBytes);
	if (!raw) {
		sendJson(res, 413, { error: "payload too large", code: "payload_too_large" });
		return { ok: false };
	}
	try {
		return { ok: true, body: JSON.parse(raw.toString()) };
	} catch {
		sendJson(res, 400, { error: "invalid json", code: "invalid_json" });
		return { ok: false };
	}
}
