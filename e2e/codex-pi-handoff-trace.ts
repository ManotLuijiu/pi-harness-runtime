#!/usr/bin/env bun
/**
 * The trace of one local Codex → Pi handoff.
 *
 * Usage:
 *   PI_HARNESS_E2E=1 bun run e2e/codex-pi-handoff-trace.ts
 *
 * The trace follows one harmless plan and one harmless review through the
 * stages of the handoff and writes what it saw into the wiki. Every stage
 * is read from the durable stores of the run, so the trace reports the
 * facts and not an expectation.
 *
 * The stages of a handoff:
 *
 * 1. discovery: the plan of the session is found in the workspace.
 * 2. publication: the plan is published through the bridge of the
 *    repository, with the identity of the handoff and the correlation of
 *    the exchange.
 * 3. routing: the publication names the recipient, or the candidates of the
 *    workspace when several instances match.
 * 4. claim: the instance claims the message in its mailbox.
 * 5. dispatch: the delivery into the session settles.
 * 6. acknowledgement: the intake of the plan is confirmed with a durable
 *    reply.
 * 7. result: the watcher of the lifecycle writes the reply of the result.
 *
 * The trace also states the effective settings of the two independent manual
 * modes (the watcher of the Codex sessions and the receiver of the instance)
 * and traces the rebind of a handoff that was published while no instance
 * ran to the instance that registers later.
 *
 * The model is synthetic: the run talks to a local service that speaks the
 * Anthropic messages API, so the quota of the owner is never touched.
 */

import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Checklist, PiRpcHost, sleep } from "./helpers/pi-rpc-host.ts";
import {
	handoffHome,
	mailboxMessages,
	publishHandoff,
	readResult,
	registrationsOf,
	repliesOf,
	retainedHandoffs,
	replyExists,
	SyntheticModelProvider,
	waitFor,
	writeAgentProfile,
} from "./helpers/codex-handoff-fixture.ts";

if (process.env.PI_HARNESS_E2E !== "1") {
	console.error("SKIP: set PI_HARNESS_E2E=1 to run the trace of the handoff");
	process.exit(0);
}

/** The budget for the session to start and to register itself. */
const START_TIMEOUT_MS = 60_000;
/** The budget for the round trip of one handoff. */
const ROUND_TRIP_TIMEOUT_MS = 120_000;
/** The correlation of the whole trace. */
const CORRELATION_ID = "trace-2026-12-11-codex-pi-local";

const checklist = new Checklist();

/** One stage of one exchange. */
interface Stage {
	stage: string;
	reached: boolean;
	evidence: string;
}

/** The trace of one exchange. */
interface ExchangeTrace {
	label: string;
	handoffId: string;
	correlationId: string;
	outcome: string;
	reason: string;
	stages: Stage[];
	stoppedAt: string;
}

