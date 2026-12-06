/**
 * The repair of a failed index write.
 *
 * The metadata index is a view of the accepted batches, and the durable
 * queue is the truth of what was accepted. These tests cover the gap that
 * the repair of #412 opened (a write of the index that failed is not
 * healed by a re-delivery any more) and the repair of #413:
 *
 *   - a failed index write is accepted, invisible to the query and
 *     visible in the health route,
 *   - the repair restores the entries of the missing and of the partial
 *     batches, exactly once,
 *   - the repair never drops an entry whose payload is not in the queue
 *     any more, and it never doubles an entry,
 *   - the repair writes the index atomically,
 *   - a machine token may not repair the index of a tenant.
 */

import { afterEach, describe, expect, test } from "bun:test";
import {
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	LOG_ADMIN_SCOPE,
	LogCredentialStore,
	LogIndexStore,
	LogIngestService,
	LogOutbox,
	createLogHttpHandler,
	hashToken,
} from "../src/server/index.js";
import { LOG_SCHEMA_VERSION } from "../src/types.js";

/** The token of the administrator of the receiver. */
const ADMIN_TOKEN = "admin-token-of-the-receiver";
/** The token of a machine that may write. */
const MACHINE_TOKEN = "machine-token-of-the-first-machine";
/** The clock of the receiver: the day of the batches of the tests. */
const CLOCK = Date.parse("2026-10-24T09:00:00.000Z");
/** The day of the batches of the tests. */
const DAY = "2026-10-24";
/** The tenant of the tests. */
const TENANT = "acme";

const created: string[] = [];
const servers: Server[] = [];

function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "log-index-repair-"));
	created.push(dir);
	return dir;
}

afterEach(() => {
	while (servers.length > 0) servers.pop()?.close();
	while (created.length > 0) {
		rmSync(created.pop() as string, { recursive: true, force: true });
	}
});

/** A receiver of the tests. */
interface Receiver {
	url: string;
	dir: string;
	indexDir: string;
}

/**
 * Start a receiver.
 *
 * With `brokenIndex` the directory of the index is a file, so every write
 * of the index fails the way it fails when the store cannot be written.
 */
async function startReceiver(options: { brokenIndex?: boolean } = {}): Promise<Receiver> {
	const dir = tempDir();
	const credentialsPath = join(dir, "log-ingest-credentials.json");
	writeFileSync(
		credentialsPath,
		JSON.stringify({
			credentials: [
				{
					id: "admin",
					tenantId: TENANT,
					scopes: ["logs:write", "logs:read", LOG_ADMIN_SCOPE],
					tokenHash: hashToken(ADMIN_TOKEN),
					createdAt: "2026-01-01T00:00:00.000Z",
				},
				{
					id: "machine",
					tenantId: TENANT,
					scopes: ["logs:write"],
					tokenHash: hashToken(MACHINE_TOKEN),
					createdAt: "2026-01-01T00:00:00.000Z",
				},
			],
		}),
	);

	const store = LogCredentialStore.load({ path: credentialsPath, env: {} });
	const outbox = new LogOutbox({ dir: join(dir, "outbox") });
	const indexDir = join(dir, "index");
	if (options.brokenIndex) writeFileSync(indexDir, "the index is a file, not a directory");
	const index = new LogIndexStore({ dir: indexDir, now: () => CLOCK });
	const service = new LogIngestService({
		credentials: store,
		outbox,
		index,
		now: () => CLOCK,
	});
	const handler = createLogHttpHandler({ service, outbox, index });
	const server = createServer((req, res) => {
		void handler(req, res);
	});
	servers.push(server);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	const port = typeof address === "object" && address ? address.port : 0;
	return { url: `http://127.0.0.1:${port}`, dir, indexDir };
}

/** A batch of the tests. */
function batch(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		schemaVersion: LOG_SCHEMA_VERSION,
		batchId: "batch-1",
		app: "pi-harness",
		installationId: "aaaaaaaa-1111-2222-3333-444444444444",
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
	return {
		status: response.status,
		body: (await response.json().catch(() => ({}))) as Record<string, unknown>,
	};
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
	return {
		status: response.status,
		body: (await response.json().catch(() => ({}))) as Record<string, unknown>,
	};
}

/** The entries that the query of the receiver answers. */
async function entriesOf(receiver: Receiver): Promise<Array<Record<string, unknown>>> {
	const queried = await post(receiver.url, "/api/logs/query", {}, ADMIN_TOKEN);
	expect(queried.status).toBe(200);
	return (queried.body.entries ?? []) as Array<Record<string, unknown>>;
}

/** The day file of the index. */
function dayFile(receiver: Receiver): string {
	return join(receiver.indexDir, TENANT, `${DAY}.ndjson`);
}

describe("the failed index write", () => {
	test("is accepted, invisible to the query and visible in the health", async () => {
		const receiver = await startReceiver({ brokenIndex: true });

		const accepted = await post(receiver.url, "/api/logs", batch(), MACHINE_TOKEN);
		expect(accepted.status).toBe(202);
		expect(accepted.body.accepted).toBe(1);

		// The batch is durable, but the index does not hold it.
		expect(await entriesOf(receiver)).toHaveLength(0);

		const health = await get(receiver.url, "/api/logs/health", MACHINE_TOKEN);
		expect(health.status).toBe(200);
		const state = health.body.index as { failures?: number; lastError?: string };
		expect(state.failures).toBe(1);
		// The code of the failure, never a path of the store.
		expect(typeof state.lastError).toBe("string");
		expect(state.lastError).not.toContain("/");
	});

	test("does not lose the batch itself", async () => {
		const receiver = await startReceiver({ brokenIndex: true });
		const accepted = await post(receiver.url, "/api/logs", batch(), MACHINE_TOKEN);
		expect(accepted.status).toBe(202);
		// The queue holds the payload of the batch: the truth survives.
		const queued = readdirSync(join(receiver.dir, "outbox", "pending")).filter((name) =>
			name.endsWith(".json") && !name.endsWith(".meta.json"),
		);
		expect(queued).toHaveLength(1);
	});
});

