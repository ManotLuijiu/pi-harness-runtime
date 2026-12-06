/**
 * The acceptance of a deployed receiver of the centralized application logs.
 *
 * The checks run against the deployed receiver on its loopback port, with
 * the credential read from the key file of the machine. The value of the
 * token is never printed.
 *
 * The stores accumulate: a run that delivers one batch adds one entry and
 * one queued batch, and the next run adds one more. The checks are
 * therefore relative to the state before the run, and the property of the
 * repair of #412 is measured exactly: the delivery of the SAME batch a
 * second time adds NOTHING.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

const BASE = process.env.RECEIVER_URL ?? "http://127.0.0.1:18099";
const TOKEN = readFileSync(
	join(homedir(), ".pi-harness-runtime", "keys", "log-ingest-token.txt"),
	"utf8",
).trim();

/** The body of the health route. */
interface HealthBody {
	configured?: boolean;
	outbox?: { pending?: number; failures?: number };
}

/** The body of an accepted batch. */
interface WriteBody {
	accepted?: number;
	tenantId?: string;
	duplicate?: boolean;
}

/** One entry of the metadata read-back. */
interface QueryEntry {
	batchId?: string;
}

/** The body of the metadata query. */
interface QueryBody {
	entries?: QueryEntry[];
	hasMore?: boolean;
	truncated?: boolean;
}

interface CallResult {
	status: number;
	body: unknown;
}

/** One record of a batch. */
interface BatchRecord {
	ts: string;
	level: string;
	source: string;
	event: string;
	message: string;
}

/** A batch that satisfies the schema of the ingest. */
interface BatchBody {
	schemaVersion: number;
	batchId: string;
	installationId: string;
	app: string;
	sentAt: string;
	records: BatchRecord[];
	/** The body may carry a tenant; the server ignores it. */
	tenantId?: string;
}

/** A batch that satisfies the schema of the ingest. */
function batch(batchId: string, event = "service.accepted"): BatchBody {
	return {
		schemaVersion: 2,
		batchId,
		installationId: "acceptance-01",
		app: "harness-runtime",
		sentAt: new Date().toISOString(),
		records: [
			{
				ts: new Date().toISOString(),
				level: "info",
				source: "acceptance",
				event,
				message: "the acceptance of the deployed receiver",
			},
		],
	};
}

async function call(
	path: string,
	init: RequestInit & { token?: string } = {},
): Promise<CallResult> {
	const headers = new Headers(init.headers as HeadersInit | undefined);
	headers.set("content-type", "application/json");
	if (init.token !== undefined) headers.set("authorization", `Bearer ${init.token}`);
	const response = await fetch(`${BASE}${path}`, { ...init, headers });
	const text = await response.text();
	let body: unknown = undefined;
	try {
		body = text ? JSON.parse(text) : undefined;
	} catch {
		body = text;
	}
	return { status: response.status, body };
}

/** The body of a response, with the shape of the route. */
function bodyOf<T>(result: CallResult): T {
	return result.body as T;
}

const results: { name: string; ok: boolean; detail: string }[] = [];
function check(name: string, ok: boolean, detail: string): void {
	results.push({ name, ok, detail });
}

const BATCH_ID = `acceptance-${Date.now()}`;

// The state before this run: the stores keep what earlier runs delivered.
const baselineQuery = await call("/api/logs/query", {
	method: "POST",
	token: TOKEN,
	body: JSON.stringify({ limit: 500 }),
});
const baselineEntries: QueryEntry[] = bodyOf<QueryBody>(baselineQuery).entries ?? [];
const baselineHealth = await call("/api/logs/health", { token: TOKEN });
const baselinePending: number = bodyOf<HealthBody>(baselineHealth).outbox?.pending ?? 0;

// 1. The health route refuses a request without a credential.
{
	const r = await call("/api/logs/health");
	check("health without a credential is refused", r.status === 401, `status=${r.status}`);
}

// 2. The health route answers with the credential.
{
	const r = await call("/api/logs/health", { token: TOKEN });
	const body = bodyOf<HealthBody>(r);
	check(
		"health with the credential answers 200 and is configured",
		r.status === 200 && body.configured === true,
		`status=${r.status} configured=${body.configured}`,
	);
}

// 3. A write without a credential is refused.
{
	const r = await call("/api/logs", { method: "POST", body: JSON.stringify(batch(BATCH_ID)) });
	check("a write without a credential is refused", r.status === 401, `status=${r.status}`);
}

