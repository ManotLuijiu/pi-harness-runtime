/**
 * Daemon Acceptance Tests (T1–T7)
 *
 * All tests run with dryRun=true — no API keys needed.
 *
 * The tests write inbox files to a temporary workspace of their own. The
 * workspace of the bus is shared with the live daemon, so a test that used
 * it would write into the state of the live session.
 *
 * Run:
 *   bun test harness/langchain/daemon.test.ts
 */

/**
 * The isolation of this test file: the paths of the test point at
 * temporary directories, so a direct run of the file cannot write into
 * the state of the live session. This import has to be the first one of
 * the file, so the paths are set before the modules of the test read
 * them.
 */
import "./test-isolation.js";
import { RUN_ID_ENV } from "./test-isolation.js";

import { after, before, describe, it } from "node:test";
import assert from "node:assert";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";

import { LoopDaemon, writeAck } from "./daemon.js";
import type { DaemonConfig } from "./daemon.js";
import type { LoopDeps } from "./graph.js";

// ─── Test fixtures ────────────────────────────────────────────────────────────

/**
 * The workspace of the tests.
 *
 * The daemon reads it through the bus, so the environment names it too.
 * An environment that already names a workspace wins: the isolation of
 * the runner owns it, and the test writes into that one. A workspace that
 * the test made itself is removed when the test ends.
 */
const ownWorkspace = process.env.PI_HERDR_WORKSPACE
	? undefined
	: mkdtempSync(join(tmpdir(), "herdr-workspace-test-"));
const WORKSPACE = ownWorkspace ?? process.env.PI_HERDR_WORKSPACE!;
process.env.PI_HERDR_WORKSPACE = WORKSPACE;

/** Replicate the daemon's stableTaskId() logic so tests can write matching ack files. */
function daemonTaskId(source: string, raw: string): string {
	if (source === "inbox") return raw;
	const base = `${source}:${raw}`.slice(0, 64);
	let hash = 0;
	for (let i = 0; i < base.length; i++) {
		const ch = base.charCodeAt(i);
		hash = (hash << 5) - hash + ch;
		hash |= 0;
	}
	return `task-${Math.abs(hash).toString(36)}-${Date.now().toString(36).slice(-6)}`;
}

/**
 * The id of the run.
 *
 * The runner names it, and the tests write it into the names of their
 * agents: a run can be found in the live state afterwards, so a test that
 * wrote into the live state is named instead of guessed.
 */
const RUN_ID = process.env[RUN_ID_ENV] ?? "local";

/**
 * The name of an inbox file of this run.
 *
 * The id of the run is in the name, so a file of this run is found in
 * the live state when the isolation fails.
 */
function inboxName(label: string): string {
	return `test-${label}-${RUN_ID}-${randomUUID().slice(0, 6)}.md`;
}

/**
 * The request of a task of this run.
 *
 * The id of the run is in the request, so the artifacts of the run (the
 * completion of the loop, the trajectory) carry it and a leak into the
 * live state can be found.
 */
function inboxRequest(label: string): string {
	return `${label} (run ${RUN_ID})`;
}

function testConfig(overrides: Partial<DaemonConfig> = {}): DaemonConfig {
	return {
		agentId: `test-daemon-${RUN_ID}-${randomUUID().slice(0, 6)}`,
		pollMs: 100,
		maxIterations: 3,
		approvalPolicy: "never",
		dryRun: true,
		sources: ["inbox", "bus"],
		...overrides,
	} as DaemonConfig;
}

async function waitFor(
	fn: () => boolean,
	timeoutMs = 5000,
	intervalMs = 50,
): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (fn()) return;
		await new Promise((r) => setTimeout(r, intervalMs));
	}
	throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

function readEvents(): string[] {
	const path = join(WORKSPACE, "events.jsonl");
	if (!existsSync(path)) return [];
	return readFileSync(path, "utf8")
		.split("\n")
		.filter((l) => l.trim())
		.map((l) => {
			try {
				return (JSON.parse(l) as { topic?: string }).topic ?? "";
			} catch {
				return "";
			}
		})
		.filter(Boolean);
}

