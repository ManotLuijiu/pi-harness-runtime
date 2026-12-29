/**
 * Paperclip Integration — RFC-00XX
 *
 * Connects pi-harness-runtime to Paperclip's control plane.
 *
 * Architecture:
 *   Paperclip (control plane) → REST API → pi-harness inbox watcher
 *   → Telegram alerts → pi.dev agent executes → Paperclip task updates
 *
 * Key flows:
 *   1. Poll Paperclip inbox (assigned tasks) → route to pi.dev via sendUserMessage
 *   2. Emit Telegram alerts for all task state changes
 *   3. Update Paperclip issue status on task completion/failure
 *
 * The address is the root of the Paperclip server, for example
 * https://paperclip.example.com. The paths of the API begin with /api.
 * Written against Paperclip 2026.1012.0.
 * Auth: Bearer token (agent API key)
 */

import { homedir as osHomedir } from "node:os";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface PaperclipConfig {
	/** Paperclip API base URL */
	baseUrl: string;
	/** Agent API key (bearer token) */
	apiKey: string;
	/** Company ID for company-scoped endpoints */
	companyId?: string;
	/** Poll interval in ms (default: 30000 = 30s) */
	pollIntervalMs?: number;
	/** How long one request may take in ms, its body included (default: 15000) */
	requestTimeoutMs?: number;
	/** Called with a Telegram-friendly summary when a task is detected */
	onTaskDetected?: (task: PaperclipIssue) => void;
	/** Called when task status changes */
	onTaskStatusChange?: (task: PaperclipIssue, oldStatus: string) => void;
}

export interface PaperclipIssue {
	id: string;
	identifier: string; // e.g. "PAP-39"
	title: string;
	status: string;
	priority?: string;
	assigneeId?: string;
	assigneeName?: string;
	description?: string;
	projectId?: string | null;
	createdAt: string;
	updatedAt: string;
}

export interface PaperclipAgentMe {
	id: string;
	name: string;
	email: string;
	companyId: string;
	companyName: string;
	role: string;
}

/**
 * A task of the inbox. The list carries no description.
 */
export interface PaperclipInboxItem {
	id: string;
	identifier: string;
	title: string;
	status: string;
	priority?: string;
	projectId?: string | null;
	/** False while another task blocks this one. */
	dependencyReady?: boolean;
}

/**
 * The mark of an issue that the harness wrote itself.
 *
 * The harness shows a stuck review as an issue. Such an issue is a message
 * to the human, so it must never come back to the agent as new work. The
 * mark is part of the description and survives a restart.
 */
export const HARNESS_ISSUE_MARKER = "<!-- pi-harness:own-issue -->";

// ---------------------------------------------------------------------------
// Paperclip Client
// ---------------------------------------------------------------------------

/**
 * The root of the server. Every path begins with /api, so an address that
 * ends in /api would ask for /api/api.
 */
export function normalizePaperclipBaseUrl(baseUrl: string): string {
	return baseUrl.trim().replace(/\/+$/, "").replace(/\/api$/, "").replace(/\/+$/, "");
}

/** Paperclip answered a request with an error. */
export class PaperclipApiError extends Error {
	readonly status: number;

	constructor(message: string, status: number) {
		super(message);
		this.name = "PaperclipApiError";
		this.status = status;
	}
}

export class PaperclipClient {
	private readonly timeoutMs: number;
	private readonly baseUrl: string;
	private readonly apiKey: string;
	private readonly headers: Record<string, string>;

	constructor(config: PaperclipConfig) {
		this.baseUrl = normalizePaperclipBaseUrl(config.baseUrl);
		this.apiKey = config.apiKey;
		this.timeoutMs = config.requestTimeoutMs ?? 15_000;
		this.headers = {
			Authorization: `Bearer ${this.apiKey}`,
			"Content-Type": "application/json",
		};
	}

	/**
	 * Get current agent's identity and company context
	 */
	async getAgentMe(): Promise<PaperclipAgentMe> {
		const res = await this.request<PaperclipAgentMe>("GET", "/api/agents/me");
		return res;
	}

