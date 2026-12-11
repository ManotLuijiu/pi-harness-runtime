#!/usr/bin/env bun
/**
 * Read the compact status of the handoffs.
 *
 * Usage:
 *   bun scripts/codex-status.ts
 *   bun scripts/codex-status.ts --json
 *   bun scripts/codex-status.ts --workspace /path/to/project
 *
 * The status is compact: one row per handoff, with its identity, its
 * state and the blocker a human can act on. It reads the durable stores
 * only: the mailboxes of the instances, the replies of the exchanges and
 * the handoffs that wait for an instance.
 *
 * The command never starts work and never writes into a mailbox.
 */

import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
	isHeldByTheHuman,
	planHandoffMailbox,
	planHandoffRegistry,
	planHandoffReplies,
	planHandoffRetained,
	releasePlanHold,
} from "../harness/plan-handoff-bridge.ts";
import {
	handoffStatus,
	handoffStatusText,
} from "../harness/plan-handoff-status.ts";
import { canonicalizePath } from "../packages/plan-handoff/dist/index.js";

interface Options {
	workspace?: string;
	json: boolean;
	/** The identity of the handoff whose hold is released. */
	release?: string;
}

function usage(): never {
	console.error(
		"usage: bun scripts/codex-status.ts [--workspace <path>] [--json] [--release <handoff id>]",
	);
	process.exit(2);
}

function parseArgs(argv: readonly string[]): Options {
	let workspace: string | undefined;
	let json = false;
	let release: string | undefined;
	for (let index = 0; index < argv.length; index += 1) {
		const argument = argv[index];
		const next = (): string => {
			const value = argv[index + 1];
			if (value === undefined) usage();
			index += 1;
			return value;
		};
		switch (argument) {
			case "--workspace":
				workspace = next();
				break;
			case "--json":
				json = true;
				break;
			case "--release":
				release = next();
				break;
			default:
				usage();
		}
	}
	return { workspace, json, release };
}

/**
 * The program of the command.
 */
function main(): void {
	const options = parseArgs(process.argv.slice(2));
	const workspace = options.workspace
		? canonicalizePath(options.workspace)
		: undefined;

	const registrations = planHandoffRegistry().live();
	const mailboxes = registrations.map((registration) =>
		planHandoffMailbox(registration.agentId),
	);

	if (options.release) {
		// The human releases the hold: the handoff waits for a recipient once
		// more. The release touches the retained handoff and every mailbox
		// that holds it.
		const released = releasePlanHold({
			handoffId: options.release,
			mailboxes,
		});
		console.log(released.reason);
	}

	const rows = handoffStatus({
		mailboxes,
		replies: planHandoffReplies(),
		retained: planHandoffRetained(),
		// The hold is read with the rule of the receiver, so the row of a
		// plan that waits for the human says so instead of reporting it as
		// ordinary pending work.
		held: isHeldByTheHuman,
		...(workspace ? { workspace } : {}),
	});

	if (options.json) {
		console.log(JSON.stringify(rows, null, 2));
	} else {
		console.log(handoffStatusText(rows));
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
// must not read a status and it must not end the importing process.
if (isEntryPoint()) {
	main();
}
