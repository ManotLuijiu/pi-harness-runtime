/**
 * The scoped write path of the shared skill graph.
 *
 * The graph of the operator may be read and it may be written, but the
 * two are different abilities with different credentials. This module
 * is the write half:
 *
 *   - the draft writer creates and updates a draft in its own private
 *     namespace,
 *   - the publisher promotes a reviewed revision into the published
 *     namespace,
 *   - the reader never reaches this module, because a reader has no
 *     scope that may mutate.
 *
 * Two rules of the plan shape the module:
 *
 *   1. The route of a mutation is configuration, not a constant of this
 *      repository. The endpoint of the deployed graph and its write API
 *      belong to the operator, so the route is read from the
 *      environment or from a key file. Without a configured route the
 *      client does not guess one: it reports that the scoped write is
 *      not supported, and the caller stages the draft locally.
 *   2. A mutation carries a canonical skill id, a revision, the
 *      expected parent, an idempotency key and the provenance. A retry
 *      after a lost acknowledgement therefore writes the same revision
 *      instead of a second one, and a concurrent change is a conflict
 *      instead of an overwrite.
 */

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
	OMNIGRAPH_LOOKUP_QUERY,
	type OmnigraphEnv,
} from "./config.ts";
import {
	assertMayWrite,
	mayMutate,
	OMNIGRAPH_DRAFT_PREFIX,
	type OmnigraphIdentity,
} from "./permissions.ts";
import { omnigraphQuery, type OmnigraphRow } from "./transport.ts";

/** What the server answered to a mutation. */
export type OmnigraphWriteOutcome =
	/** The revision was accepted. */
	| "written"
	/** The expected parent is not the current revision. */
	| "conflict"
	/** The identity has no scope for this mutation. */
	| "denied"
	/** The server has no such route, so the scoped write is unknown. */
	| "unsupported"
	/** The server could not be reached. */
	| "unavailable"
	/** The answer of the server is not understood. */
	| "invalid";

/** One revision that is written into the graph. */
export interface OmnigraphRevisionRequest {
	/** The canonical id of the skill. */
	skillId: string;
	/** The namespace the revision belongs to. */
	namespace: string;
	/** The state of the revision. */
	state: "draft" | "published";
	/** The title of the skill. */
	title: string;
	/** The bounded summary of the skill. */
	summary: string;
	/** The instructions of the skill. */
	body: string;
	/** The restricted references of the evidence of the revision. */
	provenance: string[];
	/** The revision that the writer expects to be the parent. */
	parentRevision?: string;
}

/** The options of one mutation. */
export interface OmnigraphWriteOptions {
	/** The base address of the server. */
	url: string;
	/** The graph that holds the skills. */
	graph: string;
	/** The route of the mutation, relative to the address. */
	writePath: string;
	/** The identity that performs the mutation. */
	identity: OmnigraphIdentity;
	/** How long the mutation may take, in milliseconds. */
	timeoutMs?: number;
	/** The function that performs the request. A test injects one. */
	fetchImpl?: typeof fetch;
}

/** The answer of the server to a mutation. */
export interface OmnigraphWriteResult {
	/** What the server answered. */
	outcome: OmnigraphWriteOutcome;
	/** The revision that the server acknowledged. */
	revision?: string;
	/** The hash that the server acknowledged. */
	hash?: string;
	/** True when the server had the revision already. */
	duplicate?: boolean;
	/** The reason of a refusal, without a credential. */
	error?: string;
}

/** The default timeout of a mutation, in milliseconds. */
const DEFAULT_WRITE_TIMEOUT_MS = 15_000;

/**
 * The route of a mutation.
 *
 * The route is configuration of the operator, so it is validated before
 * it is used: a route that leaves the server or that carries a query of
 * its own is refused instead of being sent.
 */
export function omnigraphWriteUrl(url: string, writePath: string): string {
	const path = writePath.trim().replace(/^\/+/, "");
	if (!path) throw new Error("the route of the mutation is empty");
	if (path.includes("..") || path.includes("?") || path.includes("#")) {
		throw new Error("the route of the mutation is not a plain path");
	}
	return `${url.replace(/\/+$/, "")}/${path}`;
}

/**
 * The route of the mutation, as it is configured.
 *
 * The environment wins over the key file, like every other setting of
 * the machine. Without a route the scoped write is not supported, and
 * the client says so instead of guessing a route.
 */
