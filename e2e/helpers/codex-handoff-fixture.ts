/**
 * The fixture of the local Codex → Pi handoff.
 *
 * The fixture holds the parts that the acceptance and the trace of the
 * handoff share: the synthetic model provider, the profile of the agent of
 * the run, the publication of a plan through the real entry point, the
 * reader of the result and the readers of the durable stores.
 *
 * The model is synthetic on purpose: the run talks to a local service that
 * speaks the Anthropic messages API, so the quota of the owner of the
 * machine is never touched.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import {
	mkdirSync,
	readFileSync,
	readdirSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { writeAnthropicMessage } from "./anthropic-message.ts";

/** The budget of a wait for the state of a store. */
export const DEFAULT_WAIT_MS = 120_000;

/**
 * The synthetic model provider.
 *
 * The provider scripts the work of the session: it records the Todo of the
 * handoff with the name of the handoff in its metadata and it finishes the
 * item. Every later answer is a text, so the run settles again while the
 * state of the items is unchanged.
 */
export class SyntheticModelProvider {
	private readonly server: Server;
	/** The number of the requests that were served. */
	requests = 0;
	/** The ids of the handoffs that the session recorded. */
	readonly recorded: string[] = [];
	/** The ids of the handoffs that the session finished. */
	readonly finished: string[] = [];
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
			const handoffId = handoffIdOfRequest(body);
			if (handoffId && !this.recorded.includes(handoffId)) {
				this.recorded.push(handoffId);
				// The Todo of the handoff carries its name in the metadata:
				// the link is what tells the watcher that the work of this
				// handoff is recorded.
				this.answerToolCall(res, {
					id: "toolu_record",
					name: "todo",
					input: {
						action: "create",
						subject: `Carry out the handoff ${handoffId}`,
						description:
							"The Todo of a handoff carries the name of the handoff in its metadata.",
						status: "pending",
						metadata: { handoffId },
					},
				});
				return;
			}
			if (handoffId && !this.finished.includes(handoffId)) {
				this.finished.push(handoffId);
				// The item is finished: the watcher reports the result.
				this.answerToolCall(res, {
					id: "toolu_finish",
					name: "todo",
					input: {
						action: "update",
						id: 1,
						status: "completed",
						metadata: {
							handoffId,
							result: "the plan of the handoff was carried out",
							resultArtifact: "wiki/handoff-acceptance.md",
						},
					},
				});
				return;
			}
			this.answerText(res, "The handoff was carried out.");
		});
	}

	/** Write the answer that records or finishes the item of the list. */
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
		writeAnthropicMessage(res, { tool, text });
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
 * The provider that answers with a text.
 *
 * The provider serves the script of an acceptance that needs one answer of
 * the model and nothing else: the first request whose body carries the marker
 * of the script is answered with the answer of the script, and every other
 * request is answered with a plain text.
 *
 * The script fires once. The context of a session holds the prompt of the
 * first turn, so a later request carries the marker too: a script that fired
 * on every request would answer the second turn with the answer of the
 * first.
 *
 * The bodies of the requests that were served are kept, so the script of a
 * run can be read afterwards: an acceptance that waits for an answer has to
 * know which request carried it.
 */
export class ScriptedTextProvider {
	private readonly server: Server;
	/** The number of the requests that were served. */
	requests = 0;
	/** The bodies of the requests that were served, in the order they arrived. */
	readonly bodies: string[] = [];
	/** Was the answer of the script already served? */
	private served = false;
	port = 0;

	constructor(
		private readonly script: {
			/** The marker that names the request of the script. */
			marker: string;
			/** The answer of the request of the script. */
			answer: string;
			/** The answer of every other request. */
			otherwise: string;
		},
	) {
		this.server = createServer((req, res) => this.handle(req, res));
	}