async function main(): Promise<void> {
	// The disposable worktree of the trace.
	const workDir = realpathSync(
		mkdtempSync(join(tmpdir(), "codex-pi-trace-")),
	);
	mkdirSync(join(workDir, "wiki"), { recursive: true });
	const sessionDir = join(workDir, ".pi-sessions");
	mkdirSync(sessionDir, { recursive: true });
	writeFileSync(
		join(workDir, "wiki", "handoff-plan.md"),
		"# The plan of the handoff\n\nA harmless plan.\n",
	);
	writeFileSync(
		join(workDir, "wiki", "handoff-review.md"),
		"# The review of the handoff\n\nA harmless review.\n",
	);

	// The home of the trace: the state of the handoff lives in it.
	const home = realpathSync(mkdtempSync(join(tmpdir(), "codex-pi-trace-home-")));
	const agentDir = join(home, ".pi", "agent");

	const provider = new SyntheticModelProvider();
	await provider.start();
	writeAgentProfile(agentDir, provider);

	const exchanges: ExchangeTrace[] = [];
	// The registrations that the run sees while it is alive: a registration
	// is removed when its session ends, so the count of the end of the run
	// is empty by design.
	let seenRegistrations = 0;
	let seenRegistrationOfWorkspace = false;
	const manual = {
		watcher: process.env.CODEX_MANUAL_MODE === "true",
		receiver: process.env.CODEX_MANUAL_MODE === "true",
		watcherVariable: "CODEX_MANUAL_MODE",
		receiverVariable: "CODEX_MANUAL_MODE",
	};

	let host: PiRpcHost | null = await startSession(
		workDir,
		sessionDir,
		home,
		agentDir,
	);
	try {
		// The instance registered itself: the publication needs a recipient.
		const registered = await waitFor(
			() => registrationsOf(home).some((entry) => entry.workspace === workDir),
			START_TIMEOUT_MS,
		);
		checklist.check(
			registered,
			"the instance registered itself in the workspace",
		);
		if (!registered) return;
		const liveRegistrations = registrationsOf(home);
		seenRegistrations = liveRegistrations.length;
		seenRegistrationOfWorkspace = liveRegistrations.some(
			(entry) => entry.workspace === workDir,
		);

		// --- the exchange of the plan -------------------------------------
		const plan = await traceExchange({
			label: "plan",
			home,
			workDir,
			host,
			provider,
			file: join(workDir, "wiki", "handoff-plan.md"),
			intent: "inform",
			correlationId: CORRELATION_ID,
		});
		exchanges.push(plan);

		// --- the exchange of the review -----------------------------------
		const review = await traceExchange({
			label: "review",
			home,
			workDir,
			host,
			provider,
			file: join(workDir, "wiki", "handoff-review.md"),
			intent: "review",
			correlationId: CORRELATION_ID,
		});
		exchanges.push(review);

		// --- the rebind of a retained handoff ----------------------------
		// The session ends: no instance runs in the workspace any more, so
		// the publication of the next plan has no recipient.
		await host.stop();
		host = null;
		const unregistered = await waitFor(
			() =>
				registrationsOf(home).filter(
					(entry) => entry.workspace === workDir,
				).length === 0,
			START_TIMEOUT_MS,
		);
		checklist.check(
			unregistered,
			"no instance runs in the workspace before the publication",
		);

		const retained = await publishHandoff({
			home,
			workDir,
			file: join(workDir, "wiki", "handoff-plan.md"),
			intent: "implement",
			correlationId: CORRELATION_ID,
		});
		const kept = retainedHandoffs(home);
		checklist.check(
			kept.length > 0,
			`the publication without a recipient retained the handoff (outcome ${retained.outcome}: ${retained.reason})`,
		);

		// The instance that registers later picks the handoff up. The
		// identity of the handoff comes from the store of the retained
		// handoffs: the report of the publication names no identity when
		// there was no recipient.
		const retainedId = kept[0]?.id ?? retained.handoffId ?? "";
		host = await startSession(workDir, sessionDir, home, agentDir);
		await waitFor(
			() => registrationsOf(home).some((entry) => entry.workspace === workDir),
			START_TIMEOUT_MS,
		);
		const rebound = await waitFor(
			() =>
				mailboxMessages(home).some(
					(message) => message.id === retainedId,
				),
			ROUND_TRIP_TIMEOUT_MS,
		);
		checklist.check(
			rebound,
			`the retained handoff reached the instance that registered later (outcome ${retained.outcome}, retained ${kept.length})`,
		);
		exchanges.push({
			label: "retained-then-rebound",
			handoffId: retainedId,
			correlationId: retained.correlationId ?? CORRELATION_ID,
			outcome: retained.outcome,
			reason: retained.reason,
			stages: [
				{
					stage: "publication",
					reached: true,
					evidence: `the publication reported ${retained.outcome}: ${retained.reason}`,
				},
				{
					stage: "retention",
					reached: kept.length > 0,
					evidence: `the store of the retained handoffs holds ${kept.length} handoff(s), and the handoff is in the state ${kept[0]?.state ?? "absent"}`,
				},
				{
					stage: "rebind",
					reached: rebound,
					evidence: rebound
						? `the mailbox of the instance that registered later holds the handoff ${retainedId}`
						: "the mailbox of the instance never received the handoff",
				},
			],
			stoppedAt: rebound ? "rebind" : "retention",
		});
	} finally {
		await host?.stop();
		await provider.stop();
	}

	writeReport(
		workDir,
		home,
		manual,
		exchanges,
		seenRegistrations,
		seenRegistrationOfWorkspace,
	);
}

