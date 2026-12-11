/**
 * The wiring of the compact status of the handoffs.
 *
 * The test proves that the receiver publishes the status of the round and
 * that the harness wires the row of the session to it. It reads the source
 * of the harness for the wiring and runs the receiver for the behaviour.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { startPlanReceiver } from "../harness/plan-handoff-receiver.ts";
import {
	createPlanHandoffMessage,
	Mailbox,
	ReplyStore,
} from "../packages/plan-handoff/dist/index.js";

/** A temporary directory for a fixture. */
function temporary(prefix = "plan-handoff-status-wiring-") {
	return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

/** The registration of the instance of the fixture. */
function registration(workspace) {
	return {
		agentId: "agent-a",
		sessionId: "session-a",
		generation: 1,
		workspace,
		host: "host-a",
		pid: 1,
		modelLabel: "minimax",
		busy: false,
		paused: false,
		startedAt: 1_000,
		heartbeatAt: 1_000,
	};
}

/** A message of a handoff. */
function message(id, correlationId, workspace) {
	return createPlanHandoffMessage({
		id,
		correlationId,
		sender: {
			agentId: "codex",
			sessionId: "codex-1",
			workspace,
		},
		recipient: {
			agentId: "agent-a",
			sessionId: "session-a",
			generation: 1,
			workspace,
		},
		plan: { revision: "1", summary: "The plan" },
		action: "inform",
		now: () => 1_000,
	});
}

test("the receiver publishes the status of every round", async () => {
	const base = temporary();
	const workspace = temporary();
	const mailbox = new Mailbox(join(base, "mailbox"));
	mailbox.publish(message("h1", "e1", workspace));

	const published = [];
	const receiver = startPlanReceiver({
		registration: registration(workspace),
		mailbox,
		replies: new ReplyStore(join(base, "replies")),
		deliver: async () => {
			throw new Error("the delivery must not run in this test");
		},
		hold: () => true,
		publishStatus: () => published.push(true),
	});
	await receiver.poll();

	assert.ok(published.length > 0, "the status was never published");
});

test("the status is published even when the mailbox cannot be read", async () => {
	const workspace = temporary();
	const published = [];
	const receiver = startPlanReceiver({
		registration: registration(workspace),
		mailbox: {
			entries: () => {
				throw new Error("the mailbox is broken");
			},
		},
		deliver: async () => {
			throw new Error("the delivery must not run in this test");
		},
		publishStatus: () => published.push(true),
	});
	await receiver.poll();

	assert.ok(published.length > 0, "the status was never published");
});

test("the harness publishes the row of the session", () => {
	const source = readFileSync(
		new URL("../index.ts", import.meta.url),
		"utf8",
	);

	// The row of the session uses its own key, so it never replaces the row
	// of the tasks.
	assert.match(source, /setStatus\?\.\("harness-handoff"/);
	// The status is computed by the shared module, not by a copy of it.
	assert.match(source, /handoffStatusLine\(rows\)/);
	assert.match(source, /handoffStatus\(\{/);
});
