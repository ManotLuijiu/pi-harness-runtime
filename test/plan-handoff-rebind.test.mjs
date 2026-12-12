/**
 * The rebind of a retained handoff to a later instance.
 *
 * The tests use temporary directories and a fake clock: no real session, no
 * real store of the user, no provider.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { rebindRetainedHandoffs } from "../harness/plan-handoff-rebind.ts";
import {
	Mailbox,
	PendingHandoffStore,
	createPlanHandoffMessage,
} from "../packages/plan-handoff/dist/index.js";

/** A temporary directory for a fixture. */
function temporary(prefix = "plan-handoff-rebind-") {
	return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

/**
 * A registration of an instance, as the store of the runtime writes it.
 */
function registration(agentId, sessionId, workspace) {
	const now = Date.now();
	return {
		agentId,
		sessionId,
		generation: 1,
		workspace,
		host: "host-a",
		pid: 1,
		modelLabel: "minimax",
		busy: false,
		paused: false,
		startedAt: now,
		heartbeatAt: now,
	};
}

/** The store of the retained handoffs and the mailbox of an instance. */
function stores() {
	const base = temporary();
	return {
		base,
		retained: new PendingHandoffStore(join(base, "retained")),
		mailbox(agentId) {
			return new Mailbox(join(base, "mailboxes", agentId), { agentId });
		},
	};
}

/** A retained handoff that waits for a recipient. */
function retained(overrides = {}) {
	return {
		id: "handoff-1",
		correlationId: "exchange-1",
		workspace: overrides.workspace ?? "/tmp/workspace",
		state: "awaiting-recipient",
		createdAt: 1_000,
		summary: "The plan",
		sender: { agentId: "codex", sessionId: "codex-1" },
		action: "review",
		revision: "rev-1",
		hash: "hash-1",
		...overrides,
	};
}

test("a handoff of a workspace with no instance waits", () => {
	const fixture = stores();
	const workspace = temporary();
	fixture.retained.retainWithExpiry(
		retained({ workspace }),
		1_000,
	);

	const result = rebindRetainedHandoffs({
		retained: fixture.retained,
		registrations: [],
		mailbox: fixture.mailbox,
		mailboxes: [fixture.mailbox("agent-a"), fixture.mailbox("agent-b")],
		workspace,
		now: () => 2_000,
	});

	assert.equal(result.rebound.length, 0);
	assert.equal(result.waiting.length, 1);
	assert.match(result.waiting[0].reason, /no instance runs/);
});

test("a handoff is rebound to the instance of its workspace", () => {
	const fixture = stores();
	const workspace = temporary();
	fixture.retained.retainWithExpiry(
		retained({ workspace }),
		1_000,
	);

	const result = rebindRetainedHandoffs({
		retained: fixture.retained,
		registrations: [registration("agent-a", "session-a", workspace)],
		mailbox: fixture.mailbox,
		mailboxes: [fixture.mailbox("agent-a"), fixture.mailbox("agent-b")],
		workspace,
		now: () => 2_000,
	});

	assert.equal(result.rebound.length, 1);
	assert.equal(result.waiting.length, 0);

	const queued = fixture.mailbox("agent-a").pending();
	assert.equal(queued.length, 1);
	const message = queued[0].message;
	// The handoff keeps its identity, its sender, its intent and its
	// revision: a rebind delivers the same work, not another one.
	assert.equal(message.id, "handoff-1");
	assert.equal(message.correlationId, "exchange-1");
	assert.equal(message.action, "review");
	assert.equal(message.sender.agentId, "codex");
	assert.equal(message.plan.revision, "rev-1");
	assert.equal(message.recipient.agentId, "agent-a");
});

test("a handoff of another workspace is never rebound", () => {
	const fixture = stores();
	const workspace = temporary();
	const other = temporary();
	fixture.retained.retainWithExpiry(
		retained({ workspace: other }),
		1_000,
	);

	const result = rebindRetainedHandoffs({
		retained: fixture.retained,
		registrations: [registration("agent-a", "session-a", workspace)],
		mailbox: fixture.mailbox,
		mailboxes: [fixture.mailbox("agent-a"), fixture.mailbox("agent-b")],
		workspace,
		now: () => 2_000,
	});

	assert.equal(result.rebound.length, 0);
	assert.equal(result.waiting.length, 0);
	assert.equal(fixture.mailbox("agent-a").pending().length, 0);
});

test("several instances of the workspace do not decide the recipient", () => {
	const fixture = stores();
	const workspace = temporary();
	fixture.retained.retainWithExpiry(
		retained({ workspace }),
		1_000,
	);

	const result = rebindRetainedHandoffs({
		retained: fixture.retained,
		registrations: [
			registration("agent-a", "session-a", workspace),
			registration("agent-b", "session-b", workspace),
		],
		mailbox: fixture.mailbox,
		mailboxes: [fixture.mailbox("agent-a"), fixture.mailbox("agent-b")],
		workspace,
		now: () => 2_000,
	});

	assert.equal(result.rebound.length, 0);
	assert.equal(result.waiting.length, 1);
	assert.match(result.waiting[0].reason, /the user chooses/);
	assert.equal(fixture.mailbox("agent-a").pending().length, 0);
	assert.equal(fixture.mailbox("agent-b").pending().length, 0);
});

test("a held handoff stays held when it is rebound", () => {
	const fixture = stores();
	const workspace = temporary();
	fixture.retained.retainWithExpiry(
		retained({ workspace, held: true }),
		1_000,
	);

	const result = rebindRetainedHandoffs({
		retained: fixture.retained,
		registrations: [registration("agent-a", "session-a", workspace)],
		mailbox: fixture.mailbox,
		mailboxes: [fixture.mailbox("agent-a"), fixture.mailbox("agent-b")],
		workspace,
		now: () => 2_000,
	});

	assert.equal(result.rebound.length, 0);
	assert.match(result.waiting[0].reason, /held by the human/);
	assert.equal(fixture.mailbox("agent-a").pending().length, 0);
});

test("an expired handoff is not rebound", () => {
	const fixture = stores();
	const workspace = temporary();
	fixture.retained.retainWithExpiry(
		retained({ workspace }),
		1_000,
	);

	const result = rebindRetainedHandoffs({
		retained: fixture.retained,
		registrations: [registration("agent-a", "session-a", workspace)],
		mailbox: fixture.mailbox,
		mailboxes: [fixture.mailbox("agent-a"), fixture.mailbox("agent-b")],
		workspace,
		now: () => 10 * 24 * 60 * 60 * 1_000,
	});

	assert.equal(result.rebound.length, 0);
	assert.equal(fixture.mailbox("agent-a").pending().length, 0);
});

/**
 * A message that waits in the mailbox of an agent.
 */
function messageOf(agentId, sessionId, workspace, handoffId, correlationId) {
	return createPlanHandoffMessage({
		id: handoffId,
		correlationId,
		sender: { agentId: "codex", sessionId: "codex-1", workspace },
		recipient: {
			agentId,
			sessionId,
			generation: 1,
			workspace,
		},
		plan: { revision: "1", summary: "The plan", payload: "the plan" },
		action: "review",
	});
}

test("a copy that waits in the mailbox of an agent that runs no more does not strand the work", () => {
	const fixture = stores();
	const workspace = temporary();
	fixture.retained.retainWithExpiry(retained({ workspace }), 1_000);

	// A copy of the work waits in the mailbox of an agent that runs no
	// more: the copy is stranded, so the work waits for a recipient once
	// more instead of being handed over twice.
	fixture
		.mailbox("agent-a")
		.publish(messageOf("agent-a", "session-a", workspace, "handoff-1", "exchange-1"));

	const result = rebindRetainedHandoffs({
		retained: fixture.retained,
		registrations: [registration("agent-b", "session-b", workspace)],
		mailbox: fixture.mailbox,
		mailboxes: [fixture.mailbox("agent-a"), fixture.mailbox("agent-b")],
		workspace,
		now: () => 2_000,
	});

	assert.equal(
		result.rebound.length,
		1,
		"the work was stranded by a copy that waits in the mailbox of an agent that runs no more",
	);
	assert.equal(result.waiting.length, 0);
	assert.equal(fixture.mailbox("agent-b").pending().length, 1);
});

test("a copy that waits in the mailbox of a live agent keeps the work where it is", () => {
	const fixture = stores();
	const workspace = temporary();
	fixture.retained.retainWithExpiry(retained({ workspace }), 1_000);

	// The agent of the copy runs in another workspace, so it is a live
	// agent of the deployment and the work is not handed over a second time.
	fixture
		.mailbox("agent-a")
		.publish(messageOf("agent-a", "session-a", workspace, "handoff-1", "exchange-1"));

	const result = rebindRetainedHandoffs({
		retained: fixture.retained,
		registrations: [
			registration("agent-a", "session-a", temporary()),
			registration("agent-b", "session-b", workspace),
		],
		mailbox: fixture.mailbox,
		mailboxes: [fixture.mailbox("agent-a"), fixture.mailbox("agent-b")],
		workspace,
		now: () => 2_000,
	});

	assert.equal(
		result.rebound.length,
		0,
		"the work was handed over a second time while a live agent holds a copy",
	);
	assert.equal(fixture.mailbox("agent-b").pending().length, 0);
	assert.match(
		result.waiting[0].reason,
		/already addressed in the mailbox of agent-a/,
		"the reason does not name the mailbox that holds the work",
	);
});

test("the rebind hands nothing over when the mailboxes of the deployment cannot be enumerated", () => {
	const fixture = stores();
	const workspace = temporary();
	fixture.retained.retainWithExpiry(retained({ workspace }), 1_000);

	const result = rebindRetainedHandoffs({
		retained: fixture.retained,
		registrations: [registration("agent-b", "session-b", workspace)],
		mailbox: fixture.mailbox,
		mailboxes: [fixture.mailbox("agent-a"), fixture.mailbox("agent-b")],
		mailboxEnumerationError:
			"the mailboxes of the deployment could not be enumerated (EACCES)",
		workspace,
		now: () => 2_000,
	});

	assert.equal(
		result.rebound.length,
		0,
		"the work was handed over while the copies of the handoff were unknown",
	);
	assert.equal(fixture.mailbox("agent-b").pending().length, 0);
	assert.match(
		result.waiting[0].reason,
		/could not be enumerated/,
		"the reason does not name the enumeration that failed",
	);
});