describe("the repair of the index", () => {
	test("restores the entries of a batch that the index lost", async () => {
		const receiver = await startReceiver();
		const accepted = await post(receiver.url, "/api/logs", batch(), MACHINE_TOKEN);
		expect(accepted.status).toBe(202);
		expect(await entriesOf(receiver)).toHaveLength(1);

		// The drift: the write of the index failed and the day file is gone.
		rmSync(dayFile(receiver), { force: true });
		expect(await entriesOf(receiver)).toHaveLength(0);

		const repaired = await post(receiver.url, "/api/logs/admin/rebuild-index", {}, ADMIN_TOKEN);
		expect(repaired.status).toBe(200);
		expect(repaired.body.repairedBatches).toBe(1);
		expect(repaired.body.entriesRebuilt).toBe(1);
		expect(repaired.body.days).toEqual([DAY]);

		const entries = await entriesOf(receiver);
		expect(entries).toHaveLength(1);
		expect(entries[0]?.batchId).toBe("batch-1");
		// The object key of the archive is re-derived exactly.
		expect(entries[0]?.r2Key).toBe("logs/acme/2026/10/24/09/batch-1.ndjson");
	});

	test("does not double the entries when it runs twice", async () => {
		const receiver = await startReceiver();
		await post(receiver.url, "/api/logs", batch(), MACHINE_TOKEN);

		const first = await post(receiver.url, "/api/logs/admin/rebuild-index", {}, ADMIN_TOKEN);
		expect(first.status).toBe(200);
		const second = await post(receiver.url, "/api/logs/admin/rebuild-index", {}, ADMIN_TOKEN);
		expect(second.status).toBe(200);

		expect(await entriesOf(receiver)).toHaveLength(1);
		const lines = readFileSync(dayFile(receiver), "utf8").split("\n").filter((line) => line.trim());
		expect(lines).toHaveLength(1);
	});

	test("completes a batch that was only partly in the index", async () => {
		const receiver = await startReceiver();
		const twoRecords = batch({
			records: [
				{
					ts: "2026-10-24T09:00:00.000Z",
					level: "error",
					source: "harness.test",
					event: "service.failed",
					message: "boom",
				},
				{
					ts: "2026-10-24T09:00:01.000Z",
					level: "warn",
					source: "harness.test",
					event: "service.slow",
					message: "slow",
				},
			],
		});
		await post(receiver.url, "/api/logs", twoRecords, MACHINE_TOKEN);
		expect(await entriesOf(receiver)).toHaveLength(2);

		// A partial write: only the first record of the batch is there.
		const lines = readFileSync(dayFile(receiver), "utf8").split("\n").filter((line) => line.trim());
		writeFileSync(dayFile(receiver), `${lines[0]}\n`);
		expect(await entriesOf(receiver)).toHaveLength(1);

		const repaired = await post(receiver.url, "/api/logs/admin/rebuild-index", {}, ADMIN_TOKEN);
		expect(repaired.status).toBe(200);
		expect(repaired.body.repairedPartials).toBe(1);
		expect(await entriesOf(receiver)).toHaveLength(2);
	});

	test("keeps an entry whose payload is not in the queue any more", async () => {
		const receiver = await startReceiver();
		await post(receiver.url, "/api/logs", batch(), MACHINE_TOKEN);

		// The payload of an older batch was pruned by the retention, but
		// its entry is still a true record.
		const older = {
			tenantId: TENANT,
			installationId: "aaaaaaaa-1111-2222-3333-444444444444",
			ts: "2026-10-24T08:00:00.000Z",
			level: "info",
			source: "harness.test",
			event: "service.old",
			batchId: "batch-old",
		};
		writeFileSync(dayFile(receiver), `${readFileSync(dayFile(receiver), "utf8")}${JSON.stringify(older)}\n`);

		const repaired = await post(receiver.url, "/api/logs/admin/rebuild-index", {}, ADMIN_TOKEN);
		expect(repaired.status).toBe(200);
		expect(repaired.body.entriesKept).toBe(1);

		const entries = await entriesOf(receiver);
		expect(entries).toHaveLength(2);
		expect(entries.map((entry) => entry.batchId).sort()).toEqual(["batch-1", "batch-old"]);
	});

	test("writes the index atomically and leaves no temporary file", async () => {
		const receiver = await startReceiver();
		await post(receiver.url, "/api/logs", batch(), MACHINE_TOKEN);
		await post(receiver.url, "/api/logs/admin/rebuild-index", {}, ADMIN_TOKEN);
		expect(readdirSync(join(receiver.indexDir, TENANT)).sort()).toEqual([`${DAY}.ndjson`]);
	});

	test("is refused without the scope of an administrator", async () => {
		const receiver = await startReceiver();
		const machine = await post(receiver.url, "/api/logs/admin/rebuild-index", {}, MACHINE_TOKEN);
		expect(machine.status).toBe(403);
		const anonymous = await post(receiver.url, "/api/logs/admin/rebuild-index", {}, undefined);
		expect(anonymous.status).toBe(401);
	});
});
