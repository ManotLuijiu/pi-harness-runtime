#!/usr/bin/env bun
/**
 * The live pilot of the intake of a handoff.
 *
 * The pilot answers one question with the real runtime of the repository:
 *
 * - does a session that loads the working tree expose the tool of the
 *   intake (plan_handoff_intake) and the tool of the list (todo)?
 * - does an assignment that was published through the real publish path
 *   (publishPlanThroughBridge) and addressed to that session create
 *   exactly one item of the list and exactly one durable receipt, both
 *   under the same handoff id?
 *
 * The pilot does not write into a mailbox by hand: the assignment is
 * published the way a sender publishes it, and the receiver of the
 * session claims it and hands it over. The model of the session decides
 * to call the tool, exactly as it does in an interactive session.
 *
 * The pilot owns the process group it creates, ends only that group and
 * reports what it proved.
 *
 * ```bash
 * bun scripts/intake-live-pilot.ts [--keep]
 * ```
 */

import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { publishPlanThroughBridge } from "../harness/plan-handoff-bridge.ts";
import { planHandoffReceipts } from "../harness/plan-handoff-bridge.ts";
import {
	cleanupPilotSessions,
	missingProofError,
	toolCallsOf,
	transcriptNamesOf,
} from "./lib/pilot-evidence.ts";

const REPO = "/home/frappe/pi-harness-runtime";
const TODO_EXTENSION =
	"/home/frappe/.pi/agent/npm/node_modules/@juicesharp/rpiv-todo/index.ts";
const SESSION_DIR = "/tmp/intake-live-pilot/sessions";
const AGENTS_DIR = join(
	process.env.HOME ?? "/home/frappe",
	".pi-harness-runtime",
	"plan-handoff",
	"agents",
);
const KEEP = process.argv.includes("--keep");

const HANDOFF_SUMMARY =
	"verify the live intake of an assignment in the working tree";
const HANDOFF_PAYLOAD =
	"Record the work of this plan in the task list with the tool plan_handoff_intake (handoff id __HANDOFF__).";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The registration of the session, read from the durable store.
 */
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

/**
 * The transcript of the session, read from the durable session file.
 */
function sessionTranscriptOf(sessionId: string): string {
	const files = existsSync(SESSION_DIR)
		? readdirSync(SESSION_DIR).filter((name) => name.endsWith(".jsonl"))
		: [];
	for (const name of files) {
		const text = readFileSync(join(SESSION_DIR, name), "utf8");
		if (!text.includes(sessionId)) continue;
		return text;
	}
	return "";
}

/**
 * The items of the list that the session wrote, read from the session file.
 */
function createdTodosOf(sessionId: string): Array<Record<string, unknown>> {
	const files = existsSync(SESSION_DIR)
		? readdirSync(SESSION_DIR).filter((name) => name.endsWith(".jsonl"))
		: [];
	for (const name of files) {
		const text = readFileSync(join(SESSION_DIR, name), "utf8");
		if (!text.includes(sessionId)) continue;
		const created: Array<Record<string, unknown>> = [];
		for (const line of text.split("\n")) {
			if (!line.includes('"todo"')) continue;
			if (!line.includes('"action":"create"')) continue;
			created.push({ line: line.slice(0, 400) });
		}
		return created;
	}
	return [];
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
	// The session announces its id and its tools.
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

	const transcript = sessionTranscriptOf(sessionId);
	// The proof of the tools: the calls that the session really made.
	const inventory = toolCallsOf(transcript);
	report.tools = inventory.join(",") || "NONE";
	report.hasIntake = inventory.includes("plan_handoff_intake");
	report.hasTodo = inventory.includes("todo");
	// The names that the transcript mentions: a diagnostic, never a proof.
	report.transcriptNames = transcriptNamesOf(transcript).join(",") || "NONE";

	// The registration of the session, read from the durable store.
	let registration = null;
	for (let attempt = 0; attempt < 20 && !registration; attempt += 1) {
		registration = registrationOf(sessionId);
		if (!registration) await sleep(1_000);
	}
	report.registration = registration
		? `${registration.agentId}/${registration.sessionId}/${registration.generation}`
		: "NONE";

	if (!registration) {
		throw new Error("the session registered no live receiver");
	}

	// The assignment is published the way a sender publishes it.
	const published = publishPlanThroughBridge({
		plan: {
			action: "implement",
			plan: {
				revision: String(Date.now()),
				summary: HANDOFF_SUMMARY,
				payload: HANDOFF_PAYLOAD,
			},
		},
		sender: {
			agentId: "claude-code",
			sessionId: "claude-intake-pilot",
			workspace: REPO,
			label: "Claude Code",
		},
		cwd: REPO,
		pairing: { agentId: registration.agentId, sessionId: registration.sessionId },
	});
	report.publish = `${published.outcome}/${published.handoffId}`;
	if (published.outcome !== "addressed") {
		report.publishReason = published.reason;
		throw new Error(`the assignment was not addressed: ${published.reason}`);
	}

	const handoffId = published.handoffId;

	// The model of the session decides to record the work.
	let receipt: { handoffId: string; todoId: number; subject: string } | null =
		null;
	for (let attempt = 0; attempt < 60; attempt += 1) {
		await sleep(2_000);
		receipt = planHandoffReceipts().read(handoffId) ?? null;
		if (receipt) break;
	}
	report.receipt = receipt
		? JSON.stringify({
				handoffId: receipt.handoffId,
				todoId: receipt.todoId,
				subject: receipt.subject,
			})
		: "NONE";

	const todos = createdTodosOf(sessionId);
	report.createdTodoCalls = todos.length;
	report.todoCarriesHandoff = todos.filter((todo) =>
		String(todo.line).includes(handoffId),
	).length;

	if (!receipt) {
		// The proof of the pilot never arrived: the run failed.
		throw new Error(missingProofError("the durable intake receipt"));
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

// The session directory of the pilot is temporary, so a repeated run does
// not accumulate the evidence of the earlier runs.
const cleaned = cleanupPilotSessions(SESSION_DIR, KEEP);
report.cleanup = cleaned.join(",") || "NONE";

console.log(JSON.stringify(report, null, 2));
if (report.error) {
	// The report and the exit status of a pilot say the same thing: a
	// missing proof is a failure, not a diagnostic.
	process.exitCode = 1;
}
