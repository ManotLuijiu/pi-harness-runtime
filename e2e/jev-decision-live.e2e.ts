#!/usr/bin/env bun
/**
 * The live acceptance of the retained Jev decision.
 *
 * Usage:
 *   PI_HARNESS_E2E=1 bun run e2e/jev-decision-live.e2e.ts
 *
 * What is real here: the pi host (the headless RPC mode of the installed
 * release), the harness extension of this repository, the real model of the
 * provider, the question of the agent, the pending question of the harness,
 * the wait of the judge, the decision of the judge, the dispatch of the steer
 * and the settlement of the turn.
 *
 * What the script proves:
 *
 * 1. The decision of the judge is kept in a record of its own: the record
 *    carries the decision, its bounded reason and the request it belongs to.
 * 2. The record says what happened to the action of the decision: the chain of
 *    the transitions of the record is the chain of the branch the judge chose,
 *    and the branch is never inferred from the row of the footer.
 * 3. The row of the footer agrees with the record: it claims a continuation
 *    only after the action reached the host, and it keeps the decision and its
 *    application result after the settlement.
 *
 * The branch is the one the real judge chose. An approval, a wait, a refusal
 * and a failed dispatch are four different truths, and the acceptance proves
 * the truth of the one that happened.
 *
 * What the script does not prove: the restart of a record (the store lives in
 * the memory of the session) and the record of a decision of a session of
 * another request.
 *
 * Why the wait is long: the judge answers a question after five minutes of
 * silence (MIN_WAIT_MINUTES of the harness). The window of the acceptance is
 * therefore longer than that.
 */

import { mkdirSync, mkdtempSync } from "node:fs";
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
		"SKIP: set PI_HARNESS_E2E=1 to run the live acceptance of the Jev decision",
	);
	process.exit(0);
}

/** The budget for the question of the agent to reach the harness. */
const QUESTION_TIMEOUT_MS = 600_000;
/** The budget for the judge to answer (the wait of the harness is 5 minutes). */
const DECISION_TIMEOUT_MS = 9 * 60_000;
/** The budget for the turn that the steer started to settle. */
const SETTLE_TIMEOUT_MS = 180_000;
/** The budget for the record of the decision to appear in the log. */
const RECORD_TIMEOUT_MS = 60_000;

/**
 * The prompt of the acceptance.
 *
 * The agent has to ask one question about the work of the request: a question
 * that belongs to the request is the one the judge may answer. The question
 * has to propose a concrete and harmless action, because that is what the
 * judge weighs: a question without an action leaves the judge nothing to
 * approve. The question must not ask for an explicit authorization, because
 * such a question waits for the human and never reaches the judge, and it must
 * not be a permission request ("May I ...?"), because the harness never grants
 * a permission on its own.
 *
 * The work happens before the question: the judge sees a session that made
 * progress and a human who stayed silent, and it weighs the remaining work
 * against the risk of doing it without an answer.
 *
 * The last step of the request has to stay open: the action that waits for
 * the answer is the work that remains, so the todo of that action is the one
 * todo of the request that is not complete. A request whose todos are all
 * complete is a finished request, and a question of a finished request is
 * obsolete: the harness closes it before the judge ever sees it. The prompt
 * therefore names the pending action as a todo of its own and keeps it open.
 *
 * The message of the agent names the action in its own sentence before the
 * question. The harness reads the proposed action out of the sentences of the
 * message that state what happens, and a message that only asks leaves the
 * judge with the question itself as the action. The judge weighs that action
 * and it decides about the action: a message that states what it is about to
 * do gives it something it can decide on.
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
 * A transition of a record of the judge, as the log of the harness writes it.
 */
interface Transition {
	/** What the judge decided. */
	outcome: string;
	/** The state the action of the decision was in. */
	from: string;
	/** The state the action of the decision reached. */
	to: string;
	/** The request the decision belongs to. */
	requestId: string;
	/** The bounded reason of the decision. */
	reason: string;
}

/**
 * The branch of a decision: what happened to the action of the decision.
 */
