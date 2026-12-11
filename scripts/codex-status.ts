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

import {
	planHandoffMailbox,
	planHandoffRegistry,
	planHandoffReplies,
	planHandoffRetained,
} from "../harness/plan-handoff-bridge.ts";
import {
	handoffStatus,
	handoffStatusText,
} from "../harness/plan-handoff-status.ts";
import { canonicalizePath } from "../packages/plan-handoff/dist/index.js";

interface Options {
	workspace?: string;
	json: boolean;
}

function usage(): never {
	console.error(
		"usage: bun scripts/codex-status.ts [--workspace <path>] [--json]",
	);
	process.exit(2);
}

function parseArgs(argv: readonly string[]): Options {
	let workspace: string | undefined;
	let json = false;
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
			default:
				usage();
		}
	}
	return { workspace, json };
}

const options = parseArgs(process.argv.slice(2));
const workspace = options.workspace
	? canonicalizePath(options.workspace)
	: undefined;

const registrations = planHandoffRegistry().live();
const mailboxes = registrations.map((registration) =>
	planHandoffMailbox(registration.agentId),
);

const rows = handoffStatus({
	mailboxes,
	replies: planHandoffReplies(),
	retained: planHandoffRetained(),
	...(workspace ? { workspace } : {}),
});

if (options.json) {
	console.log(JSON.stringify(rows, null, 2));
} else {
	console.log(handoffStatusText(rows));
}
