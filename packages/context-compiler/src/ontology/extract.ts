/**
 * Ontology Pilot - Extraction
 *
 * Runs the external Ontology Anything CLI under explicit bounds and turns its
 * `property_graph` output into the facts the pilot validates.
 *
 * The CLI is never discovered implicitly: the path is given by the caller,
 * the arguments are an explicit array, the schema mode is strict, the run is
 * offline, and the contract of the output is checked against the pinned
 * version before anything is admitted.
 */

import { existsSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";

import { runBounded } from "./bounded-process.js";

/** The upstream release the pilot is pinned to. */
export const PINNED_CLI = {
	name: "ontology-anything",
	version: "0.1.0",
	contract: "ontology-anything-property-graph",
	contractVersion: "1.2",
} as const;

/** The default location of the pinned binary on this machine. */
export const DEFAULT_CLI_PATH = "~/.pi-harness-runtime/pilot/ontology-anything/bin/ontology-anything";

/** The declared limits of one extraction run. */
export interface ExtractionLimits {
	/** Absolute deadline of the whole run, in milliseconds. */
	deadlineMs: number;
	/** Hard cap of the captured output of one CLI call, in bytes. */
	maxOutputBytes: number;
	/** Maximum number of input files of one run. */
	maxFiles: number;
	/** Maximum size of one input file, in bytes. */
	maxFileBytes: number;
	/** Number of CLI calls that run at the same time. The pilot runs one. */
	concurrency: number;
}

export const DEFAULT_LIMITS: ExtractionLimits = {
	deadlineMs: 60_000,
	maxOutputBytes: 8 * 1024 * 1024,
	maxFiles: 64,
	maxFileBytes: 2 * 1024 * 1024,
	concurrency: 1,
};

/** One provenance entry of the upstream contract. */
export interface GraphProvenance {
	modality?: string;
	char_start?: number;
	char_end?: number;
	evidence?: string;
	verified?: boolean;
	page?: number;
	[key: string]: unknown;
}

/** One entity of the upstream contract. */
export interface GraphEntity {
	id: string;
	type: string;
	properties: Record<string, unknown>;
	confidence?: number;
	status?: string;
	aliases?: string[];
	provenance?: GraphProvenance[];
	lineage?: Record<string, unknown>;
	[key: string]: unknown;
}

/** One relation of the upstream contract. */
export interface GraphRelation {
	id: string;
	type: string;
	source_id?: string;
	target_id?: string;
	properties?: Record<string, unknown>;
	confidence?: number;
	status?: string;
	provenance?: GraphProvenance[];
	lineage?: Record<string, unknown>;
	[key: string]: unknown;
}

/** One `property_graph` document of the upstream contract. */
export interface PropertyGraph {
	meta: Record<string, unknown> & {
		contract?: string;
		contract_version?: string;
	};
	schema?: Record<string, unknown>;
	entities: GraphEntity[];
	relations: GraphRelation[];
	held?: Array<Record<string, unknown>>;
	[key: string]: unknown;
}

/** Why an extraction did not produce facts. */
export type ExtractionFailureCode =
	| "missing_binary"
	| "version_mismatch"
	| "contract_mismatch"
	| "timeout"
	| "output_too_large"
	| "malformed_output"
	| "invalid_input"
	| "spawn_failed";

/** A failed extraction. */
export interface ExtractionFailure {
	status: "unavailable";
	code: ExtractionFailureCode;
	/** One short line that names the reason. */
	reason: string;
}

/** One extracted graph with the file it came from. */
export interface ExtractedGraph {
	/** Absolute path of the input file. */
	path: string;
	graph: PropertyGraph;
}

/** A successful extraction. */
export interface ExtractionSuccess {
	status: "ok";
	/** One graph per input file, in the order of the inputs. */
	graphs: ExtractedGraph[];
	/** The command that was run, for the report. */
	command: string[];
	durationMs: number;
	/** The version the CLI reported. */
	cliVersion: string;
}

/** The result of an extraction. */
export type ExtractionResult = ExtractionSuccess | ExtractionFailure;

/** What to extract. */
export interface ExtractionRequest {
	/** Absolute path of the CLI binary. */
	cliPath: string;
	/** Absolute path of the schema file. */
	schemaPath: string;
	/** Absolute paths of the input files. */
	inputs: string[];
	/** Root the inputs have to stay under. */
	root?: string;
	limits?: Partial<ExtractionLimits>;
	/** The environment of the CLI call. Nothing else is inherited. */
	env?: Record<string, string>;
}

/** The environment the CLI needs: a path, a home and a locale. */
export function minimalEnv(extra?: Record<string, string>): Record<string, string> {
	const env: Record<string, string> = {
		PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
		HOME: process.env.HOME ?? "/tmp",
		LANG: process.env.LANG ?? "C.UTF-8",
	};
	if (process.env.TMPDIR) env.TMPDIR = process.env.TMPDIR;
	for (const [key, value] of Object.entries(extra ?? {})) {
		env[key] = value;
	}
	return env;
}

/** Expand a leading `~` in a path. */
export function expandHome(path: string): string {
	if (path.startsWith("~/")) {
		const home = process.env.HOME ?? "/tmp";
		return resolve(home, path.slice(2));
	}
	return resolve(path);
}

/**
 * Check the inputs before a run starts.
 *
 * Every input has to exist, has to stay under the root and has to stay
 * inside the declared size limit.
 */
export function validateInputs(
	request: ExtractionRequest,
	limits: ExtractionLimits,
): { ok: true; inputs: string[] } | { ok: false; reason: string } {
	if (request.inputs.length === 0) {
		return { ok: false, reason: "no input files were given" };
	}
	if (request.inputs.length > limits.maxFiles) {
		return {
			ok: false,
		 reason: `${request.inputs.length} inputs exceed the limit of ${limits.maxFiles} files`,
		};
	}
	const realPaths: string[] = [];
	for (const input of request.inputs) {
		const absolute = resolve(input);
		if (!existsSync(absolute)) {
			return { ok: false, reason: `input file not found: ${absolute}` };
		}
		// The real path of the input decides: a symlink inside the root that
		// points out of the root is outside the root.
		let real: string;
		try {
			real = realpathSync(absolute);
		} catch {
			return {
				ok: false,
				reason: `the input cannot be resolved: ${absolute}`,
			};
		}
		if (!statSync(real).isFile()) {
			return { ok: false, reason: `input is not a file: ${absolute}` };
		}
		if (request.root) {
			const rootPath = resolve(request.root);
			if (!existsSync(rootPath)) {
				return {
					ok: false,
					reason: `the project root does not exist: ${rootPath}`,
				};
			}
			const root = realpathSync(rootPath);
			const rel = relative(root, real);
			if (rel.startsWith("..") || isAbsolute(rel)) {
				return {
					ok: false,
					reason: `input is outside the project root: ${absolute}`,
				};
			}
		}
		const size = statSync(real).size;
		if (size > limits.maxFileBytes) {
			return {
				ok: false,
				reason: `input exceeds the limit of ${limits.maxFileBytes} bytes: ${absolute}`,
			};
		}
		realPaths.push(real);
	}
	return { ok: true, inputs: realPaths };
}

/** The arguments of one CLI call. */
export function buildArgs(input: string, schemaPath: string): string[] {
	return [
		"extract",
		input,
		"--schema",
		schemaPath,
		"--offline",
		"-m",
		"strict",
		"-f",
		"property_graph",
	];
}

/** Read the version the CLI reports. */
export async function readCliVersion(
	cliPath: string,
	limits: ExtractionLimits,
	env: Record<string, string>,
): Promise<{ ok: true; version: string } | { ok: false; reason: string }> {
	const result = await runBounded(cliPath, ["--version"], {
		deadlineMs: Math.min(limits.deadlineMs, 10_000),
		maxOutputBytes: 4096,
		env,
	});
	if (result.timedOut) {
		return { ok: false, reason: "the CLI did not answer --version in time" };
	}
	if (result.exitCode !== 0) {
		return { ok: false, reason: "the CLI did not answer --version" };
	}
	const match = result.stdout.match(/(\d+\.\d+\.\d+)/);
	if (!match) {
		return { ok: false, reason: "the CLI reported no version" };
	}
	return { ok: true, version: match[1] ?? "" };
}

/** Parse one `property_graph` document and check its contract. */
export function parseGraph(
	raw: string,
): { ok: true; graph: PropertyGraph } | { ok: false; reason: string } {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		return { ok: false, reason: `the CLI output is not JSON: ${detail}` };
	}
	if (typeof parsed !== "object" || parsed === null) {
		return { ok: false, reason: "the CLI output is not a graph document" };
	}
	const graph = parsed as PropertyGraph;
	if (!graph.meta || typeof graph.meta !== "object") {
		return { ok: false, reason: "the CLI output has no meta section" };
	}
	if (graph.meta.contract !== PINNED_CLI.contract) {
		return {
			ok: false,
			reason: `unexpected contract: ${String(graph.meta.contract)}`,
		};
	}
	if (graph.meta.contract_version !== PINNED_CLI.contractVersion) {
		return {
			ok: false,
			reason: `unexpected contract version: ${String(graph.meta.contract_version)}`,
		};
	}
	if (!Array.isArray(graph.entities) || !Array.isArray(graph.relations)) {
		return { ok: false, reason: "the CLI output has no entities or relations" };
	}
	return { ok: true, graph };
}

