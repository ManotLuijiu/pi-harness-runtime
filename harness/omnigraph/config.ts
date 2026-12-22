/**
 * The configuration of the OmniGraph source of skills.
 *
 * The endpoint and the credential are operator-local: the endpoint comes
 * from the environment (or from a key file), the credential from the
 * secret store of the machine. Nothing of it is written into the
 * repository, and a message that leaves the process never carries the
 * credential.
 *
 * The address of the deployment is NOT a constant of this file. The
 * endpoint is configuration, because a hard-coded address would travel
 * with every published copy of the package.
 */

import { createHash } from "node:crypto";
import { join } from "node:path";

/** The version of the HTTP contract of the server. */
export const OMNIGRAPH_HTTP_API_VERSION = "0.14";

/** The graph that holds the skills. */
export const OMNIGRAPH_DEFAULT_GRAPH = "skills";

/** The stored query that lists the catalog. */
export const OMNIGRAPH_CATALOG_QUERY = "skill_catalog";

/** The stored query that reads one skill. */
export const OMNIGRAPH_LOOKUP_QUERY = "skill_by_id";

/** Which source holds the server-held skills. */
export type OmnigraphSourceMode =
	/** The OmniGraph graph holds the skills. */
	| "omnigraph"
	/** The skill service of the harness holds the skills. */
	| "saas"
	/** No remote source holds the skills. */
	| "off";

/** The configuration of the OmniGraph source. */
export interface OmnigraphConfig {
	/** The base address of the server, without a trailing slash. */
	url: string;
	/** The graph that holds the skills. */
	graph: string;
	/** The bearer credential of the reader. */
	token: string;
	/** The version of the HTTP contract of the server. */
	apiVersion: string;
	/** How long a read may take, in milliseconds. */
	timeoutMs: number;
	/** How long the catalog read of the startup may take, in milliseconds. */
	catalogTimeoutMs: number;
	/** The directory of the local cache. */
	cacheDir: string;
	/** The total size the cache may reach, in bytes. */
	cacheBudgetBytes: number;
	/** How many catalog stubs are advertised, at most. */
	maxAdvertisedSkills: number;
	/**
	 * The revision of the publication that is approved.
	 *
	 * When it is set, only the skills of that revision may be
	 * advertised, loaded and read. The value is the approval of the
	 * operator, so it is resolved once and then enforced on every
	 * path.
	 */
	approvedRevision?: string;
}

/** The environment the configuration is read from. */
export type OmnigraphEnv = Record<string, string | undefined>;

/**
 * The identity of the reader, without the credential.
 *
 * The credential itself never becomes a name of a directory. Its hash
 * is enough to tell two readers apart, and a hash cannot be read back
 * into the credential.
 */
export function readerIdentity(token: string): string {
	return createHash("sha256").update(token, "utf8").digest("hex").slice(0, 16);
}

/**
 * The namespace of the cache of one source.
 *
 * The cache holds the catalog and the bodies of a source. Two sources
 * are two authorities, and their data must not meet: the namespace is
 * built from the endpoint, the graph, the publication and the identity
 * of the reader, so the cache of one source is never the answer of
 * another one.
 */
export function cacheNamespace(options: {
	/** The endpoint of the server. */
	url: string;
	/** The graph that holds the skills. */
	graph: string;
	/** The credential of the reader. */
	token: string;
	/** The publication that is approved. */
	publication?: string;
}): string {
	const canonical = [
		normalizeOmnigraphUrl(options.url).toLowerCase(),
		options.graph,
		options.publication ?? "",
		readerIdentity(options.token),
	].join("|");
	return createHash("sha256").update(canonical, "utf8").digest("hex").slice(0, 16);
}

/**
 * The default directory of the cache.
 *
 * The cache belongs to the installation of the harness, so it lives
 * beside the other local state. The path is never the path of the
 * machine that built the package.
 */
export function defaultOmnigraphCacheDir(
	home: string = process.env.HOME ?? "/tmp",
): string {
	return `${home}/.pi-harness-runtime/omnigraph`;
}

/**
 * A URL without a trailing slash.
 *
 * A trailing slash would produce a path with two slashes, and the server
 * answers that with a 404 that looks like a missing route.
 */
export function normalizeOmnigraphUrl(url: string): string {
	return url.trim().replace(/\/+$/, "");
}

/**
 * Read the configuration of the source.
 *
 * The configuration is only complete when the endpoint AND the credential
 * are there: a client without a credential cannot read the graph, and a
 * client without an endpoint has nowhere to read from.
 *
 * @param env The environment of the process.
 * @param options The overrides of the caller (a test, a different cache).
 */
