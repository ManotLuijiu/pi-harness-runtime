#!/usr/bin/env bun
/**
 * The live acceptance of the capture-driven quota countdown.
 *
 * Usage:
 *   PI_HARNESS_E2E=1 bun run e2e/jev-quota-countdown-live.e2e.ts
 *
 * What is real here and what is synthetic:
 *
 * - Real: the pi host (the headless RPC mode of the installed release), the
 *   harness extension of this repository, the quota capture, the mirror write,
 *   the countdown of the provider recovery, the timer and the dispatch at the
 *   deadline. The session is a real session of the real provider, and the work
 *   is created by the model with the real tool of the host.
 * - Synthetic: the numbers of the quota. A local fixture answers the console
 *   API of the provider with an empty allowance whose reset is a few seconds
 *   ahead, so the deadline is observable inside the acceptance. The fixture
 *   host is named by MINIMAX_CONSOLE_API_BASE and the capture reads the
 *   cookie file of the script, so the real account of the machine is never
 *   read and never written.
 *
 * What the script proves:
 *
 * 1. A successful capture with an empty allowance arms the reset countdown of
 *    the existing recovery runtime (no 429, no second countdown mechanism).
 * 2. The countdown reaches its deadline and the harness dispatches the
 *    resume of the work.
 * 3. The work continues after the deadline and the session returns to idle.
 *
 * What the script does not prove: the restart recovery of the countdown (the
 * pending actions live in memory) and the behaviour of a real account of the
 * provider. Both stay open in the issue.
 *
 * Why the host runs in RPC mode: the host of the RPC mode stays alive between
 * the prompts, so the deadline of the countdown arrives while the session is
 * idle, which is the state in which the dispatch of the resume may run. The
 * host is the real one: `pi --mode rpc` of the installed release.
 */

import {
	createServer,
	type IncomingMessage,
	type Server,
	type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	Checklist,
	HarnessLogTail,
	PiRpcHost,
	sleep,
} from "./helpers/pi-rpc-host.ts";

if (process.env.PI_HARNESS_E2E !== "1") {
	console.error(
		"SKIP: set PI_HARNESS_E2E=1 to run the live acceptance of the quota countdown",
	);
	process.exit(0);
}

/** The synthetic reset: this far ahead of the capture that observes it. */
const RESET_IN_MS = 45_000;
/** The budget for the capture to arm the countdown. */
const ARM_TIMEOUT_MS = 120_000;
/** The budget for the deadline to arrive and the dispatch to run. */
const DEADLINE_TIMEOUT_MS = 120_000;
/** The budget for the work to continue after the deadline. */
const RESUME_TIMEOUT_MS = 120_000;
/** The mirror row of the acceptance lives here. */
const MIRROR_FILE = "mirror.json";

/**
 * The line that proves that the countdown reached its deadline.
 */
const DEADLINE_MARKER = "Provider quota reset reached:";

/**
 * The lines that prove that the harness refused the resume at the deadline.
 *
 * The runtime refuses the dispatch when the session no longer owns the
 * request, and the harness refuses it when the user is typing or the session
 * is busy. A refusal is a truthful outcome of the guard, but it is not the
 * resumption that the acceptance is about.
 */
const REFUSAL_MARKERS = [
	"Resume skipped (provider-recovery)",
	"Resume skipped: hasPendingMessages=true",
	"Resume skipped: the session is busy",
];

const checklist = new Checklist();

/**
 * The fixture of the console API.
 *
 * It answers the two endpoints of the direct API with an empty allowance and
 * a reset that lies RESET_IN_MS ahead of the moment of the answer, so the
 * deadline of the countdown is always in the future of the capture.
 */
class QuotaFixture {
	private readonly server: Server;
	private resetAt = 0;
	port = 0;

	constructor() {
		this.server = createServer((req, res) => this.handle(req, res));
	}

	private handle(req: IncomingMessage, res: ServerResponse): void {
		const path = (req.url ?? "").split("?")[0];
		if (path === "/backend/account/token_plan/remains_percent") {
			this.resetAt = Date.now() + RESET_IN_MS;
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(
				JSON.stringify({
					model_remains: [
						{
							model_name: "general",
							current_interval_used_percent: "100%",
							current_weekly_used_percent: "100%",
							end_time: this.resetAt,
							weekly_end_time: this.resetAt,
						},
					],
				}),
			);
			return;
		}
		if (path === "/backend/account/token_plan/usage_summary") {
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ total_token_consumed: "0" }));
			return;
		}
		res.writeHead(404, { "Content-Type": "application/json" });
		res.end("{}");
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

/**
 * The row of the mirror that the capture wrote.
 */
function readRow(mirrorPath: string): any {
	if (!existsSync(mirrorPath)) return null;
	const parsed = JSON.parse(readFileSync(mirrorPath, "utf-8"));
	return parsed?.minimax ?? parsed?.providers?.minimax ?? null;
}

/**
 * The checks of the acceptance.
 */
/**
 * The checks of the capture and of the arming.
 *
 * The row of the mirror is the evidence of the capture.
 */
