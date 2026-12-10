#!/usr/bin/env bun
/**
 * The end-to-end of the READY path of the request-scoped reconciliation.
 *
 * Usage:
 *   PI_HARNESS_E2E=1 bun run e2e/todo-reconciliation-ready-session.e2e.ts
 *
 * What is real here and what is synthetic:
 *
 * - Real: the pi host (the headless RPC mode of the installed release), the
 *   harness extension of this repository, the todo extension of the machine,
 *   the intake of the request, the reconciliation of the harness, the
 *   checkpoint of the reconciliation and the settle of the run. The session
 *   is a real session of the real host.
 * - Synthetic: the model and the judge. The model is a local service that
 *   speaks the Anthropic messages API, so the quota of the owner of the
 *   machine is never touched. The judge is a local service that answers
 *   every question of the intake.
 *
 * What the script proves:
 *
 * 1. The READY path of the reconciliation reaches the agent as the
 *    instruction of the lifecycle: the item whose final tier passed is
 *    classified as ready, and the instruction that names every item of the
 *    request with its class is the text of a continuation of the run.
 * 2. Exactly ONE reminder of the reconciliation reaches the transcript: the
 *    legacy block of the package does not ride along with the continuation
 *    of the item (the gate of the chunk #667) and the checkpoint of the
 *    package stands down, because the lifecycle already told the agent
 *    about the same state.
 * 3. The item stays open after the reconciliation: the harness never closes
 *    an item, the agent closes it and it keeps the plan of its validation.
 *
 * The blocked path is proven by the sibling acceptance
 * e2e/todo-reconciliation-session.e2e.ts.
 *
 * What the script does not prove: that a real account of the provider agrees
 * with the local one, and the acceptance of a real reboot (that needs the
 * authorization of the owner).
 */

import {
	createServer,
	type IncomingMessage,
	type Server,
	type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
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
		"SKIP: set PI_HARNESS_E2E=1 to run the acceptance of the reconciliation",
	);
	process.exit(0);
}

/** The budget for the session to create its items and to settle. */
const SESSION_TIMEOUT_MS = 120_000;
/** The budget for the intake of the request to record its work. */
const INTAKE_TIMEOUT_MS = 60_000;

/** The custom type of the checkpoint of the reconciliation. */
const RECONCILIATION_CUSTOM_TYPE = "harness:todo-reconciliation";

/** The marker of the instruction of the reconciliation. */
const RECONCILIATION_INSTRUCTION_MARKER = "[harness:request-reconciliation]";

/**
 * The first line of the reminder of the reconciliation.
 *
 * The wording is fixed, so the transcript of the session says how often the
 * harness asked the agent about the state of its items.
 */
const RECONCILIATION_REMINDER =
	"Before continuing or reporting completion, reconcile this request's open todos with the work already performed.";

/**
 * The one item of the request, and the plan of its validation.
 *
 * The item is not blocked: nobody has to clear it. It declares the plan of
 * its validation, so the harness reads the state of the run from the ledger
 * of the validations and classifies the item as ready.
 */
const READY_ITEM = {
	subject: "Land the reconciliation of the request",
	description:
		"The item declares the plan of its validation, so the harness reads the state of the run from the ledger and classifies the item.",
	validationPlan: {
		fast: {
			command: "bun test test/todo-reconciliation-single-reminder.test.mjs",
			expectedDurationMs: 16_000,
			datasetSize: 10,
			owner: "the acceptance",
		},
		full: {
			command: "node scripts/run-root-tests.mjs",
			expectedDurationMs: 275_000,
			datasetSize: 10,
			owner: "the acceptance",
		},
		finalTierRequired: true,
	},
};

/** The condition that completes the item. */
const COMPLETION_CONDITION =
	"the reconciliation of the request reaches the agent as one instruction";

const checklist = new Checklist();

/**
 * The synthetic model provider.
 *
 * The provider scripts the work of the session: it creates the two items
 * that wait for the owner, it reads the list back (the recheck) and it ends
 * the turn with a text. Every later answer is a text as well, so the run
 * settles again while the state of the items is unchanged.
 */
