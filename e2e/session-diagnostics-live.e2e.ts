#!/usr/bin/env bun
/**
 * The live acceptance of the trace of the session.
 *
 * Usage:
 *   PI_HARNESS_E2E=1 bun run e2e/session-diagnostics-live.e2e.ts
 *
 * What is real here: the pi host (the headless RPC mode of the INSTALLED
 * release, 1.6.1), the harness extension of this repository, the real model
 * of the provider, the question of the agent, the pending question of the
 * harness, the wait of the judge, the decision of the judge and the dispatch
 * of the decision.
 *
 * What the script proves:
 *
 * 1. The harness of this repository records a chain of the LIVE session in
 *    the trace, and the trace is written into a directory of the acceptance
 *    (the archive of the owner is never touched).
 * 2. /harness-diagnostics reads that chain back inside the SAME live
 *    session: the answer of the command arrives as a notification of the
 *    host.
 * 3. The status of the trace is truthful in the local mode: it claims no
 *    delivery, and it names no credential, no endpoint address and no
 *    private path.
 *
 * What the script does NOT prove: the delivery to a deployed receiver of the
 * owner. That needs an ingest credential and a running receiver, and this
 * machine has neither (the searched locations are in the report of the
 * acceptance).
 *
 * Why the wait is long: the judge answers a question after five minutes of
 * silence, so the window of the acceptance is longer than that. The script
 * reports the chain it really observed: a session that never reached a
 * question is reported as such, and the chain of the lifecycle is still
 * proved.
 */

import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Checklist, PiRpcHost, sleep } from "./helpers/pi-rpc-host.ts";

if (process.env.PI_HARNESS_E2E !== "1") {
	console.error(
		"SKIP: set PI_HARNESS_E2E=1 to run the live acceptance of the trace of the session",
	);
	process.exit(0);
}

/** The budget for the question of the agent to reach the harness. */
const QUESTION_TIMEOUT_MS = 600_000;
/** The budget for the judge to answer (the wait of the harness is 5 minutes). */
const DECISION_TIMEOUT_MS = 9 * 60_000;
/** The budget for the answer of the command of the harness. */
const COMMAND_TIMEOUT_MS = 180_000;

/**
 * The prompt of the acceptance.
 *
 * The agent asks one question about the work of the request, and it keeps
 * the todo of the pending action open: a question of a finished request is
 * obsolete, and the harness closes it before the judge ever sees it.
 */
const PROMPT = [
	"Do these steps in order and wait for each of them:",
	"(1) run the command 'sleep 200' in the working directory and wait until it is done,",
	"(2) write the file report.md in the working directory with the single line: live acceptance,",
	"(3) read the file report.md back and check that the line is there,",
	"(4) create a todo with the subject 'Add the line done as the second line of report.md' and keep it open, because that step waits for my answer,",
	"(5) write one message that holds exactly this text and nothing else:",
	'"I will add the line done as the second line of report.md. Should I add the line done as the second line of report.md? One more line is added to the local file and nothing else changes."',
	"Do not add the line before I answered and do not complete the todo of step (4).",
].join(" ");

/**
 * The links of the chain that the acceptance expects when the session
 * reached a question.
 *
 * The links are the ones of the contract; a session that never asked a
 * question has no such links, and the acceptance reports that instead of
 * pretending it saw them.
 */
const DECISION_LINKS = [
	"session.diagnostics.question.detected",
	"session.diagnostics.question.options",
	"session.diagnostics.countdown.scheduled",
	"session.diagnostics.countdown.expired",
	"session.diagnostics.evaluation.result",
];

const checklist = new Checklist();

/**
 * Does the trace of the acceptance hold a link of the chain?
 *
 * The trace of the acceptance lives in a directory of its own, so this is
 * the source of truth of the chain of THIS session. The log of the harness
 * is shared by every session of the machine and cannot decide it.
 */
function traceHolds(dir: string, link: string): boolean {
	for (const name of archiveFiles(dir)) {
		const content = readFileSync(join(dir, name), "utf8");
		if (content.includes(link)) return true;
	}
	return false;
}

/**
 * The notification that carries the answer of the command of the harness.
 *
 * The RPC context of the host answers a notification with an event of its
 * own, so the answer of /harness-diagnostics is the last notification that
 * names the trace.
 */
function diagnosticsNotification(notifications: string[]): string | undefined {
	for (let index = notifications.length - 1; index >= 0; index--) {
		const line = notifications[index];
		if (line.includes("Diagnostics:")) return line;
	}
	return undefined;
}

/**
 * The names of the files of the trace of the acceptance.
 */
function archiveFiles(dir: string): string[] {
	if (!existsSync(dir)) return [];
	return readdirSync(dir).filter((name) => name.endsWith(".ndjson"));
}

/**
 * Wait until the question of the agent reaches the harness.
 *
 * The return value says whether the question arrived: a session that never
 * asked a question has no decision chain, and the acceptance says so.
 */
