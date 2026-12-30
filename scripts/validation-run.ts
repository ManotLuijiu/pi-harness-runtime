#!/usr/bin/env bun
/**
 * Record a validation run in the validation ledger.
 *
 * The harness never runs the tests itself, so the ledger is written by whoever
 * knows the result. This CLI is the tool the agent uses, and it works in two
 * steps:
 *
 * ```bash
 * # 1. capture the candidate of the workspace BEFORE the test runs
 * bun scripts/validation-run.ts --capture --workspace . --out /tmp/candidate.json
 *
 * # 2. run the tests
 * bun test tests/full
 *
 * # 3. record the run with the candidate that ran
 * bun scripts/validation-run.ts --item 12 --tier full --status passed --duration 41m \
 *   --candidate /tmp/candidate.json
 * ```
 *
 * A run says that the tests were green, but not on which code. The digest
 * closes that gap: it names the content of the files of the scope, and the
 * same function computes it again later. Two digests that are equal mean
 * that the code did not change between the two moments.
 *
 * The digest of a run is therefore the digest of the candidate that ran, and
 * not the digest of the worktree at the moment of the record. A digest taken
 * after the test would credit the result to a code that was changed while
 * the test ran, and the later comparison with the code of the moment would
 * not see the change. A run that passed and names no candidate is refused: a
 * green result without the code it measured says nothing about the code.
 *
 * The workspace under test is named by the caller: the scope of the code and
 * the paths of the scope resolve against that workspace, not against the
 * checkout of this script. A path outside of the workspace is refused and
 * named, so a scope that is smaller than it looks never becomes a digest.
 *
 * The ledger is plain NDJSON under `~/.pi-harness-runtime/logs/`, so it can be
 * inspected with `tail` or `jq`. Every record is also mirrored into the
 * central logging pipeline (R2 / webhook).
 */

import { ValidationLedger, parseDurationMs } from "../packages/jev-judge/dist/index.js";
import { centralInfo, initCentralLogging } from "../packages/logging/dist/index.js";
import { changedPathsOfRepository, codeScopeOfPaths } from "../harness/code-digest.ts";
import { readTaskIdentity } from "../harness/agent-communication/review/task-identity.ts";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";

interface CliOptions {
	itemId?: number;
	tier?: "fast" | "full";
	status?: "passed" | "failed" | "timeout" | "error" | "skipped";
	durationMs?: number;
	datasetSize?: number;
	exitCode?: number;
	note?: string;
	command?: string;
	label?: string;
	subject?: string;
	codeDigest?: string;
	codePaths?: string[];
	workspace?: string;
	sessionId?: string;
	workflowId?: string;
	capture: boolean;
	out?: string;
	candidate?: string;
}

const USAGE = `Usage: bun scripts/validation-run.ts --item <id> --tier <fast|full> --status <passed|failed|timeout|error|skipped> [options] [-- <command>]
       bun scripts/validation-run.ts --capture [--out <file>] [options]

Options:
  --item <id>        Todo item id the run belongs to
  --tier <kind>      fast | full
  --status <state>   passed | failed | timeout | error | skipped
  --duration <dur>   Duration of the run (e.g. 18s, 40m, 1h30m)
  --dataset <n>      Number of records the tier exercised
  --exit <code>      Exit code of the command
  --note <text>      Free-form note
  --command <cmd>    The command that was executed
  --label <text>     Human label of the tier
  --subject <text>   Subject of the todo item
  --workspace <dir>  The workspace under test (default: the current directory)
  --session <id>     The session that runs the tier (default: the published identity)
  --workflow <id>    The workflow the task belongs to (default: the published identity)
  --capture          Capture the candidate of the workspace and stop
  --out <file>       Where the capture is written (with --capture)
  --candidate <file> The capture of the candidate that ran (with a record)
  --code-path <p>    File of the scope of the code (repeatable)
  --code-digest <d>  Digest of the code, when it was computed elsewhere
  --help             Show this help

A run that passed and names no candidate is refused: capture the code before
the test with --capture and name it with --candidate.

A run that passed and names no identity is refused as well. The ledger of the
runs is shared by every session of the machine, and the ids of the items are
session-local: a run is evidence of the work of a task only when it names the
workspace, the session and the workflow it belongs to. The harness publishes
the identity of its task; --session and --workflow name it by hand when the
harness did not publish it.
`;