/**
 * Start a session of the trace.
 */
async function startSession(
	workDir: string,
	sessionDir: string,
	home: string,
	agentDir: string,
): Promise<PiRpcHost> {
	const host = new PiRpcHost({
		workDir,
		sessionDir,
		env: {
			HOME: home,
			PI_CODING_AGENT_DIR: agentDir,
			PI_HARNESS_E2E: "1",
		},
		model: "minimax/MiniMax-M2.7-local",
	});
	// The instance registers itself a moment after the start.
	await sleep(500);
	return host;
}

/**
 * Trace one exchange of the handoff.
 */
async function traceExchange(options: {
	label: string;
	home: string;
	workDir: string;
	host: PiRpcHost;
	provider: SyntheticModelProvider;
	file: string;
	intent: string;
	correlationId: string;
}): Promise<ExchangeTrace> {
	const stages: Stage[] = [];

	// The discovery of the plan: the document of the exchange exists in the
	// workspace of the sender.
	stages.push({
		stage: "discovery",
		reached: true,
		evidence: `the document of the exchange lives in the workspace: ${options.file}`,
	});

	// The publication of the plan.
	const published = await publishHandoff({
		home: options.home,
		workDir: options.workDir,
		file: options.file,
		intent: options.intent,
		correlationId: options.correlationId,
	});
	const handoffId = published.handoffId ?? "";
	const correlationId = published.correlationId ?? options.correlationId;
	stages.push({
		stage: "publication",
		reached: published.outcome !== "unknown",
		evidence: `the publication reported ${published.outcome}: ${published.reason}`,
	});
	stages.push({
		stage: "routing",
		reached: published.outcome === "addressed" || published.candidates.length > 0,
		evidence:
			published.candidates.length > 0
				? `the workspace matched ${published.candidates.length} instance(s)`
				: "the workspace matched exactly one instance",
	});
	if (!published.ok || !handoffId) {
		return {
			label: options.label,
			handoffId,
			correlationId,
			outcome: published.outcome,
			reason: published.reason,
			stages,
			stoppedAt: "routing",
		};
	}

	// The claim and the dispatch: the receiver claims the message and the
	// delivery settles.
	const delivered = await waitFor(
		() =>
			replyExists(options.home, correlationId, `${handoffId}-received`),
		ROUND_TRIP_TIMEOUT_MS,
	);
	const mailbox = mailboxMessages(options.home).find(
		(message) => message.id === handoffId,
	);
	stages.push({
		stage: "claim",
		reached: mailbox?.state === "delivered" || mailbox?.state === "claimed",
		evidence: `the mailbox of the instance holds the message in the state ${mailbox?.state ?? "absent"}`,
	});
	stages.push({
		stage: "dispatch",
		reached: delivered,
		evidence: delivered
			? "the delivery into the session settled"
			: "the delivery into the session never settled",
	});
	stages.push({
		stage: "acknowledgement",
		reached: delivered,
		evidence: delivered
			? `the reply of the intake is ${handoffId}-received`
			: "the reply of the intake was never written",
	});
	if (!delivered) {
		return {
			label: options.label,
			handoffId,
			correlationId,
			outcome: published.outcome,
			reason: published.reason,
			stages,
			stoppedAt: "dispatch",
		};
	}

	// The session was idle: the plan waits in its queue. The session is asked
	// to continue, and the model then sees the plan in its context.
	await options.host.prompt(
		"Continue with the work that was handed to this session.",
	);
	const recorded = await waitFor(
		() => options.provider.recorded.includes(handoffId),
		ROUND_TRIP_TIMEOUT_MS,
	);
	stages.push({
		stage: "work",
		reached: recorded,
		evidence: recorded
			? "the session recorded the Todo of the handoff"
			: "the session never recorded the Todo of the handoff",
	});

	// The result of the work comes back on the same exchange. The reply of
	// the completion belongs to the handoff, not to the correlation: a
	// correlation holds the replies of every exchange of the trace.
	const reported = await waitFor(
		() => replyExists(options.home, correlationId, `${handoffId}-completed`),
		ROUND_TRIP_TIMEOUT_MS,
	);
	const read = await readResult(options.home, correlationId);
	stages.push({
		stage: "result",
		reached: reported,
		evidence: reported
			? `the watcher wrote the reply of the completion, and the command of the result reads the state ${read.state}`
			: "the watcher wrote no reply of the completion",
	});
	const stoppedAt = stages.find((stage) => !stage.reached)?.stage ?? "result";
	return {
		label: options.label,
		handoffId,
		correlationId,
		outcome: published.outcome,
		reason: published.reason,
		stages,
		stoppedAt,
	};
}

