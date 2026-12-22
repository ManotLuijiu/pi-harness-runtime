/**
 * The startup of the OmniGraph source.
 *
 * The source is optional: a machine without it works exactly as before.
 * Every machine gets a row in the startup summary, next to the other
 * services (Qdrant, Honcho): the row names the endpoint of the graph
 * when the graph is read, and it names the way to configure the graph
 * when it is not - so the user sees both which graph the machine reads
 * from and how the graph is turned on.
 *
 * The registration is synchronous and does not wait for the network: the
 * discovery of the skills of the graph must not depend on the state of
 * another service. The row is placed later, next to the row of Qdrant,
 * so the two stay together in the panel.
 *
 * The row never claims more than it knows: it says "ready" only after the
 * graph answered, and it never prints the credential.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import type { HarnessStatus } from "../../harness-startup-status.ts";
import {
	QdrantSkillIndex,
	readVectorIndexConfig,
} from "../skill-vector-index.ts";
import {
	type OmnigraphConfig,
	type OmnigraphEnv,
	cacheNamespace,
	readOmnigraphConfig,
	readOmnigraphGap,
	readOmnigraphSourceMode,
} from "./config.ts";
import {
	type OmnigraphCatalogReport,
	registerOmnigraphSkills,
} from "./registration.ts";
import {
	GitCheckoutResourceFetcher,
	type OmnigraphResourceFetcher,
} from "./resources.ts";
import { OmnigraphSkillSource } from "./source.ts";

/** The options of the startup of the source. */
export interface OmnigraphStartupOptions {
	/**
	 * Put the row of the source next to another row.
	 *
	 * The anchor is a row that exists ("Qdrant", "Honcho"). A row that
	 * does not exist yet is not waited for: the row of the source goes to
	 * the end of the summary, and it is moved next to the anchor as soon
	 * as the anchor is there.
	 */
	insert: (
		anchor: string,
		label: string,
		text: string,
		status: HarnessStatus,
		details?: string[],
	) => void;
	/** The logger of the harness. */
	log: (message: string) => void;
	/** Whether the skill service of the harness is configured. */
	saasConfigured: boolean;
	/** The environment of the process. */
	env?: OmnigraphEnv;
	/** The mechanism that reads the supporting files of a skill. */
	fetcher?: OmnigraphResourceFetcher;
	/** The revision of the publication that is approved. */
	approvedRevision?: string;
	/** The function that performs the request. A test injects one. */
	fetchImpl?: typeof fetch;
	/**
	 * The embedding of a query for the vector index.
	 *
	 * The production uses the embedder of the package, which needs a
	 * provider key. A test injects one, so the retrieval of the graph can
	 * be driven without a provider.
	 */
	embed?: (text: string) => Promise<number[]>;
}

/**
 * The startup of the source.
 *
 * The handle is what the caller keeps: it places the row of the graph
 * next to the row of another service, and it holds the first read of
 * the catalog.
 */
export interface OmnigraphStartup {
	/** Put (or move) the row of the graph next to the row of a service. */
	placeRow: (anchor?: string) => void;
	/** The first read of the catalog of the graph. */
	ready: Promise<OmnigraphCatalogReport>;
}

/**
 * The credential of the reader.
 *
 * The environment wins over the key file: the environment is the explicit
 * override of a session. The key file is the per-user default, beside the
 * other credentials of the machine.
 */
export function loadOmnigraphToken(
	env: OmnigraphEnv = process.env,
): string | undefined {
	const fromEnv = env.OMNIGRAPH_SKILLS_TOKEN?.trim();
	if (fromEnv) return fromEnv;
	const home = env.HOME ?? process.env.HOME;
	if (!home) return undefined;
	const file = join(
		home,
		".pi-harness-runtime",
		"keys",
		"omnigraph-skills-token.txt",
	);
	if (!existsSync(file)) return undefined;
	try {
		return readFileSync(file, "utf8").trim() || undefined;
	} catch {
		return undefined;
	}
}

/** Resolve per-user files without changing the process environment. */
export function loadOmnigraphEnvironment(
	env: OmnigraphEnv = process.env,
): OmnigraphEnv {
	const resolved: OmnigraphEnv = { ...env };
	const home = env.HOME ?? process.env.HOME;
	for (const [key, name] of [
		["OMNIGRAPH_URL", "omnigraph-url.txt"],
		["OMNIGRAPH_SOURCE_MODE", "omnigraph-source-mode.txt"],
	] as const) {
		// An explicit environment setting, including off, takes precedence.
		if (resolved[key]?.trim() || !home) continue;
		try {
			const value = readFileSync(join(home, ".pi-harness-runtime", "keys", name), "utf8").trim();
			if (value) resolved[key] = value;
		} catch {
			// Missing or unreadable configuration stays absent.
		}
	}
	const token = loadOmnigraphToken(env);
	if (token) resolved.OMNIGRAPH_SKILLS_TOKEN = token;
	return resolved;
}