	/**
	 * The open tasks that are assigned to this agent.
	 *
	 * The server knows the agent by its key. The list of the company is not
	 * used: it ignores a filter that it does not know, and then it returns
	 * the tasks of everybody.
	 */
	async getInbox(): Promise<PaperclipInboxItem[]> {
		const items = await this.request<unknown>("GET", "/api/agents/me/inbox-lite");
		if (!Array.isArray(items)) {
			throw new Error("Paperclip answered the inbox with something that is not a list");
		}
		return items as PaperclipInboxItem[];
	}

	/**
	 * Get a single issue by ID or human-readable identifier
	 */
	async getIssue(issueIdOrIdentifier: string): Promise<PaperclipIssue> {
		return this.request<PaperclipIssue>(
			"GET",
			`/api/issues/${encodeURIComponent(issueIdOrIdentifier)}`,
		);
	}

	/**
	 * Update issue status
	 */
	async updateIssueStatus(
		issueIdOrIdentifier: string,
		status: string,
	): Promise<PaperclipIssue> {
		return this.request<PaperclipIssue>("PATCH", `/api/issues/${issueIdOrIdentifier}`, { body: JSON.stringify({ status }) });
	}

	/**
	 * Add a comment to an issue
	 */
	async addComment(issueId: string, body: string): Promise<void> {
		await this.request("POST", `/api/issues/${issueId}/comments`, { body: JSON.stringify({ body }) });
	}

	private async request<T>(
		method: string,
		path: string,
		options: { body?: string } = {},
	): Promise<T> {
		const url = path.startsWith("http")
			? path
			: `${this.baseUrl}${path}`;

		const res = await fetch(url, {
			method,
			headers: this.headers,
			body: options.body,
			// The limit covers the body as well: a request that hangs would
			// hold the inbox forever.
			signal: AbortSignal.timeout(this.timeoutMs),
		});

		if (!res.ok) {
			const text = await res.text().catch(() => "");
			throw new PaperclipApiError(
				`Paperclip API ${method} ${path} failed (${res.status}): ${text}`,
				res.status,
			);
		}

		return res.json() as Promise<T>;
	}
}

// ---------------------------------------------------------------------------
// Paperclip Watcher — polls inbox, routes tasks to pi.dev
// ---------------------------------------------------------------------------

export interface PaperclipWatcherOptions {
	/** pi-harness Telegram nc() helper */
	nc: (event: string, ctx: Record<string, unknown>) => Promise<void>;
	/** pi.dev sendUserMessage function */
	sendUserMessage: (content: string, opts?: { deliverAs?: string }) => void | Promise<void>;
	/**
	 * Can the agent take a task now?
	 *
	 * Pi refuses a message while it compacts and does not tell the sender,
	 * and a task must not interrupt running work. The task waits in
	 * Paperclip until the agent is free.
	 */
	isFree: () => boolean;
	/** The Paperclip projects whose tasks this session may take. Asked for each poll. */
	projects: () => string[];
	/**
	 * Keep the other sessions away from the tasks of a project while this one
	 * takes a task. Returns the function that ends it, or undefined when
	 * another session takes a task of the project now.
	 */
	reserve: (projectId: string) => (() => void) | undefined;
	/** Where the reasons are written when no task arrives. */
	log: (message: string) => void;
	/** Poll interval in ms (default: 30s) */
	pollIntervalMs?: number;
}

export class PaperclipWatcher {
	private client: PaperclipClient;
	private options: PaperclipWatcherOptions;
	private timer: ReturnType<typeof setInterval> | null = null;
	private seenIds = new Set<string>();
	/** Tasks that this session claimed, or may have claimed, and did not hand over yet. */
	private undelivered = new Set<string>();
	private identified = false;
	private polling = false;
	private stopped = false;
	private lastPollProblem = "";
	private agentName: string = "agent";

	constructor(config: PaperclipConfig, options: PaperclipWatcherOptions) {
		this.client = new PaperclipClient(config);
		this.options = options;
	}

	/**
	 * Start polling the Paperclip inbox
	 */
	async start(): Promise<void> {
		// The timer starts first: a server that is slow or down now is asked
		// again later.
		this.timer = setInterval(() => {
			void this.poll();
		}, this.options.pollIntervalMs ?? 30_000);
		await this.poll();
	}

	/** Ask Paperclip who this agent is. */
	private async identify(): Promise<void> {
		const me = await this.client.getAgentMe();
		this.agentName = me.name;
		this.identified = true;
	}