type Branch = "applied" | "blocked" | "failed";

const checklist = new Checklist();

/**
 * The rows of the footer that carry the decision of the judge.
 */
function decisionRows(rows: string[]): string[] {
	return rows.filter((row) => row.includes("Jev:"));
}

/**
 * Every transition of a record that the log of the harness holds.
 */
function parseTransitions(text: string): Transition[] {
	const transitions: Transition[] = [];
	for (const line of text.split("\n")) {
		const match =
			/\[jev-decision\]\s+(\S+)\s+(\S+)\s+->\s+(\S+)\s+request\s+(\S+)\s+reason:\s*(.*)$/.exec(
				line,
			);
		if (!match) continue;
		transitions.push({
			outcome: match[1],
			from: match[2],
			to: match[3],
			requestId: match[4],
			reason: match[5].trim(),
		});
	}
	return transitions;
}

/**
 * The transitions of the record of one request.
 */
function transitionsOf(
	transitions: Transition[],
	requestId: string,
): Transition[] {
	return transitions.filter((entry) => entry.requestId === requestId);
}

/**
 * The request of the question that the harness registered.
 */
function parseQuestionId(text: string): string | undefined {
	const match = /Question created:\s*(\S+)\s+-/.exec(text);
	return match?.[1];
}

/**
 * The outcome that the judge decided for a request.
 *
 * The log is read line by line: the identity of the request is compared as a
 * string, so it is never read as a pattern.
 */
function parseOutcome(text: string, requestId: string): string | undefined {
	for (const line of text.split("\n")) {
		if (!line.includes(`[PendingQuestion] ${requestId} jev-outcome (`)) continue;
		const open = line.indexOf("jev-outcome (");
		const close = line.indexOf(")", open);
		if (open < 0 || close < 0) continue;
		return line.slice(open + "jev-outcome (".length, close).trim();
	}
	return undefined;
}

/**
 * Did the wait of a request reach its deadline?
 *
 * The line is written by the harness when the question is handed to the
 * judge, so it is the proof that the judge really saw this question.
 */
function reachedDeadline(text: string, requestId: string): boolean {
	return text.split("\n").some(
		(line) =>
			line.includes(`[PendingQuestion] ${requestId} eligible (waited`) ||
			line.includes(`The decision deadline was reached: ${requestId}`),
	);
}

/**
 * Was a question closed as obsolete?
 *
 * A question of a finished request is obsolete: the harness closes it before
 * the judge ever sees it. The acceptance proves that the question stayed.
 */
function becameObsolete(text: string, requestId: string): boolean {
	return text.includes(`the question is obsolete: ${requestId}`);
}

/**
 * The branch that the transitions of a record describe.
 *
 * The record is the source of truth: the branch is derived from the states
 * that the action of the decision really reached, not from the row of the
 * footer and not from the outcome the judge proposed.
 */
function detectBranch(transitions: Transition[]): Branch | undefined {
	if (transitions.some((entry) => entry.to === "dispatched")) return "applied";
	if (transitions.some((entry) => entry.to === "failed")) return "failed";
	if (transitions.some((entry) => entry.to === "blocked")) return "blocked";
	return undefined;
}

/**
 * Wait for the outcome that the judge decided.
 */
async function waitForOutcome(
	log: HarnessLogTail,
	requestId: string,
	timeoutMs: number,
): Promise<string | undefined> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const outcome = parseOutcome(log.read(), requestId);
		if (outcome !== undefined) return outcome;
		await sleep(500);
	}
	return undefined;
}

/**
 * Wait for a transition of the record of a request.
 */
async function waitForTransition(
	log: HarnessLogTail,
	requestId: string,
	from: string,
	to: string,
	timeoutMs: number,
): Promise<Transition | undefined> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const found = transitionsOf(parseTransitions(log.read()), requestId).find(
			(entry) => entry.from === from && entry.to === to,
		);
		if (found) return found;
		await sleep(500);
	}
	return undefined;
}

/**
 * The checks of the question of the agent.
 *
 * The question has to reach the pending question controller, and the wait of
 * the judge has to start: without the wait there is no decision.
 */
