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

	// The copy that the work moved from is invalidated through the
	// migration path: the old owner never delivers a work that moved
	// elsewhere.
	const moved = fixture.mailbox("agent-a").lookup("handoff-1");
	assert.equal(moved.outcome, "found");
	assert.equal(moved.entry.state, "cancelled");
	assert.equal(
		moved.entry.cancelledBy,
		"migration",
		"the copy that the work moved from was not invalidated through the migration path",
	);
});

test("a claimed copy of an agent that runs no more keeps the work where it is", () => {
	const fixture = stores();
	const workspace = temporary();
	fixture.retained.retainWithExpiry(retained({ workspace }), 1_000);

	// The copy of the work was taken by a session that runs no more: the
	// work was started, so it waits for a reconciliation before it can be
	// rerouted. An agent that runs no more does not prove that the work
	// was never started.
	const message = messageOf(
		"agent-a",
		"session-a",
		workspace,
		"handoff-1",
		"exchange-1",
	);
	fixture.mailbox("agent-a").publish(message);
	fixture.mailbox("agent-a").claim(message.id);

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
		0,
		"the work was handed over while a claimed copy existed",
	);
	assert.equal(
		fixture.mailbox("agent-b").pending().length,
		0,
		"a second copy of the work was queued",
	);
	assert.match(
		result.waiting[0].reason,
		/was claimed in the mailbox of agent-a/,
		"the reason does not name the claimed copy",
	);

	// The state of the copy is the evidence of the work: it is never
	// touched.
	const copy = fixture.mailbox("agent-a").lookup("handoff-1");
	assert.equal(copy.outcome, "found");
	assert.equal(copy.entry.state, "claimed");
});