/**
 * The capture of a candidate: the digest of the code that ran.
 */
interface CandidateCapture {
	/** The version of the format of the capture. */
	schema: 1;
	/** The workspace the candidate was taken in. */
	workspace: string;
	/** The files the digest was taken over. */
	files: string[];
	/** The digest of the code. */
	digest: string;
	/** When the candidate was captured. */
	capturedAt: string;
}

/**
 * The exit code of a refusal: the run was not recorded.
 */
const EXIT_REFUSED = 3;

function parseArgs(argv: string[]): CliOptions | null {
	const options: CliOptions = { capture: false };
	const positional: string[] = [];
	let index = 0;

	const readValue = (flag: string): string | undefined => {
		const value = argv[index + 1];
		if (value === undefined || value.startsWith("--")) return undefined;
		index++;
		return value;
	};

	while (index < argv.length) {
		const arg = argv[index];
		switch (arg) {
			case "--help":
			case "-h":
				return null;
			case "--item": {
				const value = readValue(arg);
				const parsed = value === undefined ? NaN : Number(value);
				if (Number.isFinite(parsed)) options.itemId = parsed;
				break;
			}
			case "--tier": {
				const value = readValue(arg);
				if (value === "fast" || value === "full") options.tier = value;
				break;
			}
			case "--status": {
				const value = readValue(arg);
				if (
					value === "passed" ||
					value === "failed" ||
					value === "timeout" ||
					value === "error" ||
					value === "skipped"
				) {
					options.status = value;
				}
				break;
			}
			case "--duration": {
				const value = readValue(arg);
				const parsed = value === undefined ? undefined : parseDurationMs(value);
				if (parsed !== undefined) options.durationMs = parsed;
				break;
			}
			case "--dataset": {
				const value = readValue(arg);
				const parsed = value === undefined ? NaN : Number(value);
				if (Number.isFinite(parsed)) options.datasetSize = parsed;
				break;
			}
			case "--exit": {
				const value = readValue(arg);
				const parsed = value === undefined ? NaN : Number(value);
				if (Number.isFinite(parsed)) options.exitCode = parsed;
				break;
			}
			case "--note": {
				const value = readValue(arg);
				if (value !== undefined) options.note = value;
				break;
			}
			case "--command": {
				const value = readValue(arg);
				if (value !== undefined) options.command = value;
				break;
			}
			case "--label": {
				const value = readValue(arg);
				if (value !== undefined) options.label = value;
				break;
			}
		 case "--subject": {
				const value = readValue(arg);
				if (value !== undefined) options.subject = value;
				break;
			}
			case "--workspace": {
				const value = readValue(arg);
				if (value !== undefined) options.workspace = value;
				break;
			}
			case "--session": {
				const value = readValue(arg);
				if (value !== undefined) options.sessionId = value;
				break;
			}
			case "--workflow": {
				const value = readValue(arg);
				if (value !== undefined) options.workflowId = value;
				break;
			}
			case "--capture":
				options.capture = true;
				break;
			case "--out": {
				const value = readValue(arg);
				if (value !== undefined) options.out = value;
				break;
			}
			case "--candidate": {
				const value = readValue(arg);
				if (value !== undefined) options.candidate = value;
				break;
			}
			case "--code-path": {
				const value = readValue(arg);
				if (value !== undefined) options.codePaths = [...(options.codePaths ?? []), value];
				break;
			}
			case "--code-digest": {
				const value = readValue(arg);
				if (value !== undefined) options.codeDigest = value;
				break;
			}
			case "--":
				positional.push(...argv.slice(index + 1));
				index = argv.length;
				break;
			default:
				positional.push(arg);
				break;
		}
		index++;
	}

	if (positional.length > 0 && options.command === undefined) {
		options.command = positional.join(" ");
	}
	return options;
}

/**
 * The canonical path of a workspace.
 *
 * The path of the session is canonical, so the digest of the code of a
 * workspace is the digest of the same directory however it is named.
 */
function canonicalWorkspace(path: string): string {
	const value = path.trim();
	if (value.length === 0) return process.cwd();
	try {
		return realpathSync(value);
	} catch {
		return value;
	}
}

/**
 * The workspace under test.
 *
 * The caller names it: the flag first, then the environment, then the
 * directory the command runs in.
 */
