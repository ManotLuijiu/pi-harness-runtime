/**
 * The reconciliation of the claims that a round interrupted.
 *
 * A retained handoff is claimed before it is published into the mailbox of
 * the instance that takes it. A process that exits between the two steps
 * leaves a record that is claimed and a mailbox that holds nothing, and
 * the next run skips such a record: the store hands out the records that
 * await a recipient.
 *
 * The tests use temporary directories and a fake clock: no real session, no
 * real store of the user, no provider.
 *
 * What the reconciliation has to keep:
 *
 * - the identity of the work, its exchange, its hold and its scope, so a
 *   resumed publication delivers the same handoff,
 * - one delivery: a handoff that was published and a handoff whose
 *   publication was resumed are one message in one mailbox,
 * - the truth about a mailbox that cannot be read: a missing entry is not
 *   a proof that the publication never happened,
 * - the finality of a cancellation of the user.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import {
	mkdtempSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { rebindRetainedHandoffs } from "../harness/plan-handoff-rebind.ts";
import { reconcileInterruptedClaims } from "../harness/plan-handoff-claims.ts";
import {
	receivePlans,
	acknowledgePlan,
	claimPlan,
} from "../harness/plan-handoff-bridge.ts";
import {
	createPlanHandoffMessage,
	Mailbox,
	PendingHandoffStore,
} from "../packages/plan-handoff/dist/index.js";

/** A temporary directory for a fixture. */
function temporary(prefix = "plan-handoff-claims-") {
	return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

/**
 * A registration of an instance, as the store of the runtime writes it.
 */
function registration(agentId, sessionId, workspace, generation = 1) {
	const now = Date.now();
	return {
		agentId,
		sessionId,
		generation,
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
			// The mailbox names its owner, like the mailbox of the runtime:
			// the check of the copies decides with the owner of a copy.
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
		held: false,
		scope: { paths: ["wiki/plan.md"] },
		...overrides,
	};
}

/**
 * The state a process that exited between the claim and the publication
 * leaves behind: the record is claimed for an instance, the mailbox of
 * that instance holds nothing.
 */
function claimedRecord(fixture, workspace, overrides = {}) {
	const record = retained({
		workspace,
		state: "claimed",
		requestedAgentId: "agent-a",
		requestedSessionId: "session-a",
		claim: {
			agentId: "agent-a",
			sessionId: "session-a",
			generation: 1,
			claimedAt: 1_500,
		},
		...overrides,
	});
	fixture.retained.retainWithExpiry(record, 1_000);
	return record;
}

test("a claim names the instance and the generation of the destination", () => {
	const fixture = stores();
	const workspace = temporary();
	fixture.retained.retainWithExpiry(retained({ workspace }), 1_000);

	const claimed = fixture.retained.claim(
		"handoff-1",
		registration("agent-a", "session-a", workspace, 7),
		2_000,
	);

	assert.equal(claimed?.state, "claimed");
	// The destination of the claim is named with its generation: a round
	// that starts later has to know where the publication was headed.
	assert.equal(claimed?.claim?.agentId, "agent-a");
	assert.equal(claimed?.claim?.sessionId, "session-a");
	assert.equal(claimed?.claim?.generation, 7);
	assert.equal(claimed?.claim?.claimedAt, 2_000);
});

test("a release gives the destination up and keeps the work", () => {
	const fixture = stores();
	const workspace = temporary();
	fixture.retained.retainWithExpiry(retained({ workspace }), 1_000);
	fixture.retained.claim(
		"handoff-1",
		registration("agent-a", "session-a", workspace),
		2_000,
	);

	const released = fixture.retained.releaseClaim("handoff-1");

	// The work waits for a recipient once more, and the identity of the
	// work, its exchange and its hold survive the release.
	assert.equal(released?.state, "awaiting-recipient");
	assert.equal(released?.claim, undefined);
	assert.equal(released?.requestedAgentId, undefined);
	assert.equal(released?.id, "handoff-1");
	assert.equal(released?.correlationId, "exchange-1");
	assert.equal(released?.held, false);
	assert.equal(fixture.retained.awaiting(3_000).length, 1);
});

test("a process that exits after the claim delivers the handoff once", () => {
	const fixture = stores();
	const workspace = temporary();
	claimedRecord(fixture, workspace);
	// The mailbox of the destination holds nothing: the process exited
	// between the claim and the publication.
	assert.equal(fixture.mailbox("agent-a").pending().length, 0);

	const result = rebindRetainedHandoffs({
		retained: fixture.retained,
		registrations: [registration("agent-a", "session-a", workspace)],
		mailboxes: [fixture.mailbox("agent-a"), fixture.mailbox("agent-b")],
		mailbox: fixture.mailbox,
		workspace,
		now: () => 2_000,
	});

	// The publication is resumed: the work is not stranded in the dark.
	assert.equal(result.reconciled.resumed.length, 1);
	assert.equal(result.reconciled.unresolved.length, 0);
	const queued = fixture.mailbox("agent-a").pending();
	assert.equal(queued.length, 1);
	// The identity of the work, its exchange, its hold and its scope
	// survive the interruption.
	const message = queued[0].message;
	assert.equal(message.id, "handoff-1");
	assert.equal(message.correlationId, "exchange-1");
	assert.equal(message.held, false);
	assert.equal(message.scope?.paths?.[0], "wiki/plan.md");
	assert.equal(message.plan.revision, "rev-1");

	// The delivery: the receiver accepts the plan once, and the plan is
	// not delivered a second time after the acknowledgement.
	const live = registration("agent-a", "session-a", workspace);
	const delivered = receivePlans({
		registration: live,
		mailbox: fixture.mailbox("agent-a"),
	});
	assert.equal(delivered.length, 1);
	assert.equal(delivered[0].id, "handoff-1");
	assert.equal(delivered[0].correlationId, "exchange-1");
	// The delivery needs the matching claim: the recipient claims the plan
	// it delivers and acknowledges it afterwards.
	assert.equal(
		claimPlan("agent-a", "handoff-1", fixture.mailbox("agent-a")),
		true,
	);
	assert.equal(
		acknowledgePlan("agent-a", "handoff-1", fixture.mailbox("agent-a")),
		true,
	);
	const again = receivePlans({
		registration: live,
		mailbox: fixture.mailbox("agent-a"),
	});
	assert.equal(again.length, 0);
	assert.equal(fixture.mailbox("agent-a").entries().length, 1);
});

test("a process that exits after the publication delivers the handoff once", () => {
	const fixture = stores();
	const workspace = temporary();
	claimedRecord(fixture, workspace);
	// The publication happened: the mailbox of the destination holds the
	// plan, and the process exited before the acknowledgement.
	fixture.mailbox("agent-a").publish({
		id: "handoff-1",
		correlationId: "exchange-1",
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
		plan: {
			revision: "rev-1",
			hash: "hash-1",
			summary: "The plan",
		},
		action: "review",
		held: false,
		publishedAt: 1_600,
	});

	const result = rebindRetainedHandoffs({
		retained: fixture.retained,
		registrations: [registration("agent-a", "session-a", workspace)],
		mailboxes: [fixture.mailbox("agent-a"), fixture.mailbox("agent-b")],
		mailbox: fixture.mailbox,
		workspace,
		now: () => 2_000,
	});

	// The publication was already there: the state of the mailbox is
	// preserved and nothing is published a second time.
	assert.equal(result.reconciled.delivered.length, 1);
	assert.equal(result.reconciled.resumed.length, 0);
	assert.equal(fixture.mailbox("agent-a").entries().length, 1);

	const live = registration("agent-a", "session-a", workspace);
	const delivered = receivePlans({
		registration: live,
		mailbox: fixture.mailbox("agent-a"),
	});
	assert.equal(delivered.length, 1);
	assert.equal(delivered[0].id, "handoff-1");
	// The delivery needs the matching claim: the recipient claims the plan
	// it delivers and acknowledges it afterwards.
	assert.equal(
		claimPlan("agent-a", "handoff-1", fixture.mailbox("agent-a")),
		true,
	);
	assert.equal(
		acknowledgePlan("agent-a", "handoff-1", fixture.mailbox("agent-a")),
		true,
	);
	const again = receivePlans({
		registration: live,
		mailbox: fixture.mailbox("agent-a"),
	});
	assert.equal(again.length, 0);
	assert.equal(fixture.mailbox("agent-a").entries().length, 1);
});

test("a mailbox that cannot be read leaves the claim unresolved", () => {
	const fixture = stores();
	const workspace = temporary();
	claimedRecord(fixture, workspace);
	// The mailbox of the destination cannot be listed: a missing entry is
	// not a proof that the publication never happened.
	mkdirSync(join(fixture.base, "mailboxes"), { recursive: true });
	writeFileSync(join(fixture.base, "mailboxes", "agent-a"), "not a mailbox");

	const result = reconcileInterruptedClaims({
		retained: fixture.retained,
		registrations: [registration("agent-a", "session-a", workspace)],
		mailbox: fixture.mailbox,
		mailboxes: [fixture.mailbox("agent-a"), fixture.mailbox("agent-b")],
		now: () => 2_000,
	});

	// Nothing is proven, so nothing is handed over, and the work is not
	// lost either: the record waits with its claim.
	assert.equal(result.resumed.length, 0);
	assert.equal(result.released.length, 0);
	assert.equal(result.unresolved.length, 1);
	assert.match(result.unresolved[0].reason, /cannot be read/);
	const record = fixture.retained.read("handoff-1");
	assert.equal(record?.state, "claimed");
	assert.equal(record?.id, "handoff-1");
});

test("the cancellation of the user ends the work of an interrupted claim", () => {
	const fixture = stores();
	const workspace = temporary();
	claimedRecord(fixture, workspace);
	fixture.mailbox("agent-a").publish({
		id: "handoff-1",
		correlationId: "exchange-1",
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
		plan: {
			revision: "rev-1",
			hash: "hash-1",
			summary: "The plan",
		},
		action: "review",
		held: false,
		publishedAt: 1_600,
	});
	fixture.mailbox("agent-a").cancel("handoff-1");

	const result = reconcileInterruptedClaims({
		retained: fixture.retained,
		registrations: [registration("agent-a", "session-a", workspace)],
		mailbox: fixture.mailbox,
		mailboxes: [fixture.mailbox("agent-a"), fixture.mailbox("agent-b")],
		now: () => 2_000,
	});

	// The cancellation of the user is final: the work goes with it.
	assert.equal(result.cancelled.length, 1);
	assert.equal(fixture.retained.read("handoff-1")?.state, "cancelled");
	assert.equal(fixture.retained.awaiting(2_000).length, 0);
});

test("a destination that runs no more releases the claim", () => {
	const fixture = stores();
	const workspace = temporary();
	claimedRecord(fixture, workspace);

	const result = reconcileInterruptedClaims({
		retained: fixture.retained,
		registrations: [],
		mailbox: fixture.mailbox,
		mailboxes: [fixture.mailbox("agent-a"), fixture.mailbox("agent-b")],
		now: () => 2_000,
	});

	// The work waits for a recipient once more, and the routing starts
	// again.
	assert.equal(result.released.length, 1);
	const record = fixture.retained.read("handoff-1");
	assert.equal(record?.state, "awaiting-recipient");
	assert.equal(record?.id, "handoff-1");
	assert.equal(record?.correlationId, "exchange-1");
	assert.equal(fixture.retained.awaiting(2_000).length, 1);
});

test("a released claim is delivered once by the next round", () => {
	const fixture = stores();
	const workspace = temporary();
	claimedRecord(fixture, workspace);

	// The first round finds that the instance of the claim runs no more.
	const first = rebindRetainedHandoffs({
		retained: fixture.retained,
		registrations: [],
		mailboxes: [fixture.mailbox("agent-a"), fixture.mailbox("agent-b")],
		mailbox: fixture.mailbox,
		workspace,
		now: () => 2_000,
	});
	assert.equal(first.reconciled.released.length, 1);

	// The second round finds an instance of the workspace and hands the
	// work over once.
	const second = rebindRetainedHandoffs({
		retained: fixture.retained,
		registrations: [registration("agent-b", "session-b", workspace)],
		mailboxes: [fixture.mailbox("agent-a"), fixture.mailbox("agent-b")],
		mailbox: fixture.mailbox,
		workspace,
		now: () => 3_000,
	});
	assert.equal(second.rebound.length, 1);
	assert.equal(second.rebound[0].id, "handoff-1");
	assert.equal(second.rebound[0].correlationId, "exchange-1");
	assert.equal(fixture.mailbox("agent-b").pending().length, 1);
	assert.equal(fixture.mailbox("agent-a").pending().length, 0);
});

test("a held handoff is never published by the reconciliation", () => {
	const fixture = stores();
	const workspace = temporary();
	claimedRecord(fixture, workspace, { held: true });

	const result = reconcileInterruptedClaims({
		retained: fixture.retained,
		registrations: [registration("agent-a", "session-a", workspace)],
		mailbox: fixture.mailbox,
		mailboxes: [fixture.mailbox("agent-a"), fixture.mailbox("agent-b")],
		now: () => 2_000,
	});

	// The hold belongs to the handoff: the work waits for the human and
	// it is never published automatically.
	assert.equal(result.resumed.length, 0);
	assert.equal(result.released.length, 1);
	assert.equal(fixture.mailbox("agent-a").pending().length, 0);
	const record = fixture.retained.read("handoff-1");
	assert.equal(record?.held, true);
	assert.equal(record?.state, "awaiting-recipient");
});

test("a claim of an earlier version names the agent of the record", () => {
	const fixture = stores();
	const workspace = temporary();
	// A record that was claimed before the claim carried the generation
	// names the destination in the requested fields of the record.
	fixture.retained.retainWithExpiry(
		retained({
			workspace,
			state: "claimed",
			requestedAgentId: "agent-a",
			requestedSessionId: "session-a",
		}),
		1_000,
	);

	const result = reconcileInterruptedClaims({
		retained: fixture.retained,
		registrations: [registration("agent-a", "session-a", workspace)],
		mailbox: fixture.mailbox,
		mailboxes: [fixture.mailbox("agent-a"), fixture.mailbox("agent-b")],
		now: () => 2_000,
	});

	assert.equal(result.resumed.length, 1);
	assert.equal(fixture.mailbox("agent-a").pending().length, 1);
	assert.equal(fixture.mailbox("agent-a").pending()[0].message.id, "handoff-1");
});

test("an entry that cannot be decoded leaves the claim unresolved", () => {
	const fixture = stores();
	const workspace = temporary();
	claimedRecord(fixture, workspace);

	// The mailbox of the destination is readable and holds an entry that
	// cannot be decoded: the delivery state of the work is unknown, and the
	// work is never requeued over it.
	const directory = join(fixture.base, "mailboxes", "agent-a");
	mkdirSync(directory, { recursive: true });
	writeFileSync(join(directory, "handoff-1.json"), "{ this is not json");

	const result = reconcileInterruptedClaims({
		retained: fixture.retained,
		registrations: [registration("agent-a", "session-a", workspace)],
		mailbox: fixture.mailbox,
		mailboxes: [fixture.mailbox("agent-a"), fixture.mailbox("agent-b")],
		now: () => 2_000,
	});

	assert.equal(result.resumed.length, 0, "the work was handed over again");
	assert.equal(result.released.length, 0, "the claim was given up");
	assert.equal(result.unresolved.length, 1);
	assert.match(result.unresolved[0].reason, /cannot be decoded/);
	// The evidence stays: the file is not replaced by a pending copy.
	assert.equal(
		readFileSync(join(directory, "handoff-1.json"), "utf8"),
		"{ this is not json",
		"the entry of the mailbox was replaced",
	);
	assert.equal(
		fixture.retained.read("handoff-1")?.state,
		"claimed",
		"the claim of the work was given up",
	);
});

test("an entry that cannot be read leaves the claim unresolved", () => {
	const fixture = stores();
	const workspace = temporary();
	claimedRecord(fixture, workspace);

	// The entry of the destination cannot be read: the path of the entry is
	// a folder, so the read fails with an error that is not an absence.
	const directory = join(fixture.base, "mailboxes", "agent-a");
	mkdirSync(join(directory, "handoff-1.json"), { recursive: true });

	const result = reconcileInterruptedClaims({
		retained: fixture.retained,
		registrations: [registration("agent-a", "session-a", workspace)],
		mailbox: fixture.mailbox,
		mailboxes: [fixture.mailbox("agent-a"), fixture.mailbox("agent-b")],
		now: () => 2_000,
	});

	assert.equal(result.resumed.length, 0, "the work was handed over again");
	assert.equal(result.unresolved.length, 1);
	assert.match(result.unresolved[0].reason, /cannot be decoded/);
	assert.equal(
		fixture.retained.read("handoff-1")?.state,
		"claimed",
		"the claim of the work was given up",
	);
});

test("a registration with another session is not published to directly", () => {
	const fixture = stores();
	const workspace = temporary();
	claimedRecord(fixture, workspace);

	// The instance of the agent runs with another session and another
	// generation: it is another instance, and the work of the claim goes
	// through the normal routing instead of being published to it.
	const result = reconcileInterruptedClaims({
		retained: fixture.retained,
		registrations: [registration("agent-a", "session-b", workspace, 5)],
		mailbox: fixture.mailbox,
		mailboxes: [fixture.mailbox("agent-a"), fixture.mailbox("agent-b")],
		now: () => 2_000,
	});

	assert.equal(result.resumed.length, 0, "the work was handed to another session");
	assert.equal(result.released.length, 1, "the claim was not given up");
	assert.equal(
		fixture.mailbox("agent-a").entries().length,
		0,
		"the work was published to the wrong instance",
	);
	const record = fixture.retained.read("handoff-1");
	assert.equal(record?.state, "awaiting-recipient");
	assert.equal(record?.claim, undefined);
});

test("a copy of another exchange does not settle the claim", () => {
	const fixture = stores();
	const workspace = temporary();
	claimedRecord(fixture, workspace);

	// The mailbox holds a copy of another exchange under the identity of
	// this work: a copy that belongs to something else never settles the
	// claim of this work.
	const message = createPlanHandoffMessage({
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
		now: () => 1_500,
	});
	fixture.mailbox("agent-a").publish(message);

	const result = reconcileInterruptedClaims({
		retained: fixture.retained,
		registrations: [registration("agent-a", "session-a", workspace)],
		mailbox: fixture.mailbox,
		mailboxes: [fixture.mailbox("agent-a"), fixture.mailbox("agent-b")],
		now: () => 2_000,
	});

	assert.equal(result.delivered.length, 0, "a copy of another exchange settled the claim");
	assert.equal(result.resumed.length, 0);
	assert.equal(result.unresolved.length, 1);
	assert.match(result.unresolved[0].reason, /another exchange/);
	assert.equal(
		fixture.retained.read("handoff-1")?.state,
		"claimed",
		"the claim of the work was given up",
	);
});

test("a claim of an earlier version stays reconcilable", () => {
	const fixture = stores();
	const workspace = temporary();
	// A record of an earlier version names no generation: the generation
	// is not compared, and the work is resumed for the instance that is
	// live now.
	fixture.retained.retainWithExpiry(
		retained({
			workspace,
			state: "claimed",
			requestedAgentId: "agent-a",
			requestedSessionId: "session-a",
		}),
		1_000,
	);

	const result = reconcileInterruptedClaims({
		retained: fixture.retained,
		registrations: [registration("agent-a", "session-a", workspace, 9)],
		mailbox: fixture.mailbox,
		mailboxes: [fixture.mailbox("agent-a"), fixture.mailbox("agent-b")],
		now: () => 2_000,
	});

	assert.equal(result.resumed.length, 1);
	const entry = fixture.mailbox("agent-a").pending()[0];
	assert.equal(entry?.message.id, "handoff-1");
	assert.equal(entry?.message.recipient.generation, 9);
});

test("the cancellation of the user at the boundary of the invalidation ends the work", () => {
	const fixture = stores();
	const workspace = temporary();
	claimedRecord(fixture, workspace);

	// The copy of the work waits in the mailbox of Pi B, and Pi B runs no
	// more: the copy is stranded and the work moves to the instance of the
	// claim.
	const message = createPlanHandoffMessage({
		id: "handoff-1",
		correlationId: "exchange-1",
		sender: { agentId: "codex", sessionId: "codex-1", workspace },
		recipient: {
			agentId: "agent-b",
			sessionId: "session-b",
			generation: 1,
			workspace,
		},
		plan: { revision: "rev-1", hash: "hash-1", summary: "The plan" },
		action: "review",
		now: () => 1_500,
	});
	fixture.mailbox("agent-b").publish(message);

	// The user cancels the work right before the invalidation of the move:
	// the decision arrives at the boundary of the transition.
	let predecessor;
	predecessor = new Mailbox(join(fixture.base, "mailboxes", "agent-b"), {
		agentId: "agent-b",
		beforeInvalidate: (id) => {
			predecessor.cancel(id, "user");
		},
	});

	const result = reconcileInterruptedClaims({
		retained: fixture.retained,
		registrations: [registration("agent-a", "session-a", workspace)],
		mailbox: fixture.mailbox,
		mailboxes: [fixture.mailbox("agent-a"), predecessor],
		now: () => 2_000,
	});

	// The work is not handed over: the cancellation of the user arrives
	// while the move runs, and it is never overwritten by the move.
	assert.equal(result.resumed.length, 0);
	assert.equal(result.cancelled.length, 1);
	assert.equal(result.cancelled[0], "handoff-1");
	assert.equal(fixture.mailbox("agent-a").pending().length, 0);
	const record = fixture.retained.read("handoff-1");
	assert.equal(record?.state, "cancelled");
	const copy = predecessor.lookup("handoff-1");
	assert.equal(copy.outcome, "found");
	assert.equal(copy.entry.state, "cancelled");
	assert.equal(copy.entry.cancelledBy, "user");
});

test("the acknowledgement at the boundary of the invalidation keeps the work accepted", () => {
	const fixture = stores();
	const workspace = temporary();
	claimedRecord(fixture, workspace);

	// The copy of the work waits in the mailbox of Pi B, and Pi B runs no
	// more: the copy is stranded and the work moves to the instance of the
	// claim.
	const message = createPlanHandoffMessage({
		id: "handoff-1",
		correlationId: "exchange-1",
		sender: { agentId: "codex", sessionId: "codex-1", workspace },
		recipient: {
			agentId: "agent-b",
			sessionId: "session-b",
			generation: 1,
			workspace,
		},
		plan: { revision: "rev-1", hash: "hash-1", summary: "The plan" },
		action: "review",
		now: () => 1_500,
	});
	fixture.mailbox("agent-b").publish(message);

	// The session of Pi B claims the copy and acknowledges it right before
	// the invalidation of the move: the delivery arrives at the boundary of
	// the transition. The acknowledgement needs the matching claim.
	let predecessor;
	predecessor = new Mailbox(join(fixture.base, "mailboxes", "agent-b"), {
		agentId: "agent-b",
		beforeInvalidate: (id) => {
			predecessor.claim(id);
			predecessor.acknowledge(id);
		},
	});

	const result = reconcileInterruptedClaims({
		retained: fixture.retained,
		registrations: [registration("agent-a", "session-a", workspace)],
		mailbox: fixture.mailbox,
		mailboxes: [fixture.mailbox("agent-a"), predecessor],
		now: () => 2_000,
	});

	// The work was accepted while the move ran: it stays accepted, and it
	// is never handed over again.
	assert.equal(result.resumed.length, 0);
	assert.equal(result.owned.length, 1);
	assert.equal(result.owned[0], "handoff-1");
	assert.equal(fixture.mailbox("agent-a").pending().length, 0);
	const copy = predecessor.lookup("handoff-1");
	assert.equal(copy.outcome, "found");
	assert.equal(copy.entry.state, "delivered");
});

test("the reconciliation invalidates the copy that the work moves from", () => {
	const fixture = stores();
	const workspace = temporary();
	claimedRecord(fixture, workspace);

	// The copy of the work waits in the mailbox of Pi B, and Pi B runs no
	// more: the copy is stranded and the work moves to the instance of the
	// claim.
	const message = createPlanHandoffMessage({
		id: "handoff-1",
		correlationId: "exchange-1",
		sender: { agentId: "codex", sessionId: "codex-1", workspace },
		recipient: {
			agentId: "agent-b",
			sessionId: "session-b",
			generation: 1,
			workspace,
		},
		plan: { revision: "rev-1", hash: "hash-1", summary: "The plan" },
		action: "review",
		now: () => 1_500,
	});
	fixture.mailbox("agent-b").publish(message);

	const result = reconcileInterruptedClaims({
		retained: fixture.retained,
		registrations: [registration("agent-a", "session-a", workspace)],
		mailbox: fixture.mailbox,
		mailboxes: [fixture.mailbox("agent-a"), fixture.mailbox("agent-b")],
		now: () => 2_000,
	});

	// The publication is resumed, and the copy that the work moves from is
	// invalidated before it: the deployment holds one copy of the work.
	assert.equal(result.resumed.length, 1);
	const moved = fixture.mailbox("agent-b").lookup("handoff-1");
	assert.equal(moved.outcome, "found");
	assert.equal(moved.entry.state, "cancelled");
	assert.equal(moved.entry.cancelledBy, "migration");
	assert.equal(fixture.mailbox("agent-a").pending().length, 1);
});
