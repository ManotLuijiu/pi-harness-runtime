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
	acknowledgementOf,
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

// ---------------------------------------------------------------------------
// The meaning of an acknowledgement of a delivery
// ---------------------------------------------------------------------------

/**
 * A reply of an exchange.
 *
 * @param event The event of the reply.
 * @param createdAt When the reply was written.
 * @param detail The payload of the reply.
 */
function reply(event, createdAt = 1_000, detail = undefined) {
	return {
		id: `h1-${event}`,
		correlationId: "e1",
		event,
		createdAt,
		...(detail ? { detail } : {}),
	};
}

test("every acknowledgement of a delivery has exactly one meaning", () => {
	assert.equal(acknowledgementOf([]), "unknown");
	assert.equal(acknowledgementOf([reply("received")]), "accepted");
	assert.equal(acknowledgementOf([reply("started")]), "accepted");
	assert.equal(acknowledgementOf([reply("result")]), "accepted");
	assert.equal(acknowledgementOf([reply("completed")]), "accepted");
	assert.equal(acknowledgementOf([reply("queued")]), "queued");
	assert.equal(acknowledgementOf([reply("blocked")]), "refused");
	assert.equal(acknowledgementOf([reply("failed")]), "failed");
});

test("the last acknowledgement of a delivery is the one that counts", () => {
	assert.equal(
		acknowledgementOf([reply("queued", 1), reply("received", 2)]),
		"accepted",
	);
	assert.equal(
		acknowledgementOf([reply("received", 1), reply("queued", 2)]),
		"queued",
	);
});

test("a reply about the work never changes the meaning of the delivery", () => {
	const work = {
		...reply("blocked", 2),
		board: { blocker: "the owner decides" },
	};
	assert.equal(acknowledgementOf([reply("received", 1), work]), "accepted");
});

test("a plan that was refused and handed over again is accepted", () => {
	const fixture = stores();
	fixture.mailbox.publish(message("h1", "e1"));
	fixture.replies.write({
		id: "h1-blocked",
		correlationId: "e1",
		event: "blocked",
		createdAt: 1_100,
		detail: "the artifact changed on the way",
	});
	fixture.replies.write({
		id: "h1-received",
		correlationId: "e1",
		event: "received",
		createdAt: 1_200,
	});

	const rows = handoffStatus({
		mailboxes: [fixture.mailbox],
		replies: fixture.replies,
	});

	// The plan was handed over after the refusal, so the exchange is
	// accepted and the refusal is history.
	assert.equal(rows[0].state, "accepted");
	assert.equal(rows[0].blocker, undefined);
});

test("a handover that failed after the receipt is blocked", () => {
	const fixture = stores();
	fixture.mailbox.publish(message("h1", "e1"));
	fixture.replies.write({
		id: "h1-received",
		correlationId: "e1",
		event: "received",
		createdAt: 1_100,
	});
	fixture.replies.write({
		id: "h1-failed",
		correlationId: "e1",
		event: "failed",
		createdAt: 1_200,
		detail: "the session could not take the delivery",
	});

	const rows = handoffStatus({
		mailboxes: [fixture.mailbox],
		replies: fixture.replies,
	});

	// The end of the exchange wins over its beginning: the handover that
	// failed afterwards is blocked, and the failure is the reason.
	assert.equal(rows[0].state, "blocked");
	assert.equal(rows[0].blocker, "the session could not take the delivery");
});

test("a reply about the work names the blocker of the state it decides", () => {
	const fixture = stores();
	fixture.mailbox.publish(message("h1", "e1"));
	fixture.replies.write({
		id: "h1-received",
		correlationId: "e1",
		event: "received",
		createdAt: 1_100,
	});
	fixture.replies.write({
		id: "h1-question",
		correlationId: "e1",
		event: "question",
		createdAt: 1_200,
		detail: "which plan do you mean?",
		board: { nextAction: "the owner answers the question" },
	});

	const rows = handoffStatus({
		mailboxes: [fixture.mailbox],
		replies: fixture.replies,
	});

	// The work waits for the owner, so the row names the question and
	// not the receipt of the plan.
	assert.equal(rows[0].state, "needs_review");
	assert.equal(rows[0].blocker, "which plan do you mean?");
});

test("the blocker of a reply without a detail is the reason of its board", () => {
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
		board: { blocker: "the owner decides" },
	});

	const rows = handoffStatus({
		mailboxes: [fixture.mailbox],
		replies: fixture.replies,
	});

	// A reply without a detail still names its reason on its board.
	assert.equal(rows[0].state, "blocked");
	assert.equal(rows[0].blocker, "the owner decides");
});

test("a plan that waits names what waits it", () => {
	const fixture = stores();
	fixture.mailbox.publish(message("h1", "e1"));
	fixture.replies.write({
		id: "h1-queued",
		correlationId: "e1",
		event: "queued",
		createdAt: 1_100,
		detail: "the session is paused, so the plan waits",
	});

	const rows = handoffStatus({
		mailboxes: [fixture.mailbox],
		replies: fixture.replies,
	});

	assert.equal(rows[0].state, "pending");
	assert.equal(rows[0].blocker, "the session is paused, so the plan waits");
});

test("a handover that failed is blocked and names the failure", () => {
	const fixture = stores();
	fixture.mailbox.publish(message("h1", "e1"));
	fixture.replies.write({
		id: "h1-failed",
		correlationId: "e1",
		event: "failed",
		createdAt: 1_100,
		detail: "the session could not take the delivery",
	});

	const rows = handoffStatus({
		mailboxes: [fixture.mailbox],
		replies: fixture.replies,
	});

	assert.equal(rows[0].state, "blocked");
	assert.equal(rows[0].blocker, "the session could not take the delivery");
});

test("a plan that waited and was taken afterwards names no blocker", () => {
	const fixture = stores();
	fixture.mailbox.publish(message("h1", "e1"));
	fixture.replies.write({
		id: "h1-queued",
		correlationId: "e1",
		event: "queued",
		createdAt: 1_100,
		detail: "the session is paused, so the plan waits",
	});
	fixture.replies.write({
		id: "h1-received",
		correlationId: "e1",
		event: "received",
		createdAt: 1_200,
	});

	const rows = handoffStatus({
		mailboxes: [fixture.mailbox],
		replies: fixture.replies,
	});

	assert.equal(rows[0].state, "accepted");
	assert.equal(rows[0].blocker, undefined);
});