function workspaceOf(options: CliOptions): string {
	const named = options.workspace ?? process.env.PI_VALIDATION_WORKSPACE;
	return canonicalWorkspace(named && named.length > 0 ? named : process.cwd());
}

/**
 * The identity of the run: the session that ran the tier and the workflow
 * the task belongs to.
 *
 * The caller names them, the environment names them, and the harness
 * publishes them for the workspace of the run. The published identity of
 * another workspace is never read.
 */
function identityOf(
	options: CliOptions,
	workspace: string,
): { sessionId?: string; workflowId?: string } {
	const published = readTaskIdentity(workspace);
	const session =
		options.sessionId ?? process.env.PI_VALIDATION_SESSION ?? published?.sessionId;
	const workflow =
		options.workflowId ?? process.env.PI_VALIDATION_WORKFLOW ?? published?.workflowId;
	return {
		...(typeof session === "string" && session.length > 0 ? { sessionId: session } : {}),
		...(typeof workflow === "string" && workflow.length > 0 ? { workflowId: workflow } : {}),
	};
}

/**
 * The scope of the code of a run.
 *
 * The scope is the changed paths of the repository of the workspace. The
 * paths of the caller resolve against the workspace under test: a path
 * outside of the workspace is refused and named, because a scope that lost a
 * file must not become a digest that looks complete. A path of build output
 * is left out of the digest by the policy of the digest, and it is reported
 * so that the scope is known to be smaller than the list of paths.
 */
function scopeOf(
	workspace: string,
	codePaths: string[] | undefined,
): { files: string[]; digest: string; excluded: string[] } {
	if (codePaths && codePaths.length > 0) {
		const resolved = codePaths.map((path) =>
			isAbsolute(path) ? path : resolve(workspace, path),
		);
		const scope = codeScopeOfPaths(workspace, resolved);
		const outside = scope.dropped.filter((entry) => entry.reason === "outside-root");
		if (outside.length > 0) {
			const named = outside.map((entry) => `${entry.path} (${entry.reason})`).join(", ");
			throw new Error(
				`the scope of the code cannot cover these paths of the workspace ${workspace}: ${named}`,
			);
		}
		return {
			files: scope.files,
			digest: scope.digest,
			excluded: scope.dropped.map((entry) => entry.path),
		};
	}
	const scope = codeScopeOfPaths(workspace, changedPathsOfRepository(workspace));
	return {
		files: scope.files,
		digest: scope.digest,
		excluded: scope.dropped.map((entry) => entry.path),
	};
}

/**
 * The capture of a candidate, read from a file.
 */
function readCandidate(path: string, workspace: string): CandidateCapture {
	let raw: string;
	try {
		raw = readFileSync(path, "utf8");
	} catch (error) {
		throw new Error(
			`the capture of the candidate cannot be read (${path}): ${
				error instanceof Error ? error.message : String(error)
			}`,
		);
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		throw new Error(`the capture of the candidate is not readable JSON (${path})`);
	}
	const capture = parsed as Partial<CandidateCapture>;
	if (capture.schema !== 1 || typeof capture.digest !== "string" || !capture.digest) {
		throw new Error(`the capture of the candidate has no digest (${path})`);
	}
	if (!Array.isArray(capture.files)) {
		throw new Error(`the capture of the candidate has no files (${path})`);
	}
	if (typeof capture.workspace === "string" && capture.workspace.length > 0) {
		const captured = canonicalWorkspace(capture.workspace);
		if (captured !== workspace) {
			throw new Error(
				`the capture of the candidate was taken in another workspace (${captured}), not in ${workspace}`,
			);
		}
	}
	return {
		schema: 1,
		workspace,
		files: capture.files.filter((file): file is string => typeof file === "string"),
		digest: capture.digest,
		capturedAt: typeof capture.capturedAt === "string" ? capture.capturedAt : "",
	};
}

/**
 * Capture the candidate of the workspace: the digest of the code that is
 * about to run the test.
 */
function captureCandidate(options: CliOptions, workspace: string): CandidateCapture {
	const scope = scopeOf(workspace, options.codePaths);
	const capture: CandidateCapture = {
		schema: 1,
		workspace,
		files: scope.files,
		digest: scope.digest,
		capturedAt: new Date().toISOString(),
	};
	if (options.out) {
		writeFileSync(resolve(options.out), `${JSON.stringify(capture, null, 2)}\n`, "utf8");
	}
	return capture;
}

