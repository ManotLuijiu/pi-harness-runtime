#!/usr/bin/env bun
/**
 * The live acceptance of the disk status of the workspace.
 *
 * Usage:
 *   PI_HARNESS_E2E=1 bun run e2e/workspace-disk-status.e2e.ts
 *
 * What is real here and what is synthetic:
 *
 * - Real: the pi host (the headless RPC mode of the installed release), the
 *   harness extension of this repository, the measurement of the filesystem
 *   of the workspace, the row of the status that carries the free space, the
 *   timer that refreshes it and the teardown of the session. The session is
 *   a real session of the real host.
 * - Synthetic: nothing about the disk. The measurement is the real
 *   `statfs` of the real filesystem of the workspace. The model is a local
 *   service that speaks the Anthropic messages API, so the quota of the
 *   owner of the machine is never touched.
 *
 * What the script proves:
 *
 * 1. The row of the workspace carries a real measurement of the filesystem
 *    of the workspace: the free space and the percentage in the row match
 *    the statistics of the operating system, in the same unit (GiB) and
 *    the same percentage definition (used / (used + available)).
 * 2. The measurement is refreshed: a second row with a fresh measurement
 *    arrives after the refresh interval.
 * 3. A reloaded session measures again: a second session against the same
 *    profile publishes the row with a real measurement of its own.
 * 4. The disk of the workspace is never filled to test a warning: the
 *    warning and the critical state are proven with injected statistics in
 *    the focused tier, not here.
 *
 * What the script does not prove: the behaviour on a machine whose
 * workspace is on a network mount or a container volume, and the state of a
 * workspace whose filesystem disappears while the session runs. Both stay
 * open in the issue.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { statfs } from "node:fs/promises";
import { Checklist, PiRpcHost, sleep } from "./helpers/pi-rpc-host.ts";

if (process.env.PI_HARNESS_E2E !== "1") {
	console.error(
		"SKIP: set PI_HARNESS_E2E=1 to run the live acceptance of the disk status",
	);
	process.exit(0);
}

/** The budget for the first row of the workspace. */
const FIRST_ROW_TIMEOUT_MS = 60_000;
/**
 * The budget for the refreshed row.
 *
 * The sampler refreshes at most once a minute, so the acceptance waits a
 * little longer than that interval. The wait is bounded and the failure is
 * reported honestly.
 */
const REFRESH_TIMEOUT_MS = 90_000;
/** The budget for the row of the reloaded session. */
const RELOAD_TIMEOUT_MS = 60_000;
/** The budget for the teardown of a session. */
const STOP_TIMEOUT_MS = 10_000;

/**
 * The row of the workspace in the protocol of the host.
 *
 * The host renders every status value on one shared line, so the row of
 * the workspace is published under its own key. The helper of the host
 * keeps the text of every status value, so the row of the workspace is
 * recognised by the segment of the disk.
 */
const DISK_SEGMENT = /Disk:\s*([^|]+)/;

const checklist = new Checklist();

/**
 * The synthetic model provider.
 *
 * The service speaks the Anthropic messages API, in the streamed and in the
 * plain shape, because Pi asks for a stream. It answers every request with
 * a short text: the acceptance never depends on the answer, the model only
 * has to be there so the session runs.
 */
class SyntheticModelProvider {
	private readonly server: Server;
	port = 0;
	requests = 0;

	constructor() {
		this.server = createServer((req, res) => this.handle(req, res));
	}

	private handle(req: IncomingMessage, res: ServerResponse): void {
		let body = "";
		req.on("data", (chunk) => {
			body += chunk;
		});
		req.on("end", () => {
			this.requests += 1;
			const answer = { text: "The workspace is measured." };
			if (wantsStream(body)) {
				writeStream(res, answer);
				return;
			}
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(JSON.stringify(plainAnswer(answer)));
		});
	}

	async start(): Promise<void> {
		await new Promise<void>((resolve) => {
			this.server.listen(0, "127.0.0.1", resolve);
		});
		this.port = (this.server.address() as AddressInfo).port;
	}

	async stop(): Promise<void> {
		await new Promise<void>((resolve) => {
			this.server.close(() => resolve());
		});
	}

	get baseUrl(): string {
		return `http://127.0.0.1:${this.port}`;
	}
}

/** The answer of the model: a short text. */
interface SyntheticAnswer {
	text: string;
}

/** Whether the provider was asked for a stream. */
function wantsStream(body: string): boolean {
	return /"stream"\s*:\s*true/.test(body);
}