export function loadOmnigraphWritePath(
	env: OmnigraphEnv = process.env,
): string | undefined {
	const fromEnv = env.OMNIGRAPH_WRITE_PATH?.trim();
	if (fromEnv) return fromEnv;
	const home = env.HOME ?? process.env.HOME;
	if (!home) return undefined;
	const file = join(
		home,
		".pi-harness-runtime",
		"keys",
		"omnigraph-write-path.txt",
	);
	if (!existsSync(file)) return undefined;
	try {
		return readFileSync(file, "utf8").trim() || undefined;
	} catch {
		return undefined;
	}
}

/**
 * The revision of a body.
 *
 * The revision is the hash of the content of the skill, so the same
 * content always has the same revision and a changed content never
 * reuses one.
 */
export function revisionOf(request: OmnigraphRevisionRequest): string {
	const canonical = [
		request.skillId,
		request.namespace,
		request.state,
		request.title,
		request.summary,
		request.body,
	].join("\x00");
	return createHash("sha256").update(canonical, "utf8").digest("hex");
}

/**
 * The idempotency key of a mutation.
 *
 * The key is derived from the content, so a retry after a lost
 * acknowledgement carries the same key and the server can answer that
 * it has the revision already.
 */
export function idempotencyKeyOf(
	request: OmnigraphRevisionRequest,
	revision: string,
): string {
	const canonical = [
		request.skillId,
		request.namespace,
		request.state,
		request.parentRevision ?? "",
		revision,
	].join("\x00");
	return createHash("sha256").update(canonical, "utf8").digest("hex");
}

/** The writes of one skill, so two agents never write it at once. */
const serial = new Map<string, Promise<unknown>>();

/**
 * Write one revision into the graph.
 *
 * The scope of the identity is checked before the request is built: a
 * reader never sends a mutation, and a draft writer never writes outside
 * its own namespace.
 */
export async function writeRevision(
	request: OmnigraphRevisionRequest,
	options: OmnigraphWriteOptions,
): Promise<OmnigraphWriteResult> {
	if (!mayMutate(options.identity)) {
		return {
			outcome: "denied",
			error: "the identity of the graph is read-only",
		};
	}
	try {
		assertMayWrite(options.identity, request.namespace);
	} catch (error) {
		return {
			outcome: "denied",
			error: error instanceof Error ? error.message : "refused",
		};
	}
	// The namespace decides the state of the revision: a caller may not
	// publish a draft into the published namespace, and it may not stage a
	// published revision inside its own draft namespace.
	const normalized: OmnigraphRevisionRequest = {
		...request,
		state: stateOfNamespace(request.namespace),
	};
	const revision = revisionOf(normalized);
	const key = idempotencyKeyOf(normalized, revision);
	const route = omnigraphWriteUrl(options.url, options.writePath);
	const lock = `${normalized.namespace}:${normalized.skillId}`;
	const previous = serial.get(lock) ?? Promise.resolve();
	const run = previous
		.catch(() => undefined)
		.then(() => sendRevision(route, normalized, revision, key, options));
	serial.set(lock, run);
	try {
		return await run;
	} finally {
		if (serial.get(lock) === run) serial.delete(lock);
	}
}

/**
 * The state of a revision, as its namespace decides it.
 *
 * The namespace is the place of the revision, so the state follows it: a
 * revision in a draft namespace is a draft and a revision in the
 * published namespace is published.
 */
export function stateOfNamespace(namespace: string): "draft" | "published" {
	return namespace.startsWith(OMNIGRAPH_DRAFT_PREFIX) ? "draft" : "published";
}

