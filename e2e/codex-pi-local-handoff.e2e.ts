#!/usr/bin/env bun
/**
 * The end-to-end of the local Codex → Pi handoff.
 *
 * Usage:
 *   PI_HARNESS_E2E=1 bun run e2e/codex-pi-local-handoff.e2e.ts
 *
 * What is real here and what is synthetic:
 *
 * - Real: the pi host (the headless RPC mode of the installed release), the
 *   harness extension of this repository, the todo extension of the machine,
 *   the registration of the instance, the publication of the plan through the
 *   bridge of the repository, the routing, the mailbox of the instance, the
 *   delivery of the plan into the session, the watcher of the lifecycle and
 *   the durable replies.
 * - Synthetic: the model. The model is a local service that speaks the
 *   Anthropic messages API, so the quota of the owner of the machine is
 *   never touched. The model scripts the work of the session: it records the
 *   Todo of the handoff and finishes it.
 *
 * What the script proves:
 *
 * 1. A published plan reaches the session: the plan is published through the
 *    real bridge, the receiver of the instance hands it to the session, and
 *    the session records a Todo that carries the handoff id.
 * 2. The result comes back on the same exchange: the watcher writes the
 *    durable reply of the completion, and the command of the result reads
 *    the state of the exchange from the store of the replies.
 * 3. The reply survives a restart of the reader: the replies are durable, so
 *    the next reader of the exchange reads the same result.
 * 4. A plain wiki edit starts nothing: a document that is written without a
 *    publication never reaches the mailbox and never produces a reply.
 *
 * The script does not prove: that a real account of the provider agrees with
 * the local one, the behaviour of a real Codex process (the publication is
 * the same entry point that scripts/codex-publish.ts gives to Codex), and the
 * acceptance of a real reboot (that needs the authorization of the owner).
 */

import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Checklist, PiRpcHost } from "./helpers/pi-rpc-host.ts";
import {
	mailboxMessages,
	publishHandoff,
	readResult,
	registrationsOf,
	replyExists,
	SyntheticModelProvider,
	waitFor,
	writeAgentProfile,
} from "./helpers/codex-handoff-fixture.ts";

if (process.env.PI_HARNESS_E2E !== "1") {
	console.error(
		"SKIP: set PI_HARNESS_E2E=1 to run the acceptance of the handoff",
	);
	process.exit(0);
}

/** The budget for the session to start and to register itself. */
const START_TIMEOUT_MS = 60_000;
/** The budget for the round trip of one handoff. */
const ROUND_TRIP_TIMEOUT_MS = 120_000;

const checklist = new Checklist();

async function main(): Promise<void> {
	// The disposable worktree of the acceptance: the plan of the handoff
	// lives in it and the session runs in it.
	const workDir = realpathSync(
		mkdtempSync(join(tmpdir(), "codex-pi-handoff-")),
	);
	mkdirSync(join(workDir, "wiki"), { recursive: true });
	const sessionDir = join(workDir, ".pi-sessions");
	mkdirSync(sessionDir, { recursive: true });
	writeFileSync(
		join(workDir, "wiki", "handoff-plan.md"),
		"# The plan of the handoff\n\nA harmless plan.\n",
	);

	// The home of the acceptance: the state of the handoff of this run lives
	// in it, so the run never touches the state of the user.
	const home = realpathSync(mkdtempSync(join(tmpdir(), "codex-pi-home-")));
	// The agent directory of the run: the models of the acceptance are its
	// own, so the session never talks to the provider of the owner.
	const agentDir = join(home, ".pi", "agent");

	const provider = new SyntheticModelProvider();
	await provider.start();
	writeAgentProfile(agentDir, provider);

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

	try {
		// The instance registers itself: the registration is what makes the
		// publication addressable.
		const registered = await waitFor(
			() => registrationsOf(home).some((entry) => entry.workspace === workDir),
			START_TIMEOUT_MS,
		);
		checklist.check(
			registered,
			"the instance registered itself in the workspace",
		);
		if (!registered) return;

		// A plain wiki edit starts nothing: the document was written above,
		// and no publication happened.
		const before = mailboxMessages(home).length;
		checklist.check(
			before === 0,
			"a plain wiki edit starts no work",
		);

		// The publication of the plan, through the real path of the
		// repository.
		const published = await publishHandoff({
			home,
			workDir,
			file: join(workDir, "wiki", "handoff-plan.md"),
			intent: "inform",
		});
		checklist.check(
			published.ok,
			`the plan was published to the instance: ${published.reason}`,
		);
		if (!published.ok || !published.handoffId || !published.correlationId) {
			return;
		}

		// The plan reached the session: the receiver claims it, the
		// delivery settles and the intake is acknowledged with a durable
		// reply.
		const delivered = await waitFor(
			() =>
				replyExists(
					home,
					published.correlationId as string,
					`${published.handoffId}-received`,
				),
			ROUND_TRIP_TIMEOUT_MS,
		);
		checklist.check(
			delivered,
			"the plan reached the session and the intake was acknowledged",
		);
		if (!delivered) return;

		// The session was idle, so the plan waits in its queue. The session
		// is asked to continue: the model then sees the plan in the context
		// of its next request.
		await host.prompt(
			"Continue with the work that was handed to this session.",
		);

		// The session receives the plan and records the Todo of the handoff.
		const recorded = await waitFor(
			() => provider.recorded.includes(published.handoffId as string),
			ROUND_TRIP_TIMEOUT_MS,
		);
		checklist.check(
			recorded,
			`the session recorded the handoff ${published.handoffId}`,
		);
		if (!recorded) return;

		// The result comes back on the same exchange.
		const reported = await waitFor(
			() =>
				replyExists(
					home,
					published.correlationId as string,
					"completed",
				),
			ROUND_TRIP_TIMEOUT_MS,
		);
		checklist.check(
			reported,
			`the exchange ${published.correlationId} carries the reply of the completion`,
		);
		if (!reported) return;

		// The reply survives a restart of the reader: the replies are
		// durable, so the next reader reads the same result.
		const read = await readResult(home, published.correlationId as string);
		checklist.check(
			read.state === "completed",
			`the state of the exchange is completed: ${read.reason}`,
		);
		checklist.check(
			read.detail.includes("the plan of the handoff was carried out"),
			`the report of the exchange names the result: ${read.detail}`,
		);
		checklist.check(
			read.detail.includes("wiki/handoff-acceptance.md"),
			`the report of the exchange names the artifact: ${read.detail}`,
		);
	} finally {
		await host.stop();
		await provider.stop();
	}
}

await main();
if (checklist.failures.length > 0) {
	console.error(`the acceptance failed: ${checklist.failures.length} check(s)`);
	process.exit(1);
}
console.error("the acceptance passed");
