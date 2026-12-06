/**
 * The pairing of a machine with a receiver.
 *
 * These tests cover the rules of the plan:
 *
 *   - a machine binding is enforced by the server, and a credential
 *     without a binding keeps working exactly as before,
 *   - an invitation is used once, it is bound to one machine, it expires
 *     and the redemption is rate limited,
 *   - the plaintext of a token and of a secret travels exactly once and
 *     the file of the key directory keeps the hash only,
 *   - the owner-wide read credential is limited by the server and never
 *     by the request,
 *   - the client never breaks a machine that already delivers.
 */

import { afterEach, describe, expect, test } from "bun:test";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	IncidentStore,
	LOG_ADMIN_SCOPE,
	LogCredentialStore,
	LogIndexStore,
	LogIngestService,
	LogOutbox,
	PairingInvitationStore,
	createLogHttpHandler,
	hashToken,
} from "../src/server/index.js";
import {
	checkPairingEndpoint,
	pairWithReceiver,
	readPairingState,
} from "../src/pairing-client.js";
import { LOG_SCHEMA_VERSION } from "../src/types.js";

/** The first machine of the tests. */
const MACHINE_A = "aaaaaaaa-1111-2222-3333-444444444444";
/** The second machine of the tests. */
const MACHINE_B = "bbbbbbbb-1111-2222-3333-444444444444";
/** The token of the administrator of the receiver. */
const ADMIN_TOKEN = "admin-token-of-the-receiver";
/** The token of a machine that is bound to the first machine. */
const MACHINE_TOKEN = "machine-token-of-the-first-machine";
/** The token of a credential without a binding. */
const LEGACY_TOKEN = "legacy-token-without-a-binding";

const created: string[] = [];
const servers: Server[] = [];

function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "log-pairing-"));
	created.push(dir);
	return dir;
}

afterEach(() => {
	while (servers.length > 0) servers.pop()?.close();
	while (created.length > 0) {
		rmSync(created.pop() as string, { recursive: true, force: true });
	}
});

/** The clock of the receiver. */
interface Clock {
	now: number;
}

/** A receiver of the tests. */
interface Receiver {
	url: string;
	dir: string;
	credentialsPath: string;
	pairingPath: string;
	clock: Clock;
}

/** Start a receiver with the given credentials. */
async function startReceiver(
	options: {
		credentials?: Array<Record<string, unknown>>;
		env?: Record<string, string | undefined>;
		redemptionLimit?: { maxAttempts: number; windowMs: number };
	} = {},
): Promise<Receiver> {
	const dir = tempDir();
	const credentialsPath = join(dir, "log-ingest-credentials.json");
	const pairingPath = join(dir, "log-pairing-invitations.json");
	const clock: Clock = { now: Date.parse("2026-10-24T09:00:00.000Z") };
	const credentials = options.credentials ?? [
		{
			id: "admin",
			tenantId: "acme",
			scopes: ["logs:write", "logs:read", LOG_ADMIN_SCOPE],
			tokenHash: hashToken(ADMIN_TOKEN),
			createdAt: "2026-01-01T00:00:00.000Z",
		},
	];
	writeFileSync(credentialsPath, JSON.stringify({ credentials }));

	const store = LogCredentialStore.load({
		path: credentialsPath,
		env: options.env ?? {},
	});
	const outbox = new LogOutbox({ dir: join(dir, "outbox") });
	const index = new LogIndexStore({ dir: join(dir, "index"), now: () => clock.now });
	const incidents = new IncidentStore({ dir: join(dir, "incidents") });
	const pairing = PairingInvitationStore.load({ path: pairingPath, now: () => clock.now });
	const service = new LogIngestService({
		credentials: store,
		outbox,
		index,
		incidents,
		pairing,
		now: () => clock.now,
		...(options.redemptionLimit ? { redemptionLimit: options.redemptionLimit } : {}),
	});
	const handler = createLogHttpHandler({ service, outbox, index });
	const server = createServer((req, res) => {
		void handler(req, res);
	});
	servers.push(server);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	const port = typeof address === "object" && address ? address.port : 0;
	return { url: `http://127.0.0.1:${port}`, dir, credentialsPath, pairingPath, clock };
}