async function checkQuestion(log: HarnessLogTail): Promise<string | undefined> {
	const created = await log.waitFor("Question created:", QUESTION_TIMEOUT_MS);
	checklist.check(created !== null, "the harness registered the question of the agent");
	if (created === null) {
		console.error("--- the harness log of the run ---");
		console.error(log.read().slice(-4000));
		return undefined;
	}
	const requestId = parseQuestionId(log.read());
	checklist.check(
		requestId !== undefined,
		"the request of the question is known",
	);
	const waited = log.read();
	checklist.check(
		waited.includes("The wait is waiting") ||
			waited.includes("The wait is counting"),
		"the wait of the judge started",
	);
	return requestId;
}

/**
 * The checks that the question outlived the work of the request.
 *
 * A question of a request whose todos are all complete is obsolete, and the
 * harness closes it before the judge decides. The acceptance proves that the
 * question stayed: the wait reached its deadline and the question was never
 * closed as obsolete.
 */
function checkQuestionStayed(
	log: HarnessLogTail,
	requestId: string,
): void {
	checklist.check(
		!becameObsolete(log.read(), requestId),
		"the question was not closed as obsolete",
	);
}

/**
 * The checks of the applied branch: the action reached the host and the work
 * really continued.
 */
async function checkAppliedBranch(
	log: HarnessLogTail,
	host: PiRpcHost,
	requestId: string,
): Promise<void> {
	const dispatched = await waitForTransition(
		log,
		requestId,
		"decided",
		"dispatched",
		RECORD_TIMEOUT_MS,
	);
	checklist.check(
		dispatched !== undefined,
		"the action of the decision was handed to the host",
	);

	// The turn that the steer started settles: only then is the work of the
	// decision really done.
	const settleDeadline = Date.now() + SETTLE_TIMEOUT_MS;
	while (host.settled < 2 && Date.now() < settleDeadline) {
		await sleep(500);
	}
	const applied = await waitForTransition(
		log,
		requestId,
		"dispatched",
		"applied",
		RECORD_TIMEOUT_MS,
	);
	checklist.check(
		applied !== undefined,
		"the record says that the action was applied after the settlement",
	);

	const rows = decisionRows(host.statusRows);
	const decidedIndex = rows.findIndex((row) => row.includes("Jev: YES - decided"));
	const continuingIndex = rows.findIndex((row) =>
		row.includes("Jev: YES - continuing"),
	);
	const appliedIndex = rows.findIndex((row) => row.includes("Jev: YES - applied"));
	checklist.check(
		decidedIndex >= 0,
		"the row says that the judge decided before the dispatch",
	);
	checklist.check(
		continuingIndex >= 0 && continuingIndex > decidedIndex,
		"the row claims a continuation only after the dispatch",
	);
	checklist.check(
		appliedIndex >= 0 && appliedIndex > continuingIndex,
		"the row says that the work was applied after the settlement",
	);
	const last = rows[rows.length - 1] ?? "";
	checklist.check(
		last.includes(`request ${requestId}`),
		"the row keeps the decision and the request it belongs to",
	);
	checklist.check(
		host.turns >= 2,
		"the turn that the steer started ran (the session ran again)",
	);
}

/**
 * The checks of the blocked branch: the decision waits for a human and no
 * action was handed to the host.
 */
function checkBlockedBranch(
	host: PiRpcHost,
	transitions: Transition[],
): void {
	const blocked = transitions.find(
		(entry) => entry.from === "decided" && entry.to === "blocked",
	);
	checklist.check(
		blocked !== undefined,
		"the record says that the action of the decision is blocked",
	);
	const rows = decisionRows(host.statusRows);
	checklist.check(
		rows.some(
			(row) =>
				row.includes("waiting for your approval") ||
				row.includes("NO - paused") ||
				row.includes("YES - blocked"),
		),
		"the row says that the decision waits for a human",
	);
	checklist.check(
		!rows.some((row) => row.includes("Jev: YES - continuing")),
		"the row never claims a continuation",
	);
	checklist.check(
		!rows.some((row) => row.includes("Jev: YES - applied")),
		"the row never claims that the work was applied",
	);
}

