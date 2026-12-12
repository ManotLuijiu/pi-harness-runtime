/**
 * The compact status of the handoffs.
 *
 * The tests use temporary directories: no real session, no real store of
 * the user, no provider.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import {
	mkdtempSync,
	realpathSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	handoffStatus,
	handoffStatusText,
} from "../harness/plan-handoff-status.ts";
import {
	createPlanHandoffMessage,
	Mailbox,
	PendingHandoffStore,
	ReplyStore,
} from "../packages/plan-handoff/dist/index.js";

/** A temporary directory for a fixture. */
function temporary(prefix = "plan-handoff-status-") {
	return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

/** A message of a handoff. */
function message(id, correlationId, senderAgentId = "codex") {
	return createPlanHandoffMessage({
		id,
		correlationId,
		sender: {
			agentId: senderAgentId,
			sessionId: "codex-1",
			workspace: "/tmp/workspace",
		},
		recipient: {
			agentId: "agent-a",
			sessionId: "session-a",
			generation: 1,
			workspace: "/tmp/workspace",
		},
		plan: { revision: "1", summary: "The plan" },
		action: "inform",
		now: () => 1_000,
	});
}

/** The stores of a fixture. */
function stores() {
	const base = temporary();
	return {
		base,
		mailbox: new Mailbox(join(base, "mailbox")),
		replies: new ReplyStore(join(base, "replies")),
		retained: new PendingHandoffStore(join(base, "retained")),
	};
}

test("a message that nobody claimed is pending", () => {
	const fixture = stores();
	fixture.mailbox.publish(message("h1", "e1"));

	const rows = handoffStatus({
		mailboxes: [fixture.mailbox],
		replies: fixture.replies,
	});

	assert.equal(rows.length, 1);
	assert.equal(rows[0].id, "h1");
	assert.equal(rows[0].state, "pending");
	assert.equal(rows[0].blocker, undefined);
});

test("a delivered message is accepted", () => {
	const fixture = stores();
	fixture.mailbox.publish(message("h1", "e1"));
	fixture.mailbox.claim("h1");
	fixture.mailbox.acknowledge("h1");

	const rows = handoffStatus({
		mailboxes: [fixture.mailbox],
		replies: fixture.replies,
	});

	assert.equal(rows[0].state, "accepted");
});

test("a cancelled handoff is cancelled and is not work that waits", () => {
	const fixture = stores();
	fixture.mailbox.publish(message("h1", "e1"));
	fixture.mailbox.cancel("h1");

	const rows = handoffStatus({
		mailboxes: [fixture.mailbox],
		replies: fixture.replies,
	});

	assert.equal(rows[0].state, "cancelled");
	assert.match(handoffStatusText(rows), /cancelled/);
});

test("a handoff that the user cancelled in the retained store is cancelled", () => {
	const fixture = stores();
	fixture.retained.retainWithExpiry(
		{
			id: "h3",
			correlationId: "e3",
			workspace: "/tmp/workspace",
			state: "awaiting-recipient",
			createdAt: 1_000,
			summary: "The plan",
		},
		1_000,
	);
	fixture.retained.cancel("h3");

	const rows = handoffStatus({
		mailboxes: [],
		replies: fixture.replies,
		retained: fixture.retained,
	});

	assert.equal(rows[0].state, "cancelled");
});

test("the reply wins over the state of the mailbox", () => {
	const fixture = stores();
	fixture.mailbox.publish(message("h1", "e1"));
	fixture.replies.write({
		id: "h1-completed",
		correlationId: "e1",
		event: "completed",
		createdAt: 2_000,
		detail: "The work is done",
	});

	const rows = handoffStatus({
		mailboxes: [fixture.mailbox],
		replies: fixture.replies,
	});

	assert.equal(rows[0].state, "completed");
});

test("a blocked exchange names the blocker", () => {
	const fixture = stores();
	fixture.mailbox.publish(message("h1", "e1"));
	fixture.replies.write({
		id: "h1-received",
		correlationId: "e1",
		event: "received",
		createdAt: 1_100,
	});
	fixture.replies.write({
		id: "h1-blocked",
		correlationId: "e1",
		event: "blocked",
		createdAt: 1_200,
		detail: "the artifact changed on the way",
	});

	const rows = handoffStatus({
		mailboxes: [fixture.mailbox],
		replies: fixture.replies,
	});

	assert.equal(rows[0].state, "blocked");
	assert.equal(rows[0].blocker, "the artifact changed on the way");
});

test("a question of the receiver waits for the owner", () => {
	const fixture = stores();
	fixture.mailbox.publish(message("h1", "e1"));
	fixture.replies.write({
		id: "h1-question",
		correlationId: "e1",
		event: "question",
		createdAt: 1_100,
		detail: "which plan do you mean?",
	});

	const rows = handoffStatus({
		mailboxes: [fixture.mailbox],
		replies: fixture.replies,
	});

	assert.equal(rows[0].state, "needs_review");
	assert.equal(rows[0].blocker, "which plan do you mean?");
});

test("a held plan is named held and says who waits", () => {
	const fixture = stores();
	fixture.mailbox.publish(message("h1", "e1"));

	const rows = handoffStatus({
		mailboxes: [fixture.mailbox],
		replies: fixture.replies,
		held: (candidate) => candidate.sender.agentId === "codex",
	});

	assert.equal(rows[0].state, "held");
	assert.equal(rows[0].blocker, "the plan waits for the human");
});

test("a hold predicate that cannot answer holds the plan", () => {
	const fixture = stores();
	fixture.mailbox.publish(message("h1", "e1"));

	const rows = handoffStatus({
		mailboxes: [fixture.mailbox],
		replies: fixture.replies,
		held: () => {
			throw new Error("the predicate is broken");
		},
	});

	assert.equal(rows[0].state, "held");
});

test("a handoff that waits for an instance is pending", () => {
	const fixture = stores();
	fixture.retained.retainWithExpiry(
		{
			id: "h2",
			correlationId: "e2",
			workspace: "/tmp/workspace",
			state: "awaiting-recipient",
			createdAt: 1_000,
			summary: "The plan",
		},
		1_000,
	);

	const rows = handoffStatus({
		mailboxes: [],
		replies: fixture.replies,
		retained: fixture.retained,
	});

	assert.equal(rows.length, 1);
	assert.equal(rows[0].id, "h2");
	assert.equal(rows[0].state, "pending");
});

test("a handoff of another workspace is not reported", () => {
	const fixture = stores();
	fixture.retained.retainWithExpiry(
		{
			id: "h2",
			correlationId: "e2",
			workspace: "/tmp/other-workspace",
			state: "awaiting-recipient",
			createdAt: 1_000,
			summary: "The plan",
		},
		1_000,
	);

	const rows = handoffStatus({
		mailboxes: [],
		replies: fixture.replies,
		retained: fixture.retained,
		workspace: "/tmp/workspace",
	});

	assert.equal(rows.length, 0);
});

test("a handoff that is in the mailbox is reported once", () => {
	const fixture = stores();
	fixture.mailbox.publish(message("h1", "e1"));
	fixture.retained.retainWithExpiry(
		{
			id: "h1",
			correlationId: "e1",
			workspace: "/tmp/workspace",
			state: "awaiting-recipient",
			createdAt: 1_000,
			summary: "The plan",
		},
		1_000,
	);

	const rows = handoffStatus({
		mailboxes: [fixture.mailbox],
		replies: fixture.replies,
		retained: fixture.retained,
	});

	assert.equal(rows.length, 1);
	assert.equal(rows[0].state, "pending");
});

test("the text of the status names the identity, the state and the blocker", () => {
	const fixture = stores();
	fixture.mailbox.publish(message("h1", "e1"));
	fixture.replies.write({
		id: "h1-blocked",
		correlationId: "e1",
		event: "blocked",
		createdAt: 1_200,
		detail: "the plan waits for a decision",
	});

	const rows = handoffStatus({
		mailboxes: [fixture.mailbox],
		replies: fixture.replies,
	});
	const text = handoffStatusText(rows);

	assert.match(text, /h1/);
	assert.match(text, /blocked/);
	assert.match(text, /the plan waits for a decision/);
});

test("a handoff whose entry cannot be decoded is reported as unknown", () => {
	const fixture = stores();
	fixture.mailbox.publish(message("h1", "e1"));
	writeFileSync(
		join(fixture.base, "mailbox", "h1.json"),
		"{ this is not a mailbox entry\n",
	);

	const rows = handoffStatus({
		mailboxes: [fixture.mailbox],
		replies: fixture.replies,
	});

	assert.equal(rows.length, 1);
	assert.equal(rows[0].id, "h1");
	assert.equal(rows[0].state, "unknown");
	assert.equal(
		rows[0].blocker,
		"the entry of the mailbox cannot be read",
	);
	assert.equal(rows[0].correlationId, undefined);
});

test("a handoff whose record cannot be decoded is reported as unknown", () => {
	const fixture = stores();
	fixture.retained.retain({
		id: "h2",
		correlationId: "e2",
		workspace: "/tmp/workspace",
		state: "awaiting-recipient",
		createdAt: 1_000,
		expiresAt: 60_000,
		summary: "The plan",
	});
	writeFileSync(
		join(fixture.base, "retained", "h2.json"),
		"{ this is not a retained handoff\n",
	);

	const rows = handoffStatus({
		mailboxes: [fixture.mailbox],
		replies: fixture.replies,
		retained: fixture.retained,
	});

	assert.equal(rows.length, 1);
	assert.equal(rows[0].id, "h2");
	assert.equal(rows[0].state, "unknown");
	assert.equal(
		rows[0].blocker,
		"the record of the retained store cannot be read",
	);
});

test("a status without a handoff says so", () => {
	assert.equal(handoffStatusText([]), "No handoff is waiting.");
});