/** A batch of the tests. */
function batch(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		schemaVersion: LOG_SCHEMA_VERSION,
		batchId: "batch-1",
		app: "pi-harness",
		installationId: MACHINE_A,
		sentAt: "2026-10-24T09:00:00.000Z",
		records: [
			{
				ts: "2026-10-24T09:00:00.000Z",
				level: "error",
				source: "harness.test",
				event: "service.failed",
				message: "boom",
			},
		],
		...overrides,
	};
}

/** Post to the receiver. */
async function post(
	url: string,
	path: string,
	body: unknown,
	token?: string,
): Promise<{ status: number; body: Record<string, unknown> }> {
	const response = await fetch(`${url}${path}`, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			...(token ? { authorization: `Bearer ${token}` } : {}),
		},
		body: JSON.stringify(body),
	});
	return { status: response.status, body: (await response.json().catch(() => ({}))) as Record<string, unknown> };
}

/** Get from the receiver. */
async function get(
	url: string,
	path: string,
	token?: string,
): Promise<{ status: number; body: Record<string, unknown> }> {
	const response = await fetch(`${url}${path}`, {
		method: "GET",
		headers: token ? { authorization: `Bearer ${token}` } : {},
	});
	return { status: response.status, body: (await response.json().catch(() => ({}))) as Record<string, unknown> };
}

describe("the machine binding of a credential", () => {
	test("a bound credential may not write the batch of another machine", async () => {
		const receiver = await startReceiver({
			credentials: [
				{
					id: "machine-a",
					tenantId: "acme",
					scopes: ["logs:write"],
					tokenHash: hashToken(MACHINE_TOKEN),
					createdAt: "2026-01-01T00:00:00.000Z",
					installationId: MACHINE_A,
				},
			],
		});

		const refused = await post(receiver.url, "/api/logs", batch({ installationId: MACHINE_B }), MACHINE_TOKEN);
		expect(refused.status).toBe(403);
		expect(refused.body.code).toBe("installation_mismatch");

		const accepted = await post(receiver.url, "/api/logs", batch({ installationId: MACHINE_A }), MACHINE_TOKEN);
		expect(accepted.status).toBe(202);
	});

	test("the legacy shared token and the legacy entries keep working", async () => {
		const receiver = await startReceiver({
			credentials: [
				{
					id: "legacy",
					tenantId: "acme",
					scopes: ["logs:write"],
					tokenHash: hashToken(LEGACY_TOKEN),
					createdAt: "2026-01-01T00:00:00.000Z",
				},
			],
			env: { LOG_INGEST_TOKEN: "shared-token", LOG_INGEST_TENANT: "acme" },
		});

		const legacyEntry = await post(receiver.url, "/api/logs", batch(), LEGACY_TOKEN);
		expect(legacyEntry.status).toBe(202);

		const shared = await post(receiver.url, "/api/logs", batch({ installationId: MACHINE_B }), "shared-token");
		expect(shared.status).toBe(202);
	});
});

