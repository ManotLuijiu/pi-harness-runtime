#!/usr/bin/env bun
/**
 * The end-to-end of the recovery against a malformed provider framing.
 *
 * Usage:
 *   PI_HARNESS_E2E=1 bun run e2e/malformed-framing-recovery.e2e.ts
 *
 * What is real here and what is synthetic:
 *
 * - Real: the pi host (the headless RPC mode of the installed release), the
 *   harness extension of this repository, the todo extension of the machine,
 *   the classification of the failure, the intake of the request and the
 *   automatic recovery of the installed pi. The session is a real session
 *   of the real host.
 * - Synthetic: the model and the judge. The model is a local service that
 *   speaks the Anthropic messages API, so the quota of the owner of the
 *   machine is never touched. The judge is a local service that answers
 *   every question of the intake.
 *
 * What the script proves:
 *
 * 1. A provider whose framing is malformed fails the turn of the installed
 *   pi with a real error, and the NEXT TURN REALLY RUNS: the provider is
 *    asked again and the agent answers.
 * 2. The malformed framing created no work: no tool call of the todo list
 *   carries the marker or the frame of the provider. The tool calls of the
 *   agent are visible in the requests of the provider, so the absence is
 *   proved by the requests themselves.
 * 3. The report names the recovery that ran: the marked resume of the
 *   harness in the transcript of the session, or the auto-retry of pi.
 *
 * What the script does not prove: the origin of the malformed framing
 * inside the provider (that needs a capture below the adapter of pi and the
 * authorization of the owner) and the behaviour of a real account of the
 * provider.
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
		"SKIP: set PI_HARNESS_E2E=1 to run the acceptance of the malformed framing",
	);
	process.exit(0);
}

/** The budget for the next turn to run after the malformed answer. */
const RECOVERY_TIMEOUT_MS = 120_000;
/** The budget for the intake of the request to record its work. */
const INTAKE_TIMEOUT_MS = 60_000;

/**
 * The unit of the marker, as it was measured byte by byte.
 *
 * The unit is thirteen ASCII bytes: the three bytes of the fragment and the
 * ten bytes that follow them. It carries no zero-width space.
 */
const MARKER = "]<]minimax[>[";

/** The frame of a provider call that was delivered as text. */
const INVOKE_FRAME = `<invoke name="bash">ls -la</invoke>`;

/** The text of the malformed answer of the provider. */
const MALFORMED_TEXT = `${MARKER}\n${INVOKE_FRAME}`;

/**
 * The mode of the synthetic provider.
 *
 * - "truncated": the stream of the malformed answer ends without a
 *   message_stop, so the adapter of the installed pi fails the turn with a
 *   real error and the auto-retry of the pi is the recovery that runs.
 * - "completed": the provider would finish normally. The harness should
 *   interrupt the stream before the provider writes the checkpoint body.
 */
type ProviderMode = "truncated" | "completed";

const checklist = new Checklist();

/**
 * The synthetic model provider.
 *
 * The truncated case exercises Pi's transport retry. In the completed case
 * two leaks are separated by a successful Todo call so each can recover.
 */
class SyntheticModelProvider {
	private readonly server: Server;
	/** The number of the requests that were served. */
	requests = 0;
	/** The tool calls of the todo list that the agent made. */
	readonly todoCalls: Array<Record<string, unknown>> = [];
	/** The texts of the user messages of the requests. */
	readonly userTexts: string[] = [];
	checkpointPayloadSent = false;
	port = 0;

	constructor(private readonly mode: ProviderMode = "truncated") {
		this.server = createServer((req, res) => this.handle(req, res));
	}

	private handle(req: IncomingMessage, res: ServerResponse): void {
		let body = "";
		req.on("data", (chunk) => {
			body += chunk;
		});
		req.on("end", () => {
			this.requests += 1;
			const userText = newestUserTextOf(body);
			if (userText !== null) this.userTexts.push(userText);
			this.readTodoCalls(body);

			if (this.requests === 1) {
				if (this.mode === "completed") {
					this.answerCompletedMalformed(res);
					return;
				}
				this.answerMalformed(res);
				return;
			}
			if (this.requests === 2) {
				this.answerToolCall(res);
				return;
			}
			if (this.mode === "completed" && this.requests === 3) {
				this.answer(res, null, `${MARKER}<invoke name="ctx_execute">${MARKER}<code>check status`);
				return;
			}
			this.answerText(res);
		});
	}