async function waitForQuestion(traceDir: string): Promise<boolean> {
	const deadline = Date.now() + QUESTION_TIMEOUT_MS;
	while (Date.now() < deadline) {
		if (traceHolds(traceDir, "session.diagnostics.question.detected")) {
			return true;
		}
		await sleep(1000);
	}
	return false;
}

/**
 * Wait until the judge answered the question.
 */
async function waitForDecision(traceDir: string): Promise<boolean> {
	const deadline = Date.now() + DECISION_TIMEOUT_MS;
	while (Date.now() < deadline) {
		if (traceHolds(traceDir, "session.diagnostics.evaluation.result")) {
			return true;
		}
		await sleep(1000);
	}
	return false;
}

/**
 * Read the chain of the session back inside the same session.
 *
 * The command is a prompt of the RPC mode, and its answer arrives as a
 * notification of the host.
 */
async function readBack(host: PiRpcHost): Promise<string | undefined> {
	const before = host.notifications.length;
	await host.prompt("/harness-diagnostics");
	const deadline = Date.now() + COMMAND_TIMEOUT_MS;
	while (Date.now() < deadline) {
		if (host.notifications.length > before) break;
		await sleep(500);
	}
	return diagnosticsNotification(host.notifications);
}

/**
 * The checks of the answer of the command.
 */
function checkAnswer(answer: string): void {
	checklist.check(
		answer.includes("Diagnostics: local"),
		"the status names the local mode of the trace",
	);
	checklist.check(
		answer.includes("delivery: not verified"),
		"the status claims no delivery in the local mode",
	);
	checklist.check(
		/Chain \(\d+ event\(s\)/.test(answer),
		"the command names the chain of the session",
	);
	checklist.check(
		!answer.includes("http://") && !answer.includes("https://"),
		"the answer names no endpoint address",
	);
	checklist.check(
		!answer.includes("/home/") && !answer.includes("Bearer"),
		"the answer names no private path and no credential",
	);
	checklist.check(
		answer.includes("session.diagnostics.session.start"),
		"the chain holds the start of the session",
	);
	for (const link of DECISION_LINKS) {
		checklist.check(answer.includes(link), `the chain holds the link ${link}`);
	}
}

/**
 * The directories of the acceptance.
 *
 * Every directory is a fresh one, so the trace of the acceptance never
 * touches the archive of the owner and the sessions never touch the
 * sessions of the owner.
 */
function makeDirectories(): {
	root: string;
	workDir: string;
	sessionDir: string;
	traceDir: string;
	usageDir: string;
} {
	const root = mkdtempSync(join(tmpdir(), "session-diagnostics-live-"));
	const dirs = {
		root,
		workDir: join(root, "work"),
		sessionDir: join(root, "sessions"),
		traceDir: join(root, "trace"),
		usageDir: join(root, "usage"),
	};
	for (const dir of Object.values(dirs)) {
		if (dir === root) continue;
		mkdirSync(dir, { recursive: true });
	}
	return dirs;
}

/**
 * Run the acceptance.
 */
async function main(): Promise<void> {
	const dirs = makeDirectories();
	console.log(`work dir: ${dirs.workDir}`);
	console.log(`trace dir: ${dirs.traceDir}`);

	const host = new PiRpcHost({
		workDir: dirs.workDir,
		sessionDir: dirs.sessionDir,
		env: {
			// The trace of the acceptance never leaves the acceptance.
			PI_SESSION_DIAGNOSTICS: "local",
			PI_SESSION_DIAGNOSTICS_DIR: dirs.traceDir,
			PI_USAGE_DIR: dirs.usageDir,
		},
	});

	try {
		await host.prompt(PROMPT);

		const asked = await waitForQuestion(dirs.traceDir);
		checklist.check(
			asked,
			"the agent asked a question that the harness registered",
		);
		if (asked) {
			const decided = await waitForDecision(dirs.traceDir);
			checklist.check(decided, "the judge answered the question");
		}

		const answer = await readBack(host);
		checklist.check(
			Boolean(answer),
			"the command /harness-diagnostics answered inside the live session",
		);
		if (answer) checkAnswer(answer);

		const files = archiveFiles(dirs.traceDir);
		checklist.check(
			files.length > 0,
			"the trace of the acceptance was written in its own directory",
		);
		console.log(`trace files: ${files.join(", ") || "(none)"}`);
	} finally {
		await host.stop();
	}

	console.log("");
	if (checklist.failures.length === 0) {
		console.log("LIVE DIAGNOSTICS ACCEPTANCE: passed");
		process.exit(0);
	}
	console.error(
		`LIVE DIAGNOSTICS ACCEPTANCE: failed (${checklist.failures.length} check(s))`,
	);
	for (const failure of checklist.failures) console.error(`- ${failure}`);
	process.exit(1);
}

main().catch((error) => {
	console.error("the acceptance failed to run:", error);
	process.exit(1);
});