describe("the management of the credentials", () => {
	test("the issue returns the token once and the file keeps the hash only", async () => {
		const receiver = await startReceiver();

		const issued = await post(
			receiver.url,
			"/api/logs/credentials",
			{ installationId: MACHINE_A, scopes: ["logs:write"], label: "the laptop" },
			ADMIN_TOKEN,
		);
		expect(issued.status).toBe(201);
		const token = issued.body.token;
		expect(typeof token).toBe("string");
		expect(String(token).startsWith("log_")).toBe(true);

		const stored = readFileSync(receiver.credentialsPath, "utf8");
		expect(stored).not.toContain(String(token));
		expect(stored).toContain(hashToken(String(token)));
		expect(statSync(receiver.credentialsPath).mode & 0o777).toBe(0o600);

		// The issued credential works and it is bound to its machine.
		const accepted = await post(receiver.url, "/api/logs", batch({ installationId: MACHINE_A }), String(token));
		expect(accepted.status).toBe(202);
		const refused = await post(receiver.url, "/api/logs", batch({ installationId: MACHINE_B }), String(token));
		expect(refused.status).toBe(403);
	});

	test("the management routes refuse a caller without the admin scope", async () => {
		const receiver = await startReceiver({
			credentials: [
				{
					id: "machine-a",
					tenantId: "acme",
					scopes: ["logs:write"],
					tokenHash: hashToken(MACHINE_TOKEN),
					createdAt: "2026-01-01T00:00:00.000Z",
					installationId: MACHINE_A,
				},
			],
		});

		const withoutToken = await get(receiver.url, "/api/logs/credentials");
		expect(withoutToken.status).toBe(401);

		const withoutScope = await get(receiver.url, "/api/logs/credentials", MACHINE_TOKEN);
		expect(withoutScope.status).toBe(403);
	});

	test("the list shows the credentials of the tenant of the caller", async () => {
		const receiver = await startReceiver({
			credentials: [
				{
					id: "other-tenant",
					tenantId: "other",
					scopes: ["logs:write"],
					tokenHash: hashToken("token-of-the-other-tenant"),
					createdAt: "2026-01-01T00:00:00.000Z",
				},
				{
					id: "admin",
					tenantId: "acme",
					scopes: ["logs:write", LOG_ADMIN_SCOPE],
					tokenHash: hashToken(ADMIN_TOKEN),
					createdAt: "2026-01-01T00:00:00.000Z",
				},
			],
		});

		const listed = await get(receiver.url, "/api/logs/credentials", ADMIN_TOKEN);
		expect(listed.status).toBe(200);
		const credentials = listed.body.credentials as Array<Record<string, unknown>>;
		expect(credentials.every((entry) => entry.tenantId === "acme")).toBe(true);
		expect(credentials.some((entry) => entry.id === "other-tenant")).toBe(false);
	});

	test("the revocation stops the token and the rotation replaces it", async () => {
		const receiver = await startReceiver();

		const issued = await post(
			receiver.url,
			"/api/logs/credentials",
			{ installationId: MACHINE_A, scopes: ["logs:write"] },
			ADMIN_TOKEN,
		);
		const token = String(issued.body.token);
		const credentialId = String(issued.body.credentialId);

		const rotated = await post(
			receiver.url,
			"/api/logs/credentials/rotate",
			{ id: credentialId },
			ADMIN_TOKEN,
		);
		expect(rotated.status).toBe(200);
		const replacement = String(rotated.body.token);
		expect(replacement).not.toBe(token);

		// The old token is dead, the new one lives and it keeps the binding.
		const old = await post(receiver.url, "/api/logs", batch({ installationId: MACHINE_A }), token);
		expect(old.status).toBe(401);
		const fresh = await post(receiver.url, "/api/logs", batch({ installationId: MACHINE_A }), replacement);
		expect(fresh.status).toBe(202);
		const wrongMachine = await post(receiver.url, "/api/logs", batch({ installationId: MACHINE_B }), replacement);
		expect(wrongMachine.status).toBe(403);

		const revoked = await post(
			receiver.url,
			"/api/logs/credentials/revoke",
			{ id: String(rotated.body.credentialId) },
			ADMIN_TOKEN,
		);
		expect(revoked.status).toBe(200);
		const dead = await post(receiver.url, "/api/logs", batch({ installationId: MACHINE_A }), replacement);
		expect(dead.status).toBe(401);
	});
});

