/**
 * The pairing client of a machine.
 *
 * The client is the half of the handshake that runs on the machine of the
 * owner. It does four things, in this order:
 *
 *   1. It checks the endpoint that the owner selected. A remote endpoint
 *      has to be HTTPS; a loopback endpoint may be plain HTTP, because it
 *      is the receiver of the same machine. A redirect is never followed:
 *      the credential of the redemption must not travel to another origin.
 *   2. It redeems the invitation. The plaintext of the issued credential
 *      travels in this response and nowhere else.
 *   3. It verifies the pairing with the NEW credential: the authenticated
 *      health route and a harmless identified test batch with a durable
 *      acknowledgement. An optional read credential adds the authorized
 *      read-back.
 *   4. It persists the credential, and only then.
 *
 * The order of the last two steps is the rule that protects a working
 * installation: a credential that was not verified never replaces the
 * credential that works. The token of an interrupted pairing is kept in a
 * pending file, so the pairing can be resumed without losing it, and it
 * is promoted to the active file only after the verification.
 *
 * The client never prints a token, a secret or a private address: the
 * report names the state and the reason of a failure.
 */

import { isPlainObject } from "./ingest/schema.js";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/** The name of the file that holds the active credential. */
export const LOG_INGEST_TOKEN_FILE = "log-ingest-token.txt";
/** The name of the file that holds a credential that is not verified yet. */
export const LOG_INGEST_PENDING_TOKEN_FILE = "log-ingest-token.pending.txt";
/** The name of the file that holds the selected endpoint. */
export const LOG_INGEST_ENDPOINT_FILE = "log-ingest-endpoint.txt";
/** The name of the file that holds the outcome of the last pairing. */
export const LOG_INGEST_PAIRING_STATUS_FILE = "log-ingest-pairing-status.json";

/** The event of the harmless test batch of the verification. */
export const PAIRING_PROBE_EVENT = "harness.session-diagnostics.pairing";

export interface PairingClientOptions {
	/** The endpoint of the receiver that the owner selected. */
	endpoint: string;
	/** The secret of the invitation. */
	invitation: string;
	/** The installation id of this machine. */
	installationId: string;
	/** The directory holding the key files. */
	keysDir?: string;
	/** The fetch implementation (tests). */
	fetchImpl?: typeof fetch;
	/** The timeout of one request, in milliseconds. */
	requestTimeoutMs?: number;
	/**
	 * A read credential of the owner, for the authorized read-back.
	 *
	 * It is optional: the machine credential of a paired machine may
	 * write and not read, and the report says so instead of pretending
	 * that a read-back happened.
	 */
	readToken?: string;
	/** The clock (tests). */
	now?: () => number;
}

/** The state of a pairing. */
export type PairingOutcome = "paired" | "verified" | "failed";

export interface PairingReport {
	/** The state of the pairing. */
	outcome: PairingOutcome;
	/** A summary for the owner. It never holds a secret. */
	detail: string;
	/** The endpoint that was verified. */
	endpoint?: string;
	/** The id of the issued credential. */
	credentialId?: string;
	/** The tenant of the issued credential. */
	tenantId?: string;
	/** The code of the failure, when the pairing failed. */
	code?: string;
	/**
	 * True when the credential was persisted.
	 *
	 * A pairing that failed keeps the previous credential untouched, so
	 * this is false and the previous credential still works.
	 */
	persisted: boolean;
	/** True when the read-back was not possible. */
	readBackSkipped?: boolean;
}

/** The paths of the pairing of a machine. */
export interface PairingPaths {
	keysDir: string;
	tokenPath: string;
	pendingPath: string;
	endpointPath: string;
	statusPath: string;
}

/** The paths of the pairing, derived from the home of the user. */
export function pairingPaths(keysDir?: string): PairingPaths {
	const dir = keysDir ?? join(homedir(), ".pi-harness-runtime", "keys");
	return {
		keysDir: dir,
		tokenPath: join(dir, LOG_INGEST_TOKEN_FILE),
		pendingPath: join(dir, LOG_INGEST_PENDING_TOKEN_FILE),
		endpointPath: join(dir, LOG_INGEST_ENDPOINT_FILE),
		statusPath: join(dir, LOG_INGEST_PAIRING_STATUS_FILE),
	};
}