/** Write the answer of the provider in the streamed shape. */
function writeStream(res: ServerResponse, answer: SyntheticAnswer): void {
	res.writeHead(200, {
		"Content-Type": "text/event-stream",
		"Cache-Control": "no-cache",
	});
	const events = [
		{ type: "message_start", message: { role: "assistant", content: [] } },
		{
			type: "content_block_start",
			index: 0,
			content_block: { type: "text", text: "" },
		},
		{
			type: "content_block_delta",
			index: 0,
			delta: { type: "text_delta", text: answer.text },
		},
		{ type: "content_block_stop", index: 0 },
		{
			type: "message_delta",
			delta: { stop_reason: "end_turn" },
			usage: { input_tokens: 1, output_tokens: 1 },
		},
		{ type: "message_stop" },
	];
	for (const event of events) {
		res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
	}
	res.end();
}

/** Write the answer of the provider in the plain shape. */
function plainAnswer(answer: SyntheticAnswer): Record<string, unknown> {
	return {
		id: "msg_disk_acceptance",
		type: "message",
		role: "assistant",
		model: "local-disk-fixture",
		content: [{ type: "text", text: answer.text }],
		stop_reason: "end_turn",
		usage: { input_tokens: 1, output_tokens: 1 },
	};
}

/**
 * The profile of the agent of the acceptance.
 *
 * The models of the acceptance are its own: the session talks to the local
 * provider and never to the provider of the owner of the machine.
 */
function writeAgentProfile(agentDir: string, provider: SyntheticModelProvider): void {
	mkdirSync(agentDir, { recursive: true });
	writeFileSync(
		join(agentDir, "models.json"),
		JSON.stringify(
			{
				providers: {
					localdisk: {
						name: "Local disk fixture",
						baseUrl: provider.baseUrl,
						apiKey: "standin-local-key",
						api: "anthropic-messages",
						models: [
							{
								id: "local-disk-model",
								name: "Local disk model",
								contextWindow: 20000,
								maxTokens: 1024,
								reasoning: false,
							},
						],
					},
				},
			},
			null,
			2,
		),
	);
	writeFileSync(
		join(agentDir, "settings.json"),
		JSON.stringify(
			{
				defaultProjectTrust: "always",
				quietStartup: true,
				enableAnalytics: false,
				compaction: {
					enabled: true,
					reserveTokens: 512,
					keepRecentTokens: 256,
				},
				steeringMode: "one-at-a-time",
				followUpMode: "one-at-a-time",
			},
			null,
			2,
		),
	);
}

/**
 * The disk segment of a row of the workspace.
 */
function diskSegmentOf(rows: string[]): string | null {
	for (const row of rows) {
		const match = DISK_SEGMENT.exec(row);
		if (match) return match[1].trim();
	}
	return null;
}

/**
 * The rows of the workspace that carry a disk segment.
 */
function diskRowsOf(rows: string[]): string[] {
	return rows.filter((row) => DISK_SEGMENT.test(row));
}

/**
 * The free space and the percentage of a disk segment.
 *
 * The segment reads `55 GiB free (45% used)`, with a level in front
 * (`[WARN] 12 GiB free (88% used)`) and a stale marker at the end.
 */
function parseDiskSegment(segment: string): { gib: number; percent: number | null } | null {
	const match = /([0-9]+(?:\.[0-9]+)?)\s*GiB free(?:\s*\(([0-9]+)% used\))?/.exec(segment);
	if (!match) return null;
	const gib = Number(match[1]);
	const percent = match[2] === undefined ? null : Number(match[2]);
	if (!Number.isFinite(gib)) return null;
	return { gib, percent };
}

/**
 * The statistics of the operating system for a path.
 *
 * The definition is the one of the plan: the space available to the user
 * is bavail, the used space is the total minus the free space, and the
 * percentage is used / (used + available).
 */
async function osStatistics(path: string): Promise<{
	availableBytes: bigint;
	usedBytes: bigint;
	percent: number | null;
}> {
	const stats = await statfs(path, { bigint: true });
	const total = stats.bsize * stats.blocks;
	const free = stats.bsize * stats.bfree;
	const available = stats.bsize * stats.bavail;
	const used = total > free ? total - free : 0n;
	const capacity = used + available;
	const percent = capacity > 0n ? (Number(used) / Number(capacity)) * 100 : null;
	return { availableBytes: available, usedBytes: used, percent };
}

/** The gibibytes of a number of bytes, with one decimal. */
function toGib(bytes: bigint): number {
	const gib = Number(bytes / 1024n ** 3n);
	const rest = Number((bytes % 1024n ** 3n) * 10n / 1024n ** 3n);
	return Math.round((gib + rest / 10) * 10) / 10;
}

/**
 * Wait for a row of the workspace that carries a disk segment.
 *
 * The wait is bounded: a session that never publishes the row fails the
 * acceptance instead of hanging.
 */
