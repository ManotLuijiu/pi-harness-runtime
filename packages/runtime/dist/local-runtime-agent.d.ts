/**
 * Local Runtime Agent — RFC-0024
 *
 * Server-side coordinator for local browser agent (RFC-0023).
 * Runs on the server, communicates with browser agent on user's machine.
 *
 * Architecture:
 *   Server Runtime -> HTTP/RPC request -> Local Browser Agent on iMac
 *       -> Playwright persistent profile -> Human login if needed
 *       -> scrape usage/reset time -> return safe quota summary
 *
 * Security Rules:
 * - Never return raw cookies
 * - Never return localStorage
 * - Bind to localhost by default
 * - If remote access needed, require VPN/Tailscale and token
 * - Log only safe summaries
 * - Only the providers the browser agent serves reach it, and it never
 *   follows a redirect
 */
import { EventEmitter } from "node:events";
/**
 * The providers the local browser agent serves.
 *
 * The contract is RFC-0023 (the local browser agent) together with the
 * scrapers of the harness: a provider owns a Playwright profile and a
 * login, so it has a quota route and an auth route. A provider that is
 * not in this set has no route on the browser agent, so the runtime
 * agent refuses it before it builds a request.
 */
export declare const SUPPORTED_BROWSER_AGENT_PROVIDERS: readonly ["minimax", "glm", "chatgpt", "openai-codex", "openai"];
/** A provider the local browser agent serves. */
export type SupportedBrowserAgentProvider = (typeof SUPPORTED_BROWSER_AGENT_PROVIDERS)[number];
/** True when the value names a provider the browser agent serves. */
export declare function isSupportedBrowserAgentProvider(value: string): value is SupportedBrowserAgentProvider;
/**
 * The provider of a request is not one the browser agent serves.
 *
 * The runtime agent raises this before it builds a request and before it
 * touches an auth session, so an unknown provider has no effect at all.
 */
export declare class UnsupportedProviderError extends Error {
    readonly provider: string;
    constructor(provider: string);
}
/** The configured browser agent base is not a usable HTTP(S) address. */
export declare class InvalidBrowserAgentUrlError extends Error {
    constructor(reason: string);
}
export interface QuotaSummary {
    provider: string;
    authenticated: boolean;
    checkedAt: string;
    usageTextSample?: string;
    resetAt?: string;
    quotaUsedPct?: number;
    quotaResetIn?: string;
}
export interface AuthSession {
    provider: string;
    startedAt: string;
    lastCheckedAt: string;
    authenticated: boolean;
}
export interface LocalRuntimeAgentConfig {
    /** Port to listen on (default: 3847) */
    port?: number;
    /** Host to bind to (default: localhost) */
    host?: string;
    /** Secret token for authentication (optional) */
    authToken?: string;
    /** Local browser agent URL (default: http://localhost:3848) */
    browserAgentUrl?: string;
    /** Request timeout in ms (default: 30000) */
    requestTimeoutMs?: number;
}
export interface LocalRuntimeAgentEvents {
    onQuotaChecked: (summary: QuotaSummary) => void;
    onAuthStarted: (provider: string) => void;
    onAuthCompleted: (provider: string) => void;
    onError: (error: Error) => void;
}
export declare class LocalRuntimeAgent extends EventEmitter {
    private readonly config;
    private server;
    private authSessions;
    private isRunning;
    constructor(config?: LocalRuntimeAgentConfig);
    /**
     * Start the Local Runtime Agent server
     */
    start(): Promise<void>;
    /**
     * Stop the Local Runtime Agent server
     */
    stop(): Promise<void>;
    /**
     * Check if the agent is running
     */
    isListening(): boolean;
    /**
     * Get quota summary for a provider via local browser agent
     */
    getQuota(provider: string): Promise<QuotaSummary>;
    /**
     * Start authentication flow for a provider
     */
    startAuth(provider: string): Promise<{
        started: boolean;
        message: string;
    }>;
    /**
     * Check authentication status for a provider
     */
    checkAuth(provider: string): Promise<{
        authenticated: boolean;
        since?: string;
    }>;
    /**
     * Get all active auth sessions
     */
    getAuthSessions(): AuthSession[];
    private handleRequest;
    /**
     * The auth routes of the browser agent.
     *
     * The browser agent knows two of them: the start of a login and the
     * reset of a session. Both are a POST.
     */
    private handleAuthRoute;
    private authenticateRequest;
    private handleHealth;
    private handleQuota;
    private handleAuthStart;
    private handleAuthReset;
    private handleSessions;
    /**
     * The base of the browser agent.
     *
     * The base is operator-configured, so it is validated: only an http
     * or https address may serve a request.
     */
    private browserAgentBase;
    /**
     * The URL of a browser agent route.
     *
     * Every segment is encoded on its own, so a segment can never carry a
     * path, a query or an authority of its own. The result is checked
     * against the base: it stays on the origin of the base and under its
     * path.
     */
    private browserAgentEndpoint;
    /**
     * The provider of a request as the browser agent knows it.
     *
     * The value comes from the request, so it is checked against the
     * providers the browser agent serves. An unknown provider raises
     * before a request is built and before an auth session exists.
     */
    private resolveProvider;
    /**
     * The provider of a request, or an answer that refuses it.
     *
     * A provider the browser agent does not serve is a bad request, not a
     * failure of the agent.
     */
    private resolveProviderOrReject;
    private fetchWithTimeout;
    private redactQuotaResponse;
    private redactText;
    private trackQuotaCheck;
    private emitError;
    private sendJson;
}
/**
 * Create a LocalRuntimeAgent with default config for harness runtime
 */
export declare function createHarnessRuntimeAgent(): LocalRuntimeAgent;
//# sourceMappingURL=local-runtime-agent.d.ts.map