describe("the invitation of the owner", () => {
	test("an invitation is used once", async () => {
		const receiver = await startReceiver();

		const invitation = await post(
			receiver.url,
			"/api/logs/pairing/invitations",
			{ installationId: MACHINE_A },
			ADMIN_TOKEN,
		);
		expect(invitation.status).toBe(201);
		const secret = String(invitation.body.secret);

		const redeemed = await post(
			receiver.url,
			"/api/logs/pairing/redeem",
			{ invitation: secret, installationId: MACHINE_A },
		);
		expect(redeemed.status).toBe(200);
		expect(typeof redeemed.body.token).toBe("string");

		const again = await post(
			receiver.url,
			"/api/logs/pairing/redeem",
			{ invitation: secret, installationId: MACHINE_A },
		);
		expect(again.status).not.toBe(200);
		expect(again.body.code).toBe("consumed");
	});

	test("the invitation is bound to the machine of the owner", async () => {
		const receiver = await startReceiver();

		const invitation = await post(
			receiver.url,
			"/api/logs/pairing/invitations",
			{ installationId: MACHINE_A },
			ADMIN_TOKEN,
		);
		const secret = String(invitation.body.secret);

		const refused = await post(
			receiver.url,
			"/api/logs/pairing/redeem",
			{ invitation: secret, installationId: MACHINE_B },
		);
		expect(refused.status).not.toBe(200);
		expect(refused.body.code).toBe("installation_mismatch");
	});

	test("an invitation expires", async () => {
		const receiver = await startReceiver();

		const invitation = await post(
			receiver.url,
			"/api/logs/pairing/invitations",
			{ installationId: MACHINE_A, ttlSeconds: 60 },
			ADMIN_TOKEN,
		);
		const secret = String(invitation.body.secret);

		receiver.clock.now += 120_000;
		const expired = await post(
			receiver.url,
			"/api/logs/pairing/redeem",
			{ invitation: secret, installationId: MACHINE_A },
		);
		expect(expired.status).not.toBe(200);
		expect(expired.body.code).toBe("expired");
	});

	test("the redemption is rate limited", async () => {
		const receiver = await startReceiver({
			redemptionLimit: { maxAttempts: 2, windowMs: 300_000 },
		});

		const first = await post(receiver.url, "/api/logs/pairing/redeem", {
			invitation: "pinv_wrong",
			installationId: MACHINE_A,
		});
		expect(first.status).not.toBe(200);
		const second = await post(receiver.url, "/api/logs/pairing/redeem", {
			invitation: "pinv_wrong",
			installationId: MACHINE_A,
		});
		expect(second.status).not.toBe(200);
		const third = await post(receiver.url, "/api/logs/pairing/redeem", {
			invitation: "pinv_wrong",
			installationId: MACHINE_A,
		});
		expect(third.status).toBe(429);
		expect(third.body.code).toBe("rate_limited");
	});

	test("two concurrent redemptions issue one credential", async () => {
		const receiver = await startReceiver();

		const invitation = await post(
			receiver.url,
			"/api/logs/pairing/invitations",
			{ installationId: MACHINE_A },
			ADMIN_TOKEN,
		);
		const secret = String(invitation.body.secret);

		const [one, two] = await Promise.all([
			post(receiver.url, "/api/logs/pairing/redeem", {
				invitation: secret,
				installationId: MACHINE_A,
			}),
			post(receiver.url, "/api/logs/pairing/redeem", {
				invitation: secret,
				installationId: MACHINE_A,
			}),
		]);
		const statuses = [one.status, two.status].sort();
		expect(statuses).toEqual([200, 409]);
	});

	test("the file of the invitations keeps the hash only", async () => {
		const receiver = await startReceiver();

		const invitation = await post(
			receiver.url,
			"/api/logs/pairing/invitations",
			{ installationId: MACHINE_A },
			ADMIN_TOKEN,
		);
		const secret = String(invitation.body.secret);

		const stored = readFileSync(receiver.pairingPath, "utf8");
		expect(stored).not.toContain(secret);
		expect(statSync(receiver.pairingPath).mode & 0o777).toBe(0o600);
	});
});

