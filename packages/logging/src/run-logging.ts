#!/usr/bin/env node
/**
 * run-logging.ts
 *
 * The command line of the logging of the harness.
 *
 * It has two halves:
 *
 *   1. The client half. `status` reports the state of the pairing of
 *      this machine and `pair` performs the pairing with the secret of
 *      an invitation. The pairing verifies the credential before it
 *      replaces the working one, so a failed pairing never breaks a
 *      machine that already delivers.
 *
 *   2. The owner half. `admin` bootstraps the first administrator
 *      locally, issues the invitations, lists, revokes and rotates the
 *      credentials and issues the owner-wide read credential. The
 *      administrator is created on the machine of the receiver, never
 *      through an anonymous route of the network.
 *
 * Usage:
 *   harness-logs status
 *   harness-logs pair --endpoint <url> --invitation <secret>
 *   harness-logs admin bootstrap [--tenant <id>]
 *   harness-logs admin invite --installation <id> [--label <text>] [--ttl <seconds>]
 *   harness-logs admin list
 *   harness-logs admin revoke --id <id>
 *   harness-logs admin rotate --id <id>
 *   harness-logs admin read [--installation <id>] [--session <id>] [--project <name>]
 *
 * The receiver of the owner half is named with `--receiver <url>` or
 * with the environment variable LOG_RECEIVER_URL. There is no built-in
 * address: the receiver of a deployment is chosen by the operator.
 *
 * Security:
 *   - A secret (the token of a credential, the secret of an invitation)
 *     travels to the terminal exactly once and is never written to a log.
 *   - The files of the key directory are written with the mode 600 and
 *     are replaced atomically.
 *   - The command never follows a redirect with a credential.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { resolveInstallationId } from "./installation.js";
import { pairWithReceiver, readPairingState } from "./pairing-client.js";
import {
	DEFAULT_TENANT_ID,
	LOG_ADMIN_SCOPE,
	LogCredentialStore,
} from "./server/credentials.js";

/** The file that holds the token of the administrator of the receiver. */
const ADMIN_TOKEN_FILE = "log-ingest-admin-token.txt";

/** A value that came off the wire. */
type JsonValue =
	| string
	| number
	| boolean
	| null
	| JsonValue[]
	| { [key: string]: JsonValue };

/** The flags of one invocation. */
interface Flags {
	command: string;
	sub: string;
	values: Record<string, string>;
}

/** The body of a request to the receiver. */
interface RequestBody {
	installationId?: string;
	label?: string;
	ttlSeconds?: number;
	scopes?: string[];
	filters?: {
		installationIds?: string[];
		sessions?: string[];
		projects?: string[];
	};
	id?: string;
}

/** One credential of the answer of the receiver. */
interface CredentialAnswer {
	id?: string;
	scopes?: string[];
	installationId?: string;
	revokedAt?: string;
	expiresAt?: string;
}

/** The decoded answer of the receiver. */
interface ReceiverAnswer {
	status: number;
	invitationId?: string;
	secret?: string;
	credentialId?: string;
	token?: string;
	credentials?: CredentialAnswer[];
	rebuild?: RebuildAnswer;
}

/** The report of the rebuild of the metadata index. */
interface RebuildAnswer {
	days: string[];
	batches: number;
	entriesWritten: number;
	entriesRebuilt: number;
	entriesKept: number;
	repairedBatches: number;
	repairedPartials: number;
	brokenLines: number;
	failedDays: string[];
	truncated: boolean;
}

/** Parse the flags of one invocation. */
export function parseFlags(argv: string[]): Flags {
	const flags: Flags = { command: "", sub: "", values: {} };
	const rest = [...argv];
	flags.command = rest.shift() ?? "";
	if (flags.command === "admin") flags.sub = rest.shift() ?? "";
	while (rest.length > 0) {
		const token = rest.shift() ?? "";
		if (!token.startsWith("--")) continue;
		const name = token.slice(2);
		const next = rest[0];
		if (next === undefined || next.startsWith("--")) {
			flags.values[name] = "true";
			continue;
		}
		rest.shift();
		flags.values[name] = next;
	}
	return flags;
}