/**
 * Start the source of the graph and report it in the startup summary.
 *
 * The function does not wait for the network: the tools and the discovery
 * of the graph are registered before it returns.
 */
export function initOmnigraphSkills(
	pi: ExtensionAPI,
	options: OmnigraphStartupOptions,
): OmnigraphStartup {
	const env = options.env ?? process.env;
	const withToken = loadOmnigraphEnvironment(env);

	const mode = readOmnigraphSourceMode(withToken);
	if (mode === "off") {
		// The graph was turned off on purpose. The row is there anyway:
		// the user has to be able to see that the graph exists and how it
		// is configured, next to the other services (Qdrant, Honcho).
		return staticRow(options, offRow(withToken, options.saasConfigured));
	}

	const config = readOmnigraphConfig(withToken);
	if (!config) {
		// The gap is read from the resolved configuration: the row names
		// the setting that is really missing. The skill service of the
		// harness is the source only when the mode says so.
		if (mode === "saas") {
			return staticRow(options, saasRow(withToken, options.saasConfigured));
		}
		return staticRow(options, missingRow(withToken, options.saasConfigured));
	}

	if (mode === "saas") {
		// The skill service of the harness keeps the place. The graph is
		// configured next to it, and it does not take the place of the
		// service silently: the row says which source is the one.
		return staticRow(options, {
			text: "configured; the skill service of the harness is the source",
			status: "info",
			details: [
				`The graph is configured at ${config.url}`,
				"The source of the skills is the skill service of the harness",
				`How to change it: set OMNIGRAPH_SOURCE_MODE=omnigraph so the graph "${config.graph}" becomes the source`,
			],
		});
	}

	// The approval of the operator is resolved once, here: the option of
	// the caller wins over the environment, and the value that is found
	// is given to every path of the source. A configured approval that
	// is not passed on would only change the name of the cache, and the
	// skills of another revision would still load.
	const approvedRevision =
		options.approvedRevision?.trim() || config.approvedRevision;

	const sourceOptions: {
		config: OmnigraphConfig;
		approvedRevision?: string;
		fetchImpl?: typeof fetch;
	} = { config };
	if (approvedRevision) {
		sourceOptions.approvedRevision = approvedRevision;
	}
	if (options.fetchImpl) sourceOptions.fetchImpl = options.fetchImpl;
	const source = new OmnigraphSkillSource(sourceOptions);

	/** The last known state of the source. */
	let report: OmnigraphCatalogReport | undefined;

	/**
	 * The row of the graph.
	 *
	 * The row is placed next to the row of Qdrant, and it is moved there
	 * again when the state of the source changes.
	 */
	const placeRow = (anchor = "Qdrant"): void => {
		const row = rowOf(report, config);
		options.insert(anchor, "Omnigraph", row.text, row.status, row.details);
	};

	const registrationOptions: Parameters<typeof registerOmnigraphSkills>[1] = {
		config,
		source,
		log: options.log,
		onCatalog: (state) => {
			report = state;
			placeRow();
		},
	};
	if (approvedRevision) {
		registrationOptions.approvedRevision = approvedRevision;
	}
	applyVectorSearch(registrationOptions, {
		env: withToken,
		url: config.url,
		graph: config.graph,
		token: config.token,
		publication: approvedRevision,
		fetchImpl: options.fetchImpl,
		embed: options.embed,
		log: options.log,
	});
	if (options.fetcher) registrationOptions.fetcher = options.fetcher;
	else {
		// The checkout of the operator is the approved way to read the
		// files of a skill. Without it, the instructions of a skill are
		// readable and its files are not - and the tool says so.
		const checkout = env.OMNIGRAPH_SKILL_REPO_PATH?.trim();
		if (checkout && existsSync(checkout)) {
			registrationOptions.fetcher = new GitCheckoutResourceFetcher(checkout);
		}
	}
	const registration = registerOmnigraphSkills(pi, registrationOptions);

	return { placeRow, ready: registration.ready };
}

/**
 * The search of the vector index, when the index is configured.
 *
 * The index is optional: a machine without a cluster keeps the catalog of
 * the graph alone, and the status of the retrieval says so. The reader is
 * read-only, and the namespace of the scope is the one the retrieval uses,
 * so the hits of another scope can never enter a candidate.
 */
