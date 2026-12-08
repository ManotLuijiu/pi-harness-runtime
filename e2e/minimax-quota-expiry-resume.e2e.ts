#!/usr/bin/env bun
/**
 * The live acceptance of the expiry of the quota countdown.
 *
 * Usage:
 *   PI_HARNESS_E2E=1 bun run e2e/minimax-quota-expiry-resume.e2e.ts
 *
 * What is real here and what is synthetic:
 *
 * - Real: the pi host (the headless RPC mode of the installed release), the
 *   harness extension of this repository, the todo extension of the machine,
 *   the classification of the failure, the capture of the quota, the mirror
 *   write, the countdown of the provider recovery, the timer, the decision
 *   at the deadline and the dispatch of the resume. The session is a real
 *   session of the real host.
 * - Synthetic: the model and the judge. The model is a local service that
 *   speaks the Anthropic messages API, so the quota of the owner of the
 *   machine is never touched. The judge is a local service that answers
 *   every question and counts every request, so an acceptance can prove
 *   that the expiry asked nobody.
 *
 * What the script proves:
 *
 * 1. The failure of an exhausted plan is classified, the capture of the
 *   quota runs and the countdown of the reset is armed.
 * 2. The countdown reaches its deadline and the harness dispatches the
 *   resume of the work - the literal "resume", exactly once. The dispatch
 *   is counted in the transcript of the session, where the harness writes
 *   the marked message, and in the requests of the provider, where the
 *   agent receives it.
 * 3. The expiry asked the judge for nothing: the number of the requests of
 *   the judge does not grow between the arming of the countdown and the
 *   dispatch of the resume.
 *
 * What the script does not prove: the restart recovery of the countdown
 * (the pending actions live in memory) and the behaviour of a real account
 * of the provider. Both stay open in the issue.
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
		"SKIP: set PI_HARNESS_E2E=1 to run the live acceptance of the quota expiry",
	);
	process.exit(0);
}

/** The synthetic reset: this far ahead of the capture that observes it. */
const RESET_IN_MS = 45_000;
/**
 * The delay of the first refusal of the provider.
 *
 * The intake of the harness reads the request two seconds after it
 * arrived and asks the judge about the work of the request. The arming of
 * the countdown has to follow that question, so that the window between
 * the arming and the dispatch holds no question of the judge.
 */
const FAILURE_DELAY_MS = 6_000;
/** The budget for the capture to arm the countdown. */
const ARM_TIMEOUT_MS = 120_000;
/** The budget for the deadline to arrive and the dispatch to run. */
const DEADLINE_TIMEOUT_MS = 120_000;
/** The budget for the work to continue after the deadline. */
const RESUME_TIMEOUT_MS = 120_000;

/** The line that proves that the countdown was armed. */
const ARMED_MARKER = "Provider quota reset wait until";
/** The line that proves that the countdown reached its deadline. */
const DEADLINE_MARKER = "Provider quota reset reached:";
/** The lines that prove that the harness refused the resume at the deadline. */
const REFUSAL_MARKERS = [
	"Resume skipped (provider-recovery)",
	"Resume skipped: hasPendingMessages=true",
	"Resume skipped: the session is busy",
];

/**
 * The text of the automatic resume of the harness.
 *
 * The resume is a marked message of the harness whose content is the
 * literal "resume". Pi renders it as a user message, so the provider sees
 * it as the words of the human - and that is exactly how the acceptance
 * counts it.
 */
const RESUME_TEXT = "resume";

/** The reason of the marked message of the quota recovery. */
const RECOVERY_REASON = "provider-recovery";

const checklist = new Checklist();

/**
 * The synthetic model provider.
 *
 * The service speaks the Anthropic messages API, in the streamed and in the
 * plain shape, because Pi asks for a stream. The first request fails with
 * the error of an exhausted plan, so the harness classifies the failure
 * and arms its countdown; every later request is answered.
 *
 * The service counts the user messages whose text is exactly the literal
 * "resume": that count is the proof that the deadline delivered the resume
 * to the agent.
 */