/** The keys directory of the machine. */
function keysDir(): string {
	return join(homedir(), ".pi-harness-runtime", "keys");
}

/**
 * Write a secret into the key directory.
 *
 * The file is written with the mode 600 and replaced atomically, so a
 * reader never sees a half-written secret.
 */
function writeSecret(path: string, value: string): void {
	mkdirSync(join(path, ".."), { recursive: true });
	const temporary = `${path}.tmp-${process.pid}`;
	writeFileSync(temporary, value, { mode: 0o600 });
	chmodSync(temporary, 0o600);
	renameSync(temporary, path);
	chmodSync(path, 0o600);
}

/** Read a secret of the key directory. */
function readSecret(path: string): string | undefined {
	try {
		if (!existsSync(path)) return undefined;
		const value = readFileSync(path, "utf8").trim();
		return value.length > 0 ? value : undefined;
	} catch {
		return undefined;
	}
}

/** The token of the administrator of the receiver. */
function adminToken(): string | undefined {
	return process.env.LOG_INGEST_ADMIN_TOKEN ?? readSecret(join(keysDir(), ADMIN_TOKEN_FILE));
}

/** The URL of the receiver of the owner half. */
function receiverUrl(flags: Flags): string | undefined {
	const url = flags.values.receiver ?? process.env.LOG_RECEIVER_URL;
	return url && url.length > 0 ? url.replace(/\/+$/, "") : undefined;
}

/** Decode one credential of the answer of the receiver. */
function decodeCredentialAnswer(value: JsonValue): CredentialAnswer {
	const answer: CredentialAnswer = {};
	if (!value || typeof value !== "object" || Array.isArray(value)) return answer;
	const credential = value as { [key: string]: JsonValue };
	if (typeof credential.id === "string") answer.id = credential.id;
	if (Array.isArray(credential.scopes)) {
		answer.scopes = credential.scopes.filter(
			(scope): scope is string => typeof scope === "string",
		);
	}
	if (typeof credential.installationId === "string") {
		answer.installationId = credential.installationId;
	}
	if (typeof credential.revokedAt === "string") answer.revokedAt = credential.revokedAt;
	if (typeof credential.expiresAt === "string") answer.expiresAt = credential.expiresAt;
	return answer;
}

/** Decode the answer of the receiver. */
function decodeReceiverAnswer(status: number, value: JsonValue): ReceiverAnswer {
	const answer: ReceiverAnswer = { status };
	if (!value || typeof value !== "object" || Array.isArray(value)) return answer;
	const body = value as { [key: string]: JsonValue };
	if (typeof body.invitationId === "string") answer.invitationId = body.invitationId;
	if (typeof body.secret === "string") answer.secret = body.secret;
	if (typeof body.credentialId === "string") answer.credentialId = body.credentialId;
	if (typeof body.token === "string") answer.token = body.token;
	if (Array.isArray(body.credentials)) {
		answer.credentials = body.credentials.map((entry) => decodeCredentialAnswer(entry));
	}
	const rebuild = decodeRebuildAnswer(body);
	if (rebuild) answer.rebuild = rebuild;
	return answer;
}

/**
 * Decode the report of the rebuild of the metadata index.
 *
 * The report carries counts and the names of the days, never a path and
 * never content.
 */
function decodeRebuildAnswer(value: { [key: string]: JsonValue }): RebuildAnswer | undefined {
	if (!Array.isArray(value.days)) return undefined;
	return {
		days: value.days.filter((day): day is string => typeof day === "string"),
		batches: typeof value.batches === "number" ? value.batches : 0,
		entriesWritten: typeof value.entriesWritten === "number" ? value.entriesWritten : 0,
		entriesRebuilt: typeof value.entriesRebuilt === "number" ? value.entriesRebuilt : 0,
		entriesKept: typeof value.entriesKept === "number" ? value.entriesKept : 0,
		repairedBatches: typeof value.repairedBatches === "number" ? value.repairedBatches : 0,
		repairedPartials: typeof value.repairedPartials === "number" ? value.repairedPartials : 0,
		brokenLines: typeof value.brokenLines === "number" ? value.brokenLines : 0,
		failedDays: Array.isArray(value.failedDays)
			? value.failedDays.filter((day): day is string => typeof day === "string")
			: [],
		truncated: value.truncated === true,
	};
}