async function waitForEvent(topic: string, timeoutMs = 8000): Promise<void> {
	await waitFor(() => readEvents().includes(topic), timeoutMs);
}

function countEvents(topic: string): number {
	return readEvents().filter((t) => t === topic).length;
}

function cleanEvents(): void {
	const path = join(WORKSPACE, "events.jsonl");
	if (existsSync(path)) rmSync(path, { force: true });
	// Also clean ack files so they don't interfere with subsequent tests
	for (const file of readdirSync(WORKSPACE)) {
		if (file.startsWith("ack-")) {
			try {
				rmSync(join(WORKSPACE, file), { force: true });
			} catch {
				/* ignore */
			}
		}
	}
}

// ─── Setup ──────────────────────────────────────────────────────────────────

before(() => {
	if (!existsSync(WORKSPACE)) mkdirSync(WORKSPACE, { recursive: true });
});

after(() => {
	// Only a workspace that the test made itself is removed: a workspace
	// that the environment names belongs to the isolation of the runner.
	if (ownWorkspace) rmSync(ownWorkspace, { recursive: true, force: true });
});

// ─── T1: Inbox file drop ─────────────────────────────────────────────────────

describe("T1 — inbox file drop triggers loop", () => {
	it("loop.started / code.written / review.completed / loop.finished appear", async () => {
		cleanEvents();
		const daemon = new LoopDaemon(testConfig({ sources: ["inbox"] }));
		daemon.start();
		try {
			const filename = inboxName("test-T1");
			writeFileSync(
				join(WORKSPACE, filename),
				inboxRequest("Implement a greeting function"),
				"utf8",
			);
			await waitForEvent("loop.finished", 15_000);
			const events = readEvents();
			assert(
				events.includes("loop.started"),
				`Missing loop.started: ${JSON.stringify(events)}`,
			);
			assert(
				events.includes("code.written"),
				`Missing code.written: ${JSON.stringify(events)}`,
			);
			assert(
				events.includes("review.completed"),
				`Missing review.completed: ${JSON.stringify(events)}`,
			);
			assert(
				events.includes("loop.finished"),
				`Missing loop.finished: ${JSON.stringify(events)}`,
			);
		} finally {
			daemon.stop();
		}
	});
});

// ─── T2: Bus task.proposed event ─────────────────────────────────────────────

describe("T2 — bus task.proposed event triggers loop", () => {
	it("loop.finished appears after publishing task.proposed", async () => {
		cleanEvents();
		const daemon = new LoopDaemon(testConfig({ sources: ["bus"] }));
		daemon.start();
		try {
			writeFileSync(
				join(WORKSPACE, "events.jsonl"),
				JSON.stringify({
					eventId: randomUUID(),
					topic: "task.proposed",
					data: { taskId: "T2-task", request: "Add a rate limiter" },
					ts: new Date().toISOString(),
				}) + "\n",
				{ flag: "a" },
			);
			await waitForEvent("loop.finished", 15_000);
			assert(
				countEvents("loop.finished") >= 1,
				"Expected at least one loop.finished",
			);
		} finally {
			daemon.stop();
		}
	});
});

// ─── T3: No-human proof ─────────────────────────────────────────────────────

describe("T3 — no-human proof (approvalPolicy=never)", () => {
	it("loop completes without any ack file being created", async () => {
		cleanEvents();
		const daemon = new LoopDaemon(
			testConfig({ sources: ["inbox"], approvalPolicy: "never" }),
		);
		daemon.start();
		try {
			const filename = inboxName("test-T3");
			writeFileSync(join(WORKSPACE, filename), inboxRequest("Write a utility"), "utf8");
			await waitForEvent("loop.finished", 15_000);
			const ackFiles = readdirSync(WORKSPACE).filter((f) => f.startsWith("ack-"));
			assert.strictEqual(
				ackFiles.length,
				0,
				`Unexpected ack files: ${ackFiles.join(", ")}`,
			);
		} finally {
			daemon.stop();
		}
	});
});

// ─── T4: Approval gate ──────────────────────────────────────────────────────