describe("the owner-wide read", () => {
	test("a read credential sees only the machines of its filters", async () => {
		const receiver = await startReceiver({
			credentials: [
				{
					id: "admin",
					tenantId: "acme",
					scopes: ["logs:write", LOG_ADMIN_SCOPE],
					tokenHash: hashToken(ADMIN_TOKEN),
					createdAt: "2026-01-01T00:00:00.000Z",
				},
				{
					id: "machine-a",
					tenantId: "acme",
					scopes: ["logs:write"],
					tokenHash: hashToken(MACHINE_TOKEN),
					createdAt: "2026-01-01T00:00:00.000Z",
					installationId: MACHINE_A,
				},
				{
					id: "machine-b",
					tenantId: "acme",
					scopes: ["logs:write"],
					tokenHash: hashToken("token-of-the-second-machine"),
					createdAt: "2026-01-01T00:00:00.000Z",
					installationId: MACHINE_B,
				},
			],
		});

		await post(receiver.url, "/api/logs", batch({ batchId: "of-a", installationId: MACHINE_A }), MACHINE_TOKEN);
		await post(
			receiver.url,
			"/api/logs",
			batch({ batchId: "of-b", installationId: MACHINE_B }),
			"token-of-the-second-machine",
		);

		const issued = await post(
			receiver.url,
			"/api/logs/credentials",
			{ scopes: ["logs:read"], filters: { installationIds: [MACHINE_A] } },
			ADMIN_TOKEN,
		);
		expect(issued.status).toBe(201);
		const readToken = String(issued.body.token);

		const query = await post(receiver.url, "/api/logs/query", { limit: 50 }, readToken);
		expect(query.status).toBe(200);
		const entries = query.body.entries as Array<Record<string, unknown>>;
		expect(entries.length).toBe(1);
		expect(entries[0].installationId).toBe(MACHINE_A);

		// A request may not widen the limit of the credential.
		const widened = await post(
			receiver.url,
			"/api/logs/query",
			{ installationId: MACHINE_B, limit: 50 },
			readToken,
		);
		expect(widened.status).toBe(200);
		expect((widened.body.entries as unknown[]).length).toBe(0);
	});

	test("a read credential may not write and a write credential may not read", async () => {
		const receiver = await startReceiver({
			credentials: [
				{
					id: "admin",
					tenantId: "acme",
					scopes: ["logs:write", LOG_ADMIN_SCOPE],
					tokenHash: hashToken(ADMIN_TOKEN),
					createdAt: "2026-01-01T00:00:00.000Z",
				},
				{
					id: "machine-a",
					tenantId: "acme",
					scopes: ["logs:write"],
					tokenHash: hashToken(MACHINE_TOKEN),
					createdAt: "2026-01-01T00:00:00.000Z",
					installationId: MACHINE_A,
				},
			],
		});

		const issued = await post(
			receiver.url,
			"/api/logs/credentials",
			{ scopes: ["logs:read"] },
			ADMIN_TOKEN,
		);
		const readToken = String(issued.body.token);

		const write = await post(receiver.url, "/api/logs", batch(), readToken);
		expect(write.status).toBe(403);

		const read = await post(receiver.url, "/api/logs/query", { limit: 10 }, MACHINE_TOKEN);
		expect(read.status).toBe(403);
	});
});