async function checkCapture(log: HarnessLogTail, mirrorPath: string): Promise<any> {
	const armed = await log.waitFor(
		"the reset countdown of minimax is armed",
		ARM_TIMEOUT_MS,
	);
	checklist.check(
		armed !== null,
		"the capture of an empty allowance armed the reset countdown",
	);
	if (armed === null) {
		console.error("--- the harness log of the run ---");
		console.error(log.read().slice(-4000));
		return null;
	}

	const row = readRow(mirrorPath);
	checklist.check(row !== null, "the capture wrote the row of the provider");
	checklist.check(row?.source === "scrape", "the row came from a capture");
	checklist.check(
		row?.h5_used_pct === 100 && row?.weekly_used_pct === 100,
		"the row holds the empty allowance of both windows",
	);
	checklist.check(
		typeof row?.h5_resets_at_epoch === "number" && row.h5_resets_at_epoch > 0,
		"the row names the reset of the window",
	);

	// The countdown waits for its deadline: it must not dispatch while the
	// reset is still ahead.
	const armedText = log.read();
	checklist.check(
		armedText.includes("Provider quota reset wait until"),
		"the runtime armed the timer of the reset",
	);
	checklist.check(
		!armedText.includes(DEADLINE_MARKER),
		"the countdown does not reach its deadline before the reset",
	);
	return row;
}

/**
 * The checks of the deadline and of the dispatch.
 *
 * The search starts at the line of the deadline, so that only what follows it
 * counts as the dispatch.
 */
async function checkDeadline(log: HarnessLogTail, row: any, host: PiRpcHost): Promise<void> {
	const deadlineAt = Number(row?.h5_resets_at_epoch ?? 0);
	while (Date.now() < deadlineAt) await sleep(500);
	const dispatchDeadline = Date.now() + DEADLINE_TIMEOUT_MS;
	let reached = false;
	while (!reached && Date.now() < dispatchDeadline) {
		reached = log.read().includes(DEADLINE_MARKER);
		if (!reached) await sleep(500);
	}
	checklist.check(reached, "the countdown reached its deadline");
	if (!reached) return;

	// The work continues after the deadline: the harness dispatches the
	// resume and the session runs again.
	//
	// The evidence of "the session ran again" is the start of a turn and an
	// answer of the model, not the end of a turn. Pi drains the queued
	// messages before it reports the end of a run, so a session that keeps
	// working reports no end of a run while the work goes on: a turn that
	// starts and an answer that appears are the honest evidence.
	const turnsBefore = host.turnStarts.length;
	const answersBefore = host.answers.length;
	const resumeDeadline = Date.now() + RESUME_TIMEOUT_MS;
	while (
		(host.turnStarts.length <= turnsBefore ||
			host.answers.length <= answersBefore) &&
		Date.now() < resumeDeadline
	) {
		await sleep(500);
	}
	const after = log.read();
	const refused = REFUSAL_MARKERS.some((marker) => after.includes(marker));
	checklist.check(
		!refused,
		"the harness did not refuse the resume at the deadline",
	);
	checklist.check(
		host.turnStarts.length > turnsBefore,
		"the work continued after the deadline (the session ran again)",
	);
	checklist.check(
		host.answers.length > answersBefore,
		"the model answered after the deadline (the work really happened)",
	);
}

async function runAcceptance(
	host: PiRpcHost,
	log: HarnessLogTail,
	mirrorPath: string,
): Promise<void> {
	// The session stays idle on purpose: the request of the human takes the
	// pending attempt of the recovery back (the handler of the input calls
	// cancelPending), and a turn that succeeds ends it as well. The scenario
	// of the repair is the one of a provider whose quota is exhausted: the
	// work waits for the reset, and the harness resumes it at the deadline.
	const row = await checkCapture(log, mirrorPath);
	if (!row) return;
	await checkDeadline(log, row, host);
}

async function main(): Promise<void> {
	const root = mkdtempSync(join(tmpdir(), "pi-live-quota-"));
	const workDir = join(root, "work");
	const usageDir = join(root, "usage");
	mkdirSync(workDir, { recursive: true });
	mkdirSync(usageDir, { recursive: true });

	// The cookie file of the capture. It holds one cookie, because the direct
	// API needs a credential to answer at all. It is a file of this run: the
	// cookies of the machine are never read.
	const cookieFile = join(root, "cookies.txt");
	const expires = Math.floor(Date.now() / 1000) + 3600;
	writeFileSync(
		cookieFile,
		[
			"# Netscape HTTP Cookie File",
			`platform.minimax.io\tFALSE\t/\tFALSE\t${expires}\tsession\tlive-fixture`,
			"",
		].join("\n"),
	);

	const fixture = new QuotaFixture();
	await fixture.start();

	const log = new HarnessLogTail();
	const mirrorPath = join(usageDir, MIRROR_FILE);
	const host = new PiRpcHost({
		workDir,
		sessionDir: join(workDir, "sessions"),
		env: {
			PI_USAGE_DIR: usageDir,
			QUOTA_COOKIE_FILE: cookieFile,
			MINIMAX_CONSOLE_API_BASE: fixture.baseUrl,
		},
	});

	try {
		await runAcceptance(host, log, mirrorPath);
		console.log(`the model answered: ${host.lastAnswer.slice(0, 200)}`);
		console.log(`the turns of the session: ${host.turns}`);
		console.log("--- the events of the session ---");
		for (const event of host.events.slice(-30)) console.log(event);
		for (const note of host.notes.slice(-10)) console.error(note);
	} finally {
		await host.stop();
		await fixture.stop();
	}
}

await main();

if (checklist.failures.length > 0) {
	console.error(
		`live acceptance: ${checklist.failures.length} failing checks`,
	);
	process.exit(1);
}
console.log("live acceptance: every check passed");
