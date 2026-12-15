#!/usr/bin/env bun
/**
 * Read the blackboard of a handoff.
 *
 * Usage:
 *   bun scripts/codex-board.ts --handoff <handoff id>
 *   bun scripts/codex-board.ts --handoff <handoff id> --json
 *   bun scripts/codex-board.ts --handoff <handoff id> --workspace /path/to/project
 *
 * The blackboard holds what the lifecycle of a handoff verified: the
 * checkpoint of the work, what happens next, the blocker, the facts, the
 * open work items and the context that the source handoffs contributed.
 * Every entry names the agent that recorded it.
 *
 * The command only reads: it never starts work, never writes into a
 * mailbox and never changes the state of a handoff.
 */

import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { planHandoffBlackboard } from "../harness/plan-handoff-bridge.ts";
import {
	canonicalizePath,
	handoffBoard,
	type HandoffBoard,
	type HandoffBoardEntry,
} from "../packages/plan-handoff/dist/index.js";

interface Options {
	/** The handoff whose board is read. */
	handoff?: string;
	/** The canonical workspace of the reader. */
	workspace?: string;
	/** The versioned form of the board. */
	json: boolean;
}

function usage(): never {
	console.error(
		"usage: bun scripts/codex-board.ts --handoff <handoff id> [--workspace <path>] [--json]",
	);
	process.exit(2);
}

function parse(argv: readonly string[]): Options {
	const options: Options = { json: false };
	for (let index = 0; index < argv.length; index += 1) {
		const argument = argv[index];
		if (argument === "--handoff") {
			options.handoff = argv[index + 1];
			index += 1;
			continue;
		}
		if (argument === "--workspace") {
			options.workspace = argv[index + 1];
			index += 1;
			continue;
		}
		if (argument === "--json") {
			options.json = true;
			continue;
		}
		usage();
	}
	return options;
}

/**
 * One line of an entry, for a human.
 */
function line(entry: HandoffBoardEntry): string {
	const source = entry.sourceHandoffId ? ` (from ${entry.sourceHandoffId})` : "";
	return `  [${entry.kind}/${entry.state}] ${entry.actor}: ${entry.text}${source}`;
}

/**
 * The board of a handoff, for a human.
 */
export function boardText(board: HandoffBoard): string {
	const lines: string[] = [];
	lines.push(`handoff ${board.handoffId} (board version ${board.version})`);
	if (board.workspace) lines.push(`workspace ${board.workspace}`);
	if (board.checkpoint) {
		lines.push(`checkpoint: ${board.checkpoint.text}`);
		lines.push(`  by ${board.checkpoint.actor}`);
	}
	if (board.nextAction) {
		lines.push(`next action: ${board.nextAction.text}`);
		lines.push(`  by ${board.nextAction.actor}`);
	}
	if (board.blocker) {
		lines.push(`blocker: ${board.blocker.text}`);
		lines.push(`  by ${board.blocker.actor}`);
	}
	if (board.facts.length > 0) {
		lines.push("facts:");
		for (const entry of board.facts) lines.push(line(entry));
	}
	if (board.work.length > 0) {
		lines.push("work:");
		for (const entry of board.work) lines.push(line(entry));
	}
	if (board.inherited.length > 0) {
		lines.push("inherited context:");
		for (const entry of board.inherited) lines.push(line(entry));
	}
	if (board.sources.length > 0) {
		lines.push(`sources: ${board.sources.join(", ")}`);
	}
	for (const source of board.unreadable) {
		lines.push(`the source ${source} could not be read`);
	}
	if (lines.length === 1) {
		lines.push("the handoff has no board yet");
	}
	return lines.join("\n");
}

/**
 * Read the board of a handoff and print it.
 */
function main(): void {
	const options = parse(process.argv.slice(2));
	if (!options.handoff) usage();

	const board = handoffBoard(
		planHandoffBlackboard(),
		options.handoff,
		// The workspace of the reader is canonicalized by the package that
		// owns the rule, so the command compares the same path the entries
		// carry.
		options.workspace ? { workspace: canonicalizePath(options.workspace) } : {},
	);

	if (options.json) {
		console.log(JSON.stringify(board, null, 2));
	} else {
		console.log(boardText(board));
	}
}

/**
 * Is this file the entry point of the process?
 *
 * The command is published in the npm package and npm links it into
 * node_modules/.bin, so the path the runner was handed and the path of
 * the module can differ. The runtime that knows the entry point says it,
 * and the real paths are compared when it does not.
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
// must not read a board and it must not end the importing process.
if (isEntryPoint()) {
	main();
}