/** The headers of a request to the receiver. */
function buildHeaders(token: string, hasBody: boolean): Record<string, string> {
	const headers = { authorization: `Bearer ${token}` };
	return hasBody ? { ...headers, "content-type": "application/json" } : headers;
}

/**
 * Call the receiver with the token of the administrator.
 *
 * A redirect is never followed: a credential must not travel to another
 * origin.
 */
async function callReceiver(
	base: string,
	path: string,
	token: string,
	body?: RequestBody,
	method?: "GET" | "POST",
): Promise<ReceiverAnswer> {
	const init: RequestInit = {
		method: method ?? (body === undefined ? "GET" : "POST"),
		headers: buildHeaders(token, body !== undefined),
		redirect: "manual",
	};
	if (body !== undefined) init.body = JSON.stringify(body);
	const response = await fetch(`${base}${path}`, init);
	let parsed: JsonValue = {};
	try {
		parsed = (await response.json()) as JsonValue;
	} catch {
		parsed = {};
	}
	return decodeReceiverAnswer(response.status, parsed);
}

/** Print a failure and return the exit code. */
function fail(message: string, code = 1): number {
	process.stderr.write(`[logs] ${message}\n`);
	return code;
}

/** Describe a failure without its shape. */
function describeFailure(failure: JsonValue): string {
	if (failure instanceof Error) return failure.message;
	const message = (failure as { message?: JsonValue }).message;
	return typeof message === "string" ? message : String(failure);
}

/** The status of the pairing of this machine. */
function status(): number {
	const state = readPairingState(keysDir());
	const installationId = resolveInstallationId();
	const lines = [
		`installation: ${installationId}`,
		`credential: ${state.hasToken ? "configured" : "missing"}`,
		`pending: ${state.hasPendingToken ? "waiting for its verification" : "none"}`,
		`endpoint: ${state.endpoint ?? "unset"}`,
		`token file mode: ${state.tokenMode ?? "unknown"}`,
	];
	for (const line of lines) process.stdout.write(`${line}\n`);
	if (!state.hasToken && !state.hasPendingToken) {
		process.stdout.write(
			"[logs] this machine does not deliver to a receiver yet; run `harness-logs pair` with the secret of an invitation\n",
		);
	}
	return 0;
}

/** The pairing of this machine with the secret of an invitation. */
async function pair(flags: Flags): Promise<number> {
	const endpoint = flags.values.endpoint;
	const invitation = flags.values.invitation;
	if (!endpoint) return fail("the endpoint of the receiver is missing (--endpoint)");
	if (!invitation) return fail("the secret of the invitation is missing (--invitation)");

	const report = await pairWithReceiver({
		endpoint,
		invitation,
		installationId: resolveInstallationId(),
		keysDir: keysDir(),
		readToken: readSecret(join(keysDir(), "log-read-token.txt")),
	});

	process.stdout.write(`[logs] ${report.detail}\n`);
	if (report.outcome === "failed") {
		process.stdout.write(
			"[logs] the credential of this machine was not replaced; the previous one keeps working\n",
		);
		return 1;
	}
	if (report.readBackSkipped) {
		process.stdout.write("[logs] the read-back was skipped: no read credential of the owner\n");
	}
	return 0;
}

/**
 * Create the first administrator of the receiver.
 *
 * The command runs on the machine of the receiver: the token is written
 * into the key directory there and never travels through the network.
 */