/**
 * True when the host of an endpoint is the machine itself.
 *
 * A loopback receiver may speak plain HTTP: it never leaves the machine.
 */
export function isLoopbackEndpoint(endpoint: string): boolean {
	let url: URL;
	try {
		url = new URL(endpoint);
	} catch {
		return false;
	}
	const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
	return host === "localhost" || host === "127.0.0.1" || host === "::1" || host.startsWith("127.");
}

/**
 * Check the endpoint that the owner selected.
 *
 * The rules are strict on purpose: a remote receiver has to be HTTPS, so
 * the credential of the redemption travels in an encrypted channel, and a
 * loopback receiver may be plain HTTP.
 */
export function checkPairingEndpoint(endpoint: string): { ok: true; url: URL } | { ok: false; code: string; detail: string } {
	let url: URL;
	try {
		url = new URL(endpoint);
	} catch {
		return { ok: false, code: "invalid_endpoint", detail: "the endpoint is not a valid URL" };
	}
	if (url.protocol !== "https:" && url.protocol !== "http:") {
		return {
			ok: false,
			code: "invalid_endpoint",
			detail: "the endpoint must be an http or https URL",
		};
	}
	if (url.protocol === "http:" && !isLoopbackEndpoint(endpoint)) {
		return {
			ok: false,
			code: "insecure_endpoint",
			detail: "a remote receiver needs https; only a loopback receiver may use http",
		};
	}
	if (url.search || url.hash) {
		return {
			ok: false,
			code: "invalid_endpoint",
			detail: "the endpoint must not carry a query string or a fragment",
		};
	}
	return { ok: true, url };
}

/** Write a file atomically, with the mode 600. */
function writeSecret(path: string, value: string): void {
	mkdirSync(dirname(path), { recursive: true });
	const temporary = `${path}.tmp-${process.pid}-${Date.now()}`;
	writeFileSync(temporary, `${value.trim()}\n`, { mode: 0o600 });
	chmodSync(temporary, 0o600);
	renameSync(temporary, path);
	chmodSync(path, 0o600);
}

/**
 * The state of the pairing of this machine.
 *
 * It is what the startup row shows: whether a credential is there, which
 * endpoint is selected and whether a credential waits for its verification.
 */
export interface PairingState {
	/** True when a credential is stored. */
	hasToken: boolean;
	/** True when a credential waits for its verification. */
	hasPendingToken: boolean;
	/** The selected endpoint. It is never logged. */
	endpoint?: string;
	/** The mode of the file of the credential. */
	tokenMode?: string;
	/** The outcome of the last pairing attempt, when there was one. */
	lastOutcome?: "paired" | "verified" | "failed";
	/** The code of the last failed pairing. */
	lastCode?: string;
}

/** The status of the last pairing attempt, as it is stored. */
interface PairingStatusFile {
	outcome?: "paired" | "verified" | "failed";
	code?: string;
	at?: string;
}

/**
 * Write the outcome of the last pairing.
 *
 * The file holds the state and the code of the failure, never a token,
 * a secret or an address: the startup row reads it.
 */
function writePairingStatus(
	path: string,
	report: PairingReport,
	at: number,
): void {
	const status: PairingStatusFile = {
		outcome: report.outcome,
		...(report.code ? { code: report.code } : {}),
		at: new Date(at).toISOString(),
	};
	try {
		writeSecret(path, JSON.stringify(status));
	} catch {
		// The status is a convenience: a pairing that worked or that
		// failed is decided by the credential, not by this file.
	}
}

/** Read the state of the pairing of this machine. */
export function readPairingState(keysDir?: string): PairingState {
	const paths = pairingPaths(keysDir);
	const state: PairingState = {
		hasToken: existsSync(paths.tokenPath),
		hasPendingToken: existsSync(paths.pendingPath),
	};
	try {
		if (existsSync(paths.endpointPath)) {
			const endpoint = readFileSync(paths.endpointPath, "utf8").trim();
			if (endpoint) state.endpoint = endpoint;
		}
	} catch {
		// The endpoint is optional metadata.
	}
	try {
		if (existsSync(paths.statusPath)) {
			const parsed = JSON.parse(readFileSync(paths.statusPath, "utf8")) as PairingStatusFile;
			const outcome = parsed?.outcome;
			if (outcome === "paired" || outcome === "verified" || outcome === "failed") {
				state.lastOutcome = outcome;
			}
			if (typeof parsed?.code === "string") state.lastCode = parsed.code;
		}
	} catch {
		// The status of the last attempt is optional metadata.
	}
	return state;
}