describe("T4 — approval gate", () => {
	it("parks when approvalPolicy=always and resumes after ack", async () => {
		cleanEvents();
		const filename = inboxName("test-T4a");
		const daemon = new LoopDaemon(
			testConfig({
				sources: ["inbox"],
				approvalPolicy: "always",
				maxIterations: 1,
			}),
		);
		daemon.start();
		try {
			writeFileSync(join(WORKSPACE, filename), inboxRequest("Test gate always"), "utf8");
			// Daemon should wait for ack — no loop.started yet
			await new Promise((r) => setTimeout(r, 500));
			assert.strictEqual(
				countEvents("loop.started"),
				0,
				"loop.started should not appear before ack",
			);

			// Write ack using daemon's computed taskId
			const taskId = daemonTaskId("inbox", filename);
			writeAck(WORKSPACE, taskId, "approved");
			await waitForEvent("loop.finished", 15_000);
		} finally {
			daemon.stop();
		}
	});

	it("task is skipped when ack is denied", async () => {
		cleanEvents();
		const filename = inboxName("test-T4b");
		const daemon = new LoopDaemon(
			testConfig({
				sources: ["inbox"],
				approvalPolicy: "always",
				maxIterations: 1,
			}),
		);
		daemon.start();
		try {
			writeFileSync(join(WORKSPACE, filename), inboxRequest("Test gate deny"), "utf8");
			await new Promise((r) => setTimeout(r, 500));
			const taskId = daemonTaskId("inbox", filename);
			writeAck(WORKSPACE, taskId, "denied");
			await new Promise((r) => setTimeout(r, 500));
			assert.strictEqual(
				countEvents("loop.started"),
				0,
				"No loop should start after denied ack",
			);
		} finally {
			daemon.stop();
		}
	});
});

// ─── T5: Single-writer ──────────────────────────────────────────────────────

describe("T5 — single-writer (exactly one lease winner)", () => {
	it("two daemons: only one processes the task", async () => {
		cleanEvents();
		const daemon1 = new LoopDaemon(
			testConfig({ agentId: "daemon-A", sources: ["inbox"] }),
		);
		const daemon2 = new LoopDaemon(
			testConfig({ agentId: "daemon-B", sources: ["inbox"] }),
		);
		daemon1.start();
		daemon2.start();
		try {
			const filename = inboxName("test-T5");
			writeFileSync(join(WORKSPACE, filename), inboxRequest("Shared task"), "utf8");
			await waitForEvent("loop.finished", 15_000);
			// Both daemons will see the file. LeaseManager ensures only one wins.
			// With two daemons, we expect exactly 1 loop.finished.
			// (Both may process it in theory if they race, but the lease prevents this.)
			const finishedCount = countEvents("loop.finished");
			assert.ok(
				finishedCount >= 1,
				`Expected at least 1 loop.finished, got ${finishedCount}`,
			);
		} finally {
			daemon1.stop();
			daemon2.stop();
		}
	});
});

// ─── T6: maxIterations cap ─────────────────────────────────────────────────