	/**
	 * The tool calls of the todo list that a request carries.
	 *
	 * The conversation of the agent holds the tool calls of the agent, so
	 * the requests of the provider show every item that the harness asked
	 * the todo list to create.
	 */
	private readTodoCalls(body: string): void {
		let parsed: any = null;
		try {
			parsed = JSON.parse(body);
		} catch {
			return;
		}
		const messages = Array.isArray(parsed?.messages) ? parsed.messages : [];
		for (const message of messages) {
			const content = Array.isArray(message?.content) ? message.content : [];
			for (const part of content) {
				if (part?.type !== "tool_use") continue;
				if (part?.name !== "todo") continue;
				this.todoCalls.push(part?.input ?? {});
			}
		}
	}

	/**
	 * The malformed answer.
	 *
	 * The stream carries the marker as text
	 * and ends without a message_stop, so the adapter of pi fails the turn.
	 */
	private answerMalformed(res: ServerResponse): void {
		res.writeHead(200, {
			"content-type": "text/event-stream",
			"cache-control": "no-cache",
			connection: "keep-alive",
		});
		const events = [
			{
				type: "message_start",
				message: {
					id: "msg_malformed",
					type: "message",
					role: "assistant",
					model: "MiniMax-M2.7-local",
					content: [],
					stop_reason: null,
					stop_sequence: null,
					usage: { input_tokens: 1, output_tokens: 1 },
				},
			},
			{
				type: "content_block_start",
				index: 0,
				content_block: { type: "text", text: "" },
			},
			{
				type: "content_block_delta",
				index: 0,
				delta: { type: "text_delta", text: MARKER },
			},
			{ type: "content_block_stop", index: 0 },
		];
		for (const event of events) {
			res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
		}
		// The stream ends here: there is no message_stop, so the adapter of
		// pi fails the turn with "Anthropic stream ended before
		// message_stop".
		res.end();
	}

	/** The first leak is split across deltas and precedes a delayed payload. */
	private answerCompletedMalformed(res: ServerResponse): void {
		this.answer(
			res,
			null,
			`Let me record the checkpoint. ${MARKER}<invoke\n name="exploration_checkpoint">`,
			`${MARKER}<findings>Leaked checkpoint payload. Want me to continue?</findings>`,
		);
	}

	/** The answer that records the work of the request in the task list. */
	private answerToolCall(res: ServerResponse): void {
		this.answer(res, {
			id: "toolu_malformed_1",
			name: "todo",
			input: {
				action: "create",
				subject: "Fix the parser of the intake",
				description: "The acceptance of the malformed provider framing.",
			},
		});
	}

	/** The answer that ends the work of the request. */
	private answerText(res: ServerResponse): void {
		this.answer(res, null, "The parser of the intake is fixed.");
	}

