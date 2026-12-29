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
    identifier: string;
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
export declare const HARNESS_ISSUE_MARKER = "<!-- pi-harness:own-issue -->";
/**
 * The root of the server. Every path begins with /api, so an address that
 * ends in /api would ask for /api/api.
 */
export declare function normalizePaperclipBaseUrl(baseUrl: string): string;
/** Paperclip answered a request with an error. */
export declare class PaperclipApiError extends Error {
    readonly status: number;
    constructor(message: string, status: number);
}
export declare class PaperclipClient {
    private readonly timeoutMs;
    private readonly baseUrl;
    private readonly apiKey;
    private readonly headers;
    constructor(config: PaperclipConfig);
    /**
     * Get current agent's identity and company context
     */
    getAgentMe(): Promise<PaperclipAgentMe>;
    /**
     * The open tasks that are assigned to this agent.
     *
     * The server knows the agent by its key. The list of the company is not
     * used: it ignores a filter that it does not know, and then it returns
     * the tasks of everybody.
     */
    getInbox(): Promise<PaperclipInboxItem[]>;
    /**
     * Get a single issue by ID or human-readable identifier
     */
    getIssue(issueIdOrIdentifier: string): Promise<PaperclipIssue>;
    /**
     * Update issue status
     */
    updateIssueStatus(issueIdOrIdentifier: string, status: string): Promise<PaperclipIssue>;
    /**
     * Add a comment to an issue
     */
    addComment(issueId: string, body: string): Promise<void>;
    private request;
}
export interface PaperclipWatcherOptions {
    /** pi-harness Telegram nc() helper */
    nc: (event: string, ctx: Record<string, unknown>) => Promise<void>;
    /** pi.dev sendUserMessage function */
    sendUserMessage: (content: string, opts?: {
        deliverAs?: string;
    }) => void | Promise<void>;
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
export declare class PaperclipWatcher {
    private client;
    private options;
    private timer;
    private seenIds;
    /** Tasks that this session claimed, or may have claimed, and did not hand over yet. */
    private undelivered;
    private identified;
    private polling;
    private stopped;
    private lastPollProblem;
    private agentName;
    constructor(config: PaperclipConfig, options: PaperclipWatcherOptions);
    /**
     * Start polling the Paperclip inbox
     */
    start(): Promise<void>;
    /** Ask Paperclip who this agent is. */
    private identify;
    /**
     * Stop polling
     */
    stop(): void;
    /**
     * Manually trigger a poll (useful after Telegram command)
     */
    pollNow(): Promise<void>;
    private poll;
    /**
     * Take a task and hand it to the agent.
     *
     * The task is claimed first: a task that Paperclip still shows as
     * waiting would be handed out again by the next session.
     *
     * @returns true when the poll has to end: the agent has a task, or it is
     *   not free any more
     */
    private route;
    /**
     * Set the task to in progress.
     *
     * Without an answer nobody knows whether Paperclip changed the task, so
     * it is remembered: the next poll hands it over when the change arrived.
     * An answer that refuses the change means that the task is not ours.
     */
    private claim;
    /**
     * Set a claimed task back to waiting.
     *
     * The human can cancel or close the task while it is claimed. That
     * decision stays, so the task is read again first.
     */
    private giveBack;
    /**
     * A running watcher tries again at a later poll. One that stopped has no
     * later poll: it reads up to three times, and without any answer it
     * takes the task for its own, because it claimed it a moment ago.
     */
    private statusForGiveBack;
    /** Pi throws when its session was replaced. Such an agent takes nothing. */
    private isFree;
    /** Every poll would repeat the same line, so only a change is written. */
    private reportPoll;
    private report;
}
/**
 * Check if Paperclip is configured
 */
export declare function hasPaperclipConfig(): boolean;
/**
 * Get Paperclip config from environment / keys file
 */
export declare function getPaperclipConfig(): PaperclipConfig | null;
//# sourceMappingURL=index.d.ts.map