// 4. A write with a wrong credential is refused.
{
	const r = await call("/api/logs", {
		method: "POST",
		token: "not-the-token",
		body: JSON.stringify(batch(BATCH_ID)),
	});
	check("a write with a wrong credential is refused", r.status === 401, `status=${r.status}`);
}

// 5. A valid write is accepted.
{
	const r = await call("/api/logs", {
		method: "POST",
		token: TOKEN,
		body: JSON.stringify(batch(BATCH_ID)),
	});
	const body = bodyOf<WriteBody>(r);
	check(
		"a valid write is accepted with 202",
		r.status === 202 && body.accepted === 1,
		`status=${r.status} accepted=${body.accepted}`,
	);
	check(
		"the tenant comes from the credential",
		body.tenantId === "frappe-target",
		`tenantId=${body.tenantId}`,
	);
	check(
		"the first delivery is not a duplicate",
		body.duplicate === false,
		`duplicate=${body.duplicate}`,
	);
}

// 6. The same batch again is a duplicate, and it is still 202.
{
	const r = await call("/api/logs", {
		method: "POST",
		token: TOKEN,
		body: JSON.stringify(batch(BATCH_ID)),
	});
	const body = bodyOf<WriteBody>(r);
	check(
		"the same batch again is a duplicate with 202",
		r.status === 202 && body.duplicate === true,
		`status=${r.status} duplicate=${body.duplicate}`,
	);
}

// 7. The read-back holds exactly ONE entry for the delivered batch, and the
//    store grew by exactly one entry: the repair of #412 in the deployed
//    code, measured against the state before this run.
{
	const r = await call("/api/logs/query", {
		method: "POST",
		token: TOKEN,
		body: JSON.stringify({ limit: 500 }),
	});
	const body = bodyOf<QueryBody>(r);
	const entries: QueryEntry[] = body.entries ?? [];
	const mine = entries.filter((entry) => entry.batchId === BATCH_ID);
	check("the query answers 200", r.status === 200, `status=${r.status}`);
	check(
		"the read-back holds one entry for the delivered batch",
		mine.length === 1,
		`entries of the batch=${mine.length}`,
	);
	check(
		"the read-back grew by exactly one entry",
		entries.length === baselineEntries.length + 1,
		`before=${baselineEntries.length} after=${entries.length}`,
	);
	check(
		"the read-back is not truncated",
		body.hasMore !== true && body.truncated !== true,
		`hasMore=${body.hasMore} truncated=${body.truncated}`,
	);
}

// 8. The derived incidents answer.
{
	const r = await call("/api/logs/incidents", {
		method: "POST",
		token: TOKEN,
		body: JSON.stringify({}),
	});
	check("the incidents query answers 200", r.status === 200, `status=${r.status}`);
}

// 9. The health route reports the durable queue: one batch more than
//    before this run, and no failure.
{
	const r = await call("/api/logs/health", { token: TOKEN });
	const body = bodyOf<HealthBody>(r);
	check(
		"the health route reports one batch more than before and no failure",
		r.status === 200 && body.outbox?.pending === baselinePending + 1 && body.outbox?.failures === 0,
		`pending=${body.outbox?.pending} (before ${baselinePending}) failures=${body.outbox?.failures}`,
	);
}

// 10. A forged tenant in the body is ignored.
{
	const r = await call("/api/logs", {
		method: "POST",
		token: TOKEN,
		body: JSON.stringify({ ...batch(BATCH_ID), tenantId: "forged-tenant" }),
	});
	const body = bodyOf<WriteBody>(r);
	check(
		"a forged tenant in the body is ignored",
		body.tenantId === "frappe-target",
		`tenantId=${body.tenantId}`,
	);
}

// 11. The query refuses a request without a credential.
{
	const r = await call("/api/logs/query", { method: "POST", body: JSON.stringify({}) });
	check("the query refuses a request without a credential", r.status === 401, `status=${r.status}`);
}

let failed = 0;
for (const r of results) {
	if (!r.ok) failed++;
	process.stdout.write(`${r.ok ? "PASS" : "FAIL"}  ${r.name}  (${r.detail})\n`);
}
process.stdout.write(`\n${results.length - failed}/${results.length} checks passed\n`);
process.exit(failed === 0 ? 0 : 1);