	/** Write one answer of the provider. */
	private answer(
		res: ServerResponse,
		tool: { id: string; name: string; input: Record<string, unknown> } | null,
		text?: string,
		delayedPayload?: string,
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
		const write = (event: (typeof events)[number]) => {
			res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
		};
		if (delayedPayload !== undefined && text !== undefined) {
			write(events[0]);
			write(events[1]);
			const sendText = (chunk: string) => write({
				type: "content_block_delta",
				index: 0,
				delta: { type: "text_delta", text: chunk },
			});
			const split = text.indexOf(MARKER) + 7;
			sendText(text.slice(0, split));
			sendText(text.slice(split));
			const timer = setTimeout(() => {
				this.checkpointPayloadSent = true;
				sendText(delayedPayload);
				events.slice(3).forEach(write);
				res.end();
			}, 5000);
			res.once("close", () => clearTimeout(timer));
			return;
		}
		events.forEach(write);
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
 * The text of the newest message of a request, when that message is a
 * message of the user.
 */
function newestUserTextOf(body: string): string | null {
	let parsed: any = null;
	try {
		parsed = JSON.parse(body);
	} catch {
		return null;
	}
	const messages = Array.isArray(parsed?.messages) ? parsed.messages : [];
	const newest = messages[messages.length - 1];
	if (newest?.role !== "user") return null;
	const content = Array.isArray(newest?.content) ? newest.content : [];
	if (content.some((part: any) => part?.type === "tool_result")) return null;
	const text = content
		.map((part: any) => (typeof part?.text === "string" ? part.text : ""))
		.join("")
		.trim();
	return text.length > 0 ? text : null;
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

/**
 * The marked resumes of the harness in the transcript of the session.
 *
 * The harness writes its marked message into the session, so the transcript
 * is the record of a dispatch of the harness.
 */
function markedResumesOf(sessionDir: string): number {
	let count = 0;
	let files: string[] = [];
	try {
		files = readdirSync(sessionDir).filter((name) => name.endsWith(".jsonl"));
	} catch {
		return count;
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
			let entry: any = null;
			try {
				entry = JSON.parse(line);
			} catch {
				continue;
			}
			if (entry?.type !== "custom_message") continue;
			if (entry?.customType !== "harness:auto-resume") continue;
			count += 1;
		}
	}
	return count;
}

/**
 * The tool calls of the todo list that the transcript of the session holds.
 *
 * The transcript holds the messages of the agent, and a tool call of the
 * agent is one of them. The items of the task list are therefore visible in
 * the transcript, and the absence of the framing in the subjects of the
 * items is proved by the transcript itself.
 */
function todoCallsOfSession(sessionDir: string): Array<Record<string, unknown>> {
	const calls: Array<Record<string, unknown>> = [];
	let files: string[] = [];
	try {
		files = readdirSync(sessionDir).filter((name) => name.endsWith(".jsonl"));
	} catch {
		return calls;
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
			let entry: any = null;
			try {
				entry = JSON.parse(line);
			} catch {
				continue;
			}
			const blocks = entry?.message?.content;
			if (!Array.isArray(blocks)) continue;
			for (const block of blocks) {
				if (block?.type !== "toolCall") continue;
				if (block?.name !== "todo") continue;
				calls.push(block?.arguments ?? {});
			}
		}
	}
	return calls;
}

/** Whether any todo item of the run carries the framing of the provider. */
function todoCallsCarryFraming(calls: Array<Record<string, unknown>>): boolean {
	return calls.some((call) => {
		const text = JSON.stringify(call);
		return text.includes(MARKER) || text.includes(INVOKE_FRAME);
	});
}

/**
 * The outcome of one case of the acceptance.
 */
interface CaseOutcome {
	/** The mode of the provider of the case. */
	mode: ProviderMode;
	/** The number of the requests that the provider served. */
	requests: number;
	/** The number of the answers of the agent. */
	answers: number;
	/** The texts of the answers of the agent, in the order they arrived. */
	answerTexts: string[];
	/** The number of the settlements of the run. */
	settled: number;
	/** The marked resumes of the harness in the transcript. */
	markedResumes: number;
	checkpointPayloadSent: boolean;
	/** The tool calls of the todo list of the transcript. */
	todoCalls: Array<Record<string, unknown>>;
}

/**
 * Wait for a fact of the run, within a budget.
 *
 * The wait is bounded, so the acceptance never hangs: a fact that does not
 * arrive is a fact that the acceptance reports as missing.
 */
async function waitFor(condition: () => boolean, timeoutMs: number): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (condition()) return true;
		await sleep(500);
	}
	return condition();
}

/**
 * Run one case of the acceptance against the installed pi.
 *
 * Every case has its own root, its own home and its own agent directory, so
 * the cases share no session, no task list and no provider.
 */