function main(): void {
	const options = parseArgs(process.argv.slice(2));
	if (!options) {
		process.stdout.write(USAGE);
		process.exit(0);
		return;
	}
	const workspace = workspaceOf(options);

	if (options.capture) {
		try {
			const capture = captureCandidate(options, workspace);
			process.stdout.write(
				`captured the candidate of ${workspace}: ${capture.digest.slice(0, 12)} over ${capture.files.length} files\n` +
					(options.out ? `candidate: ${resolve(options.out)}\n` : `${JSON.stringify(capture, null, 2)}\n`),
			);
		} catch (error) {
			process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
			process.exit(EXIT_REFUSED);
		}
		return;
	}

	if (options.itemId === undefined || !options.tier || !options.status) {
		process.stdout.write(USAGE);
		process.exit(2);
		return;
	}

	initCentralLogging();

	// The code of the run: the candidate that ran, and not the worktree of
	// the moment. A run that passed and names no candidate is refused, so
	// that a green result is never read as a proof of a code that the run
	// never measured.
	let codeDigest: string | undefined;
	let codeFiles: string[] | undefined;
	let excluded: string[] = [];
	try {
		// The scope that the caller names is resolved and checked even when
		// the run carries no code: a path that the scope cannot cover is
		// refused and named, never dropped in silence.
		const named =
			options.codePaths && options.codePaths.length > 0
				? scopeOf(workspace, options.codePaths)
				: undefined;
		if (options.candidate) {
			const capture = readCandidate(options.candidate, workspace);
			codeDigest = capture.digest;
			codeFiles = capture.files;
		} else if (options.codeDigest) {
			codeDigest = options.codeDigest;
		} else if (options.status === "passed") {
			throw new Error(
				"a run that passed names no candidate: capture the code before the test with --capture and name it with --candidate",
			);
		}
		if (named) {
			codeFiles = codeFiles ?? named.files;
			excluded = named.excluded;
		}
	} catch (error) {
		process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
		process.exit(EXIT_REFUSED);
		return;
	}

	// The identity of the run: a run that passed and names no identity
	// says nothing about the work of a task, because the ledger is shared
	// by every session of the machine and the ids of the items are
	// session-local.
	const identity = identityOf(options, workspace);
	if (
		options.status === "passed" &&
		(identity.sessionId === undefined || identity.workflowId === undefined)
	) {
		process.stderr.write(
			"a run that passed names no identity: name the session and the workflow with --session and --workflow, or let the harness publish the identity of its task\n",
		);
		process.exit(EXIT_REFUSED);
		return;
	}

	const ledger = new ValidationLedger({
		onRecord: (record) => {
			centralInfo("validation", "tier.run", `${record.tier} tier ${record.status}`, {
				itemId: record.itemId,
				tier: record.tier,
				status: record.status,
				durationMs: record.durationMs,
				datasetSize: record.datasetSize,
				command: record.command,
			});
		},
	});

	const record = ledger.record({
		tier: options.tier,
		status: options.status,
		itemId: options.itemId,
		itemSubject: options.subject,
		command: options.command,
		label: options.label,
		durationMs: options.durationMs,
		datasetSize: options.datasetSize,
		exitCode: options.exitCode,
		...(codeDigest ? { codeDigest } : {}),
		...(codeFiles ? { codeFiles } : {}),
		workspace,
		...(identity.sessionId ? { sessionId: identity.sessionId } : {}),
		...(identity.workflowId ? { workflowId: identity.workflowId } : {}),
		note: options.note,
	});

	process.stdout.write(
		`recorded ${options.tier} run for item ${options.itemId}: ${options.status}` +
			`${record?.durationMs !== undefined ? ` (${record.durationMs}ms)` : ""}` +
			`${codeDigest ? ` code ${codeDigest.slice(0, 12)}` : " without a candidate"}` +
			`${identity.sessionId && identity.workflowId ? ` of ${identity.workflowId}` : ""}\n` +
			(excluded.length > 0 ? `excluded from the scope: ${excluded.join(", ")}\n` : "") +
			`ledger: ${ledger.filePath}\n`,
	);
}

main();