	/**
	 * Stop polling
	 */
	stop(): void {
		// A poll that runs now takes no task any more.
		this.stopped = true;
		if (this.timer) {
			clearInterval(this.timer);
			this.timer = null;
		}
	}

	/**
	 * Manually trigger a poll (useful after Telegram command)
	 */
	async pollNow(): Promise<void> {
		await this.poll();
	}

	private async poll(): Promise<void> {
		// A slow poll must not run beside the next one: both would take the
		// same task.
		if (this.polling || !this.isFree()) return;
		this.polling = true;
		try {
			const projects = this.options.projects();
			if (projects.length === 0 && this.undelivered.size === 0) return;
			if (!this.identified) await this.identify();
			const inbox = await this.client.getInbox();
			this.lastPollProblem = "";
			const reservedByOthers = new Set<string>();
			for (const item of inbox) {
				if (this.seenIds.has(item.id)) continue;
				// Only a task that waits is new work. A task in progress was
				// taken already, and a blocked one waits for somebody. The
				// exception is a task that this session took and did not hand
				// to the agent. It stays here also when the owner changed the
				// folders since: nobody else knows of the claim.
				const isWaiting = item.status === "todo" && item.dependencyReady !== false;
				const isOurs = item.status === "in_progress" && this.undelivered.has(item.id);
				if (!isWaiting && !isOurs) continue;
				// The task of another project belongs to another session.
				const project = item.projectId ?? "";
				if (!isOurs && !projects.includes(project)) continue;
				if (reservedByOthers.has(project)) continue;
				// Only for the moment of taking a task: a session that holds a
				// project longer could keep a healthy one from its tasks.
				const release = this.options.reserve(project);
				if (!release) {
					reservedByOthers.add(project);
					continue;
				}
				try {
					// One task at a time: the agent is busy with it now.
					if (await this.route(item)) break;
				} catch (err) {
					// The task stays unseen, so the next poll tries it again.
					this.report(`Could not take ${item.identifier}`, err);
				} finally {
					release();
				}
			}
		} catch (err) {
			this.reportPoll(err);
		} finally {
			this.polling = false;
		}
	}

	/**
	 * Take a task and hand it to the agent.
	 *
	 * The task is claimed first: a task that Paperclip still shows as
	 * waiting would be handed out again by the next session.
	 *
	 * @returns true when the poll has to end: the agent has a task, or it is
	 *   not free any more
	 */
	private async route(item: PaperclipInboxItem): Promise<boolean> {
		const issue = await this.client.getIssue(item.id);
		if (issue.description?.includes(HARNESS_ISSUE_MARKER)) {
			this.seenIds.add(item.id);
			return false;
		}
		// The list can be older than the issue: the human may have moved it to
		// another project or changed its status, or another session took it.
		if ((issue.projectId ?? null) !== (item.projectId ?? null)) return false;
		const isOurs = issue.status === "in_progress" && this.undelivered.has(issue.id);
		if (issue.status !== "todo" && !isOurs) return false;
		if (!this.isFree()) return true;
		if (!isOurs) await this.claim(issue.id);
		// The agent can start other work during the claim. The task goes back
		// to the waiting ones: this session may end before the agent is free.
		// When that fails, the task stays ours and a later poll hands it over.
		if (!this.isFree()) {
			await this.giveBack(issue.id);
			return true;
		}

		const priority = issue.priority ? `\nPriority: ${issue.priority}` : "";
		await this.options.sendUserMessage(
			`[Paperclip task assigned to ${this.agentName}]\n\n` +
				`**${issue.identifier}**: ${issue.title}${priority}\n` +
				`\n${issue.description ?? ""}`,
			{ deliverAs: "steer" },
		);
		this.undelivered.delete(issue.id);
		this.seenIds.add(issue.id);
		void this.options
			.nc("JobStarted", {
				jobId: issue.identifier,
				requirement: `[Paperclip] ${issue.identifier}: ${issue.title}`,
			})
			.catch((err: unknown) => this.report("The notification failed", err));
		return true;
	}