/**
 * The endpoint of the receiver, from the durable configuration.
 *
 * The environment of the running process wins, because an explicit
 * setting of the user is the stronger statement. The file is the durable
 * selection of a paired machine: a shell export in another terminal does
 * not configure a running Pi.
 */
export function readConfiguredEndpoint(keysDir?: string): string | undefined {
	try {
		const path = pairingPaths(keysDir).endpointPath;
		if (!existsSync(path)) return undefined;
		const endpoint = readFileSync(path, "utf8").trim();
		return endpoint.length > 0 ? endpoint : undefined;
	} catch {
		return undefined;
	}
}

/** The body of the redemption, as it comes off the wire. */
interface RedeemedCredential {
	credentialId?: string;
	tenantId?: string;
	installationId?: string;
	scopes?: string[];
	token?: string;
}

/**
 * Decode the body of the redemption.
 *
 * The wire is the boundary: the value is decoded once, and the rest of
 * the flow works with the decoded shape.
 */
function decodeRedeemedCredential(value: unknown): RedeemedCredential {
	if (!isPlainObject(value)) return {};
	const decoded: RedeemedCredential = {};
	if (typeof value.credentialId === "string") decoded.credentialId = value.credentialId;
	if (typeof value.tenantId === "string") decoded.tenantId = value.tenantId;
	if (typeof value.installationId === "string") decoded.installationId = value.installationId;
	if (typeof value.token === "string") decoded.token = value.token;
	if (Array.isArray(value.scopes)) {
		decoded.scopes = value.scopes.filter((scope): scope is string => typeof scope === "string");
	}
	return decoded;
}

/** The body of an error of the receiver. */
interface ReceiverError {
	error?: string;
	code?: string;
}

/** Decode the body of an error of the receiver. */
function decodeReceiverError(value: unknown): ReceiverError {
	if (!isPlainObject(value)) return {};
	const decoded: ReceiverError = {};
	if (typeof value.error === "string") decoded.error = value.error;
	if (typeof value.code === "string") decoded.code = value.code;
	return decoded;
}

/** The body of the read-back of the query route. */
interface QueryBody {
	entries?: { batchId?: unknown }[];
}

/** Decode the body of the read-back of the query route. */
function decodeQueryBody(value: unknown): QueryBody {
	if (!isPlainObject(value)) return {};
	if (!Array.isArray(value.entries)) return {};
	return { entries: value.entries as { batchId?: unknown }[] };
}

/**
 * Pair this machine with the receiver that the owner selected.
 *
 * The function never throws for an ordinary failure: it returns a report
 * that names the state and the reason.
 */
export async function pairWithReceiver(options: PairingClientOptions): Promise<PairingReport> {
	const report = await runPairing(options);
	writePairingStatus(
		pairingPaths(options.keysDir).statusPath,
		report,
		(options.now ?? Date.now)(),
	);
	return report;
}

/**
 * Run the pairing.
 *
 * The outcome is reported to the caller; the state of the last attempt
 * is written next to it, so the startup row can tell a rejected pairing
 * from a machine that never paired.
 */
