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
import { createServer } from "node:http";
/**
 * The providers the local browser agent serves.
 *
 * The contract is RFC-0023 (the local browser agent) together with the
 * scrapers of the harness: a provider owns a Playwright profile and a
 * login, so it has a quota route and an auth route. A provider that is
 * not in this set has no route on the browser agent, so the runtime
 * agent refuses it before it builds a request.
 */
export const SUPPORTED_BROWSER_AGENT_PROVIDERS = [
    "minimax",
    "glm",
    "chatgpt",
    "openai-codex",
    "openai",
];
/** True when the value names a provider the browser agent serves. */
export function isSupportedBrowserAgentProvider(value) {
    return SUPPORTED_BROWSER_AGENT_PROVIDERS.includes(value);
}
/**
 * The provider of a request is not one the browser agent serves.
 *
 * The runtime agent raises this before it builds a request and before it
 * touches an auth session, so an unknown provider has no effect at all.
 */
export class UnsupportedProviderError extends Error {
    provider;
    constructor(provider) {
        super(`Unsupported provider "${provider}". The browser agent serves: ${SUPPORTED_BROWSER_AGENT_PROVIDERS.join(", ")}.`);
        this.name = "UnsupportedProviderError";
        this.provider = provider;
    }
}
/** The configured browser agent base is not a usable HTTP(S) address. */
export class InvalidBrowserAgentUrlError extends Error {
    constructor(reason) {
        super(`The browser agent URL is not usable: ${reason}.`);
        this.name = "InvalidBrowserAgentUrlError";
    }
}
/**
 * A provider as it may appear in an error message.
 *
 * The value comes from a request, so it is shortened and stripped of
 * control characters before it reaches a log or a response.
 */
