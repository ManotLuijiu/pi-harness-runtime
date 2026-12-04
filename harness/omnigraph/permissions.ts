/**
 * The separated permissions of the shared skill graph.
 *
 * The graph is read and written with three identities that never share
 * one credential:
 *
 *   - the reader reads the published skills,
 *   - the draft writer creates and updates the drafts in its own
 *     private namespace,
 *   - the publisher promotes a reviewed revision.
 *
 * The rules of this module are the rules of the server, not of a prompt:
 * a reader cannot mutate, a draft writer cannot write outside its own
 * namespace, and a publisher cannot draft. The isolation is enforced
 * here, before a request leaves the process, so a mistake of the agent
 * never reaches the graph.
 *
 * The credentials are operator-local. Each scope has its own key file
 * beside the other credentials of the machine, and the environment of a
 * session may override a file. A credential never becomes a name of a
 * directory: the identity of a scope is the hash of its credential.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { readerIdentity, type OmnigraphEnv } from "./config.ts";

/** What an identity of the graph may do. */
export type OmnigraphScope =
	/** The identity reads the published skills. */
	| "read"
	/** The identity writes the drafts of its own namespace. */
	| "draft"
	/** The identity promotes a reviewed revision. */
	| "publish";

/** One identity of the graph. */
export interface OmnigraphIdentity {
	/** What the identity may do. */
	scope: OmnigraphScope;
	/** The bearer credential of the identity. */
	token: string;
	/** The name of the identity, without the credential. */
	identity: string;
}

/** The identities of the machine. */
export interface OmnigraphPermissions {
	/** The identity that reads the published skills. */
	reader?: OmnigraphIdentity;
	/** The identity that writes the drafts of its own namespace. */
	draftWriter?: OmnigraphIdentity;
	/** The identity that promotes a reviewed revision. */
	publisher?: OmnigraphIdentity;
}

/** The namespace of the published skills. */
export const OMNIGRAPH_PUBLISHED_NAMESPACE = "published";

/** The prefix of the private namespace of a draft writer. */
export const OMNIGRAPH_DRAFT_PREFIX = "drafts";

/** The refusal of a scope. */
export class OmnigraphScopeError extends Error {
	/**
	 * The scope that was refused.
	 *
	 * The field is declared and assigned in the body of the constructor:
	 * a parameter property is TypeScript that node cannot strip, and the
	 * node suite reads these modules as they are.
	 */
	readonly scope: OmnigraphScope;

	constructor(message: string, scope: OmnigraphScope) {
		super(message);
		this.name = "OmnigraphScopeError";
		this.scope = scope;
	}
}

/** The environment variable and the key file of every scope. */
const SCOPE_SOURCES: Record<
	OmnigraphScope,
	{ variable: string; file: string }
> = {
	read: {
		variable: "OMNIGRAPH_SKILLS_TOKEN",
		file: "omnigraph-skills-token.txt",
	},
	draft: {
		variable: "OMNIGRAPH_DRAFT_TOKEN",
		file: "omnigraph-draft-token.txt",
	},
	publish: {
		variable: "OMNIGRAPH_PUBLISHER_TOKEN",
		file: "omnigraph-publisher-token.txt",
	},
};

/**
 * The credential of one scope.
 *
 * The environment wins over the key file: the environment is the
 * explicit override of a session. A missing file leaves the scope
 * absent, so a machine without a draft writer never has one.
 */
export function loadScopedToken(
	scope: OmnigraphScope,
	env: OmnigraphEnv = process.env,
): string | undefined {
	const source = SCOPE_SOURCES[scope];
	const fromEnv = env[source.variable]?.trim();
	if (fromEnv) return fromEnv;
	const home = env.HOME ?? process.env.HOME;
	if (!home) return undefined;
	const file = join(home, ".pi-harness-runtime", "keys", source.file);
	if (!existsSync(file)) return undefined;
	try {
		return readFileSync(file, "utf8").trim() || undefined;
	} catch {
		return undefined;
	}
}

/**
 * The identities of the machine.
 *
 * Every scope is resolved on its own. The credential of the reader is
 * never reused for another scope: a machine that can read the graph
 * does not thereby gain the right to write into it.
 */
export function resolveOmnigraphPermissions(
	env: OmnigraphEnv = process.env,
): OmnigraphPermissions {
	const permissions: OmnigraphPermissions = {};
	for (const scope of ["read", "draft", "publish"] as const) {
		const token = loadScopedToken(scope, env);
		if (!token) continue;
		const identity: OmnigraphIdentity = {
			scope,
			token,
			identity: readerIdentity(token),
		};
		if (scope === "read") permissions.reader = identity;
		if (scope === "draft") permissions.draftWriter = identity;
		if (scope === "publish") permissions.publisher = identity;
	}
	return permissions;
}

/** Whether the identity may change the graph at all. */
export function mayMutate(identity: OmnigraphIdentity): boolean {
	return identity.scope !== "read";
}

/**
 * The private namespace of a draft writer.
 *
 * The namespace belongs to the identity, so two draft writers never
 * write into the same space and a draft of one machine is never a
 * draft of another.
 */
export function draftNamespaceOf(identity: OmnigraphIdentity): string {
	if (identity.scope !== "draft") {
		throw new OmnigraphScopeError(
			"only a draft writer owns a draft namespace",
			identity.scope,
		);
	}
	return `${OMNIGRAPH_DRAFT_PREFIX}/${identity.identity}`;
}

/**
 * The namespace an identity may write into.
 *
 * The draft writer writes into its own namespace and nowhere else. The
 * publisher writes into the published namespace and nowhere else: it
 * promotes a revision, it does not author one.
 */
export function writableNamespaceOf(
	identity: OmnigraphIdentity,
): string {
	if (identity.scope === "draft") return draftNamespaceOf(identity);
	if (identity.scope === "publish") return OMNIGRAPH_PUBLISHED_NAMESPACE;
	throw new OmnigraphScopeError(
		"a reader does not write into a namespace",
		identity.scope,
	);
}

/**
 * Check that the identity may write into the namespace.
 *
 * The check throws, because a mutation without a scope is a mistake of
 * the code and not a state of the world.
 */
export function assertMayWrite(
	identity: OmnigraphIdentity,
	namespace: string,
): void {
	if (!mayMutate(identity)) {
		throw new OmnigraphScopeError(
			"the reader identity of the graph is read-only",
			identity.scope,
		);
	}
	const allowed = writableNamespaceOf(identity);
	if (namespace !== allowed) {
		throw new OmnigraphScopeError(
			`the identity may not write into ${namespace}`,
			identity.scope,
		);
	}
}
