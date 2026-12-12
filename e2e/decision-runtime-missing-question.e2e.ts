#!/usr/bin/env bun
/**
 * The acceptance of the repair of the decision runtime.
 *
 * Usage:
 *   PI_HARNESS_E2E=1 bun run e2e/decision-runtime-missing-question.e2e.ts
 *
 * What is real here and what is synthetic:
 *
 * - Real: the pi host (the headless RPC mode of the installed release), the
 *   harness extension of this repository, the decision runtime of the harness,
 *   the detector of the decisions of a message and the controller of the
 *   pending question.
 * - Synthetic: the model. The model is a local service that speaks the
 *   Anthropic messages API, so the quota of the owner of the machine is never
 *   touched. The model answers with a message that carries a decision and no
 *   question.
 *
 * What the script proves:
 *
 * 1. The message of the model carries a decision and no question: the decision
 *    runtime plans it, the entry of the plan is one the judge may answer, and
 *    the ordinary question lookup of the message finds nothing.
 * 2. The session does not crash on the missing question text: the handler of
 *    the end of the message runs to its end, so the question of the judge is
 *    created and the decision is visible in the footer of the session.
 * 3. The session keeps working: a second prompt is answered after the message
 *    that carried the decision.
 *
 * The script does not prove: that a real account of the provider agrees with
 * the local one, and that the judge answers the decision (the window of the
 * owner is longer than the budget of this acceptance).
 */

import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Checklist, HarnessLogTail, PiRpcHost } from "./helpers/pi-rpc-host.ts";
import {
	ScriptedTextProvider,
	waitFor,
	writeAgentProfile,
} from "./helpers/codex-handoff-fixture.ts";

if (process.env.PI_HARNESS_E2E !== "1") {
	console.error(
		"SKIP: set PI_HARNESS_E2E=1 to run the acceptance of the decision runtime",
	);
	process.exit(0);
}

/** The budget for the session to start and to answer the first prompt. */
const ANSWER_TIMEOUT_MS = 120_000;
/** The budget for the second prompt of the session. */
const CONTINUE_TIMEOUT_MS = 120_000;

/**
 * The prompt of the acceptance.
 *
 * The prompt is the marker of the script of the provider: the request that
 * carries it is the turn of the session, and the provider answers it with the
 * decision.
 */
const PROMPT = "Describe the module of the acceptance in one sentence.";

/**
 * The answer of the model.
 *
 * The message carries a decision and no question: there is no question mark
 * in it, so the controller of the pending question finds no question and the
 * question of the message is absent. The decision runtime still plans the
 * decision of the message, and the entry of the plan is one the judge may
 * answer.
 */
const DECISION_MESSAGE =
	"This needs your approval because I will update the changelog of the module.";

/**
 * The head of the question of the judge, as the log of the harness writes it.
 *
 * The log of the harness is shared by every session of the machine, so a
 * check that reads it has to name the question of this run: another session
 * that creates a question in the same window does not satisfy this
 * acceptance. The harness writes the first fifty characters of the question
 * of the judge, so the head is the first fifty characters of the message.
 */
const QUESTION_HEAD = DECISION_MESSAGE.slice(0, 50);

const checklist = new Checklist();

