#!/usr/bin/env bun
/**
 * Publish a wiki document of this workspace to a local Pi session.
 *
 * Usage:
 *   bun scripts/codex-publish.ts --file wiki/plan.md --intent review
 *   bun scripts/codex-publish.ts --file wiki/plan.md --intent inform --json
 *
 * This is the explicit entry point for a standalone Codex. It uses the same
 * routing and the same mailbox service as the harness (harness/plan-handoff-bridge.ts),
 * so a published document reaches the same instances that the watcher reaches.
 *
 * What it publishes: the workspace of the sender, the relative wiki path of
 * the document, the content hash of the document, the sender, the intent and
 * a stable handoff ID. A retry with the same handoff ID reuses the same
 * message, so the work is never started twice.
 *
 * It never implies permission to implement: the intent decides what the
 * receiver may do, and "inform" and "review" ask for nothing but an answer.
 */

import { readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
	canonicalizePath,
	detectWorkspace,
	isInsideWorkspace,
} from "../packages/plan-handoff/dist/index.js";
import { publishPlanThroughBridge } from "../harness/plan-handoff-bridge.ts";
import type { PlanHandoffAction } from "../packages/plan-handoff/dist/index.js";

interface Options {
	file: string;
	intent: PlanHandoffAction;
	handoffId?: string;
	correlationId?: string;
	sessionId: string;
	scope?: string[];
	json: boolean;
}

const ACTIONS: readonly PlanHandoffAction[] = ["inform", "review", "implement"];

function usage(): never {
	console.error(
		"usage: bun scripts/codex-publish.ts --file <relative path> --intent inform|review|implement [--handoff-id <id>] [--correlation <id>] [--session <id>] [--scope <path>] [--json]",
	);
	console.error(
		"The scope names the paths the work of the handoff stays inside. It is the guidance of the sender, not a limit that the receiving session enforces.",
	);
	process.exit(2);
}

function parseArgs(argv: readonly string[]): Options {
	let file: string | undefined;
	let intent: PlanHandoffAction | undefined;
	let handoffId: string | undefined;
	let correlationId: string | undefined;
	let sessionId = "codex-cli";
	let json = false;
	const scope: string[] = [];

	for (let index = 0; index < argv.length; index += 1) {
		const argument = argv[index];
		const next = (): string => {
			const value = argv[index + 1];
			if (value === undefined) usage();
			index += 1;
			return value;
		};
		switch (argument) {
			case "--file":
				file = next();
				break;
			case "--intent":
				intent = next() as PlanHandoffAction;
				break;
			case "--handoff-id":
				handoffId = next();
				break;
			case "--correlation":
				correlationId = next();
				break;
			case "--session":
				sessionId = next();
				break;
			case "--scope":
				scope.push(next());
				break;
			case "--json":
				json = true;
				break;
			default:
				usage();
		}
	}

	if (!file) usage();
	if (!intent || !ACTIONS.includes(intent)) usage();
	return { file, intent, handoffId, correlationId, sessionId, scope, json };
}

/**
 * The summary of a document: its first non-empty line, bounded.
 */
function summaryOf(content: string): string {
	const line = content
		.split("\n")
		.map((entry) => entry.trim())
		.find((entry) => entry.length > 0);
	return (line ?? "the published document").slice(0, 200);
}

/**
 * The scope of the publication, resolved against the workspace.
 *
 * A path is resolved the way the document is resolved, so a path that is
 * relative to another base names a different file. A path that leaves the
 * workspace is refused.
 */
function resolveScope(root: string, paths: readonly string[]): string[] {
	const scope: string[] = [];
	for (const path of paths) {
		const absolute = isAbsolute(path) ? resolve(path) : resolve(root, path);
		const inside = isInsideWorkspace(absolute, root)
			? relative(root, absolute)
			: "";
		if (!inside || inside.startsWith("..")) {
			console.error(`the scope is outside the workspace ${root}: ${path}`);
			process.exit(1);
		}
		scope.push(inside);
	}
	return scope;
}