function bootstrapAdmin(flags: Flags): number {
	const store = LogCredentialStore.load();
	if (!store.configured) {
		return fail("no credential is configured; the receiver would refuse every write");
	}
	const tenantId = flags.values.tenant ?? process.env.LOG_INGEST_TENANT ?? DEFAULT_TENANT_ID;
	const issued = store.issue({
		tenantId,
		scopes: [LOG_ADMIN_SCOPE],
		label: "administrator",
	});
	const path = join(keysDir(), ADMIN_TOKEN_FILE);
	writeSecret(path, issued.token);
	process.stdout.write(`[logs] the administrator of the tenant ${tenantId} was created\n`);
	process.stdout.write(`[logs] the token is in ${path} (mode 600)\n`);
	process.stdout.write(`[logs] the credential id is ${issued.credential.id}\n`);
	return 0;
}

/** Issue an invitation for a machine. */
async function invite(flags: Flags): Promise<number> {
	const base = receiverUrl(flags);
	if (!base) return fail("the receiver is unknown (--receiver or LOG_RECEIVER_URL)");
	const token = adminToken();
	if (!token) return fail("the token of the administrator is missing");
	const installationId = flags.values.installation;
	if (!installationId) return fail("the installation of the machine is missing (--installation)");

	const body: RequestBody = { installationId };
	if (flags.values.label) body.label = flags.values.label;
	if (flags.values.ttl) body.ttlSeconds = Number(flags.values.ttl);

	const response = await callReceiver(base, "/api/logs/pairing/invitations", token, body);
	if (response.status !== 201) {
		return fail(`the receiver refused the invitation (${response.status})`);
	}
	const secret = response.secret ?? "";
	if (!secret) return fail("the receiver returned no invitation");
	process.stdout.write(`${secret}\n`);
	return 0;
}

/** List the credentials of the tenant. */
async function listCredentials(flags: Flags): Promise<number> {
	const base = receiverUrl(flags);
	if (!base) return fail("the receiver is unknown (--receiver or LOG_RECEIVER_URL)");
	const token = adminToken();
	if (!token) return fail("the token of the administrator is missing");
	const response = await callReceiver(base, "/api/logs/credentials", token);
	if (response.status !== 200) {
		return fail(`the receiver refused the request (${response.status})`);
	}
	const credentials = response.credentials ?? [];
	for (const credential of credentials) {
		const parts = [
			`id=${credential.id ?? ""}`,
			`scopes=${credential.scopes?.join(",") ?? ""}`,
			`installation=${credential.installationId ?? "-"}`,
			`revoked=${credential.revokedAt ? "yes" : "no"}`,
			`expires=${credential.expiresAt ?? "-"}`,
		];
		process.stdout.write(`${parts.join(" ")}\n`);
	}
	return 0;
}

/** Revoke or rotate a credential. */
async function changeCredential(flags: Flags, action: "revoke" | "rotate"): Promise<number> {
	const base = receiverUrl(flags);
	if (!base) return fail("the receiver is unknown (--receiver or LOG_RECEIVER_URL)");
	const token = adminToken();
	if (!token) return fail("the token of the administrator is missing");
	const id = flags.values.id;
	if (!id) return fail("the id of the credential is missing (--id)");
	const response = await callReceiver(base, `/api/logs/credentials/${action}`, token, { id });
	if (response.status !== 200) {
		return fail(`the receiver refused the request (${response.status})`);
	}
	if (action === "revoke") {
		process.stdout.write(`[logs] the credential ${id} was revoked\n`);
		return 0;
	}
	const issued = response.token ?? "";
	process.stdout.write(`[logs] the credential ${id} was rotated\n`);
	if (issued) process.stdout.write(`${issued}\n`);
	return 0;
}

/** Issue the owner-wide read credential. */
async function issueReadCredential(flags: Flags): Promise<number> {
	const base = receiverUrl(flags);
	if (!base) return fail("the receiver is unknown (--receiver or LOG_RECEIVER_URL)");
	const token = adminToken();
	if (!token) return fail("the token of the administrator is missing");
	const filters: NonNullable<RequestBody["filters"]> = {};
	if (flags.values.installation) filters.installationIds = [flags.values.installation];
	if (flags.values.session) filters.sessions = [flags.values.session];
	if (flags.values.project) filters.projects = [flags.values.project];
	const body: RequestBody = { scopes: ["logs:read"], filters };
	if (flags.values.label) body.label = flags.values.label;
	const response = await callReceiver(base, "/api/logs/credentials", token, body);
	if (response.status !== 201) {
		return fail(`the receiver refused the request (${response.status})`);
	}
	const issued = response.token ?? "";
	if (!issued) return fail("the receiver returned no token");
	process.stdout.write(`${issued}\n`);
	return 0;
}