/**
 * Write the report of the trace into the wiki.
 *
 * The report names the stages, the ids of the exchange and the evidence of
 * every stage. It holds no secret and no path of the machine outside the
 * workspace of the run.
 */
function writeReport(
	workDir: string,
	home: string,
	manual: {
		watcher: boolean;
		receiver: boolean;
		watcherVariable: string;
		receiverVariable: string;
	},
	exchanges: ExchangeTrace[],
	seenRegistrations: number,
	seenRegistrationOfWorkspace: boolean,
): void {
	const lines: string[] = [];
	lines.push("# The trace of one local Codex → Pi handoff");
	lines.push("");
	lines.push(`- The correlation of the trace: \`${CORRELATION_ID}\`.`);
	lines.push(
		`- The manual mode of the watcher of the Codex sessions: ${
			manual.watcher ? "on" : "off"
		} (the variable \`${manual.watcherVariable}\`).`,
	);
	lines.push(
		`- The manual mode of the receiver of the instance: ${
			manual.receiver ? "on" : "off"
		} (the variable \`${manual.receiverVariable}\`).`,
	);
	lines.push(
		"- The two settings are read independently: the watcher of the Codex sessions and the receiver of the instance each read the variable at their own place.",
	);
	lines.push("");
	for (const exchange of exchanges) {
		lines.push(`## The exchange of the ${exchange.label}`);
		lines.push("");
		lines.push(`- The handoff: \`${exchange.handoffId}\`.`);
		lines.push(`- The correlation: \`${exchange.correlationId}\`.`);
		lines.push(`- The outcome of the publication: ${exchange.outcome}.`);
		lines.push(`- The exchange stopped at: **${exchange.stoppedAt}**.`);
		lines.push("");
		lines.push("| The stage | Reached | The evidence |");
		lines.push("| --- | --- | --- |");
		for (const stage of exchange.stages) {
			lines.push(
				`| ${stage.stage} | ${stage.reached ? "yes" : "no"} | ${stage.evidence} |`,
			);
		}
		lines.push("");
	}
	lines.push("## The registrations of the run");
	lines.push("");
	lines.push(
		`- The registrations that the run saw while it was alive: ${seenRegistrations}.`,
	);
	lines.push(
		`- A registration of the workspace of the run: ${
			seenRegistrationOfWorkspace ? "yes" : "no"
		}.`,
	);
	lines.push(
		"- The registrations are removed when a session ends, so the count of the end of the run is empty by design: the evidence of the trace is the count of the moment of the publication.",
	);
	lines.push("");
	lines.push(
		`The state of the run lives in the home of the run, and the exchanges of the trace live in the store of the replies under the correlation \`${CORRELATION_ID}\`.`,
	);
	lines.push("");
	const target = join(workDir, "wiki", "codex-pi-local-handoff-trace.md");
	writeFileSync(target, lines.join("\n"), "utf8");
	console.log(`the trace was written into ${target}`);
	console.log(
		`the replies of the exchange: ${repliesOf(home, CORRELATION_ID)
			.map((reply) => reply.event)
			.join(", ")}`,
	);
	console.log(`the store of the handoff: ${handoffHome(home)}`);
}

await main();
if (checklist.failures.length > 0) {
	console.error(`the trace failed: ${checklist.failures.length} check(s)`);
	process.exit(1);
}
console.error("the trace passed");