function describeProvider(provider) {
    const text = String(provider ?? "");
    let cleaned = "";
    for (const char of text) {
        const code = char.codePointAt(0) ?? 0;
        cleaned += code < 0x20 || code === 0x7f ? " " : char;
    }
    cleaned = cleaned.trim();
    return cleaned.length > 40 ? `${cleaned.slice(0, 40)}…` : cleaned || "(empty)";
}
const DEFAULT_CONFIG = {
    port: 3847,
    host: "localhost",
    browserAgentUrl: "http://localhost:3848",
    requestTimeoutMs: 30000,
};
export class LocalRuntimeAgent extends EventEmitter {
    config;
    server = null;
    authSessions = new Map();
    isRunning = false;
    constructor(config = {}) {
        super();
        this.config = {
            port: DEFAULT_CONFIG.port,
            host: DEFAULT_CONFIG.host,
            browserAgentUrl: DEFAULT_CONFIG.browserAgentUrl,
            requestTimeoutMs: DEFAULT_CONFIG.requestTimeoutMs,
            ...config,
        };
        // Fail closed: a base that is not an HTTP(S) address never serves a
        // request, so the agent refuses to start with one.
        this.browserAgentBase();
    }
    /**
     * Start the Local Runtime Agent server
     */
    async start() {
        if (this.isRunning) {
            throw new Error("Local Runtime Agent is already running");
        }
        return new Promise((resolve, reject) => {
            this.server = createServer(async (req, res) => {
                try {
                    await this.handleRequest(req, res);
                }
                catch (error) {
                    this.emitError(error);
                    this.sendJson(res, 500, { error: "Internal server error" });
                }
            });
            this.server.on("error", (error) => {
                this.emitError(error);
                reject(error);
            });
            this.server.listen(this.config.port, this.config.host, () => {
                this.isRunning = true;
                console.log(`[LocalRuntimeAgent] Listening on ${this.config.host}:${this.config.port}`);
                resolve();
            });
        });
    }
    /**
     * Stop the Local Runtime Agent server
     */
    async stop() {
        return new Promise((resolve) => {
            if (!this.server) {
                resolve();
                return;
            }
            this.server.close(() => {
                this.isRunning = false;
                this.server = null;
                console.log("[LocalRuntimeAgent] Stopped");
                resolve();
            });
        });
    }
    /**
     * Check if the agent is running
     */
    isListening() {
        return this.isRunning;
    }
    /**
     * Get quota summary for a provider via local browser agent
     */
    async getQuota(provider) {
        const resolved = this.resolveProvider(provider);
        const url = this.browserAgentEndpoint(["quota", resolved]);
        const response = await this.fetchWithTimeout(url);
        if (!response.ok) {
            throw new Error(`Failed to get quota: ${response.status} ${response.statusText}`);
        }
        const data = (await response.json());
        // Ensure safe response (redact any sensitive data)
        const safeData = this.redactQuotaResponse(data);
        // Track session
        this.trackQuotaCheck(resolved, safeData);
        return safeData;
    }
    /**
     * Start authentication flow for a provider
     */
    async startAuth(provider) {
        // The provider is resolved before the session exists: a provider
        // the browser agent does not serve leaves no auth session behind.
        const resolved = this.resolveProvider(provider);
        const session = {
            provider: resolved,
            startedAt: new Date().toISOString(),
            lastCheckedAt: new Date().toISOString(),
            authenticated: false,
        };
        this.authSessions.set(resolved, session);
        this.emit("authStarted", resolved);
        const url = this.browserAgentEndpoint(["auth", resolved, "start"]);
        const response = await this.fetchWithTimeout(url);
        if (!response.ok) {
            return {
                started: false,
                message: `Failed to start auth: ${response.statusText}`,
            };
        }
        return {
            started: true,
            message: `Auth flow started for ${resolved}. Please complete login on your local browser.`,
        };
    }
    /**
     * Check authentication status for a provider
     */
    async checkAuth(provider) {
        const resolved = this.resolveProvider(provider);
        const session = this.authSessions.get(resolved);
        const url = this.browserAgentEndpoint(["auth", resolved, "status"]);
        try {
            const response = await this.fetchWithTimeout(url);
            if (response.ok) {
                const data = (await response.json());
                return {
                    authenticated: data.authenticated,
                    since: session?.startedAt,
                };
            }
        }
        catch {
            // Browser agent not reachable
        }
        return {
            authenticated: session?.authenticated ?? false,
            since: session?.startedAt,
        };
    }
    /**
     * Get all active auth sessions
     */
    getAuthSessions() {
        return Array.from(this.authSessions.values());
    }
    // --- Private Methods ------------------------------------------------
    async handleRequest(req, res) {
        const url = new URL(req.url ?? "/", `http://${req.headers.host}`);
        const path = url.pathname;
        const method = req.method ?? "GET";
        // Authenticate request
        if (!this.authenticateRequest(req, res)) {
            return;
        }
        // Route requests. The path is read as segments, so a provider is
        // always one segment and never a path of its own.
        const segments = path.split("/").filter((segment) => segment.length > 0);
        const route = segments[0];
        if (route === "health") {
            this.handleHealth(res);
            return;
        }
        if (route === "sessions") {
            this.handleSessions(res);
            return;
        }
        if (route === "quota" && segments.length === 2) {
            if (method !== "GET") {
                this.sendJson(res, 405, { error: "Method not allowed" });
                return;
            }
            await this.handleQuota(res, segments[1]);
            return;
        }
        if (route === "auth" && segments.length === 3) {
            await this.handleAuthRoute(res, segments[1], segments[2], method);
            return;
        }
        this.sendJson(res, 404, { error: "Not found" });
    }
    /**
     * The auth routes of the browser agent.
     *
     * The browser agent knows two of them: the start of a login and the
     * reset of a session. Both are a POST.
     */
    async handleAuthRoute(res, provider, action, method) {
        if (action !== "start" && action !== "reset") {
            this.sendJson(res, 404, { error: "Not found" });
            return;
        }
        if (method !== "POST") {
            this.sendJson(res, 405, { error: "Method not allowed" });
            return;
        }
        if (action === "start") {
            await this.handleAuthStart(res, provider);
        }
        else {
            await this.handleAuthReset(res, provider);
        }
    }
    authenticateRequest(req, res) {
        // No auth token configured - allow all
        if (!this.config.authToken) {
            return true;
        }
        const authHeader = req.headers.authorization;
        if (!authHeader) {
            this.sendJson(res, 401, { error: "Authorization required" });
            return false;
        }
        const token = authHeader.replace(/^Bearer\s+/i, "");
        if (token !== this.config.authToken) {
            this.sendJson(res, 403, { error: "Invalid token" });
            return false;
        }
        return true;
    }
    async handleHealth(res) {
        const healthy = this.isRunning;
        // Check if browser agent is reachable
        let browserAgentHealthy = false;
        try {
            const response = await this.fetchWithTimeout(this.browserAgentEndpoint(["health"]));
            browserAgentHealthy = response.ok;
        }
        catch {
            // Browser agent not reachable
        }
        this.sendJson(res, healthy ? 200 : 503, {
            status: healthy ? "healthy" : "unhealthy",
            localRuntimeAgent: healthy,
            browserAgent: browserAgentHealthy ? "reachable" : "unreachable",
            timestamp: new Date().toISOString(),
        });
    }
    async handleQuota(res, provider) {
        const resolved = this.resolveProviderOrReject(res, provider);
        if (!resolved) {
            return;
        }
        try {
            const summary = await this.getQuota(resolved);
            this.sendJson(res, 200, summary);
        }
        catch (error) {
            this.sendJson(res, 500, {
                error: error instanceof Error ? error.message : "Failed to get quota",
            });
        }
    }
    async handleAuthStart(res, provider) {
        const resolved = this.resolveProviderOrReject(res, provider);
        if (!resolved) {
            return;
        }
        const result = await this.startAuth(resolved);
        this.sendJson(res, result.started ? 200 : 500, result);
    }
    async handleAuthReset(res, provider) {
        const resolved = this.resolveProviderOrReject(res, provider);
        if (!resolved) {
            return;
        }
        try {
            const url = this.browserAgentEndpoint(["auth", resolved, "reset"]);
            const response = await this.fetchWithTimeout(url, { method: "POST" });
            if (response.ok) {
                this.authSessions.delete(resolved);
                this.sendJson(res, 200, { message: "Auth session reset" });
            }
            else {
                this.sendJson(res, response.status, { error: "Failed to reset auth" });
            }
        }
        catch (error) {
            this.sendJson(res, 500, {
                error: error instanceof Error ? error.message : "Failed to reset auth",
            });
        }
    }
    handleSessions(res) {
        this.sendJson(res, 200, {
            sessions: this.getAuthSessions(),
        });
    }
    /**
     * The base of the browser agent.
     *
     * The base is operator-configured, so it is validated: only an http
     * or https address may serve a request.
     */
    browserAgentBase() {
        let base;
        try {
            base = new URL(this.config.browserAgentUrl);
        }
        catch {
            throw new InvalidBrowserAgentUrlError("it is not an absolute URL");
        }
        if (base.protocol !== "http:" && base.protocol !== "https:") {
            throw new InvalidBrowserAgentUrlError(`the scheme "${base.protocol}" is not http or https`);
        }
        return base;
    }
    /**
     * The URL of a browser agent route.
     *
     * Every segment is encoded on its own, so a segment can never carry a
     * path, a query or an authority of its own. The result is checked
     * against the base: it stays on the origin of the base and under its
     * path.
     */
    browserAgentEndpoint(segments) {
        const base = this.browserAgentBase();
        const prefix = base.pathname.replace(/\/+$/, "");
        const path = segments
            .map((segment) => encodeURIComponent(segment))
            .join("/");
        const target = new URL(`${prefix}/${path}`, base.origin);
        if (target.origin !== base.origin) {
            throw new InvalidBrowserAgentUrlError("the route leaves the origin");
        }
        if (!target.pathname.startsWith(`${prefix}/`)) {
            throw new InvalidBrowserAgentUrlError("the route leaves the path");
        }
        return target.toString();
    }
    /**
     * The provider of a request as the browser agent knows it.
     *
     * The value comes from the request, so it is checked against the
     * providers the browser agent serves. An unknown provider raises
     * before a request is built and before an auth session exists.
     */
    resolveProvider(provider) {
        const id = String(provider ?? "")
            .trim()
            .toLowerCase();
        if (!isSupportedBrowserAgentProvider(id)) {
            throw new UnsupportedProviderError(describeProvider(provider));
        }
        return id;
    }
    /**
     * The provider of a request, or an answer that refuses it.
     *
     * A provider the browser agent does not serve is a bad request, not a
     * failure of the agent.
     */
    resolveProviderOrReject(res, provider) {
        try {
            return this.resolveProvider(provider);
        }
        catch (error) {
            this.sendJson(res, 400, {
                error: error instanceof Error ? error.message : "Unsupported provider",
            });
            return null;
        }
    }
    async fetchWithTimeout(url, options = {}) {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), this.config.requestTimeoutMs);
        try {
            const response = await fetch(url, {
                ...options,
                // A redirect is never followed: the browser agent is a fixed
                // destination, and a redirect would send the request
                // somewhere else.
                redirect: "manual",
                signal: controller.signal,
            });
            if (response.status >= 300 && response.status < 400) {
                // The location of the redirect is not reported: it is an
                // untrusted address.
                throw new Error(`The browser agent answered with a redirect (${response.status}); the redirect was not followed.`);
            }
            return response;
        }
        finally {
            clearTimeout(timeout);
        }
    }
    redactQuotaResponse(data) {
        // Ensure no raw cookies, tokens, or sensitive data are included
        const safe = {
            provider: data.provider,
            authenticated: data.authenticated,
            checkedAt: data.checkedAt,
        };
        // Only include safe fields
        if (data.usageTextSample) {
            // Truncate and redact any potential sensitive patterns
            safe.usageTextSample = this.redactText(data.usageTextSample);
        }
        if (data.resetAt) {
            safe.resetAt = data.resetAt;
        }
        if (data.quotaUsedPct !== undefined) {
            safe.quotaUsedPct = data.quotaUsedPct;
        }
        if (data.quotaResetIn) {
            safe.quotaResetIn = data.quotaResetIn;
        }
        return safe;
    }
    redactText(text) {
        // Redact potential tokens, cookies, session IDs
        return text
            .replace(/[A-Za-z0-9+/]{32,}={0,2}/g, "[REDACTED]") // Long base64 strings
            .replace(/session[_-]?id["\s:=]+[^\s&"]+/gi, "session_id=[REDACTED]")
            .replace(/token["\s:=]+[^\s&"]+/gi, "token=[REDACTED]")
            .replace(/cookie["\s:=]+[^\s&"]+/gi, "cookie=[REDACTED]");
    }
    trackQuotaCheck(provider, summary) {
        const existing = this.authSessions.get(provider);
        if (existing) {
            existing.lastCheckedAt = new Date().toISOString();
            existing.authenticated = summary.authenticated;
        }
        this.emit("quotaChecked", summary);
    }
    emitError(error) {
        const err = error instanceof Error ? error : new Error(String(error));
        this.emit("error", err);
        console.error("[LocalRuntimeAgent] Error:", err.message);
    }
    sendJson(res, status, data) {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(data));
    }
}
/**
 * Create a LocalRuntimeAgent with default config for harness runtime
 */
export function createHarnessRuntimeAgent() {
    return new LocalRuntimeAgent({
        port: 3847,
        host: "localhost",
        browserAgentUrl: "http://localhost:3848",
        requestTimeoutMs: 30000,
    });
}
//# sourceMappingURL=local-runtime-agent.js.map