/**
 * Extract the facts of the given files.
 *
 * The run never throws: a missing binary, a version or contract mismatch, a
 * timeout and malformed output are all reported as a short reason.
 */
export async function extractFacts(
	request: ExtractionRequest,
): Promise<ExtractionResult> {
	const limits: ExtractionLimits = { ...DEFAULT_LIMITS, ...request.limits };
	const cliPath = expandHome(request.cliPath);

	if (!existsSync(cliPath)) {
		return {
			status: "unavailable",
			code: "missing_binary",
			reason: `the CLI is not at ${cliPath}`,
		};
	}
	if (!existsSync(request.schemaPath)) {
		return {
			status: "unavailable",
			code: "invalid_input",
			reason: `the schema is not at ${request.schemaPath}`,
		};
	}

	const validated = validateInputs(request, limits);
	if (!validated.ok) {
		return {
			status: "unavailable",
			code: "invalid_input",
			reason: validated.reason,
		};
	}

	const env = minimalEnv(request.env);
	const version = await readCliVersion(cliPath, limits, env);
	if (!version.ok) {
		return {
			status: "unavailable",
			code: "spawn_failed",
			reason: version.reason,
		};
	}
	if (version.version !== PINNED_CLI.version) {
		return {
			status: "unavailable",
			code: "version_mismatch",
			reason: `the CLI reports ${version.version}, the pilot is pinned to ${PINNED_CLI.version}`,
		};
	}

	const deadline = Date.now() + limits.deadlineMs;
	const graphs: ExtractedGraph[] = [];
	let lastArgs: string[] = [];

	for (const input of validated.inputs) {
		const remaining = deadline - Date.now();
		if (remaining <= 0) {
			return {
				status: "unavailable",
				code: "timeout",
				reason: `the run passed its deadline of ${limits.deadlineMs} ms`,
			};
		}
		const args = buildArgs(input, request.schemaPath);
		const result = await runBounded(cliPath, args, {
			deadlineMs: remaining,
			maxOutputBytes: limits.maxOutputBytes,
			env,
		});
		lastArgs = args;

		if (result.timedOut) {
			return {
				status: "unavailable",
				code: "timeout",
				reason: `the CLI did not finish ${input} before the deadline`,
			};
		}
		if (result.droppedBytes > 0) {
			return {
				status: "unavailable",
				code: "output_too_large",
				reason: `the CLI wrote more than ${limits.maxOutputBytes} bytes for ${input}`,
			};
		}
		if (result.exitCode !== 0) {
			return {
				status: "unavailable",
				code: "malformed_output",
				reason: `the CLI failed on ${input} with exit code ${String(result.exitCode)}${stderrExcerpt(result.stderr)}`,
			};
		}
		const parsed = parseGraph(result.stdout);
		if (!parsed.ok) {
			return {
				status: "unavailable",
				code:
					parsed.reason.startsWith("unexpected contract")
						? "contract_mismatch"
						: "malformed_output",
				reason: `${parsed.reason}${stderrExcerpt(result.stderr)}`,
			};
		}
		graphs.push({ path: input, graph: parsed.graph });
	}

	return {
		status: "ok",
		graphs,
		command: [cliPath, ...lastArgs],
		durationMs: limits.deadlineMs - Math.max(0, deadline - Date.now()),
		cliVersion: version.version,
	};
}

/** The first line of the stderr of the CLI, for the reason of a failure. */
function stderrExcerpt(stderr: string): string {
	const firstLine = stderr
		.split("\n")
		.find((line) => line.trim().length > 0);
	if (!firstLine) return "";
	return `: ${firstLine.trim().slice(0, 160)}`;
}
