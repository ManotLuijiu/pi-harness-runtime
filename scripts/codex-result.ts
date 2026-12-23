#!/usr/bin/env bun
/**
 * Read the result of a published handoff.
 *
 * Usage:
 *   bun scripts/codex-result.ts --correlation exchange-1
 *   bun scripts/codex-result.ts --correlation exchange-1 --wait 30000
 *
 * The result of a handoff is a durable reply of the exchange: it lives on
 * disk, so the next Codex turn can read it after Codex exited. This
 * command never starts work and never writes into a mailbox of a session.
 *
 * The states it reports are the ones of the plan: accepted, blocked,
 * completed and needs_review. An exchange that has no reply yet is
 * pending, and the wait is bounded: a wait that passes its bound returns
 * the state it had, never a false result.
 */

import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
	planHandoffMailbox,
	planHandoffRegistry,
	planHandoffReplies,
} from "../harness/plan-handoff-bridge.ts";
import type {
	HandoffReply,
	MailboxEntry,
} from "../packages/plan-handoff/dist/index.js";
import { exchangeVerdictOf } from "../packages/plan-handoff/dist/index.js";

/**
 * The states of a handoff, as the plan names them.
 *
 * A question of the receiver is a review that waits for the owner, so it
 * is reported as needs_review.
 */
export type HandoffState =
	| "accepted"
	| "blocked"
	| "completed"
	| "needs_review"
	| "pending"
	| "unknown";

/**
 * The state of an exchange, from its replies.
 *
 * The rule is the one of the package of the handoff, so the result of
 * the codex reader and the status of the harness never tell two
 * different stories about the same exchange. The order matters: the end
 * of the work wins over its beginning, so an exchange that was received
 * and then blocked is blocked, and an exchange that was blocked and then
 * completed is completed. A completion is the end of the work, so it
 * stays: an exchange that completed and is acknowledged afterwards is
 * still completed.
 */
export function stateOfReplies(replies: readonly HandoffReply[]): HandoffState {
	return exchangeVerdictOf(replies).state;
}

/** A state that will not change by waiting. */
export function isFinal(state: HandoffState): boolean {
	return (
		state === "completed" ||
		state === "blocked" ||
		state === "needs_review" ||
		state === "unknown"
	);
}

interface Options {
	correlationId?: string;
	handoffId?: string;
	waitMs: number;
	json: boolean;
}

function usage(): never {
	console.error(
		"usage: bun scripts/codex-result.ts --correlation <id> [--wait <ms>] [--json]",
	);
	console.error(
		"       bun scripts/codex-result.ts --handoff <id> [--wait <ms>] [--json]",
	);
	process.exit(2);
}

function parseArgs(argv: readonly string[]): Options {
	let correlationId: string | undefined;
	let handoffId: string | undefined;
	let waitMs = 0;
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
			case "--correlation":
				correlationId = next();
				break;
			case "--handoff":
				handoffId = next();
				break;
			case "--wait":
				waitMs = Number.parseInt(next(), 10);
				break;
			case "--json":
				json = true;
				break;
			default:
				usage();
		}
	}
	if (!correlationId && !handoffId) usage();
	if (correlationId && handoffId) usage();
	if (!Number.isFinite(waitMs) || waitMs < 0) usage();
	return { correlationId, handoffId, waitMs, json };
}

/** Sleep for a moment. */
function pause(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Read the state of an exchange, waiting for it when the caller asks.
 *
 * The wait is bounded by the caller: when the bound passes, the state
 * that the exchange had at that moment is returned. The wait never
 * reports a state that the replies do not carry.
 */
export async function readState(
	correlationId: string,
	waitMs: number,
): Promise<{ state: HandoffState; replies: HandoffReply[] }> {
	const deadline = Date.now() + waitMs;
	for (;;) {
		const replies = planHandoffReplies().read(correlationId);
		const state = stateOfReplies(replies);
		if (isFinal(state) || Date.now() >= deadline) {
			return { state, replies };
		}
		await pause(250);
	}
}

/**
 * The correlation id of a handoff, when the handoff is known.
 *
 * The message of a handoff carries both names, so the mailboxes of the
 * live instances are the mapping. A handoff that no instance holds has no
 * exchange yet, and the caller is told so instead of receiving the state
 * of an exchange that does not exist.
 */
export function correlationIdOfHandoff(
	handoffId: string,
): string | undefined {
	for (const registration of planHandoffRegistry().live()) {
		let entries: MailboxEntry[];
		try {
			entries = planHandoffMailbox(registration.agentId).entries();
		} catch {
			continue;
		}
		for (const entry of entries) {
			if (entry.message.id === handoffId) {
				return entry.message.correlationId;
			}
		}
	}
	return undefined;
}

async function main(): Promise<void> {
	const options = parseArgs(process.argv.slice(2));
	const correlationId =
		options.correlationId ??
		(options.handoffId ? correlationIdOfHandoff(options.handoffId) : undefined);
	if (!correlationId) {
		console.error(
			`the handoff ${options.handoffId ?? ""} has no exchange yet: no instance holds it`,
		);
		process.exit(1);
	}
	const { state, replies } = await readState(correlationId, options.waitMs);

	const report = {
		correlationId,
		...(options.handoffId ? { handoffId: options.handoffId } : {}),
		state,
		replies: replies.map((reply) => ({
			event: reply.event,
			createdAt: reply.createdAt,
			detail: reply.detail,
		})),
		reason:
			state === "pending"
				? "the session did not answer yet"
				: `the handoff is ${state}`,
	};

	if (options.json) {
		console.log(JSON.stringify(report, null, 2));
	} else {
		console.log(`correlation: ${report.correlationId}`);
		console.log(`state: ${report.state}`);
		for (const reply of report.replies) {
			console.log(
				`reply: ${reply.event}${reply.detail ? ` (${reply.detail})` : ""}`,
			);
		}
		console.log(`reason: ${report.reason}`);
	}

	// A handoff that is not finished is not a failure of the reader: the
	// exit code tells the caller that the state is still open, so a
	// script may wait and ask again.
	process.exit(state === "completed" ? 0 : 1);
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
// must not read a result and it must not end the importing process.
if (isEntryPoint()) {
	await main();
}