async function waitForDiskRow(
	host: PiRpcHost,
	timeoutMs: number,
	label: string,
): Promise<string | null> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const segment = diskSegmentOf(host.statusRows);
		if (segment) return segment;
		await sleep(250);
	}
	console.error(`the timeout of ${label} passed without a disk segment`);
	return null;
}

/**
 * Wait for a row of the workspace that carries a measurement of its own.
 *
 * The refreshed row arrives after the refresh interval, so the acceptance
 * waits for a row that is not the first one.
 */
async function waitForRefreshedRow(
	host: PiRpcHost,
	timeoutMs: number,
): Promise<string | null> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const rows = diskRowsOf(host.statusRows);
		if (rows.length >= 2) return diskSegmentOf(rows.slice(1));
		await sleep(250);
	}
	return null;
}

async function main(): Promise<void> {
	const root = mkdtempSync(join(tmpdir(), "disk-status-"));
	const workDir = join(root, "workspace");
	const sessionDir = join(root, "sessions");
	const agentDir = join(root, "agent");
	mkdirSync(workDir, { recursive: true });
	mkdirSync(sessionDir, { recursive: true });
	mkdirSync(agentDir, { recursive: true });

	const provider = new SyntheticModelProvider();
	await provider.start();
	writeAgentProfile(agentDir, provider);

	const homeDir = join(root, "home");
	mkdirSync(homeDir, { recursive: true });

	const first = new PiRpcHost({
		workDir,
		sessionDir,
		model: "localdisk/local-disk-model",
		env: {
			HOME: homeDir,
			PI_CODING_AGENT_DIR: agentDir,
		},
	});

	try {
		// The row of the workspace is published when the session starts, so
		// the acceptance does not need a prompt: no request reaches the
		// provider and the quota of the owner is never touched.
		const segment = await waitForDiskRow(first, FIRST_ROW_TIMEOUT_MS, "the first row");
		checklist.check(segment !== null, "the row of the workspace carries a disk segment");
		if (segment) {
			console.log(`the disk segment of the first row: ${segment}`);
			checklist.check(
				segment !== "unavailable",
				`the disk of the workspace is measured (${segment})`,
			);
			const parsed = parseDiskSegment(segment);
			checklist.check(parsed !== null, `the disk segment is readable (${segment})`);
			if (parsed) {
				const os = await osStatistics(workDir);
				const osGib = toGib(os.availableBytes);
				checklist.check(
					Math.abs(parsed.gib - osGib) <= 0.1,
					`the free space of the row matches the operating system (${parsed.gib} GiB vs ${osGib} GiB)`,
				);
				if (parsed.percent !== null && os.percent !== null) {
					const expected = Math.round(os.percent);
					checklist.check(
						Math.abs(parsed.percent - expected) <= 1,
						`the percentage of the row matches the operating system (${parsed.percent}% vs ${expected}%)`,
					);
				} else {
					checklist.check(false, "the row carries a percentage of the used space");
				}
			}
		}

		// The refresh: the sampler measures again at most once a minute, and
		// the new measurement publishes the row again.
		const refreshed = await waitForRefreshedRow(first, REFRESH_TIMEOUT_MS);
		checklist.check(
			refreshed !== null,
			"the row of the workspace is refreshed after the refresh interval",
		);
		if (refreshed) {
			console.log(`the disk segment of the refreshed row: ${refreshed}`);
			const parsed = parseDiskSegment(refreshed);
			checklist.check(
				parsed !== null && parsed.gib > 0,
				`the refreshed row carries a real measurement (${refreshed})`,
			);
		}
	} finally {
		await first.stop();
	}

	// The reload: a second session against the same profile measures again
	// and publishes the row with a measurement of its own.
	const second = new PiRpcHost({
		workDir,
		sessionDir,
		model: "localdisk/local-disk-model",
		env: {
			HOME: homeDir,
			PI_CODING_AGENT_DIR: agentDir,
		},
	});
	try {
		const segment = await waitForDiskRow(second, RELOAD_TIMEOUT_MS, "the reloaded row");
		checklist.check(
			segment !== null,
			"the reloaded session publishes a row of the workspace",
		);
		if (segment) {
			console.log(`the disk segment of the reloaded row: ${segment}`);
			checklist.check(
				segment !== "unavailable",
				`the reloaded session measures the disk of the workspace (${segment})`,
			);
		}
	} finally {
		await second.stop();
	}

	await provider.stop();
	console.log(`the requests of the provider: ${provider.requests}`);
}

await main();

if (checklist.failures.length > 0) {
	console.error(`live acceptance: ${checklist.failures.length} failing checks`);
	process.exit(1);
}
console.log("live acceptance: every check passed");