function main(): void {
	const options = parseArgs(process.argv.slice(2));
	const workspace = detectWorkspace(process.cwd());
	const root = canonicalizePath(workspace.path);
	const target = isAbsolute(options.file)
		? resolve(options.file)
		: resolve(root, options.file);

	// A document that is outside the workspace is refused: the publication
	// names a path inside the workspace, always.
	if (!isInsideWorkspace(target, root)) {
		console.error(
			`the document is outside the workspace ${root}: ${options.file}`,
		);
		process.exit(1);
	}
	const reference = relative(root, target);
	if (reference.startsWith("..")) {
		console.error(`the document is outside the workspace ${root}`);
		process.exit(1);
	}

	// The scope is resolved against the workspace of the sender, the same
	// way the document is.
	const scope = resolveScope(root, options.scope ?? []);

	let content: string;
	let revision: string;
	try {
		content = readFileSync(target, "utf8");
		const stats = statSync(target);
		revision = String(Math.floor(stats.mtimeMs));
	} catch (error) {
		console.error(
			`the document cannot be read: ${options.file} (${(error as Error).message})`,
		);
		process.exit(1);
	}

	const result = publishPlanThroughBridge({
		plan: {
			...(options.handoffId ? { id: options.handoffId } : {}),
			...(options.correlationId
				? { correlationId: options.correlationId }
				: {}),
			action: options.intent,
			plan: {
				revision,
				summary: summaryOf(content),
				reference,
				payload: content,
			},
			...(scope.length > 0 ? { scope: { paths: scope } } : {}),
		},
		sender: {
			agentId: "codex",
			sessionId: options.sessionId,
			workspace: root,
			label: "codex-cli",
		},
		cwd: root,
	});

	const report = {
		outcome: result.outcome,
		reason: result.reason,
		workspace: root,
		reference,
		revision,
		intent: options.intent,
		// The identity of the assignment is the one that was stored: the
		// caller names the exact handoff it published, so a retry and a
		// later query speak about the same work.
		handoffId: result.handoffId,
		correlationId: result.correlationId,
		recipient: result.recipient
			? {
					agentId: result.recipient.agentId,
					sessionId: result.recipient.sessionId,
				}
			: null,
		candidates: result.candidates.map((candidate) => ({
			agentId: candidate.agentId,
			sessionId: candidate.sessionId,
			workspace: candidate.workspace,
		})),
	};

	if (options.json) {
		console.log(JSON.stringify(report, null, 2));
	} else {
		console.log(`outcome: ${report.outcome}`);
		console.log(`reason: ${report.reason}`);
		console.log(`workspace: ${report.workspace}`);
		console.log(`reference: ${report.reference}`);
		console.log(`handoff: ${report.handoffId ?? "-"}`);
		console.log(`correlation: ${report.correlationId ?? "-"}`);
		if (report.recipient) {
			console.log(
				`recipient: ${report.recipient.agentId} (${report.recipient.sessionId})`,
			);
		}
		for (const candidate of report.candidates) {
			console.log(`candidate: ${candidate.agentId} (${candidate.sessionId})`);
		}
	}

	// A publication that could not be addressed is not a failure of the
	// publisher: the handoff is retained and the receiver is asked for the
	// next step. The exit code stays 0 so a retry is not triggered by it.
	if (result.outcome === "refused") {
		// A refused publication is a failure: the identity names another
		// assignment, or it is not a name a store may hold. The work was
		// not published, so the caller has to decide.
		console.error(`the publication was refused: ${result.reason}`);
		process.exit(1);
	}
	// A cancelled handoff is never handed over: the work of a handoff that
	// the user cancelled is gone, and a handoff whose copy was invalidated
	// by a move waits in the store of the retained handoffs. Neither of
	// them is addressed, so the caller is told so.
	if (result.outcome === "cancelled") {
		console.error(`the handoff was cancelled: ${result.reason}`);
		process.exit(1);
	}
	// A publication that failed published nothing: the store of the
	// handoff could not be written, and the work waits where it is.
	if (result.outcome === "failed") {
		console.error(`the publication failed: ${result.reason}`);
		process.exit(1);
	}
}

/**
 * Is this file the entry point of the process?
 *
 * The command is published in the npm package and npm links it into
 * node_modules/.bin, so the path the runner was handed and the path of the
 * module can differ. The runtime that knows the entry point says it, and
 * the real paths are compared when it does not.
 */
function isEntryPoint(): boolean {
	const meta = import.meta as { main?: boolean } | undefined;
	if (meta && meta.main === true) return true;
	const entry = process.argv[1];
	if (!entry) return false;
	try {
		return realpathSync(entry) === fileURLToPath(import.meta.url);
	} catch {
		return false;
	}
}

// The program runs only when the file is the entry point. The command is
// published in the npm package, so a consumer may import it: an import
// must not publish a plan and it must not end the importing process.
if (isEntryPoint()) {
	main();
}