class SyntheticModelProvider {
	private readonly server: Server;
	/** The number of the requests that were served. */
	requests = 0;
	/** The user messages whose text is exactly the literal "resume". */
	readonly resumes: string[] = [];
	/** Whether the plan of the fixture still blocks the provider. */
	private blocked: () => boolean;
	/** The callback that the fixture uses to learn that the plan ran out. */
	onFailure: (() => void) | null = null;
	/** The number of the requests that were served. */
	private served = 0;
	port = 0;

	constructor(options: { blocked: () => boolean }) {
		this.blocked = options.blocked;
		this.server = createServer((req, res) => this.handle(req, res));
	}

	private handle(req: IncomingMessage, res: ServerResponse): void {
		let body = "";
		req.on("data", (chunk) => {
			body += chunk;
		});
		req.on("end", () => {
			this.requests += 1;
			// Only the newest message of a request counts. The history of
			// the conversation carries the resume into every request that
			// follows, and a request that carries it in its history is not
			// a delivery of the resume.
			const newest = newestUserTextOf(body);
			if (newest !== null && newest.trim() === RESUME_TEXT) {
				this.resumes.push(newest);
			}
			// The plan of the fixture runs out with the second request of
			// the agent: the first turn records the work of the request in
			// the task list, and the work of the request has to be open
			// when the deadline of the countdown arrives.
			//
			// Every request that follows fails while the plan of the
			// fixture is exhausted. A provider that answers while the plan
			// is exhausted would be a provider that works, and a working
			// provider ends the cycle of the recovery: the work of the
			// request continues without the recovery, and the delivery of
			// the resume would prove nothing.
			//
			// The plan stays exhausted until the work of the request
			// continues. That is the rule of the fixture, and it makes the
			// recovery of the quota the only way forward: the countdown
			// really decides what happens, whether the session is idle at
			// the deadline or busy (a busy session defers the recovery
			// until it settles, and the recovery is dispatched then).
			const index = this.served++;
			if (index === 1) {
				this.onFailure?.();
				// The first refusal is slow: the intake of the harness
				// reads the request two seconds after it arrived and asks
				// the judge about the work of the request. The arming of
				// the countdown has to follow that question, so that the
				// window between the arming and the dispatch holds no
				// question of the judge.
				setTimeout(() => this.refuse(res), FAILURE_DELAY_MS);
				return;
			}
			if (index > 1 && this.blocked() && this.resumes.length === 0) {
				this.refuse(res);
				return;
			}
			const answer: SyntheticAnswer = this.answerOf(index);
			if (wantsStream(body)) {
				writeStream(res, answer);
				return;
			}
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(JSON.stringify(plainAnswer(answer)));
		});
	}