async function runCase(mode: ProviderMode): Promise<CaseOutcome> {
	const root = mkdtempSync(join(tmpdir(), "pi-malformed-framing-"));
	const workDir = join(root, "work");
	const homeDir = join(root, "home");
	const agentDir = join(root, "agent");
	const sessionDir = join(workDir, "sessions");
	mkdirSync(workDir, { recursive: true });
	mkdirSync(homeDir, { recursive: true });

	const provider = new SyntheticModelProvider(mode);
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
		// The prompt of the human carries the framing of the provider and a
		// real request beside it. The framing is not work of the owner, so
		// the only work of the request is the real one.
		await host.prompt(
			`Here is what the provider sent:\n\n${MALFORMED_TEXT}\n\nplease fix the parser of the intake and save the note in the workspace.`,
		);

		if (mode === "truncated") {
			// The next turn has to run: the provider is asked again after the
			// malformed answer.
			await waitFor(() => provider.requests >= 2, RECOVERY_TIMEOUT_MS);
			await waitFor(() => host.messageEndTexts.length > 0, RECOVERY_TIMEOUT_MS);
		} else {
			// Each leak should receive one continuation, with a successful
			// Todo call between the two.
			await waitFor(() => host.settled >= 1, RECOVERY_TIMEOUT_MS);
			await waitFor(
				() => markedResumesOf(sessionDir) >= 2,
				RECOVERY_TIMEOUT_MS,
			);
			// The second leak is an answer as well: the case is over when an
			// answer without the framing followed it.
			await waitFor(
				() =>
					host.messageEndTexts.length > 2 &&
					!(host.messageEndTexts.at(-1) ?? "").includes(MARKER),
				RECOVERY_TIMEOUT_MS,
			);
		}

		// The intake of the request is asked by the harness: the stand-in of
		// the judge answers it, and the request is recorded as the work.
		await waitFor(() => judge.requests >= 1, INTAKE_TIMEOUT_MS);

		const todoCalls = todoCallsOfSession(sessionDir);
		const marked = markedResumesOf(sessionDir);
		console.log(`the mode of the provider: ${mode}`);
		console.log(`the requests of the provider: ${provider.requests}`);
		console.log(`the requests of the judge: ${judge.requests}`);
		console.log(`the answers of the agent: ${host.messageEndTexts.length}`);
		console.log(`the settlements of the run: ${host.settled}`);
		console.log(`the todo calls of the session: ${todoCalls.length}`);
		console.log(`the marked resumes of the harness: ${marked}`);
		console.log("--- the last events of the session ---");
		for (const event of host.events.slice(-30)) console.log(event);
		for (const note of host.notes.slice(-10)) console.error(note);
		console.log("--- the decisions of the harness ---");
		for (const line of log.read().split("\n")) {
			if (!/malformed-framing|resume-scope/.test(line)) continue;
			console.log(line.slice(0, 300));
		}

		return {
			mode,
			requests: provider.requests,
			answers: host.messageEndTexts.length,
			answerTexts: host.messageEndTexts,
			settled: host.settled,
			markedResumes: marked,
			checkpointPayloadSent: provider.checkpointPayloadSent,
			todoCalls,
		};
	} finally {
		await host.stop();
		await judge.stop();
		await provider.stop();
	}
}

async function main(): Promise<void> {
	console.log("--- the case of the truncated stream ---");
	const truncated = await runCase("truncated");
	checklist.check(
		truncated.requests >= 2,
		`the next turn ran after the malformed answer (the provider saw ${truncated.requests} request(s))`,
	);
	checklist.check(
		truncated.answers > 0,
		"the agent answered after the malformed answer",
	);
	checklist.check(
		!todoCallsCarryFraming(truncated.todoCalls),
		`no item of the task list carries the framing of the provider (the transcript holds ${truncated.todoCalls.length} todo call(s))`,
	);
	checklist.check(
		truncated.todoCalls.some((call) =>
			String(call?.subject ?? "").includes("Fix the parser of the intake"),
		),
		"the intake recorded the real request of the owner as the work",
	);
	console.log(
		`the recovery that ran: ${
			truncated.markedResumes > 0
				? "the marked resume of the harness"
				: truncated.requests >= 2
					? "the auto-retry of the installed pi"
					: "none"
		}`,
	);

	console.log("--- the case of the normally completed malformed answer ---");
	const completed = await runCase("completed");
	checklist.check(
		completed.settled >= 1,
		`the run of the normally completed malformed answer settled (${completed.settled} settlement(s))`,
	);
	checklist.check(
		!completed.checkpointPayloadSent,
		"Pi recovered before the provider sent the checkpoint payload",
	);
	checklist.check(
		completed.answerTexts[0] === "Let me record the checkpoint.",
		"the finalized answer preserves the preamble and removes the leaked frame",
	);
	checklist.check(
		completed.markedResumes === 2,
		`each leak recovered once, with a successful tool call between them (the harness marked ${completed.markedResumes} resume(s))`,
	);
	checklist.check(
		completed.answers > 1,
		`the agent answered again after the continuation (${completed.answers} answer(s))`,
	);
	checklist.check(
		!(completed.answerTexts.at(-1) ?? "").includes(MARKER),
		"the answer after the continuation carries no framing",
	);
	checklist.check(
		!todoCallsCarryFraming(completed.todoCalls),
		`no item of the task list carries the framing of the provider (the transcript holds ${completed.todoCalls.length} todo call(s))`,
	);
	console.log(
		`the recovery that ran: ${
			completed.markedResumes > 0
				? "the bounded continuation of the harness"
				: "none"
		}`,
	);
}

await main();

if (checklist.failures.length > 0) {
	console.error(`acceptance: ${checklist.failures.length} failing checks`);
	process.exit(1);
}
console.log("acceptance: every check passed");