function applyVectorSearch(
	registration: Parameters<typeof registerOmnigraphSkills>[1],
	options: {
		env: OmnigraphEnv;
		url: string;
		graph: string;
		token: string;
		publication?: string;
		fetchImpl?: typeof fetch;
		embed?: (text: string) => Promise<number[]>;
		log: (message: string) => void;
	},
): void {
	const namespace = cacheNamespace({
		url: options.url,
		graph: options.graph,
		token: options.token,
		publication: options.publication,
	});
	const config = readVectorIndexConfig({
		env: options.env,
		namespace,
		graph: options.graph,
	});
	if (!config) return;
	const reader = new QdrantSkillIndex({
		config,
		embed: options.embed ?? createEmbedder(options.log),
		...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
		log: options.log,
	});
	registration.vectorSearch = (query, limit) => reader.search(query, limit);
}

/**
 * The embedding of a query for the vector index.
 *
 * The embedder of the package is resolved when the first search runs: a
 * machine without the package or without a key then fails the search with
 * a message that names the cause, instead of an index that silently finds
 * nothing.
 */
function createEmbedder(
	log: (message: string) => void,
): (text: string) => Promise<number[]> {
	return async (text: string) => {
		try {
			const { createEmbedding, getOpenAIApiKey } = await import(
				"../../packages/qdrant-skills/dist/embedder.js"
			);
			if (!getOpenAIApiKey()) {
				throw new Error("no embedding key is configured for the vector index");
			}
			return (await createEmbedding(text)).embedding;
		} catch (error) {
			log(
				`[pi-harness] The vector index could not embed its query: ${
					error instanceof Error ? error.message : String(error)
				}`,
			);
			throw error;
		}
	};
}

/**
 * The row of a machine whose graph is not configured.
 *
 * The graph is the source of a normal startup, so a machine that cannot
 * read it has a setting that is missing. The row names that setting: a
 * machine that has the credential of the reader is not told to set it
 * again, and a machine that has the endpoint is not told to set it
 * again.
 *
 * The credential itself is never named, and its value never leaves the
 * process.
 */
function missingRow(
	env: OmnigraphEnv,
	saasConfigured: boolean,
): { text: string; status: HarnessStatus; details: string[] } {
	const gap = readOmnigraphGap(env);
	const details: string[] = [];
	if (gap.endpoint) {
		details.push(
			"Omnigraph endpoint missing",
			"How to fix: set OMNIGRAPH_URL to the address of the graph, or write it into ~/.pi-harness-runtime/keys/omnigraph-url.txt",
		);
	} else {
		details.push(`The endpoint of the graph is set at ${env.OMNIGRAPH_URL?.trim()}`);
	}
	if (gap.credential) {
		details.push(
			"Omnigraph reader credential missing",
			"How to fix: set OMNIGRAPH_SKILLS_TOKEN to the credential of the reader, or write it into ~/.pi-harness-runtime/keys/omnigraph-skills-token.txt",
		);
	} else {
		details.push("The credential of the reader is set");
	}
	details.push(
		"Omnigraph is the source of the skills of this machine by default: no source mode file is needed",
		"How to turn it off: set OMNIGRAPH_SOURCE_MODE=off",
	);
	if (saasConfigured) {
		details.push("The skill service of the harness holds the skills meanwhile");
	}
	let text = "Omnigraph reader credential missing";
	if (gap.endpoint) {
		text = gap.credential
			? "Omnigraph endpoint and reader credential missing"
			: "Omnigraph endpoint missing";
	}
	return { text, status: "warn", details };
}

/**
 * The row of a machine that keeps the skill service of the harness.
 *
 * The mode says so on purpose, so the graph is not read here. The row is
 * an information: the machine works exactly as before, and the row says
 * how the graph is turned on.
 */