async function main(): Promise<void> {
	// The disposable worktree of the acceptance: the session runs in it.
	const workDir = realpathSync(
		mkdtempSync(join(tmpdir(), "decision-runtime-")),
	);
	const sessionDir = join(workDir, ".pi-sessions");
	mkdirSync(sessionDir, { recursive: true });

	// The home of the acceptance: the state of the run lives in it, so the run
	// never touches the state of the user. The delegation store and the store
	// of the decisions of the session live under it.
	const home = realpathSync(mkdtempSync(join(tmpdir(), "decision-runtime-home-")));
	// The agent directory of the run: the models of the acceptance are its
	// own, so the session never talks to the provider of the owner.
	const agentDir = join(home, ".pi", "agent");

	const provider = new ScriptedTextProvider({
		marker: PROMPT,
		answer: DECISION_MESSAGE,
		otherwise: "The work of the module is done.",
	});
	await provider.start();
	writeAgentProfile(agentDir, provider);

	// The tail of the log of the harness: the log is shared by every session
	// of the machine, so the run reads only what it wrote itself.
	const log = new HarnessLogTail();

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
		// The first prompt: the model answers with the decision and no
		// question.
		await host.prompt(PROMPT);

		const answered = await waitFor(
			() => host.answerTexts.some((text) => text.includes("changelog")),
			ANSWER_TIMEOUT_MS,
		);
		checklist.check(
			answered,
			"the message of the model carries the decision and no question",
		);
		if (!answered) {
			reportNotes(host);
			return;
		}

		// The decision of the message is visible in the footer of the
		// session: the runtime planned it and the judge may answer it.
		const decided = await waitFor(
			() => host.statusRows.some((row) => row.includes("Jev:")),
			ANSWER_TIMEOUT_MS,
		);
		checklist.check(
			decided,
			"the decision of the message is visible in the footer of the session",
		);

		// The handler of the end of the message ran to its end: the question
		// of the judge was created, so the lookup of the question of the
		// message returned nothing and the session went on.
		const created = await waitFor(() => {
			const written = log.read();
			return (
				written.includes("Question created") &&
				written.includes(QUESTION_HEAD)
			);
		}, ANSWER_TIMEOUT_MS);
		checklist.check(
			created,
			"the question of the judge was created without a question of the message",
		);

		// The session did not crash on the missing question text.
		const crashed = crashOf(host, log);
		checklist.check(
			crashed.length === 0,
			`the session did not crash on the missing question text${
				crashed.length > 0 ? `: ${crashed[0]}` : ""
			}`,
		);

		// The harness threw no error at all: the protocol of the host reports
		// the error of a handler as an event of its own.
		checklist.check(
			host.extensionErrors.length === 0,
			`the harness threw no error while the decision was planned${
				host.extensionErrors.length > 0
					? `: ${host.extensionErrors[0].slice(0, 200)}`
					: ""
			}`,
		);

		// The session keeps working: a second prompt is answered.
		const turns = host.turnStarts.length;
		await host.prompt("And what did the module say?");
		const continued = await waitFor(
			() =>
				host.turnStarts.length > turns &&
				host.answerTexts.some((text) => text.includes("The work of the module")),
			CONTINUE_TIMEOUT_MS,
		);
		checklist.check(
			continued,
			"the session answered the second prompt after the decision",
		);
	} finally {
		await host.stop();
		await provider.stop();
	}
}

/**
 * The crash of the session, if there was one.
 *
 * The old code called the method of the trim on a text that was not there,
 * so the crash of the old code has its own text. The protocol of the host
 * carries the error of a handler of the session as an event of its own, the
 * notes of the host carry the stderr of the session, and the tail of the log
 * of the harness carries what the harness wrote.
 */
function crashOf(host: PiRpcHost, log: HarnessLogTail): string[] {
	const markers = [
		"questionText.trim",
		"Cannot read properties of undefined",
		"is not an object",
		"TypeError",
	];
	const found: string[] = [];
	const reported = [
		...host.extensionErrors,
		...host.notes,
		...host.events,
	].join("\n");
	for (const marker of markers) {
		if (reported.includes(marker)) found.push(`the session reported ${marker}`);
	}
	const written = log.read();
	for (const marker of markers) {
		if (written.includes(marker)) found.push(`the log reported ${marker}`);
	}
	return found;
}

/**
 * Print the notes of the host.
 *
 * The notes are the evidence of a run that did not reach its end, so they are
 * printed instead of hidden.
 */
function reportNotes(host: PiRpcHost): void {
	for (const note of host.notes.slice(-20)) console.error(`note: ${note}`);
	for (const event of host.events.slice(-20)) console.error(`event: ${event}`);
}

await main();
if (checklist.failures.length > 0) {
	console.error(`the acceptance failed: ${checklist.failures.length} check(s)`);
	process.exit(1);
}
console.error("the acceptance passed");
