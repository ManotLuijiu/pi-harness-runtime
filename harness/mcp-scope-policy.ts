/**
 * The scope of the MCP servers of Pi.
 *
 * Every tool of every server that Pi holds enters the prompt of the model:
 * the declarations of the tools, and the instructions that name the server.
 * The REA server alone declares dozens of tools, and a session of Pi does
 * not need them: the harness therefore keeps REA out of Pi by default, while
 * Codex and Claude Code keep their REA registration untouched.
 *
 * The decision belongs to Pi alone. Nothing here reads or writes the
 * configuration of another client: the harness decides which servers Pi may
 * connect, and the other clients keep what they have.
 *
 * The opt-in is deliberate and explicit: the environment variable
 * `PI_MCP_ALLOWED_SERVERS` names the servers that Pi may connect to in
 * addition to the default set. The default set is every server except REA,
 * so the variable never removes a server the user relies on. The value `*`
 * allows every server, REA included.
 */

/** The name of the server of REA, as the configurations name it. */
export const REA_MCP_SERVER = "rea";

/** The namespace of the tools of REA, as the sessions name them. */
export const REA_MCP_NAMESPACE = "mcp__rea";

/** The variable that names the servers that Pi may connect to. */
export const MCP_ALLOWED_SERVERS_ENV = "PI_MCP_ALLOWED_SERVERS";

/**
 * The name of a server, as the policy compares it.
 *
 * The harness and Pi normalize a name the same way: a name that differs in
 * case or in punctuation names the same server.
 *
 * @param name The name of the server
 * @returns The normalized name
 */
export function normalizeMcpServerName(name: string): string {
	return name
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "_")
		.replace(/^_+|_+$/g, "");
}

/**
 * Whether the name names the server of REA.
 *
 * @param name The name of the server
 * @returns Whether the server is the server of REA
 */
export function isReaMcpServer(name: string): boolean {
	return normalizeMcpServerName(name) === REA_MCP_SERVER;
}

/**
 * Whether the name of a tool belongs to the namespace of REA.
 *
 * @param name The name of the tool
 * @returns Whether the tool belongs to REA
 */
export function isReaMcpTool(name: string): boolean {
	if (typeof name !== "string" || name.length === 0) {
		return false;
	}
	return (
		name === REA_MCP_NAMESPACE ||
		name.startsWith(`${REA_MCP_NAMESPACE}__`)
	);
}

/** What the policy decides about the servers of a session. */
export interface McpScopePolicy {
	/**
	 * Whether the session may connect the server.
	 *
	 * @param server The name of the server
	 * @returns Whether the server may be connected
	 */
	allows(server: string): boolean;
	/**
	 * The reason of a refusal.
	 *
	 * @param server The name of the server
	 * @returns The reason, in words a reader understands
	 */
	reason(server: string): string;
	/**
	 * The servers that the policy allows in addition to the default set.
	 *
	 * The list is the value of the environment variable, normalized.
	 */
	extra: string[];
}

/**
 * The policy of the scope, read from the environment.
 *
 * The default excludes REA. The environment variable adds the servers that
 * the user wants on purpose; it never removes a server, so a mistake in the
 * value cannot take a server away from the session.
 *
 * @param env The environment of the session
 * @returns The policy of the scope
 */
export function resolveMcpScopePolicy(
	env: Record<string, string | undefined> = process.env,
): McpScopePolicy {
	const raw = (env[MCP_ALLOWED_SERVERS_ENV] ?? "").trim();
	const allowEvery = raw === "*";
	const extra = new Set(
		raw
			.split(",")
			.map((part) => normalizeMcpServerName(part))
			.filter((part) => part.length > 0 && part !== "*"),
	);
	const explicitlyAllowed = (server: string): boolean =>
		allowEvery || extra.has(normalizeMcpServerName(server));
	return {
		extra: [...extra],
		allows(server: string): boolean {
			// Every server but REA keeps the behavior it has today.
			if (!isReaMcpServer(server)) {
				return true;
			}
			return explicitlyAllowed(server);
		},
		reason(server: string): string {
			return [
				`the scope of Pi excludes the server "${server}"`,
				"the REA tools stay out of Pi by default",
				`${MCP_ALLOWED_SERVERS_ENV} restores them on purpose`,
			].join(": ");
		},
	};
}