function saasRow(
	env: OmnigraphEnv,
	saasConfigured: boolean,
): { text: string; status: HarnessStatus; details: string[] } {
	const gap = readOmnigraphGap(env);
	const details = [
		"The skill service of the harness holds the skills",
		"The shared skill graph is not configured on this machine",
	];
	if (gap.endpoint) {
		details.push(
			"How to configure it: set OMNIGRAPH_URL to the address of the graph, or write it into ~/.pi-harness-runtime/keys/omnigraph-url.txt",
		);
	} else {
		details.push(`The endpoint of the graph is set at ${env.OMNIGRAPH_URL?.trim()}`);
	}
	if (gap.credential) {
		details.push(
			"How to configure it: set OMNIGRAPH_SKILLS_TOKEN to the credential of the reader, or write it into ~/.pi-harness-runtime/keys/omnigraph-skills-token.txt",
		);
	} else {
		details.push("The credential of the reader is set");
	}
	details.push(
		"The graph does not take the place of the service: set OMNIGRAPH_SOURCE_MODE=omnigraph, with the endpoint and the credential of the reader, to read the graph instead",
	);
	if (saasConfigured) {
		details.push("The skill service of the harness holds the skills meanwhile");
	}
	return {
		text: "not configured; the skill service of the harness is the source",
		status: "info",
		details,
	};
}

/**
 * A row that does not change.
 *
 * The row is placed next to the anchor of the services (Qdrant), and it
 * is placed there again when the anchor appears: a row that was written
 * before the row of Qdrant existed would otherwise stay at the end of
 * the summary, away from the services it belongs to.
 */
function staticRow(
	options: OmnigraphStartupOptions,
	row: { text: string; status: HarnessStatus; details?: string[] },
): OmnigraphStartup {
	const placeRow = (anchor = "Qdrant"): void => {
		options.insert(anchor, "Omnigraph", row.text, row.status, row.details);
	};
	placeRow();
	return {
		placeRow,
		ready: Promise.resolve({ state: "unknown", count: 0 }),
	};
}

/**
 * A row of a machine that does not read the graph.
 *
 * The user turned the source off on purpose, so the row is an
 * information, not a warning: the machine works exactly as before. The
 * row names what is already set and what is missing, and it names the
 * way back - without asking for a value that is already there.
 */
function offRow(
	env: OmnigraphEnv,
	saasConfigured: boolean,
): { text: string; status: HarnessStatus; details: string[] } {
	const gap = readOmnigraphGap(env);
	const details = [
		"The OmniGraph source is turned off in the configuration",
		gap.endpoint
			? "How to configure it: set OMNIGRAPH_URL or write the address into ~/.pi-harness-runtime/keys/omnigraph-url.txt"
			: `The endpoint of the graph is set at ${env.OMNIGRAPH_URL?.trim()}`,
		gap.credential
			? "How to configure it: set OMNIGRAPH_SKILLS_TOKEN to the credential of the reader, or write the credential into ~/.pi-harness-runtime/keys/omnigraph-skills-token.txt"
			: "The credential of the reader is set",
		"How to turn it on again: set OMNIGRAPH_SOURCE_MODE=omnigraph, or remove the mode from ~/.pi-harness-runtime/keys/omnigraph-source-mode.txt",
	];
	if (saasConfigured) {
		details.push("The skill service of the harness holds the skills meanwhile");
	}
	return {
		text: "disabled; the shared skill graph is not read",
		status: "info",
		details,
	};
}

/**
 * The row of the source, in the state it is in.
 */
export function rowOf(
	report: OmnigraphCatalogReport | undefined,
	config: OmnigraphConfig,
): { text: string; status: HarnessStatus; details: string[] } {
	if (!report || report.state === "unknown") {
		return {
			text: `connecting (${config.url})`,
			status: "wait",
			details: [`The graph "${config.graph}" is read for the first time.`],
		};
	}
	if (report.state === "denied") {
		return {
			text: `not ready (${config.url})`,
			status: "warn",
			details: [
				`The graph "${config.graph}" refused the read: ${report.error ?? "the credential was refused"}.`,
				"How to fix: check that the credential of the reader is valid for this graph.",
			],
		};
	}
	if (report.state === "unavailable") {
		return {
			text: `not ready (${config.url})`,
			status: "warn",
			details: [
				`The graph "${config.graph}" could not be reached: ${report.error ?? "unknown reason"}.`,
				report.count
					? `The catalog of the last verified read is used (${report.count} skill(s)).`
					: "There is no verified catalog on this machine yet.",
				"How to fix: check that the endpoint is reachable, then reload Pi.",
			],
		};
	}
	if (report.state === "empty") {
		return {
			text: `ready (${config.url})`,
			status: "ok",
			details: [`The graph "${config.graph}" holds no skill`],
		};
	}
	return {
		text: `ready (${config.url})`,
		status: "ok",
		details: [
			`The graph "${config.graph}" holds ${report.count} skill(s)`,
			"A skill of the graph is found with the command /skill:<name>",
			"A skill of the graph is read with the tool remote_skill_load",
			"The skills of the graph are listed with the command /remote-skills",
		],
	};
}