async function runPairing(options: PairingClientOptions): Promise<PairingReport> {
	const paths = pairingPaths(options.keysDir);
	const now = options.now ?? Date.now;

	const endpoint = checkPairingEndpoint(options.endpoint);
	if (!endpoint.ok) {
		return { outcome: "failed", detail: endpoint.detail, code: endpoint.code, persisted: false };
	}
	const base = endpoint.url.toString().replace(/\/+$/, "");
	const fetchImpl = options.fetchImpl ?? globalThis.fetch;
	if (typeof fetchImpl !== "function") {
		return {
			outcome: "failed",
			detail: "no fetch implementation is available",
			code: "no_fetch",
			persisted: false,
		};
	}

	// 1. Redeem the invitation. The invitation is the credential of this
	//    route, so no other credential travels to the receiver.
	const redeemed = await redeemInvitation(base, options, fetchImpl);
	if (!redeemed.ok) return redeemed.report;

	const token = redeemed.credential.token ?? "";
	const credentialId = redeemed.credential.credentialId;
	const tenantId = redeemed.credential.tenantId;
	if (!token) {
		return {
			outcome: "failed",
			detail: "the receiver did not issue a credential",
			code: "no_credential",
			persisted: false,
		};
	}

	// 2. Keep the token before the verification, so an interrupted
	//    pairing does not lose it. The file is private and it is
	//    promoted to the active file only after the verification.
	try {
		writeSecret(paths.pendingPath, token);
	} catch {
		return {
			outcome: "failed",
			detail: "the issued credential could not be stored privately",
			code: "persist_failed",
			persisted: false,
			credentialId,
			tenantId,
		};
	}

	// 3. Verify the pairing with the new credential.
	const verification = await verifyPairing({
		base,
		token,
		installationId: options.installationId,
		readToken: options.readToken,
		fetchImpl,
		timeoutMs: options.requestTimeoutMs,
		now,
	});

	if (!verification.ok) {
		return {
			outcome: "failed",
			detail: verification.detail,
			code: verification.code,
			persisted: false,
			credentialId,
			tenantId,
			endpoint: base,
			readBackSkipped: verification.readBackSkipped,
		};
	}

	// 4. The pairing works: promote the credential and the endpoint.
	try {
		writeSecret(paths.tokenPath, token);
		writeSecret(paths.endpointPath, base);
		rmSync(paths.pendingPath, { force: true });
	} catch {
		return {
			outcome: "failed",
			detail: "the verified credential could not be stored privately",
			code: "persist_failed",
			persisted: false,
			credentialId,
			tenantId,
		};
	}

	return {
		outcome: verification.readBackSkipped ? "paired" : "verified",
		detail: verification.readBackSkipped
			? "the receiver acknowledged the pairing; no read credential was available for the read-back"
			: "the receiver acknowledged the pairing and the test batch is readable",
		persisted: true,
		credentialId,
		tenantId,
		endpoint: base,
		readBackSkipped: verification.readBackSkipped,
	};
}

/** The outcome of the redemption of an invitation. */
type RedeemResult =
	| { ok: true; credential: RedeemedCredential }
	| { ok: false; report: PairingReport };

/**
 * Redeem the invitation.
 *
 * The invitation is the credential of this route, so no other credential
 * travels to the receiver, and a redirect is never followed: a secret
 * must not reach another origin.
 */
async function redeemInvitation(
	base: string,
	options: PairingClientOptions,
	fetchImpl: typeof fetch,
): Promise<RedeemResult> {
	try {
		const response = await fetchImpl(`${base}/api/logs/pairing/redeem`, {
			method: "POST",
			redirect: "manual",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				invitation: options.invitation,
				installationId: options.installationId,
			}),
			...(options.requestTimeoutMs ? { signal: AbortSignal.timeout(options.requestTimeoutMs) } : {}),
		});
		if (response.status >= 300 && response.status < 400) {
			return {
				ok: false,
				report: {
					outcome: "failed",
					detail:
						"the receiver answered with a redirect; a credential is never sent to another origin",
					code: "redirect_refused",
					persisted: false,
				},
			};
		}
		const raw = await response.json().catch(() => ({}));
		if (!response.ok) {
			const failure = decodeReceiverError(raw);
			return {
				ok: false,
				report: {
					outcome: "failed",
					detail: failure.error ?? "the receiver refused the redemption",
					code: failure.code ?? `http_${response.status}`,
					persisted: false,
				},
			};
		}
		return { ok: true, credential: decodeRedeemedCredential(raw) };
	} catch (error) {
		return {
			ok: false,
			report: {
				outcome: "failed",
				detail: `the receiver did not answer: ${error instanceof Error ? error.message : String(error)}`,
				code: "receiver_unreachable",
				persisted: false,
			},
		};
	}
}

interface VerifyOptions {
	base: string;
	token: string;
	installationId: string;
	readToken?: string;
	fetchImpl: typeof fetch;
	timeoutMs?: number;
	now: () => number;
}

type VerifyResult =
	| { ok: true; readBackSkipped: boolean }
	| { ok: false; detail: string; code: string; readBackSkipped?: boolean };