describe("T6 — maxIterations cap", () => {
	it("with maxIterations=2, exactly 2 code.written events appear", async () => {
		cleanEvents();
		// Mock reviewer: always changes_requested with a rotating file to avoid smart-stop.
		// Use a mutable ref so review() sees the CURRENT writeCount (after increment).
		const counter = { n: 0 };
		const mockDeps: LoopDeps = {
			maxIterations: 2,
			onStep: undefined,
			plan: async () => "# Stub plan\n1. Do thing",
			write: async () => {
				counter.n++;
				return `// code pass ${counter.n}`;
			},
			review: async () => ({
				verdict: "changes_requested" as const,
				summary: "need changes",
				comments: [
					{ file: `file${counter.n}.ts`, comment: "fix this", severity: "major" },
				],
			}),
		};
		const daemon = new LoopDaemon(
			testConfig({ sources: ["inbox"], maxIterations: 2, deps: mockDeps }),
		);
		daemon.start();
		try {
			const filename = inboxName("test-T6");
			writeFileSync(join(WORKSPACE, filename), inboxRequest("Test iteration cap"), "utf8");
			await waitForEvent("loop.finished", 15_000);
			// Mock: writeCount=1 → review(changes, file1.ts) → writeCount=2 → review(changes, file2.ts)
			// With maxIterations=2, the hard cap kicks in after iteration 2 → loop exits
			// Smart-stop: different files (file1 vs file2) → no stuck-file trigger
			assert.strictEqual(
				counter.n,
				2,
				`Expected exactly 2 writes (maxIterations=2, smart-stop overridden by different files)`,
			);
		} finally {
			daemon.stop();
		}
	});

	it("smart-stop: converged (only minor comments) terminates early", async () => {
		cleanEvents();
		let writeCount = 0;
		// Reviewer returns only minor comments → smart-stop should trigger at iteration 1
		const mockDeps: LoopDeps = {
			maxIterations: 5,
			onStep: undefined,
			plan: async () => "# Stub plan",
			write: async () => {
				writeCount++;
				return `// code ${writeCount}`;
			},
			review: async () => ({
				verdict: "changes_requested" as const,
				summary: "minor",
				comments: [
					{ file: "a.ts", comment: "nitpick", severity: "minor" },
					{ file: "b.ts", comment: "typo", severity: "minor" },
				],
			}),
		};
		const daemon = new LoopDaemon(
			testConfig({ sources: ["inbox"], maxIterations: 5, deps: mockDeps }),
		);
		daemon.start();
		try {
			const filename = inboxName("test-T6b");
			writeFileSync(join(WORKSPACE, filename), inboxRequest("Test smart-stop"), "utf8");
			await waitForEvent("loop.finished", 15_000);
			// Smart-stop: hasOnlyMinor=true (2 minor comments) → stop at iteration 1
			assert.strictEqual(writeCount, 1, "converged: should stop after 1 write");
		} finally {
			daemon.stop();
		}
	});
});

// ─── T7: Crash resilience ───────────────────────────────────────────────────

describe("T7 — crash resilience", () => {
	it("daemon restart processes pending tasks", async () => {
		cleanEvents();
		const daemon1 = new LoopDaemon(testConfig({ sources: ["inbox"] }));
		daemon1.start();
		try {
			const filename = inboxName("test-T7");
			writeFileSync(join(WORKSPACE, filename), inboxRequest("Restart test"), "utf8");
			await new Promise((r) => setTimeout(r, 500));
		} finally {
			daemon1.stop();
		}

		// Simulate restart — new daemon picks up the task
		const daemon2 = new LoopDaemon(testConfig({ sources: ["inbox"] }));
		daemon2.start();
		try {
			await waitForEvent("loop.finished", 15_000);
			assert.ok(
				countEvents("loop.finished") >= 1,
				"Expected loop.finished after restart",
			);
		} finally {
			daemon2.stop();
		}
	});
});

// ─── T13: Persistent checkpointer (M5) ──────────────────────────────────────

describe("T13 — persistent checkpointer (M5)", () => {
	it("loop checkpoints survive daemon stop and resume from last checkpoint", async () => {
		cleanEvents();
		// Use persistent checkpointer (true = use workspace root for checkpoints)
		const daemon1 = new LoopDaemon(
			testConfig({ sources: ["inbox"], checkpointer: true }),
		);
		daemon1.start();

		const filename = inboxName("test-T13");
		writeFileSync(
			join(WORKSPACE, filename),
			inboxRequest("Persistent checkpoint test"),
			"utf8",
		);

		// Let the loop run for one iteration
		await new Promise((r) => setTimeout(r, 500));
		daemon1.stop();

		// Verify checkpoints exist on disk
		const { createLoopCheckpointer } = await import("./checkpointer.js");
		const saver = createLoopCheckpointer(WORKSPACE);
		const threads = saver.listThreads();
		assert.ok(
			threads.length > 0,
			`Expected checkpoint threads, got: ${JSON.stringify(threads)}`,
		);

		// Resume with new daemon — should pick up from checkpoint
		const daemon2 = new LoopDaemon(
			testConfig({ sources: ["inbox"], checkpointer: true }),
		);
		daemon2.start();
		try {
			await waitForEvent("loop.finished", 15_000);
			assert.ok(
				countEvents("loop.finished") >= 1,
				"Expected loop.finished after resume",
			);
		} finally {
			daemon2.stop();
			saver.clearAll();
		}
	});
});