/** The request of one mutation. */
async function sendRevision(
	route: string,
	request: OmnigraphRevisionRequest,
	revision: string,
	key: string,
	options: OmnigraphWriteOptions,
): Promise<OmnigraphWriteResult> {
	const fetchImpl = options.fetchImpl ?? fetch;
	const controller = new AbortController();
	const timer = setTimeout(
		() => controller.abort(),
		options.timeoutMs ?? DEFAULT_WRITE_TIMEOUT_MS,
	);
	try {
		const response = await fetchImpl(route, {
			method: "POST",
			headers: {
				authorization: `Bearer ${options.identity.token}`,
				"content-type": "application/json",
				accept: "application/json",
				"idempotency-key": key,
			},
			body: JSON.stringify({
				graph: options.graph,
				skillId: request.skillId,
				namespace: request.namespace,
				state: request.state,
				title: request.title,
				summary: request.summary,
				body: request.body,
				provenance: request.provenance,
				revision,
				parentRevision: request.parentRevision,
				idempotencyKey: key,
			}),
			signal: controller.signal,
		});
		if (!response.ok) return outcomeOfStatus(response.status);
		return outcomeOfBody(await response.text(), revision);
	} catch {
		return {
			outcome: "unavailable",
			error: "the server could not be reached",
		};
	} finally {
		clearTimeout(timer);
	}
}

/** The outcome of a status of the server. */
function outcomeOfStatus(status: number): OmnigraphWriteResult {
	if (status === 409) {
		return {
			outcome: "conflict",
			error: "the expected parent is not the current revision",
		};
	}
	if (status === 401 || status === 403) {
		return {
			outcome: "denied",
			error: `the server refused the write (status ${status})`,
		};
	}
	if (status === 404 || status === 405 || status === 501) {
		return {
			outcome: "unsupported",
			error: `the server has no route for the write (status ${status})`,
		};
	}
	if (status === 408 || status === 429 || status >= 500) {
		return {
			outcome: "unavailable",
			error: `the server could not answer the write (status ${status})`,
		};
	}
	return {
		outcome: "invalid",
		error: `the server refused the write (status ${status})`,
	};
}

/** The outcome of the body of an accepted write. */
function outcomeOfBody(
	text: string,
	revision: string,
): OmnigraphWriteResult {
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		// An empty body is a valid answer of a server that writes nothing
		// back. The read-back is what proves the revision.
		return { outcome: "written", revision };
	}
	if (!parsed || typeof parsed !== "object") {
		return { outcome: "written", revision };
	}
	const body = parsed as Record<string, unknown>;
	const answered = typeof body.revision === "string" ? body.revision : revision;
	return {
		outcome: "written",
		revision: answered,
		hash: typeof body.hash === "string" ? body.hash : undefined,
		duplicate: body.duplicate === true,
	};
}

/**
 * Read a revision back from the graph.
 *
 * The read-back is the proof of a write: a server that accepted a
 * revision without a readable answer has not proved anything, so the
 * caller keeps the revision unconfirmed.
 */
export async function readBackRevision(
	options: {
		url: string;
		graph: string;
		identity: OmnigraphIdentity;
		skillId: string;
		namespace: string;
		revision: string;
		timeoutMs?: number;
		fetchImpl?: typeof fetch;
	},
): Promise<{ confirmed: boolean; revision?: string; reason?: string }> {
	try {
		const result = await omnigraphQuery({
			url: options.url,
			graph: options.graph,
			query: OMNIGRAPH_LOOKUP_QUERY,
			params: {
				id: options.skillId,
				namespace: options.namespace,
				revision: options.revision,
			},
			token: options.identity.token,
			apiVersion: "0.14",
			timeoutMs: options.timeoutMs ?? DEFAULT_WRITE_TIMEOUT_MS,
			fetchImpl: options.fetchImpl,
		});
		if (!result.rows?.length) {
			return {
				confirmed: false,
				reason: "the server holds no revision of this skill",
			};
		}
		const row = result.rows[0] as OmnigraphRow | undefined;
		const revision = revisionOfRow(row);
		if (!revision) {
			return {
				confirmed: false,
				reason: "the answer of the server holds no revision",
			};
		}
		if (revision !== options.revision) {
			return {
				confirmed: false,
				reason: "the server returned another revision",
			};
		}
		return { confirmed: true, revision };
	} catch (error) {
		return {
			confirmed: false,
			reason: error instanceof Error ? error.message : "the read failed",
		};
	}
}

/** The revision of a row of the answer of the server. */
function revisionOfRow(row: OmnigraphRow | undefined): string | undefined {
	if (!row) return undefined;
	if (Array.isArray(row)) {
		for (const cell of row) {
			if (typeof cell === "string" && /^[0-9a-f]{16,}$/.test(cell)) {
				return cell;
			}
		}
		return undefined;
	}
	const value = (row as Record<string, unknown>).revision;
	return typeof value === "string" ? value : undefined;
}