	/**
	 * The answer of the provider.
	 *
	 * The first answer records the work of the request in the task list:
	 * a request without work of its own waits for the review phase of its
	 * workflow, and the scope guard of the harness suppresses every
	 * automatic resume for it.
	 */
	private answerOf(index: number): SyntheticAnswer {
		if (index === 0) {
			return {
				tool: {
					id: "toolu_acceptance_1",
					name: "todo",
					input: {
						action: "create",
						subject: "Write the report of the quota of the provider",
						description: "The acceptance of the expiry of the quota countdown.",
					},
				},
			};
		}
		return { text: "The report of the quota of the provider is written." };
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

	/** The refusal of the provider while the plan of the fixture is exhausted. */
	private refuse(res: ServerResponse): void {
		res.writeHead(429, { "Content-Type": "application/json" });
		res.end(
			JSON.stringify({
				type: "error",
				error: {
					type: "rate_limit_error",
					message:
						"MiniMax usage limit reached (2067): the plan of the account is exhausted",
				},
			}),
		);
	}

	get baseUrl(): string {
		return `http://127.0.0.1:${this.port}`;
	}
}

/** The answer of the model: a text or a tool call. */
type SyntheticAnswer =
	| { text: string }
	| {
			tool: { id: string; name: string; input: Record<string, unknown> };
	  };

/** Whether the request asks for a streamed answer. */
function wantsStream(body: string): boolean {
	let parsed: any = null;
	try {
		parsed = JSON.parse(body);
	} catch {
		return false;
	}
	return parsed?.stream === true;
}

/**
 * The plain shape of an answer.
 *
 * The summarizer of the compaction asks for a plain answer and a tool call
 * there is an error, so the answer of the provider is a text whenever the
 * request is not the turn of the agent.
 */
function plainAnswer(answer: SyntheticAnswer): Record<string, unknown> {
	const content =
		"tool" in answer
			? [
					{
						type: "tool_use",
						id: answer.tool.id,
						name: answer.tool.name,
						input: answer.tool.input,
					},
				]
			: [{ type: "text", text: answer.text }];
	return {
		id: "msg_synthetic",
		type: "message",
		role: "assistant",
		model: "MiniMax-M2.7-local",
		content,
		stop_reason: "tool" in answer ? "tool_use" : "end_turn",
		stop_sequence: null,
		usage: { input_tokens: 32, output_tokens: 12 },
	};
}

/**
 * The streamed shape of an answer.
 *
 * The events are the ones of the Anthropic messages API: the start of the
 * message, the block, its text, the end of the block, the delta of the
 * message and the end of the message.
 */
function writeStream(res: ServerResponse, answer: SyntheticAnswer): void {
	res.writeHead(200, {
		"Content-Type": "text/event-stream",
		"Cache-Control": "no-cache",
		Connection: "keep-alive",
	});
	const send = (event: string, data: unknown): void => {
		res.write(`event: ${event}\n`);
		res.write(`data: ${JSON.stringify(data)}\n\n`);
	};
	send("message_start", {
		type: "message_start",
		message: {
			id: "msg_synthetic",
			type: "message",
			role: "assistant",
			model: "MiniMax-M2.7-local",
			content: [],
			stop_reason: null,
			stop_sequence: null,
			usage: { input_tokens: 32, output_tokens: 1 },
		},
	});
	if ("tool" in answer) {
		send("content_block_start", {
			type: "content_block_start",
			index: 0,
			content_block: {
				type: "tool_use",
				id: answer.tool.id,
				name: answer.tool.name,
				input: {},
			},
		});
		send("content_block_delta", {
			type: "content_block_delta",
			index: 0,
			delta: {
				type: "input_json_delta",
				partial_json: JSON.stringify(answer.tool.input),
			},
		});
	} else {
		send("content_block_start", {
			type: "content_block_start",
			index: 0,
			content_block: { type: "text", text: "" },
		});
		send("content_block_delta", {
			type: "content_block_delta",
			index: 0,
			delta: { type: "text_delta", text: answer.text },
		});
	}
	send("content_block_stop", { type: "content_block_stop", index: 0 });
	send("message_delta", {
		type: "message_delta",
		delta: {
			stop_reason: "tool" in answer ? "tool_use" : "end_turn",
			stop_sequence: null,
		},
		usage: { output_tokens: 12 },
	});
	send("message_stop", { type: "message_stop" });
	res.end();
}

/**
 * The texts of the user messages of a request.
 *
 * The Anthropic format sends the result of a tool back in the user role, so
 * a user message that carries a tool result is the answer of a tool and not
 * the words of the human.
 */
/**
 * The text of the newest message of a request, when that message is a
 * message of the user.
 *
 * The history of a request carries every earlier message, so only the
 * newest one says what the request asks for now.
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
 * stand-in answers every question and counts every request, so the
 * acceptance can prove that the expiry of the quota asked nobody.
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
					// The stand-in answers every question of the intake with
					// its own truth: the request asks for work, and it asks
					// for work that is neither a duplicate nor a change of
					// an item that exists.
					const noul =
						id === "is_actionable" ? 0.9 : id === "is_duplicate" || id === "modifies_existing" ? 0.05 : 0.9;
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
 * The fixture of the console API of the provider.
 *
 * It answers the two endpoints of the direct API. Until the plan of the
 * fixture runs out, it reports a healthy allowance, so the countdown can
 * only be armed by the capture that follows the failure. After that it
 * reports an empty allowance and a reset that lies RESET_IN_MS ahead of the
 * moment of the answer, so the deadline of the countdown is always in the
 * future of the capture.
 */
class QuotaFixture {
	private readonly server: Server;