class SyntheticModelProvider {
	private readonly server: Server;
	/** The number of the requests that were served. */
	requests = 0;
	/** The number of the answers that were served. */
	answers = 0;
	port = 0;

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
			const index = this.answers;
			this.answers += 1;
			if (index === 0) {
				this.answerToolCall(res, {
					id: "toolu_ready_0",
					name: "todo",
					input: {
						action: "create",
						subject: READY_ITEM.subject,
						description: READY_ITEM.description,
						status: "pending",
						metadata: {
							completionCondition: COMPLETION_CONDITION,
							validationPlan: READY_ITEM.validationPlan,
						},
					},
				});
				return;
			}
			if (index === 1) {
				// The recheck: the agent reads the list of its items back.
				this.answerToolCall(res, {
					id: "toolu_ready_list",
					name: "todo",
					input: { action: "list" },
				});
				return;
			}
			this.answerText(res, "The item is reconciled and stays open until it is closed.");
		});
	}

	/** Write the answer that creates or reads an item of the list. */
	private answerToolCall(
		res: ServerResponse,
		tool: { id: string; name: string; input: Record<string, unknown> },
	): void {
		this.answer(res, tool);
	}

	/** Write the answer that ends the turn. */
	private answerText(res: ServerResponse, text: string): void {
		this.answer(res, null, text);
	}

	/** Write one answer of the provider. */
	private answer(
		res: ServerResponse,
		tool: { id: string; name: string; input: Record<string, unknown> } | null,
		text?: string,
	): void {
		const content = tool
			? [{ type: "tool_use", id: tool.id, name: tool.name, input: tool.input }]
			: [{ type: "text", text: text ?? "" }];
		const message = {
			id: "msg_synthetic",
			type: "message",
			role: "assistant",
			model: "MiniMax-M2.7-local",
			content,
			stop_reason: tool ? "tool_use" : "end_turn",
			stop_sequence: null,
			usage: { input_tokens: 1, output_tokens: 1 },
		};
		res.writeHead(200, {
			"content-type": "text/event-stream",
			"cache-control": "no-cache",
			connection: "keep-alive",
		});
		const events = [
			{ type: "message_start", message: { ...message, content: [] } },
			tool
				? {
						type: "content_block_start",
						index: 0,
						content_block: {
							type: "tool_use",
							id: tool.id,
							name: tool.name,
							input: {},
						},
					}
				: {
						type: "content_block_start",
						index: 0,
						content_block: { type: "text", text: "" },
					},
			tool
				? {
						type: "content_block_delta",
						index: 0,
						delta: {
							type: "input_json_delta",
							partial_json: JSON.stringify(tool.input),
						},
					}
				: {
						type: "content_block_delta",
						index: 0,
						delta: { type: "text_delta", text: text ?? "" },
					},
			{ type: "content_block_stop", index: 0 },
			{
				type: "message_delta",
				delta: { stop_reason: tool ? "tool_use" : "end_turn", stop_sequence: null },
				usage: { output_tokens: 1 },
			},
			{ type: "message_stop" },
		];
		for (const event of events) {
			res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
		}
		res.end();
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
 * The synthetic judge.
 *
 * The judge of the harness is asked through the TypeSafe provider. The
 * stand-in answers every question of the intake, so the harness can record
 * the work of the request.
 */
class SyntheticJudge {
	private readonly server: Server;
	/** The number of the requests that were served. */
	requests = 0;
	port = 0;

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
			let parsed: any = null;
			try {
				parsed = JSON.parse(body);
			} catch {
				parsed = null;
			}
			const questions = parsed?.questions ?? {};
			const answers: Record<string, unknown> = {};
			for (const [id, question] of Object.entries<any>(questions)) {
				const type = question?.type;
				if (type === "noul") {
					const noul =
						id === "is_actionable"
							? 0.9
							: id === "is_duplicate" || id === "modifies_existing"
								? 0.05
								: 0.9;
					answers[id] = { type: "noul", noul, confidence: 0.9 };
					continue;
				}
				if (type === "score") {
					answers[id] = { type: "score", score: 1, confidence: 0.9 };
					continue;
				}
				const candidates = Array.isArray(question?.criteria)
					? question.criteria
					: Object.keys(question?.criteria ?? {});
				answers[id] = {
					type: "choice",
					choice: candidates[0] ?? "approve",
					confidence: 0.9,
				};
			}
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ answers, model: "standin-judge-1" }));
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
					minimax: {
						name: "MiniMax (local fixture)",
						baseUrl: provider.baseUrl,
						apiKey: "standin-local-key",
						api: "anthropic-messages",
						models: [
							{
								id: "MiniMax-M2.7-local",
								name: "MiniMax M2.7 (local fixture)",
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

/** The entries of the transcript of the session. */
function entriesOfSession(sessionDir: string): any[] {
	const entries: any[] = [];
	let files: string[] = [];
	try {
		files = readdirSync(sessionDir).filter((name) => name.endsWith(".jsonl"));
	} catch {
		return entries;
	}
	for (const file of files) {
		let content = "";
		try {
			content = readFileSync(join(sessionDir, file), "utf-8");
		} catch {
			continue;
		}
		for (const line of content.split("\n")) {
			if (!line.trim()) continue;
			try {
				entries.push(JSON.parse(line));
			} catch {
				continue;
			}
		}
	}
	return entries;
}

/**
 * The checkpoints of the reconciliation in the transcript of the session.
 *
 * The harness writes its checkpoint into the session, so the transcript is
 * the record of a dispatch of the harness.
 */
function checkpointsOfSession(sessionDir: string): number {
	return entriesOfSession(sessionDir).filter(
		(entry) =>
			entry?.type === "custom_message" &&
			entry?.customType === RECONCILIATION_CUSTOM_TYPE,
	).length;
}

/**
 * The reminders of the reconciliation in the transcript of the session.
 *
 * The reminder travels with the continuation of the run, so the transcript
 * holds it as the text of a message of the session.
 */
function remindersOfSession(sessionDir: string): number {
	let count = 0;
	for (const entry of entriesOfSession(sessionDir)) {
		const blocks = entry?.message?.content;
		const texts: string[] = [];
		if (typeof blocks === "string") texts.push(blocks);
		else if (Array.isArray(blocks)) {
			for (const block of blocks) {
				if (block?.type === "text") texts.push(String(block?.text ?? ""));
			}
		}
		for (const text of texts) {
			if (text.includes(RECONCILIATION_REMINDER)) count += 1;
		}
	}
	return count;
}

/**
 * The state of the task list in the transcript of the session.
 *
 * The todo extension of the machine writes the state of the list into the
 * session, so the newest state of the list is the state that the harness
 * and the agent saw.
 */
function tasksOfSession(sessionDir: string): any[] {
	const states = entriesOfSession(sessionDir).filter(
		(entry) =>
			entry?.type === "custom" && entry?.customType === "rpiv-todo-state",
	);
	const newest = states[states.length - 1];
	const tasks = newest?.data?.tasks;
	return Array.isArray(tasks) ? tasks : [];
}

/**
 * The instructions of the reconciliation in the transcript of the session.
 *
 * The instruction of the lifecycle is a message of the session, so the
 * transcript holds it as the text of an entry.
 */
function instructionsOfSession(sessionDir: string): number {
	let count = 0;
	for (const entry of entriesOfSession(sessionDir)) {
		const text = JSON.stringify(entry ?? {});
		if (text.includes(RECONCILIATION_INSTRUCTION_MARKER)) count += 1;
	}
	return count;
}

/**
 * The result of the list call of the todo list in the transcript.
 *
 * The transcript holds the messages of the agent and the results of its
 * tool calls, so the list that the agent read back is visible in it.
 */
function listResultsOfSession(sessionDir: string): string {
	const results: string[] = [];
	for (const entry of entriesOfSession(sessionDir)) {
		const message = entry?.message;
		const blocks = message?.content;
		if (!Array.isArray(blocks)) continue;
		const isResult =
			message?.role === "toolResult" ||
			blocks.some((block: any) => block?.type === "toolResult");
		if (!isResult) continue;
		for (const block of blocks) {
			const text =
				block?.type === "text"
					? String(block?.text ?? "")
					: JSON.stringify(block?.content ?? block?.output ?? "");
			if (text.includes(READY_ITEM.subject)) results.push(text);
		}
	}
	return results.join("\n");
}

/**
 * Whether the harness decided that the open work of the request waits.
 *
 * The decision names the blocker it waits for, so the log of the harness is
 * the record of the classification of the items of the request. The item of
 * this acceptance waits for nobody, so the log must not carry that reason.
 */
function requestWaitsIn(log: string): boolean {
	return /the open work of the request waits for something outside the agent/.test(log);
}

/** Wait for a condition of the run. */
async function waitFor(
	condition: () => boolean,
	timeoutMs: number,
): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (condition()) return true;
		await sleep(500);
	}
	return condition();
}

/**
 * Seed the ledger of the validations of the isolated home.
 *
 * The harness reads the ledger from the home of its process, so the run owns
 * it. The two rows say that the fast tier and the final tier of the item
 * passed, so the harness classifies the item as ready instead of uncertain.
 */
function seedValidationLedger(homeDir: string, itemId: number): void {
	const dir = join(homeDir, ".pi-harness-runtime", "logs");
	mkdirSync(dir, { recursive: true });
	const rows = [
		{
			ts: new Date().toISOString(),
			tier: "fast",
			status: "passed",
			itemId,
			durationMs: 1_000,
			datasetSize: 10,
			exitCode: 0,
		},
		{
			ts: new Date().toISOString(),
			tier: "full",
			status: "passed",
			itemId,
			durationMs: 275_000,
			datasetSize: 10,
			exitCode: 0,
		},
	];
	const text = rows.map((row) => JSON.stringify(row)).join("\n");
	writeFileSync(join(dir, "validation-runs.jsonl"), `${text}\n`, "utf-8");
}

/**
 * Run the acceptance against the installed pi.
 *
 * The run has its own root, its own home and its own agent directory, so it
 * shares no session, no task list and no provider with another run.
 */
async function run(): Promise<void> {
	const root = mkdtempSync(join(tmpdir(), "pi-reconciliation-"));
	const workDir = join(root, "work");
	const homeDir = join(root, "home");
	const agentDir = join(root, "agent");
	const sessionDir = join(workDir, "sessions");
	mkdirSync(workDir, { recursive: true });
	mkdirSync(homeDir, { recursive: true });

	const provider = new SyntheticModelProvider();
	const judge = new SyntheticJudge();
	await provider.start();
	await judge.start();
	writeAgentProfile(agentDir, provider);

	const log = new HarnessLogTail();
	const host = new PiRpcHost({
		workDir,
		sessionDir,
		model: "minimax/MiniMax-M2.7-local",
		env: {
			HOME: homeDir,
			PI_CODING_AGENT_DIR: agentDir,
			TYPESAFE_BASE_URL: judge.baseUrl,
			TYPESAFE_API_KEY: "standin-local-key",
		},
	});

	try {
		// The ledger of the validations is read from the home of the run, so
		// the rows that make the item ready are written before the request
		// starts.
		seedValidationLedger(homeDir, 1);

		await host.prompt(
			"Record one item that declares the plan of its validation and leave it open.",
		);

		// The item is created, the list is read back and the run settles.
		await waitFor(() => provider.answers >= 3, SESSION_TIMEOUT_MS);
		await waitFor(() => host.settled >= 1, SESSION_TIMEOUT_MS);
		// The intake of the request is asked by the harness: the stand-in of
		// the judge answers it, and the request is recorded as the work.
		await waitFor(() => judge.requests >= 1, INTAKE_TIMEOUT_MS);
		// The instruction of the reconciliation travels into the session with
		// the continuation of the run.
		await waitFor(() => instructionsOfSession(sessionDir) >= 1, SESSION_TIMEOUT_MS);
		// The run settles again with the same state of the items: the state
		// must not be told to the agent a second time.
		await sleep(8_000);

		const checkpoints = checkpointsOfSession(sessionDir);
		const reminders = remindersOfSession(sessionDir);
		const instructions = instructionsOfSession(sessionDir);
		const list = listResultsOfSession(sessionDir);
		const tasks = tasksOfSession(sessionDir);
		const harnessLog = log.read();

		console.log(`the requests of the provider: ${provider.requests}`);
		console.log(`the requests of the judge: ${judge.requests}`);
		console.log(`the answers of the agent: ${host.messageEndTexts.length}`);
		console.log(`the settlements of the run: ${host.settled}`);
		console.log(`the checkpoints of the reconciliation: ${checkpoints}`);
		console.log(`the reminders of the reconciliation: ${reminders}`);
		console.log(`the instructions of the reconciliation: ${instructions}`);
		console.log(`the items of the list: ${tasks.length}`);
		console.log("--- the rows of the footer ---");
		for (const row of host.statusRows) console.log(row);
		console.log("--- the decisions of the harness ---");
		for (const line of harnessLog.split("\n")) {
			if (!/reconciliation|request-work|todo/i.test(line)) continue;
			console.log(line.slice(0, 300));
		}

		checklist.check(
			provider.requests >= 2,
			"the agent created the item and read the list back",
		);
		checklist.check(
			list.includes("[pending] #1"),
			"the list the agent read back holds the item as open",
		);
		checklist.check(
			tasks.length === 1,
			`the state of the list holds the one item (${tasks.length})`,
		);
		checklist.check(
			tasks.every((task) => task?.status === "pending"),
			"the item is still open after the reconciliation",
		);
		checklist.check(
			tasks.every(
				(task) =>
					task?.metadata?.validationPlan?.full !== undefined &&
					task?.metadata?.blockedReason === undefined &&
					task?.metadata?.completionCondition === COMPLETION_CONDITION,
			),
			"the item carries the plan of its validation and no blocker",
		);
		checklist.check(
			instructions + reminders + checkpoints === 1,
			`exactly one reminder of the reconciliation reached the transcript (instruction ${instructions}, legacy block ${reminders}, checkpoint ${checkpoints})`,
		);
		checklist.check(
			!requestWaitsIn(harnessLog),
			"the request does not wait for a blocker, because the item declares none",
		);
	} finally {
		await host.stop();
		await provider.stop();
		await judge.stop();
	}

	console.log("");
	if (checklist.failures.length > 0) {
		console.error(`FAILED: ${checklist.failures.length} check(s) did not pass`);
		process.exit(1);
	}
	console.log("ok: the ready path of the reconciliation of the request is proven");
}

await run();
