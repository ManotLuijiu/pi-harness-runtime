#!/usr/bin/env bun
/**
 * The live pilot of the gate that holds a message.
 *
 * The pilot answers one question with the real runtime of the repository:
 * a session that is busy with other work polls its mailbox, does not take
 * the plan, and the durable reply of that round names the gate. The
 * bridge then reports the exact live receiver and the gate.
 *
 * The pilot does not write into a mailbox by hand: the assignment is
 * published the way a sender publishes it, the receiver of the session
 * polls and claims it, and the round that finds the session busy writes
 * the durable queued reply.
 *
 * The pilot owns the process group it creates, ends only that group and
 * reports what it proved.
 *
 * ```bash
 * bun scripts/gate-live-pilot.ts
 * ```
 */

import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import {
	planHandoffRegistry,
	planHandoffReplies,
	publishPlanThroughBridge,
} from "../harness/plan-handoff-bridge.ts";
import { readResult } from "../packages/agent-bridge/dist/bridge.js";
import { missingProofError } from "./lib/pilot-evidence.ts";

const REPO = "/home/frappe/pi-harness-runtime";
const TODO_EXTENSION =
	"/home/frappe/.pi/agent/npm/node_modules/@juicesharp/rpiv-todo/index.ts";
const SESSION_DIR = "/tmp/gate-live-pilot/sessions";
const AGENTS_DIR = join(
	process.env.HOME ?? "/home/frappe",
	".pi-harness-runtime",
	"plan-handoff",
	"agents",
);

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function registrationOf(sessionId: string): {
	agentId: string;
	sessionId: string;
	generation: number;
} | null {
	if (!existsSync(AGENTS_DIR)) return null;
	for (const name of readdirSync(AGENTS_DIR)) {
		if (!name.endsWith(".json")) continue;
		let parsed: Record<string, unknown>;
		try {
			parsed = JSON.parse(
				readFileSync(join(AGENTS_DIR, name), "utf8"),
			) as Record<string, unknown>;
		} catch {
			continue;
		}
		const record = (parsed.registration ?? parsed) as Record<string, unknown>;
		if (record.sessionId !== sessionId) continue;
		return {
			agentId: String(record.agentId ?? ""),
			sessionId: String(record.sessionId ?? ""),
			generation: Number(record.generation ?? 0),
		};
	}
	return null;
}

const args = [
	"--mode",
	"rpc",
	"--no-extensions",
	"--no-mcp",
	"--no-skills",
	"--no-prompt-templates",
	"--session-dir",
	SESSION_DIR,
	"-e",
	join(REPO, "index.ts"),
	"-e",
	TODO_EXTENSION,
];

const child = spawn("pi", args, {
	cwd: REPO,
	stdio: ["pipe", "pipe", "pipe"],
	detached: true,
});

let buffer = "";
const lines: string[] = [];
child.stdout.on("data", (chunk: Buffer) => {
	buffer += chunk.toString("utf8");
	let index = buffer.indexOf("\n");
	while (index >= 0) {
		const line = buffer.slice(0, index).trim();
		buffer = buffer.slice(index + 1);
		if (line) lines.push(line);
		index = buffer.indexOf("\n");
	}
});
child.stderr.on("data", (chunk: Buffer) => {
	lines.push(`[stderr] ${chunk.toString("utf8").trim()}`);
});

const report: Record<string, unknown> = {};

try {
	await sleep(6_000);
	child.stdin.write(
		`${JSON.stringify({ id: "state-1", type: "get_state" })}\n`,
	);
	await sleep(3_000);

	const stateLine = lines.find((line) => line.includes('"command":"get_state"'));
	let sessionId = "";
	if (stateLine) {
		try {
			const record = JSON.parse(stateLine) as {
				data?: { sessionId?: string };
			};
			sessionId = record.data?.sessionId ?? "";
		} catch {
			sessionId = "";
		}
	}
	report.sessionId = sessionId || "NONE";

	let registration = null;
	for (let attempt = 0; attempt < 20 && !registration; attempt += 1) {
		registration = registrationOf(sessionId);
		if (!registration) await sleep(1_000);
	}
	report.registration = registration
		? `${registration.agentId}/${registration.sessionId}/${registration.generation}`
		: "NONE";
	if (!registration) throw new Error("the session registered no live receiver");

	// The session is made busy with work of its own, so the plan waits.
	child.stdin.write(
		`${JSON.stringify({
			id: "busy-1",
			type: "prompt",
			message:
				"Count slowly from one to forty in your thinking, one number per thinking block, and do not answer until you are done.",
		})}\n`,
	);
	await sleep(1_500);

	const published = publishPlanThroughBridge({
		plan: {
			action: "implement",
			plan: {
				revision: String(Date.now()),
				summary: "prove the gate that holds a message",
				payload: "the plan waits while the session is busy",
			},
		},
		sender: {
			agentId: "claude-code",
			sessionId: "claude-gate-pilot",
			workspace: REPO,
			label: "Claude Code",
		},
		cwd: REPO,
		pairing: {
			agentId: registration.agentId,
			sessionId: registration.sessionId,
		},
	});
	report.publish = `${published.outcome}/${published.handoffId}`;
	if (published.outcome !== "addressed") {
		report.publishReason = published.reason;
		throw new Error(`the assignment was not addressed: ${published.reason}`);
	}
	const handoffId = published.handoffId;
	const correlationId = published.correlationId;

	// The round of the receiver writes the durable queued reply.
	let queued: { id: string; detail: string } | null = null;
	for (let attempt = 0; attempt < 45; attempt += 1) {
		await sleep(2_000);
		const replies = planHandoffReplies().read(correlationId);
		const found = replies.find((reply) => reply.id === `${handoffId}-queued`);
		if (found) {
			queued = { id: found.id, detail: found.detail ?? "" };
			break;
		}
	}
	report.queuedReply = queued
		? `${queued.id} :: ${queued.detail}`
		: "NONE";

	// The bridge reads the exchange back.
	const result = readResult(
		{
			registryDir: join(
				process.env.HOME ?? "/home/frappe",
				".pi-harness-runtime",
				"plan-handoff",
				"agents",
			),
			mailboxDir: join(
				process.env.HOME ?? "/home/frappe",
				".pi-harness-runtime",
				"plan-handoff",
				"mailboxes",
			),
			replyDir: join(
				process.env.HOME ?? "/home/frappe",
				".pi-harness-runtime",
				"plan-handoff",
				"replies",
			),
			workspace: REPO,
			sender: { agentId: "claude-code", sessionId: "claude-gate-pilot" },
		},
		correlationId,
	);
	report.result = JSON.stringify(result);

	if (!queued) {
		// The proof of the pilot never arrived: the run failed.
		throw new Error(missingProofError("the durable queued reply"));
	}
} catch (error) {
	report.error = error instanceof Error ? error.message : String(error);
} finally {
	if (child.pid) {
		try {
			process.kill(-child.pid, "SIGTERM");
		} catch {
			/* the group is already gone */
		}
	}
	try {
		child.kill("SIGKILL");
	} catch {
		/* already reaped */
	}
}

console.log(JSON.stringify(report, null, 2));
if (report.error) {
	// The report and the exit status of a pilot say the same thing: a
	// missing proof is a failure, not a diagnostic.
	process.exitCode = 1;
}