/**
 * Repair the metadata index of the receiver.
 *
 * The receiver rebuilds the index from its durable queue: the entries of
 * the accepted batches are re-derived, so a write of the index that
 * failed is repaired and no entry is doubled. The report carries counts
 * only.
 */
async function rebuildIndex(flags: Flags): Promise<number> {
	const base = receiverUrl(flags);
	if (!base) return fail("the receiver is unknown (--receiver or LOG_RECEIVER_URL)");
	const token = adminToken();
	if (!token) return fail("the token of the administrator is missing");
	const response = await callReceiver(
		base,
		"/api/logs/admin/rebuild-index",
		token,
		undefined,
		"POST",
	);
	if (response.status !== 200) {
		return fail(`the receiver refused the request (${response.status})`);
	}
	const report = response.rebuild;
	if (!report) return fail("the receiver returned no report");
	const parts = [
		`days=${report.days.join(",")}`,
		`batches=${report.batches}`,
		`entries=${report.entriesWritten}`,
		`rebuilt=${report.entriesRebuilt}`,
		`kept=${report.entriesKept}`,
		`repaired=${report.repairedBatches}`,
		`partials=${report.repairedPartials}`,
		`broken=${report.brokenLines}`,
		`failed=${report.failedDays.join(",")}`,
		`truncated=${report.truncated ? "yes" : "no"}`,
	];
	process.stdout.write(`${parts.join(" ")}\n`);
	return 0;
}

/** The help of the command line. */
function help(): number {
	process.stdout.write(
		[
			"usage: harness-logs <command>",
			"",
			"  status                          the state of the pairing of this machine",
			"  pair --endpoint <url> --invitation <secret>",
			"  admin bootstrap [--tenant <id>]  create the first administrator (on the receiver)",
			"  admin invite --installation <id> [--label <text>] [--ttl <seconds>]",
			"  admin list                      the credentials of the tenant",
			"  admin revoke --id <id>",
			"  admin rotate --id <id>",
			"  admin read [--installation <id>] [--session <id>] [--project <name>]",
			"  admin rebuild-index             repair the metadata index from the queue",
			"",
			"the receiver of the admin commands: --receiver <url> or LOG_RECEIVER_URL",
			"",
		].join("\n"),
	);
	return 0;
}

/** The commands of the owner half. */
async function admin(flags: Flags): Promise<number> {
	switch (flags.sub) {
		case "bootstrap":
			return bootstrapAdmin(flags);
		case "invite":
			return invite(flags);
		case "list":
			return listCredentials(flags);
		case "revoke":
			return changeCredential(flags, "revoke");
		case "rotate":
			return changeCredential(flags, "rotate");
		case "read":
			return issueReadCredential(flags);
		case "rebuild-index":
			return rebuildIndex(flags);
		case "":
			return help();
		default:
			return fail(`unknown admin command: ${flags.sub}`);
	}
}

/** Run the command line. */
export async function main(argv: string[]): Promise<number> {
	const flags = parseFlags(argv);
	switch (flags.command) {
		case "status":
			return status();
		case "pair":
			return pair(flags);
		case "admin":
			return admin(flags);
		case "":
		case "help":
		case "--help":
			return help();
		default:
			return fail(`unknown command: ${flags.command}`);
	}
}

const invoked = process.argv[1] ?? "";
if (invoked.includes("run-logging")) {
	main(process.argv.slice(2)).then(
		(code) => {
			process.exitCode = code;
		},
		(failure: JsonValue) => {
			process.stderr.write(`[logs] the command failed: ${describeFailure(failure)}\n`);
			process.exitCode = 1;
		},
	);
}