export function readOmnigraphConfig(
	env: OmnigraphEnv = process.env,
	options: {
		cacheDir?: string;
		timeoutMs?: number;
		catalogTimeoutMs?: number;
		cacheBudgetBytes?: number;
		maxAdvertisedSkills?: number;
	} = {},
): OmnigraphConfig | undefined {
	const url = env.OMNIGRAPH_URL?.trim();
	const token = env.OMNIGRAPH_SKILLS_TOKEN?.trim();
	if (!url || !token) return undefined;
	const home = env.HOME ?? "/tmp";
	const base =
		options.cacheDir ??
		env.OMNIGRAPH_CACHE_DIR?.trim() ??
		defaultOmnigraphCacheDir(home);
	const publication = env.OMNIGRAPH_APPROVED_REVISION?.trim();
	const graph = env.OMNIGRAPH_GRAPH?.trim() || OMNIGRAPH_DEFAULT_GRAPH;
	const namespaceOptions = {
		url: normalizeOmnigraphUrl(url),
		graph,
		token,
		publication: publication ?? "",
	};
	return {
		url: normalizeOmnigraphUrl(url),
		graph,
		token,
		apiVersion: OMNIGRAPH_HTTP_API_VERSION,
		timeoutMs: options.timeoutMs ?? numberOf(env.OMNIGRAPH_TIMEOUT_MS, 15_000),
		catalogTimeoutMs:
			options.catalogTimeoutMs ??
			numberOf(env.OMNIGRAPH_CATALOG_TIMEOUT_MS, 5_000),
		// The cache belongs to one source: the namespace keeps the
		// catalog of another endpoint, another graph or another reader
		// out of it.
		cacheDir: join(base, cacheNamespace(namespaceOptions)),
		cacheBudgetBytes:
			options.cacheBudgetBytes ??
			numberOf(env.OMNIGRAPH_CACHE_BUDGET_BYTES, 64 * 1024 * 1024),
		maxAdvertisedSkills:
			options.maxAdvertisedSkills ??
			numberOf(env.OMNIGRAPH_MAX_ADVERTISED_SKILLS, 500),
		// The approval of the operator. It is read here, once, so
		// that every path of the source enforces the same revision.
		approvedRevision: publication,
	};
}

/**
 * The mode of the source.
 *
 * The mode is a decision, so it is written down instead of guessed. An
 * explicit mode always wins: `off` turns the source off and `saas` keeps
 * the skill service of the harness in place.
 *
 * Without an explicit mode the graph is the source. The deployment reads
 * the shared graph, so a machine whose configuration is incomplete is a
 * machine whose graph is not configured yet - and the startup row says
 * which setting is missing instead of hiding the graph behind a mode
 * file. The standard setup therefore needs the endpoint and the credential
 * of the reader, and no `OMNIGRAPH_SOURCE_MODE` and no
 * `omnigraph-source-mode.txt`.
 */
export function readOmnigraphSourceMode(
	env: OmnigraphEnv = process.env,
	// The second argument is kept for one release: a caller that still
	// passes `saasConfigured` keeps compiling. The mode of the source is
	// decided by the configuration now, never by the skill service of the
	// harness.
	_options: { saasConfigured?: boolean } = {},
): OmnigraphSourceMode {
	const explicit = env.OMNIGRAPH_SOURCE_MODE?.trim().toLowerCase();
	if (explicit === "omnigraph" || explicit === "saas" || explicit === "off") {
		return explicit;
	}
	return "omnigraph";
}

/**
 * The settings that the resolved configuration is missing.
 *
 * The gap is read from the environment that the caller resolved - the
 * environment and the per-user files together - so the row names the
 * setting that is really missing and never asks a machine for a setting it
 * already has.
 *
 * The gap never carries the credential: only the fact that it is missing
 * is a fact of the configuration.
 */
export interface OmnigraphGap {
	/** The endpoint of the deployment is missing. */
	endpoint: boolean;
	/** The credential of the reader is missing. */
	credential: boolean;
}

/**
 * Read the gap of the resolved configuration.
 *
 * The environment that the caller passes has to be the resolved one: the
 * per-user files are read by `loadOmnigraphEnvironment`, which puts the
 * endpoint, the mode and the credential of the reader into the
 * environment. A caller that passes the raw `process.env` of a machine
 * that keeps its configuration in the per-user files reads a gap that the
 * machine does not have.
 */
export function readOmnigraphGap(
	env: OmnigraphEnv = process.env,
): OmnigraphGap {
	return {
		endpoint: !env.OMNIGRAPH_URL?.trim(),
		credential: !env.OMNIGRAPH_SKILLS_TOKEN?.trim(),
	};
}

/**
 * A number of the environment, or the default.
 *
 * A value that is not a number is ignored: a typo in the configuration
 * must not turn into a timeout of zero.
 */
function numberOf(raw: string | undefined, fallback: number): number {
	if (!raw) return fallback;
	const parsed = Number.parseInt(raw, 10);
	if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
	return parsed;
}

/**
 * A message that never carries the credential.
 *
 * The credential is removed from every message that leaves the process,
 * even when the server echoed it back.
 */
export function redactOmnigraphSecret(message: string, token?: string): string {
	let safe = message.replace(/bearer\s+\S+/gi, "bearer <redacted>");
	if (token && token.length >= 8) {
		safe = safe.split(token).join("<redacted>");
	}
	safe = safe.replace(/\s+/g, " ").trim();
	return safe.slice(0, 200);
}