	private handle(req: IncomingMessage, res: ServerResponse): void {
		let body = "";
		req.on("data", (chunk) => {
			body += chunk;
		});
		req.on("end", () => {
			this.requests += 1;
			this.bodies.push(body);
			const scripted =
				!this.served && body.includes(this.script.marker);
			if (scripted) this.served = true;
			writeAnthropicMessage(res, {
				tool: null,
				text: scripted ? this.script.answer : this.script.otherwise,
			});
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
 * The name of the handoff in the request of the provider.
 *
 * The delivery of the plan names the handoff, so the request of the model
 * carries the name of the handoff. The name is read from the text of the
 * request, never from a field of the protocol that the model does not know.
 *
 * The last name wins: the context of a session holds the names of the
 * handoffs that came before, and the newest one is the work that waits.
 */
export function handoffIdOfRequest(body: string): string | undefined {
	const matches = body.matchAll(/Handoff ID: ([A-Za-z0-9._:-]+)/g);
	let last: string | undefined;
	for (const match of matches) {
		last = match[1];
	}
	return last;
}

/**
 * The profile of the agent of the run.
 *
 * The models of the run are its own: the session talks to the local provider
 * and never to the provider of the owner of the machine.
 */
export function writeAgentProfile(
	agentDir: string,
	provider: { baseUrl: string },
): void {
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

/** The result of a publication. */
export interface PublicationResult {
	/** Was the plan addressed to a live instance? */
	ok: boolean;
	/** The reason of the outcome, in the words of the command. */
	reason: string;
	/**
	 * The outcome of the command: addressed, retained, needs-recipient,
	 * cancelled or failed.
	 *
	 * A handoff that the user cancelled and a publication that failed are
	 * not addressed: only the outcome "addressed" means that a live
	 * instance took the plan.
	 */
	outcome: string;
	/** The identity of the handoff. */
	handoffId?: string;
	/** The correlation of the exchange. */
	correlationId?: string;
	/** The identities of the candidates of the workspace. */
	candidates: { agentId: string; sessionId: string; workspace: string }[];
}

/**
 * Publish a plan through the real entry point of the repository.
 *
 * The command resolves the workspace of the sender from the working
 * directory of its own process, so it runs in the worktree of the run.
 */
export async function publishHandoff(options: {
	home: string;
	workDir: string;
	file: string;
	intent: string;
	handoffId?: string;
	correlationId?: string;
}): Promise<PublicationResult> {
	const script = join(import.meta.dir, "..", "..", "scripts", "codex-publish.ts");
	const args = [
		"bun",
		script,
		"--file",
		options.file,
		"--intent",
		options.intent,
		"--json",
	];
	if (options.handoffId) args.push("--handoff-id", options.handoffId);
	if (options.correlationId) args.push("--correlation", options.correlationId);
	const child = Bun.spawn(args, {
		cwd: options.workDir,
		env: { ...process.env, HOME: options.home },
		stdout: "pipe",
		stderr: "pipe",
	});
	const stdout = await new Response(child.stdout).text();
	const stderr = await new Response(child.stderr).text();
	await child.exited;
	try {
		const parsed = JSON.parse(stdout) as {
			outcome?: string;
			handoffId?: string | null;
			correlationId?: string | null;
			reason?: string;
			candidates?: { agentId: string; sessionId: string; workspace: string }[];
		};
		return {
			ok: parsed.outcome === "addressed",
			outcome: parsed.outcome ?? "unknown",
			reason: parsed.reason ?? stderr,
			handoffId: parsed.handoffId ?? undefined,
			correlationId: parsed.correlationId ?? undefined,
			candidates: parsed.candidates ?? [],
		};
	} catch {
		return {
			ok: false,
			outcome: "unknown",
			reason: stdout || stderr,
			candidates: [],
		};
	}
}

/**
 * Read the state of an exchange with the command of the result.
 */
export async function readResult(
	home: string,
	correlationId: string,
): Promise<{ state: string; detail: string; reason: string }> {
	const script = join(import.meta.dir, "..", "..", "scripts", "codex-result.ts");
	const child = Bun.spawn(["bun", script, "--correlation", correlationId, "--json"], {
		env: { ...process.env, HOME: home },
		stdout: "pipe",
		stderr: "pipe",
	});
	const stdout = await new Response(child.stdout).text();
	await child.exited;
	try {
		const parsed = JSON.parse(stdout) as {
			state: string;
			replies: { detail?: string }[];
			reason: string;
		};
		return {
			state: parsed.state,
			detail: parsed.replies.map((reply) => reply.detail ?? "").join(" | "),
			reason: parsed.reason,
		};
	} catch {
		return { state: "unknown", detail: "", reason: stdout };
	}
}

/** Does the directory exist? */
export function isDirectory(path: string): boolean {
	try {
		return statSync(path).isDirectory();
	} catch {
		return false;
	}
}

/** The names of the entries of a directory. */
export function names(path: string): string[] {
	try {
		return readdirSync(path);
	} catch {
		return [];
	}
}

/** The directory of the state of the handoffs in a home. */
export function handoffHome(home: string): string {
	return join(home, ".pi-harness-runtime", "plan-handoff");
}

/**
 * The registrations of the instances of a home.
 */
export function registrationsOf(home: string): {
	agentId: string;
	sessionId: string;
	workspace: string;
	generation: number;
	heartbeatAt: number;
}[] {
	const directory = join(handoffHome(home), "agents");
	const found: {
		agentId: string;
		sessionId: string;
		workspace: string;
		generation: number;
		heartbeatAt: number;
	}[] = [];
	for (const name of names(directory)) {
		if (!name.endsWith(".json")) continue;
		try {
			const parsed = JSON.parse(
				readFileSync(join(directory, name), "utf8"),
			) as {
				agentId?: string;
				sessionId?: string;
				workspace?: string;
				generation?: number;
				heartbeatAt?: number;
			};
			if (!parsed.agentId) continue;
			found.push({
				agentId: parsed.agentId,
				sessionId: parsed.sessionId ?? "",
				workspace: parsed.workspace ?? "",
				generation: parsed.generation ?? 0,
				heartbeatAt: parsed.heartbeatAt ?? 0,
			});
		} catch {
			continue;
		}
	}
	return found;
}

/**
 * Did an instance register itself in the workspace?
 */
export function registrationExists(home: string, workDir: string): boolean {
	return registrationsOf(home).some(
		(registration) => registration.workspace === workDir,
	);
}

/**
 * The messages of the mailboxes of the instances.
 */
export function mailboxMessages(home: string): {
	id: string;
	state: string;
	agentId: string;
	correlationId: string;
	action: string;
	reference?: string;
}[] {
	const directory = join(handoffHome(home), "mailboxes");
	const found: {
		id: string;
		state: string;
		agentId: string;
		correlationId: string;
		action: string;
		reference?: string;
	}[] = [];
	for (const agent of names(directory)) {
		for (const name of names(join(directory, agent))) {
			if (!name.endsWith(".json")) continue;
			try {
				const parsed = JSON.parse(
					readFileSync(join(directory, agent, name), "utf8"),
				) as {
					state?: string;
					message?: {
						id?: string;
						correlationId?: string;
						action?: string;
						plan?: { reference?: string };
					};
				};
				if (!parsed.message?.id) continue;
				found.push({
					id: parsed.message.id,
					state: parsed.state ?? "unknown",
					agentId: agent,
					correlationId: parsed.message.correlationId ?? "",
					action: parsed.message.action ?? "",
					reference: parsed.message.plan?.reference,
				});
			} catch {
				continue;
			}
		}
	}
	return found;
}

/**
 * The replies of an exchange.
 */
export function repliesOf(
	home: string,
	correlationId: string,
): { id: string; event: string; detail?: string }[] {
	const directory = join(handoffHome(home), "replies", correlationId);
	const found: { id: string; event: string; detail?: string }[] = [];
	for (const name of names(directory)) {
		if (!name.endsWith(".json")) continue;
		try {
			const parsed = JSON.parse(
				readFileSync(join(directory, name), "utf8"),
			) as { id?: string; event?: string; detail?: string };
			found.push({
				id: parsed.id ?? name,
				event: parsed.event ?? "",
				detail: parsed.detail,
			});
		} catch {
			continue;
		}
	}
	return found;
}

/**
 * Does the exchange carry the reply of the given id?
 */
export function replyExists(
	home: string,
	correlationId: string,
	replyId: string,
): boolean {
	return repliesOf(home, correlationId).some(
		(reply) => reply.id === replyId || reply.event === replyId,
	);
}

/**
 * The retained handoffs that wait for a registration.
 */
export function retainedHandoffs(home: string): {
	id: string;
	correlationId: string;
	action: string;
	state: string;
	workspace: string;
	requestedAgentId?: string;
	requestedSessionId?: string;
}[] {
	const directory = join(handoffHome(home), "retained");
	const found: {
		id: string;
		correlationId: string;
		action: string;
		state: string;
		workspace: string;
		requestedAgentId?: string;
		requestedSessionId?: string;
	}[] = [];
	for (const name of names(directory)) {
		if (!name.endsWith(".json")) continue;
		try {
			const parsed = JSON.parse(
				readFileSync(join(directory, name), "utf8"),
			) as {
				id?: string;
				correlationId?: string;
				action?: string;
				state?: string;
				workspace?: string;
				requestedAgentId?: string;
				requestedSessionId?: string;
			};
			if (!parsed.id) continue;
			found.push({
				id: parsed.id,
				correlationId: parsed.correlationId ?? "",
				action: parsed.action ?? "",
				state: parsed.state ?? "unknown",
				workspace: parsed.workspace ?? "",
				requestedAgentId: parsed.requestedAgentId,
				requestedSessionId: parsed.requestedSessionId,
			});
		} catch {
			continue;
		}
	}
	return found;
}

/** Wait until the condition holds, or until the budget passes. */
export async function waitFor(
	condition: () => boolean | Promise<boolean>,
	timeoutMs: number = DEFAULT_WAIT_MS,
): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (await condition()) return true;
		await new Promise((resolve) => setTimeout(resolve, 500));
	}
	return false;
}