describe("the client of the pairing", () => {
	test("a remote endpoint needs https and a loopback may be plain", () => {
		const remote = checkPairingEndpoint("http://receiver.example.com/api/logs");
		expect(remote.ok).toBe(false);

		const loopback = checkPairingEndpoint("http://127.0.0.1:18099/api/logs");
		expect(loopback.ok).toBe(true);

		const secure = checkPairingEndpoint("https://receiver.example.com/api/logs");
		expect(secure.ok).toBe(true);
	});

	test("the client refuses a redirect and keeps the working credential", async () => {
		const keys = tempDir();
		const tokenPath = join(keys, "log-ingest-token.txt");
		writeFileSync(tokenPath, "the-credential-that-works\n", { mode: 0o600 });

		const report = await pairWithReceiver({
			endpoint: "https://receiver.example.com/api/logs",
			invitation: "pinv_the_secret",
			installationId: MACHINE_A,
			keysDir: keys,
			fetchImpl: (async () =>
				new Response(null, { status: 302, headers: { location: "https://evil.example.com" } })) as typeof fetch,
		});

		expect(report.outcome).toBe("failed");
		expect(report.code).toBe("redirect_refused");
		expect(report.persisted).toBe(false);
		expect(readFileSync(tokenPath, "utf8").trim()).toBe("the-credential-that-works");
	});

	test("a failed verification keeps the working credential", async () => {
		const keys = tempDir();
		const tokenPath = join(keys, "log-ingest-token.txt");
		writeFileSync(tokenPath, "the-credential-that-works\n", { mode: 0o600 });

		const fetchImpl = (async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.includes("/api/logs/pairing/redeem")) {
				return new Response(
					JSON.stringify({
						credentialId: "cred-1",
						tenantId: "acme",
						installationId: MACHINE_A,
						scopes: ["logs:write"],
						token: "the-new-credential",
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}
			return new Response(JSON.stringify({ error: "no" }), { status: 500 });
		}) as typeof fetch;

		const report = await pairWithReceiver({
			endpoint: "https://receiver.example.com/api/logs",
			invitation: "pinv_the_secret",
			installationId: MACHINE_A,
			keysDir: keys,
			fetchImpl,
		});

		expect(report.outcome).toBe("failed");
		expect(report.persisted).toBe(false);
		expect(readFileSync(tokenPath, "utf8").trim()).toBe("the-credential-that-works");
		// The issued credential waits in the pending file, so a pairing
		// that is resumed does not lose it.
		expect(existsSync(join(keys, "log-ingest-token.pending.txt"))).toBe(true);
	});

	test("a verified pairing stores the credential and the endpoint privately", async () => {
		const keys = tempDir();

		const fetchImpl = (async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.includes("/api/logs/pairing/redeem")) {
				return new Response(
					JSON.stringify({
						credentialId: "cred-1",
						tenantId: "acme",
						installationId: MACHINE_A,
						scopes: ["logs:write"],
						token: "the-new-credential",
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}
			if (url.includes("/api/logs/health")) {
				return new Response(JSON.stringify({ ok: true, configured: true }), {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			}
			return new Response(JSON.stringify({ accepted: 1, queued: true }), {
				status: 202,
				headers: { "content-type": "application/json" },
			});
		}) as typeof fetch;

		const report = await pairWithReceiver({
			endpoint: "https://receiver.example.com/api/logs",
			invitation: "pinv_the_secret",
			installationId: MACHINE_A,
			keysDir: keys,
			fetchImpl,
		});

		expect(report.outcome).toBe("paired");
		expect(report.persisted).toBe(true);
		expect(report.readBackSkipped).toBe(true);

		const tokenPath = join(keys, "log-ingest-token.txt");
		const endpointPath = join(keys, "log-ingest-endpoint.txt");
		expect(readFileSync(tokenPath, "utf8").trim()).toBe("the-new-credential");
		expect(statSync(tokenPath).mode & 0o777).toBe(0o600);
		expect(readFileSync(endpointPath, "utf8").trim()).toBe("https://receiver.example.com/api/logs");
		expect(statSync(endpointPath).mode & 0o777).toBe(0o600);
		expect(existsSync(join(keys, "log-ingest-token.pending.txt"))).toBe(false);

		const state = readPairingState(keys);
		expect(state.hasToken).toBe(true);
		expect(state.hasPendingToken).toBe(false);
		expect(state.lastOutcome).toBe("paired");
	});

	test("a rejected pairing is reported as the state of the machine", async () => {
		const keys = tempDir();

		const fetchImpl = (async () =>
			new Response(JSON.stringify({ error: "the invitation is unknown", code: "unknown" }), {
				status: 404,
				headers: { "content-type": "application/json" },
			})) as typeof fetch;

		const report = await pairWithReceiver({
			endpoint: "https://receiver.example.com/api/logs",
			invitation: "pinv_wrong",
			installationId: MACHINE_A,
			keysDir: keys,
			fetchImpl,
		});

		expect(report.outcome).toBe("failed");
		expect(report.code).toBe("unknown");
		const state = readPairingState(keys);
		expect(state.lastOutcome).toBe("failed");
		expect(state.lastCode).toBe("unknown");
	});
});
