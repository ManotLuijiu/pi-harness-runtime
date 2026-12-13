/**
 * Verify the installed copy of the harness.
 *
 * The check runs against the installation itself, never against the
 * repository: the version, the four limits of the spool, the order of the
 * spool files, the retention before the replay and the message without
 * question text.
 *
 *   bun scripts/verify-installed-copy.mjs [path] [expected-version]
 *
 * The path defaults to the copy that the agent installs, the expected
 * version defaults to the version of the repository. The script exits with
 * a non-zero status when a check fails.
 *
 * The script runs with bun: the installation ships the harness as
 * TypeScript, and node does not strip the types of a file under
 * node_modules.
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

const install =
	process.argv[2] ?? join(homedir(), ".pi/agent/npm/node_modules/pi-harness-runtime");
const repositoryVersion = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
const expectedVersion = process.argv[3] ?? repositoryVersion;

if (!existsSync(join(install, "package.json"))) {
	console.error(`verify-installed-copy: no installation at ${install}`);
	process.exit(2);
}

const { resolveLogSinkConfig } = await import(`${install}/packages/logging/dist/config.js`);
const { LogSpool } = await import(`${install}/packages/logging/dist/spool.js`);
const { LogShipper } = await import(`${install}/packages/logging/dist/shipper.js`);
const { DecisionRuntime } = await import(`${install}/harness/decision-runtime.ts`);

const results = [];

async function check(name, run) {
	try {
		await run();
		results.push(`ok    ${name}`);
	} catch (error) {
		results.push(`FAIL  ${name}: ${error.message}`);
		process.exitCode = 1;
	}
}

/** A batch whose records are big enough to fill a file. */
function bigBatch(tag) {
	return {
		schemaVersion: 1,
		batchId: "batch-1",
		app: "test",
		installationId: "11111111-2222-3333-4444-555555555555",
		hostLabel: "localhost",
		sentAt: new Date().toISOString(),
		records: Array.from({ length: 4 }, (_, index) => ({
			ts: new Date().toISOString(),
			level: "info",
			source: "test",
			event: `${tag}-${index}-${"x".repeat(600)}`,
		})),
	};
}

/** One record as the spool holds it. */
function record(event) {
	return { ts: new Date().toISOString(), level: "info", source: "test", event };
}

await check("the installed copy reports its version", () => {
	const installed = JSON.parse(readFileSync(join(install, "package.json"), "utf8")).version;
	assert.equal(installed, expectedVersion);
});

await check("the four limits of the installed spool", () => {
	// The limits are the ones that the installation ships: the environment
	// of the machine must not change the answer, so the configuration is
	// resolved with an empty environment. The check therefore proves the
	// defaults of the installed copy and not the settings of the shell
	// that runs it.
	const config = resolveLogSinkConfig({ env: {} });
	assert.equal(config.spoolMaxFileBytes, 5242880);
	assert.equal(config.spoolMaxFiles, 20);
	assert.equal(config.spoolRetentionDays, 14);
	assert.equal(config.spoolMaxEvents, 2000);
});

const dir = mkdtempSync(join(tmpdir(), "installed-spool-"));
await check("the newest event survives a cap after a same-day rotation", () => {
	const spool = new LogSpool({ dir, maxFileBytes: 1024, maxEvents: 1 });
	spool.append(bigBatch("old"));
	spool.append(bigBatch("new"));
	const records = spool.list().flatMap((file) => spool.read(file));
	assert.equal(records.length, 1);
	assert.ok(records[0].event.startsWith("new"), "the newest event must survive");
});

await check("an expired file is not uploaded after the reconnect", async () => {
	const replayDir = mkdtempSync(join(tmpdir(), "installed-replay-"));
	const spool = new LogSpool({ dir: replayDir, retentionDays: 14 });
	const expired = join(replayDir, "logs-spool-2026-12-07.ndjson");
	writeFileSync(expired, `${JSON.stringify(record("expired"))}\n`, "utf8");
	const old = new Date(Date.now() - 20 * 24 * 60 * 60 * 1000);
	utimesSync(expired, old, old);
	const fresh = join(replayDir, "logs-spool-2026-12-11.ndjson");
	writeFileSync(fresh, `${JSON.stringify(record("fresh"))}\n`, "utf8");

	const batches = [];
	const shipper = new LogShipper({
		transports: [
			{
				name: "recorder",
				async send(batch) {
					batches.push(batch);
				},
			},
		],
		spool,
		flushIntervalMs: 0,
	});
	await shipper.flush();
	const events = batches.flatMap((batch) => batch.records.map((entry) => entry.event));
	assert.ok(!events.includes("expired"), "the expired file must not be uploaded");
	assert.ok(events.includes("fresh"), "the file inside the retention must be uploaded");
	rmSync(replayDir, { recursive: true, force: true });
});

await check("a message without question text does not crash", () => {
	const runtime = new DecisionRuntime({ workspace: homedir(), now: () => 1_700_000_000_000 });
	const plan = runtime.planOf({
		sessionId: "s-1",
		generation: 1,
		units: [
			{
				id: "du-receiver",
				action: "repair the receiver race",
				alternatives: [],
				kind: "approval",
				grounding: "grounded",
			},
		],
		requestText: "repair the receiver race",
	});
	// The plan holds the unit of the request: a plan that is empty means
	// that the decision of the request was lost.
	assert.ok(
		plan.entries.some((entry) => entry.unitId === "du-receiver"),
		"the plan of the request must hold its unit",
	);
	// A message without the text of the request is planned as well: the
	// text is optional, and the plan keeps the unit of the message.
	const withoutText = runtime.planOf({
		sessionId: "s-1",
		generation: 2,
		units: [
			{
				id: "du-without-text",
				action: "repair the receiver race",
				alternatives: [],
				kind: "approval",
				grounding: "grounded",
			},
		],
	});
	assert.ok(
		withoutText.entries.some((entry) => entry.unitId === "du-without-text"),
		"the plan of a message without request text must hold its unit",
	);
	assert.equal(runtime.entryFor(undefined), undefined);
	assert.equal(runtime.suppressedBy(undefined), undefined);
});

rmSync(dir, { recursive: true, force: true });

console.log(`installed copy: ${install}`);
console.log(`expected version: ${expectedVersion}`);
console.log(results.join("\n"));