test("a delivered copy of an agent that runs no more stays accepted", () => {
	const fixture = stores();
	const workspace = temporary();
	fixture.retained.retainWithExpiry(retained({ workspace }), 1_000);

	// The delivery of the copy was acknowledged: the work is accepted, and
	// an accepted work is never handed over again.
	const message = messageOf(
		"agent-a",
		"session-a",
		workspace,
		"handoff-1",
		"exchange-1",
	);
	fixture.mailbox("agent-a").publish(message);
	fixture.mailbox("agent-a").claim(message.id);
	fixture.mailbox("agent-a").acknowledge(message.id);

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
		0,
		"the work was handed over while a delivered copy existed",
	);
	assert.equal(
		fixture.mailbox("agent-b").pending().length,
		0,
		"a second copy of the work was queued",
	);
	assert.match(
		result.waiting[0].reason,
		/was delivered in the mailbox of agent-a and stays accepted/,
		"the reason does not name the delivered copy",
	);

	// The delivery stays what it is.
	const copy = fixture.mailbox("agent-a").lookup("handoff-1");
	assert.equal(copy.outcome, "found");
	assert.equal(copy.entry.state, "delivered");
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

test("the copy that the work moves from is invalidated even when the publication fails", () => {
	const fixture = stores();
	const workspace = temporary();
	fixture.retained.retainWithExpiry(retained({ workspace }), 1_000);

	// The copy of the work waits in the mailbox of an agent that runs no
	// more, so the work moves to the instance that runs.
	const message = messageOf(
		"agent-a",
		"session-a",
		workspace,
		"handoff-1",
		"exchange-1",
	);
	fixture.mailbox("agent-a").publish(message);

	const failing = {
		publish() {
			throw new Error("the mailbox is not writable");
		},
	};
	const result = rebindRetainedHandoffs({
		retained: fixture.retained,
		registrations: [registration("agent-b", "session-b", workspace)],
		mailbox: (agentId) =>
			agentId === "agent-b" ? failing : fixture.mailbox(agentId),
		mailboxes: [fixture.mailbox("agent-a"), fixture.mailbox("agent-b")],
		workspace,
		now: () => 2_000,
	});

	assert.equal(result.rebound.length, 0);
	assert.equal(
		result.waiting[0].reason,
		"the handoff could not be published into the mailbox",
	);

	// The copy that the work moved from is invalidated before the
	// publication: the work is neither lost nor delivered twice, and it
	// waits for a recipient once more.
	const moved = fixture.mailbox("agent-a").lookup("handoff-1");
	assert.equal(moved.outcome, "found");
	assert.equal(moved.entry.state, "cancelled");
	assert.equal(moved.entry.cancelledBy, "migration");
	const record = fixture.retained.read("handoff-1");
	assert.ok(record, "the work was lost when the publication failed");
	assert.equal(record.state, "awaiting-recipient");
});

test("a restart after the claim of a move leaves one copy of the handoff", () => {
	const fixture = stores();
	const workspace = temporary();
	fixture.retained.retainWithExpiry(
		retained({ workspace, held: false }),
		1_000,
	);

	// The copy of the work waits in the mailbox of Pi A, and Pi A runs no
	// more.
	fixture
		.mailbox("agent-a")
		.publish(
			messageOf("agent-a", "session-a", workspace, "handoff-1", "exchange-1"),
		);

	// The move of the work to Pi B claimed the record, and Pi exited
	// before the copy of Pi A was invalidated: the claim is durable, the
	// invalidation never happened.
	fixture.retained.claim(
		"handoff-1",
		registration("agent-b", "session-b", workspace),
		2_000,
	);

	// The restart: a new process, a new round.
	const result = rebindRetainedHandoffs({
		retained: fixture.retained,
		registrations: [registration("agent-b", "session-b", workspace)],
		mailbox: fixture.mailbox,
		mailboxes: [fixture.mailbox("agent-a"), fixture.mailbox("agent-b")],
		workspace,
		now: () => 3_000,
	});

	// The publication is resumed: the work was not stranded in the dark.
	assert.equal(result.reconciled.resumed.length, 1);
	assert.equal(result.reconciled.unresolved.length, 0);

	// The deployment holds one claimable copy of the work: the copy of Pi A
	// was invalidated before the copy of Pi B was published.
	const claimable =
		fixture.mailbox("agent-a").claimable().length +
		fixture.mailbox("agent-b").claimable().length;
	assert.equal(claimable, 1, "the deployment holds two copies of the work");
	assert.equal(fixture.mailbox("agent-a").pending().length, 0);
	assert.equal(fixture.mailbox("agent-b").pending().length, 1);

	// The copy of Pi A is the tombstone of the move: Pi A never delivers a
	// work that moved elsewhere.
	const moved = fixture.mailbox("agent-a").lookup("handoff-1");
	assert.equal(moved.outcome, "found");
	assert.equal(moved.entry.state, "cancelled");
	assert.equal(moved.entry.cancelledBy, "migration");

	// The identity of the work, its exchange and its hold survive the
	// interruption.
	const message = fixture.mailbox("agent-b").pending()[0].message;
	assert.equal(message.id, "handoff-1");
	assert.equal(message.correlationId, "exchange-1");
	assert.equal(message.held, false);
	assert.equal(message.plan.revision, "rev-1");
	const record = fixture.retained.read("handoff-1");
	assert.equal(record?.correlationId, "exchange-1");
	assert.equal(record?.held, false);
	// The claim of the work stays with the publication: the copy of Pi B
	// is the work of that claim, and a second claim of it would hand the
	// work over twice.
	assert.equal(record?.state, "claimed");
	assert.equal(record?.claim?.agentId, "agent-b");
});

test("a hold of the human survives an interrupted move", () => {
	const fixture = stores();
	const workspace = temporary();
	fixture.retained.retainWithExpiry(
		retained({ workspace, held: true }),
		1_000,
	);

	// The copy of the work waits in the mailbox of Pi A, and Pi A runs no
	// more.
	fixture
		.mailbox("agent-a")
		.publish(
			messageOf("agent-a", "session-a", workspace, "handoff-1", "exchange-1"),
		);

	// The move of the work to Pi B claimed the record, and Pi exited before
	// the copy of Pi A was invalidated.
	fixture.retained.claim(
		"handoff-1",
		registration("agent-b", "session-b", workspace),
		2_000,
	);

	const result = rebindRetainedHandoffs({
		retained: fixture.retained,
		registrations: [registration("agent-b", "session-b", workspace)],
		mailbox: fixture.mailbox,
		mailboxes: [fixture.mailbox("agent-a"), fixture.mailbox("agent-b")],
		workspace,
		now: () => 3_000,
	});

	// The human holds the work: it waits for the human and it is never
	// published automatically.
	assert.equal(result.reconciled.resumed.length, 0);
	assert.equal(fixture.mailbox("agent-b").pending().length, 0);
	const record = fixture.retained.read("handoff-1");
	assert.equal(record?.held, true, "the hold of the human was lost");
	assert.equal(record?.state, "awaiting-recipient");
	assert.equal(record?.correlationId, "exchange-1");
});

test("a cancellation that arrives while the move is interrupted ends the work", () => {
	const fixture = stores();
	const workspace = temporary();
	fixture.retained.retainWithExpiry(retained({ workspace }), 1_000);

	// The copy of the work waits in the mailbox of Pi A, and Pi A runs no
	// more.
	fixture
		.mailbox("agent-a")
		.publish(
			messageOf("agent-a", "session-a", workspace, "handoff-1", "exchange-1"),
		);

	// The move of the work to Pi B claimed the record, and Pi exited before
	// the copy of Pi A was invalidated.
	fixture.retained.claim(
		"handoff-1",
		registration("agent-b", "session-b", workspace),
		2_000,
	);

	// The user cancels the work while the move is interrupted: the
	// cancellation is final.
	fixture.mailbox("agent-a").cancel("handoff-1", "user");

	const result = rebindRetainedHandoffs({
		retained: fixture.retained,
		registrations: [registration("agent-b", "session-b", workspace)],
		mailbox: fixture.mailbox,
		mailboxes: [fixture.mailbox("agent-a"), fixture.mailbox("agent-b")],
		workspace,
		now: () => 3_000,
	});

	// The work is not handed over: the cancellation of the user survives
	// the interruption.
	assert.equal(result.reconciled.cancelled.length, 1);
	assert.equal(result.reconciled.resumed.length, 0);
	assert.equal(fixture.mailbox("agent-b").pending().length, 0);
	const record = fixture.retained.read("handoff-1");
	assert.equal(record?.state, "cancelled");
	const copy = fixture.mailbox("agent-a").lookup("handoff-1");
	assert.equal(copy.outcome, "found");
	assert.equal(copy.entry.state, "cancelled");
	assert.equal(copy.entry.cancelledBy, "user");
});

test("a delivery that arrives while the move is interrupted keeps the work accepted", () => {
	const fixture = stores();
	const workspace = temporary();
	fixture.retained.retainWithExpiry(retained({ workspace }), 1_000);

	// The copy of the work waits in the mailbox of Pi A, and Pi A runs no
	// more.
	const message = messageOf(
		"agent-a",
		"session-a",
		workspace,
		"handoff-1",
		"exchange-1",
	);
	fixture.mailbox("agent-a").publish(message);

	// The move of the work to Pi B claimed the record, and Pi exited before
	// the copy of Pi A was invalidated.
	fixture.retained.claim(
		"handoff-1",
		registration("agent-b", "session-b", workspace),
		2_000,
	);

	// The session of Pi A took the copy and acknowledged it: the work was
	// accepted, and an accepted work is never handed over again.
	fixture.mailbox("agent-a").claim(message.id);
	fixture.mailbox("agent-a").acknowledge(message.id);

	const result = rebindRetainedHandoffs({
		retained: fixture.retained,
		registrations: [registration("agent-b", "session-b", workspace)],
		mailbox: fixture.mailbox,
		mailboxes: [fixture.mailbox("agent-a"), fixture.mailbox("agent-b")],
		workspace,
		now: () => 3_000,
	});

	// The copy that was accepted owns the work: nothing is published a
	// second time.
	assert.equal(result.reconciled.owned.length, 1);
	assert.equal(result.reconciled.resumed.length, 0);
	assert.equal(fixture.mailbox("agent-b").pending().length, 0);
	assert.equal(result.rebound.length, 0);
	assert.match(
		result.waiting[0].reason,
		/was delivered in the mailbox of agent-a and stays accepted/,
		"the reason does not name the delivered copy",
	);
	const copy = fixture.mailbox("agent-a").lookup("handoff-1");
	assert.equal(copy.outcome, "found");
	assert.equal(copy.entry.state, "delivered");
});

test("the cancellation of the user at the boundary of the invalidation keeps the work out of the mailbox", () => {
	const fixture = stores();
	const workspace = temporary();
	fixture.retained.retainWithExpiry(retained({ workspace }), 1_000);

	// The copy of the work waits in the mailbox of Pi A, and Pi A runs no
	// more: the copy is stranded and the work moves to Pi B.
	fixture
		.mailbox("agent-a")
		.publish(
			messageOf("agent-a", "session-a", workspace, "handoff-1", "exchange-1"),
		);

	// The user cancels the work right before the invalidation of the move:
	// the decision arrives at the boundary of the transition.
	let predecessor;
	predecessor = new Mailbox(join(fixture.base, "mailboxes", "agent-a"), {
		agentId: "agent-a",
		beforeInvalidate: (id) => {
			predecessor.cancel(id, "user");
		},
	});

	const result = rebindRetainedHandoffs({
		retained: fixture.retained,
		registrations: [registration("agent-b", "session-b", workspace)],
		mailbox: fixture.mailbox,
		mailboxes: [predecessor, fixture.mailbox("agent-b")],
		workspace,
		now: () => 3_000,
	});

	// The work is not handed over: the cancellation of the user arrives
	// while the move runs, and it is never overwritten by the move.
	assert.equal(result.rebound.length, 0);
	assert.equal(result.waiting.length, 1);
	assert.match(
		result.waiting[0].reason,
		/was cancelled in the mailbox of agent-a/,
		"the reason does not name the cancelled copy",
	);
	assert.equal(fixture.mailbox("agent-b").pending().length, 0);
	const record = fixture.retained.read("handoff-1");
	assert.equal(record?.state, "cancelled");
	const copy = predecessor.lookup("handoff-1");
	assert.equal(copy.outcome, "found");
	assert.equal(copy.entry.state, "cancelled");
	assert.equal(copy.entry.cancelledBy, "user");
});

test("the cancellation of the user of the record at the boundary of the invalidation survives the release of the claim", () => {
	const fixture = stores();
	const workspace = temporary();
	fixture.retained.retainWithExpiry(retained({ workspace }), 1_000);

	// The copy of the work waits in the mailbox of Pi A, and Pi A runs no
	// more: the copy is stranded and the work moves to Pi B.
	fixture
		.mailbox("agent-a")
		.publish(
			messageOf("agent-a", "session-a", workspace, "handoff-1", "exchange-1"),
		);

	// The user cancels the record of the retained handoff right before the
	// invalidation of the move, and the copy is delivered while the move
	// runs: the work is not handed over, and the claim of the record is
	// given up. The release of the claim must not overwrite the
	// cancellation of the user.
	let predecessor;
	predecessor = new Mailbox(join(fixture.base, "mailboxes", "agent-a"), {
		agentId: "agent-a",
		beforeInvalidate: (id) => {
			fixture.retained.cancel("handoff-1");
			predecessor.claim(id);
			predecessor.acknowledge(id);
		},
	});

	const result = rebindRetainedHandoffs({
		retained: fixture.retained,
		registrations: [registration("agent-b", "session-b", workspace)],
		mailbox: fixture.mailbox,
		mailboxes: [predecessor, fixture.mailbox("agent-b")],
		workspace,
		now: () => 3_000,
	});

	assert.equal(result.rebound.length, 0);
	assert.equal(result.waiting.length, 1);
	assert.equal(fixture.mailbox("agent-b").pending().length, 0);
	const record = fixture.retained.read("handoff-1");
	assert.equal(record?.state, "cancelled");
	assert.equal(record?.cancelledBy, "user");
});

test("the acknowledgement at the boundary of the invalidation keeps the work out of the mailbox", () => {
	const fixture = stores();
	const workspace = temporary();
	fixture.retained.retainWithExpiry(retained({ workspace }), 1_000);

	// The copy of the work waits in the mailbox of Pi A, and Pi A runs no
	// more: the copy is stranded and the work moves to Pi B.
	fixture
		.mailbox("agent-a")
		.publish(
			messageOf("agent-a", "session-a", workspace, "handoff-1", "exchange-1"),
		);

	// The delivery is claimed and acknowledged right before the
	// invalidation of the move: the work was accepted while the move ran.
	// The acknowledgement needs the matching claim.
	let predecessor;
	predecessor = new Mailbox(join(fixture.base, "mailboxes", "agent-a"), {
		agentId: "agent-a",
		beforeInvalidate: (id) => {
			predecessor.claim(id);
			predecessor.acknowledge(id);
		},
	});

	const result = rebindRetainedHandoffs({
		retained: fixture.retained,
		registrations: [registration("agent-b", "session-b", workspace)],
		mailbox: fixture.mailbox,
		mailboxes: [predecessor, fixture.mailbox("agent-b")],
		workspace,
		now: () => 3_000,
	});

	// The work was accepted while the move ran: it stays accepted, and it
	// is never handed over again.
	assert.equal(result.rebound.length, 0);
	assert.equal(result.waiting.length, 1);
	assert.match(
		result.waiting[0].reason,
		/was delivered in the mailbox of agent-a and stays accepted/,
		"the reason does not name the delivered copy",
	);
	assert.equal(fixture.mailbox("agent-b").pending().length, 0);
	const copy = predecessor.lookup("handoff-1");
	assert.equal(copy.outcome, "found");
	assert.equal(copy.entry.state, "delivered");
});

test("a live owner of a copy keeps the work where it is when a move is interrupted", () => {
	const fixture = stores();
	const workspace = temporary();
	fixture.retained.retainWithExpiry(retained({ workspace }), 1_000);

	// The copy of the work waits in the mailbox of Pi A.
	fixture
		.mailbox("agent-a")
		.publish(
			messageOf("agent-a", "session-a", workspace, "handoff-1", "exchange-1"),
		);

	// The move of the work to Pi B claimed the record, and Pi exited before
	// the copy of Pi A was invalidated.
	fixture.retained.claim(
		"handoff-1",
		registration("agent-b", "session-b", workspace),
		2_000,
	);

	// Pi A runs again: the copy of the work is addressed, and a second copy
	// would fork it.
	const result = rebindRetainedHandoffs({
		retained: fixture.retained,
		registrations: [
			registration("agent-a", "session-a", temporary()),
			registration("agent-b", "session-b", workspace),
		],
		mailbox: fixture.mailbox,
		mailboxes: [fixture.mailbox("agent-a"), fixture.mailbox("agent-b")],
		workspace,
		now: () => 3_000,
	});

	assert.equal(result.reconciled.resumed.length, 0);
	assert.equal(result.rebound.length, 0);
	assert.equal(fixture.mailbox("agent-b").pending().length, 0);
	assert.match(
		result.waiting[0].reason,
		/already addressed in the mailbox of agent-a/,
		"the reason does not name the mailbox that holds the work",
	);
	const copy = fixture.mailbox("agent-a").lookup("handoff-1");
	assert.equal(copy.outcome, "found");
	assert.equal(copy.entry.state, "pending");
});

test("a copy of another exchange never settles an interrupted move", () => {
	const fixture = stores();
	const workspace = temporary();
	fixture.retained.retainWithExpiry(retained({ workspace }), 1_000);

	// The mailbox of Pi A holds a copy of another exchange under the
	// identity of this work: the state of that copy says nothing about
	// this work, and the copy is never touched.
	const foreign = createPlanHandoffMessage({
		id: "handoff-1",
		correlationId: "exchange-other",
		sender: { agentId: "codex", sessionId: "codex-1", workspace },
		recipient: {
			agentId: "agent-a",
			sessionId: "session-a",
			generation: 1,
			workspace,
		},
		plan: { revision: "rev-1", hash: "hash-1", summary: "The plan" },
		action: "review",
	});
	fixture.mailbox("agent-a").publish(foreign);

	// The move of the work to Pi B claimed the record, and Pi exited before
	// the copy of Pi A was invalidated.
	fixture.retained.claim(
		"handoff-1",
		registration("agent-b", "session-b", workspace),
		2_000,
	);

	const result = rebindRetainedHandoffs({
		retained: fixture.retained,
		registrations: [registration("agent-b", "session-b", workspace)],
		mailbox: fixture.mailbox,
		mailboxes: [fixture.mailbox("agent-a"), fixture.mailbox("agent-b")],
		workspace,
		now: () => 3_000,
	});

	// Nothing is proven, so nothing is handed over: the claim stays and the
	// work waits for a round that knows more.
	assert.equal(result.reconciled.resumed.length, 0);
	assert.equal(result.reconciled.unresolved.length, 1);
	assert.match(result.reconciled.unresolved[0].reason, /another exchange/);
	assert.equal(fixture.mailbox("agent-b").pending().length, 0);

	// The copy of another exchange is not touched.
	const copy = fixture.mailbox("agent-a").lookup("handoff-1");
	assert.equal(copy.outcome, "found");
	assert.equal(copy.entry.state, "pending");
	assert.equal(copy.entry.message.correlationId, "exchange-other");
});

test("a copy of another exchange does not move the work", () => {
	const fixture = stores();
	const workspace = temporary();
	fixture.retained.retainWithExpiry(retained({ workspace }), 1_000);

	// The mailbox of Pi A holds a copy of another exchange under the
	// identity of this work: the state of that copy says nothing about this
	// work, so the work waits and the copy is never touched.
	const foreign = createPlanHandoffMessage({
		id: "handoff-1",
		correlationId: "exchange-other",
		sender: { agentId: "codex", sessionId: "codex-1", workspace },
		recipient: {
			agentId: "agent-a",
			sessionId: "session-a",
			generation: 1,
			workspace,
		},
		plan: { revision: "rev-1", hash: "hash-1", summary: "The plan" },
		action: "review",
	});
	fixture.mailbox("agent-a").publish(foreign);

	const result = rebindRetainedHandoffs({
		retained: fixture.retained,
		registrations: [registration("agent-b", "session-b", workspace)],
		mailbox: fixture.mailbox,
		mailboxes: [fixture.mailbox("agent-a"), fixture.mailbox("agent-b")],
		workspace,
		now: () => 2_000,
	});

	// The work is not moved over a state that is unknown.
	assert.equal(result.rebound.length, 0);
	assert.equal(result.waiting.length, 1);
	assert.match(
		result.waiting[0].reason,
		/carries another exchange in the mailbox of agent-a/,
		"the reason does not name the copy that carries another exchange",
	);
	assert.equal(fixture.mailbox("agent-b").pending().length, 0);

	// The copy of another exchange is not touched.
	const copy = fixture.mailbox("agent-a").lookup("handoff-1");
	assert.equal(copy.outcome, "found");
	assert.equal(copy.entry.state, "pending");
	assert.equal(copy.entry.message.correlationId, "exchange-other");
});

test("a user cancellation at the boundary of a migration keeps the work out of the mailbox", () => {
	const fixture = stores();
	const workspace = temporary();

	// The record of the work carries the marker of a move that a crash
	// left unfinished: the copy of Pi A is still in its mailbox, and Pi A
	// runs no more.
	fixture.retained.retainWithExpiry(
		retained({
			workspace,
			migration: { messageId: "handoff-1", agentId: "agent-a" },
		}),
		1_000,
	);
	fixture
		.mailbox("agent-a")
		.publish(
			messageOf("agent-a", "session-a", workspace, "handoff-1", "exchange-1"),
		);

	// The user cancels the copy right before the invalidation of the move:
	// the decision arrives at the boundary of the transition.
	let predecessor;
	predecessor = new Mailbox(join(fixture.base, "mailboxes", "agent-a"), {
		agentId: "agent-a",
		beforeInvalidate: (id) => {
			predecessor.cancel(id, "user");
		},
	});

	const result = rebindRetainedHandoffs({
		retained: fixture.retained,
		registrations: [registration("agent-b", "session-b", workspace)],
		mailbox: (agentId) =>
			agentId === "agent-a" ? predecessor : fixture.mailbox(agentId),
		mailboxes: [predecessor, fixture.mailbox("agent-b")],
		workspace,
		now: () => 3_000,
	});

	// The work is not handed over: the cancellation of the user arrives
	// while the move runs, and it is never overwritten by the move.
	assert.equal(result.rebound.length, 0);
	assert.equal(fixture.mailbox("agent-b").pending().length, 0);
	const record = fixture.retained.read("handoff-1");
	assert.equal(record?.state, "cancelled");
	const copy = predecessor.lookup("handoff-1");
	assert.equal(copy.outcome, "found");
	assert.equal(copy.entry.state, "cancelled");
	assert.equal(copy.entry.cancelledBy, "user");
});