	/**
	 * Whether the plan of the fixture ran out.
	 *
	 * The moment of the reset is frozen when the plan runs out: a window
	 * that names a later reset at every answer would move the deadline of
	 * the countdown forever, and the countdown would never end.
	 */
	private _exhausted = false;
	private _resetAt = 0;
	port = 0;

	constructor() {
		this.server = createServer((req, res) => this.handle(req, res));
	}

	get exhausted(): boolean {
		return this._exhausted;
	}

	set exhausted(value: boolean) {
		this._exhausted = value;
		if (value && this._resetAt === 0) {
			this._resetAt = Date.now() + RESET_IN_MS;
		}
	}

	/** The moment of the reset of the plan. */
	get resetAt(): number {
		return this._resetAt;
	}

	private handle(req: IncomingMessage, res: ServerResponse): void {
		const path = (req.url ?? "").split("?")[0];
		if (path === "/backend/account/token_plan/remains_percent") {
			const resetAt = this.exhausted ? this.resetAt : Date.now() + RESET_IN_MS;
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(
				JSON.stringify({
					model_remains: [
						{
							model_name: "general",
							current_interval_used_percent: this.exhausted ? "100%" : "10%",
							current_weekly_used_percent: this.exhausted ? "100%" : "10%",
							end_time: resetAt,
							weekly_end_time: resetAt,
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
 * The profile of the agent of the acceptance.
 *
 * The models of the acceptance are its own: the session talks to the local
 * provider and never to the provider of the owner of the machine.
 *
 * The provider keeps the name of the provider of the plan, because the
 * harness reads the name of the provider of the session to know which
 * quota it has to capture. A provider with another name would capture
 * nothing and the countdown would never be armed.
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
 * The marked resumes of the quota recovery in the transcript of the session.
 *
 * The harness writes the marked message into the session, so the transcript
 * is the record of the dispatch even when a later guard consumes the
 * message before the agent sees it.
 */
function markedResumesOf(sessionDir: string): {
	count: number;
	wrongReason: number;
	wrongText: number;
} {
	let count = 0;
	let wrongReason = 0;
	let wrongText = 0;
	let files: string[] = [];
	try {
		files = readdirSync(sessionDir).filter((name) => name.endsWith(".jsonl"));
	} catch {
		return { count, wrongReason, wrongText };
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
			if (entry?.details?.reason !== RECOVERY_REASON) wrongReason += 1;
			if (String(entry?.content ?? "").trim() !== RESUME_TEXT) wrongText += 1;
		}
	}
	return { count, wrongReason, wrongText };
}

/**
 * The checks of the arming of the countdown.
 */
async function checkArming(log: HarnessLogTail): Promise<boolean> {
	const armed = await log.waitFor(ARMED_MARKER, ARM_TIMEOUT_MS);
	checklist.check(armed !== null, "the capture of the quota armed the countdown");
	return armed !== null;
}

/**
 * The checks of the deadline and of the dispatch.
 */
async function checkDeadline(
	log: HarnessLogTail,
	provider: SyntheticModelProvider,
	sessionDir: string,
): Promise<void> {
	const deadline = Date.now() + DEADLINE_TIMEOUT_MS;
	let reached = false;
	while (!reached && Date.now() < deadline) {
		reached = log.read().includes(DEADLINE_MARKER);
		if (!reached) await sleep(500);
	}
	checklist.check(reached, "the countdown reached its deadline");
	if (!reached) return;

	// The work continues after the deadline: the harness dispatches the
	// resume and the session runs again.
	const resumeDeadline = Date.now() + RESUME_TIMEOUT_MS;
	while (provider.resumes.length === 0 && Date.now() < resumeDeadline) {
		await sleep(500);
	}
	const after = log.read();
	checklist.check(
		!REFUSAL_MARKERS.some((marker) => after.includes(marker)),
		"the harness did not refuse the resume at the deadline",
	);
	const marked = markedResumesOf(sessionDir);
	checklist.check(
		marked.count === 1,
		`the deadline dispatched the marked resume exactly once (saw ${marked.count})`,
	);
	checklist.check(
		marked.wrongReason === 0,
		`every marked resume of the session belongs to the quota recovery (saw ${marked.wrongReason} other)`,
	);
	checklist.check(
		marked.wrongText === 0,
		`every marked resume of the session carries the literal "resume" (saw ${marked.wrongText} other)`,
	);
	checklist.check(
		provider.resumes.length === 1,
		`the agent received the literal resume exactly once (saw ${provider.resumes.length})`,
	);
}

async function main(): Promise<void> {
	const root = mkdtempSync(join(tmpdir(), "pi-live-quota-expiry-"));
	const workDir = join(root, "work");
	const usageDir = join(root, "usage");
	const homeDir = join(root, "home");
	const agentDir = join(root, "agent");
	const sessionDir = join(workDir, "sessions");
	mkdirSync(workDir, { recursive: true });
	mkdirSync(usageDir, { recursive: true });
	mkdirSync(homeDir, { recursive: true });

	// The cookie of the capture. It holds one cookie, because the direct
	// API needs a credential to answer at all. It is a file of this run:
	// the cookies of the machine are never read.
	//
	// The file lives at the canonical cache of the harness
	// (`<HOME>/.config/minimax-cookies.txt`), because the choice of the
	// credential reads that cache and not the environment. The scraper
	// reads the same file through QUOTA_COOKIE_FILE.
	const cookieFile = join(homeDir, ".config", "minimax-cookies.txt");
	mkdirSync(join(homeDir, ".config"), { recursive: true });
	const expires = Math.floor(Date.now() / 1000) + 3600;
	writeFileSync(
		cookieFile,
		[
			"# Netscape HTTP Cookie File",
			`platform.minimax.io\tFALSE\t/\tFALSE\t${expires}\tsession\tlive-fixture`,
			"",
		].join("\n"),
	);

	const provider = new SyntheticModelProvider({
		// The plan of the fixture is exhausted from the first refusal on.
		// It stays exhausted until the work of the request continues, so
		// that the recovery of the quota is the only way forward.
		blocked: () => fixture.exhausted,
	});
	const judge = new SyntheticJudge();
	const fixture = new QuotaFixture();
	await provider.start();
	await judge.start();
	await fixture.start();
	// The plan of the fixture runs out with the failure of the provider.
	provider.onFailure = () => {
		fixture.exhausted = true;
	};
	writeAgentProfile(agentDir, provider);

	const log = new HarnessLogTail();
	const host = new PiRpcHost({
		workDir,
		sessionDir,
		model: "minimax/MiniMax-M2.7-local",
		env: {
			HOME: homeDir,
			PI_CODING_AGENT_DIR: agentDir,
			PI_USAGE_DIR: usageDir,
			QUOTA_COOKIE_FILE: cookieFile,
			MINIMAX_CONSOLE_API_BASE: fixture.baseUrl,
			TYPESAFE_BASE_URL: judge.baseUrl,
			TYPESAFE_API_KEY: "standin-local-key",
		},
	});

	try {
		// The prompt of the human starts the work. It names two steps, so
		// the intake of the harness records the work of the request in the
		// task list: a request without work of its own waits for the review
		// phase of its workflow, and the scope guard of the harness
		// suppresses every automatic resume for it.
		await host.prompt(
			"Write the report of the quota of the provider and save the report in the workspace.",
		);
		const armed = await checkArming(log);
		if (armed) {
			const judgeAtArming = judge.requests;
			await checkDeadline(log, provider, sessionDir);
			checklist.check(
				judge.requests === judgeAtArming,
				`the expiry asked the judge for nothing (${judgeAtArming} -> ${judge.requests})`,
			);
		}
		console.log(`the requests of the provider: ${provider.requests}`);
		console.log(`the resumes that the provider saw: ${provider.resumes.length}`);
		console.log(`the requests of the judge: ${judge.requests}`);
		console.log("--- the events of the session ---");
		for (const event of host.events.slice(-30)) console.log(event);
		for (const note of host.notes.slice(-10)) console.error(note);
	} finally {
		await host.stop();
		await fixture.stop();
		await judge.stop();
		await provider.stop();
	}
}

await main();

if (checklist.failures.length > 0) {
	console.error(`live acceptance: ${checklist.failures.length} failing checks`);
	process.exit(1);
}
console.log("live acceptance: every check passed");