/**
 * Verify a pairing with the credential that was just issued.
 *
 * The verification is the authenticated health route plus a harmless
 * identified test batch with a durable acknowledgement. The read-back
 * needs a read credential and is skipped, loudly, without one.
 */
async function verifyPairing(options: VerifyOptions): Promise<VerifyResult> {
	const { base, token, installationId, fetchImpl, now } = options;
	const headers = (credential: string) => ({
		Authorization: `Bearer ${credential}`,
		"Content-Type": "application/json",
	});

	let health: Response;
	try {
		health = await fetchImpl(`${base}/api/logs/health`, {
			method: "GET",
			redirect: "manual",
			headers: headers(token),
			...(options.timeoutMs ? { signal: AbortSignal.timeout(options.timeoutMs) } : {}),
		});
	} catch (error) {
		return {
			ok: false,
			detail: `the health route did not answer: ${error instanceof Error ? error.message : String(error)}`,
			code: "receiver_unreachable",
		};
	}
	if (health.status !== 200) {
		return {
			ok: false,
			detail: `the health route answered with ${health.status}; the credential was refused`,
			code: "credential_refused",
		};
	}

	const batchId = `pairing-${installationId}-${now()}`;
	const batch = {
		schemaVersion: 2,
		batchId,
		app: "pi-harness-runtime",
		installationId,
		sentAt: new Date(now()).toISOString(),
		records: [
			{
				ts: new Date(now()).toISOString(),
				level: "info",
				source: "harness.session-diagnostics",
				event: PAIRING_PROBE_EVENT,
				message: "the pairing of this machine was verified",
			},
		],
	};

	let ingest: Response;
	try {
		ingest = await fetchImpl(`${base}/api/logs`, {
			method: "POST",
			redirect: "manual",
			headers: headers(token),
			body: JSON.stringify(batch),
			...(options.timeoutMs ? { signal: AbortSignal.timeout(options.timeoutMs) } : {}),
		});
	} catch (error) {
		return {
			ok: false,
			detail: `the test batch did not arrive: ${error instanceof Error ? error.message : String(error)}`,
			code: "receiver_unreachable",
		};
	}
	if (ingest.status !== 202) {
		return {
			ok: false,
			detail: `the test batch was refused with ${ingest.status}`,
			code: "ingest_refused",
		};
	}

	if (!options.readToken) {
		return { ok: true, readBackSkipped: true };
	}

	let query: Response;
	try {
		query = await fetchImpl(`${base}/api/logs/query`, {
			method: "POST",
			redirect: "manual",
			headers: headers(options.readToken),
			body: JSON.stringify({ installationId, limit: 50 }),
			...(options.timeoutMs ? { signal: AbortSignal.timeout(options.timeoutMs) } : {}),
		});
	} catch (error) {
		return {
			ok: false,
			detail: `the read-back did not answer: ${error instanceof Error ? error.message : String(error)}`,
			code: "receiver_unreachable",
		};
	}
	if (query.status !== 200) {
		return {
			ok: false,
			detail: `the read-back was refused with ${query.status}`,
			code: "read_refused",
		};
	}
	const body = decodeQueryBody(await query.json().catch(() => ({})));
	const entries = body.entries ?? [];
	const found = entries.some((entry) => entry.batchId === batchId);
	if (!found) {
		return {
			ok: false,
			detail: "the test batch was acknowledged but the read-back does not show it",
			code: "read_back_empty",
		};
	}
	return { ok: true, readBackSkipped: false };
}

/**
 * The guidance for the owner: revoke, rotate and unpair.
 *
 * The text never holds a secret, a token or a private address.
 */
export function pairingGuidance(): string[] {
	return [
		"Revoke a machine: the administrator of the receiver revokes its credential; the machine stops delivering and the queue of the machine keeps the events until it is fixed.",
		"Rotate a machine: the administrator rotates the credential, the receiver issues a new token, and the machine pairs again with a new invitation.",
		"Unpair a machine: revoke the credential on the receiver and remove the credential file of the machine; the local trace of the machine stays untouched.",
		"A pairing that failed keeps the credential that works: the file of the machine is only replaced after the receiver acknowledged the new one.",
	];
}