	/**
	 * Set the task to in progress.
	 *
	 * Without an answer nobody knows whether Paperclip changed the task, so
	 * it is remembered: the next poll hands it over when the change arrived.
	 * An answer that refuses the change means that the task is not ours.
	 */
	private async claim(issueId: string): Promise<void> {
		this.undelivered.add(issueId);
		try {
			await this.client.updateIssueStatus(issueId, "in_progress");
		} catch (err) {
			if (err instanceof PaperclipApiError && err.status < 500) {
				this.undelivered.delete(issueId);
			}
			throw err;
		}
	}

	/**
	 * Set a claimed task back to waiting.
	 *
	 * The human can cancel or close the task while it is claimed. That
	 * decision stays, so the task is read again first.
	 */
	private async giveBack(issueId: string): Promise<void> {
		const status = await this.statusForGiveBack(issueId);
		// The change is sent once. When its answer is lost it may have
		// arrived, and a second one could undo the claim of somebody else.
		if (status === "in_progress") {
			await this.client.updateIssueStatus(issueId, "todo");
		}
		this.undelivered.delete(issueId);
	}

	/**
	 * A running watcher tries again at a later poll. One that stopped has no
	 * later poll: it reads up to three times, and without any answer it
	 * takes the task for its own, because it claimed it a moment ago.
	 */
	private async statusForGiveBack(issueId: string): Promise<string> {
		for (let attempt = 1; ; attempt++) {
			try {
				return (await this.client.getIssue(issueId)).status;
			} catch (err) {
				if (attempt < 3) continue;
				if (this.stopped) return "in_progress";
				throw err;
			}
		}
	}

	/** Pi throws when its session was replaced. Such an agent takes nothing. */
	private isFree(): boolean {
		if (this.stopped) return false;
		try {
			return this.options.isFree();
		} catch {
			return false;
		}
	}

	/** Every poll would repeat the same line, so only a change is written. */
	private reportPoll(err: unknown): void {
		const problem = err instanceof Error ? err.message : String(err);
		if (problem !== this.lastPollProblem) this.report("Poll failed", err);
		this.lastPollProblem = problem;
	}

	private report(what: string, err: unknown): void {
		this.options.log(`${what}: ${err instanceof Error ? err.message : String(err)}`);
	}
}

// ---------------------------------------------------------------------------
// Auto-init from env / keys file
// ---------------------------------------------------------------------------

/**
 * Check if Paperclip is configured
 */
export function hasPaperclipConfig(): boolean {
	const apiKey =
		process.env.PAPERCLIP_API_KEY ||
		process.env.PAPERCLIP_API_KEY;
	if (!apiKey) {
		const homedir = process.env.HOME || process.env.USERPROFILE || osHomedir();
		try {
			const { readFileSync, existsSync } = require("fs");
			const path = `${homedir}/.pi-harness-runtime/keys/paperclip-api-key.txt`;
			if (existsSync(path)) {
				const key = readFileSync(path, "utf8").trim();
				return key.length > 10;
			}
		} catch {
			// ignore
		}
	}
	return !!apiKey;
}

/**
 * Get Paperclip config from environment / keys file
 */
export function getPaperclipConfig(): PaperclipConfig | null {
	const homedir = process.env.HOME || process.env.USERPROFILE || osHomedir();
	const keysDir = `${homedir}/.pi-harness-runtime/keys`;

	try {
		const { readFileSync, existsSync } = require("fs");

		// Check for config file first (JSON with multiple settings)
		const configPath = `${keysDir}/paperclip-config.json`;
		if (existsSync(configPath)) {
			const config = JSON.parse(readFileSync(configPath, "utf8"));
			if (config.apiKey && config.baseUrl) {
				return {
					apiKey: config.apiKey,
					baseUrl: config.baseUrl,
					companyId: config.companyId,
				};
			}
		}

		// Fallback to individual files
		const apiKeyPath = `${keysDir}/paperclip-api-key.txt`;
		const baseUrlPath = `${keysDir}/paperclip-base-url.txt`;

		if (!existsSync(apiKeyPath)) return null;

		const apiKey = readFileSync(apiKeyPath, "utf8").trim();
		if (!apiKey || apiKey.length < 10) return null;

		// Without an address there is no server: a default one would send the
		// key to a stranger.
		const baseUrl = existsSync(baseUrlPath)
			? readFileSync(baseUrlPath, "utf8").trim()
			: "";
		if (!baseUrl) return null;

		return { apiKey, baseUrl };
	} catch {
		return null;
	}
}