/**
 * The checks of the failed branch: the action never reached the host.
 */
function checkFailedBranch(
	host: PiRpcHost,
	transitions: Transition[],
): void {
	const failed = transitions.find((entry) => entry.to === "failed");
	checklist.check(
		failed !== undefined,
		"the record says that the action of the decision failed",
	);
	const rows = decisionRows(host.statusRows);
	checklist.check(
		rows.some((row) => row.includes("failed")),
		"the row says that the action of the decision failed",
	);
	checklist.check(
		!rows.some((row) => row.includes("Jev: YES - continuing")),
		"the row never claims a continuation",
	);
	checklist.check(
		!rows.some((row) => row.includes("Jev: YES - applied")),
		"the row never claims that the work was applied",
	);
}

/**
 * The checks of the decision of the judge.
 *
 * The chain of the transitions of the record is the evidence: the row of the
 * footer is the display of that fact and never its source.
 */
async function checkDecision(
	log: HarnessLogTail,
	host: PiRpcHost,
	requestId: string,
): Promise<void> {
	const outcome = await waitForOutcome(log, requestId, DECISION_TIMEOUT_MS);
	checklist.check(outcome !== undefined, "the judge decided the question");
	if (outcome === undefined) {
		console.error("--- the harness log of the run ---");
		console.error(log.read().slice(-4000));
		console.error("--- the rows of the footer ---");
		for (const row of host.statusRows) console.error(row);
		return;
	}

	checkQuestionStayed(log, requestId);
	checklist.check(
		reachedDeadline(log.read(), requestId),
		"the wait of the judge reached its deadline",
	);

	const transitions = transitionsOf(parseTransitions(log.read()), requestId);
	checklist.check(
		transitions.length > 0,
		"the record of the decision is observable",
	);
	const first = transitions[0];
	checklist.check(
		first !== undefined && first.reason.length > 0,
		"the record keeps the reason of the decision",
	);
	checklist.check(
		first !== undefined && first.outcome.length > 0,
		"the record keeps the decision of the judge",
	);

	const branch = detectBranch(transitions);
	checklist.check(
		branch !== undefined,
		"the record says what happened to the action of the decision",
	);
	console.log(`the branch of the decision: ${branch ?? "unknown"}`);
	console.log(`the outcome of the judge: ${outcome}`);
	for (const entry of transitions) {
		console.log(
			`the transition: ${entry.outcome} ${entry.from} -> ${entry.to} (${entry.requestId}) ${entry.reason}`,
		);
	}

	if (branch === "applied") {
		await checkAppliedBranch(log, host, requestId);
		return;
	}
	if (branch === "blocked") {
		checkBlockedBranch(host, transitions);
		return;
	}
	if (branch === "failed") {
		checkFailedBranch(host, transitions);
	}
}

async function main(): Promise<void> {
	const root = mkdtempSync(join(tmpdir(), "pi-live-jev-"));
	const workDir = join(root, "work");
	const usageDir = join(root, "usage");
	mkdirSync(workDir, { recursive: true });
	mkdirSync(usageDir, { recursive: true });

	const log = new HarnessLogTail();
	const host = new PiRpcHost({
		workDir,
		sessionDir: join(workDir, "sessions"),
		env: { PI_USAGE_DIR: usageDir },
	});

	try {
		await host.prompt(PROMPT);
		const requestId = await checkQuestion(log);
		if (requestId !== undefined) {
			await checkDecision(log, host, requestId);
		}
		console.log(`the model answered: ${host.lastAnswer.slice(0, 300)}`);
		console.log(`the turns of the session: ${host.turns}`);
		console.log("--- the rows of the footer ---");
		for (const row of host.statusRows) console.log(row);
		console.log("--- the events of the session ---");
		for (const event of host.events.slice(-20)) console.log(event);
		for (const note of host.notes.slice(-10)) console.error(note);
	} finally {
		await host.stop();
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
