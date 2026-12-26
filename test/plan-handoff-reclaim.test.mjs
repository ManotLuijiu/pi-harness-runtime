/**
 * The reclaim of the work of an agent that runs no more.
 *
 * A handoff that was published into the mailbox of an instance that
 * exited waits there forever: the receiver of the deployment reads the
 * mailbox of its own agent, and the agent that owns the copy runs no
 * more. The copy is not lost - the deployment keeps the mailbox of every
 * agent it ever knew - but nobody reads it, so the work of that copy
 * never reaches a session.
 *
 * What the reclaim has to keep:
 *
 * - the identity of the work: the copy keeps its message id, so the
 *   session that receives it answers under the exchange that was
 *   published first,
 * - the exchange, the sender, the intent, the revision, the artifact and
 *   the hold of the human: the work that moves is the work that waited,
 * - one delivery: the copy of the mailbox becomes the tombstone of the
 *   move, and the work is published once,
 * - the boundary of a project: the work of another workspace is never
 *   taken over,
 * - the state of the other copies: a copy that was delivered, claimed,
 *   refused or cancelled by the user is a decision, and it is never
 *   touched.
 *
 * The tests use temporary directories and a fake clock: no real session,
 * no real store of the user, no provider.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { reclaimOrphanedWork } from "../harness/plan-handoff-reclaim.ts";
import { startPlanReceiver } from "../harness/plan-handoff-receiver.ts";
import {
	Mailbox,
	PendingHandoffStore,
	createPlanHandoffMessage,
} from "../packages/plan-handoff/dist/index.js";

/** A temporary directory for a fixture. */
function temporary(prefix = "plan-handoff-reclaim-") {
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

/** The store of the retained handoffs and the mailboxes of a deployment. */
function deployment() {
	const base = temporary();
	const mailboxes = new Map();
	return {
		base,
		retained: new PendingHandoffStore(join(base, "retained")),
		mailbox(agentId) {
			const existing = mailboxes.get(agentId);
			if (existing) return existing;
			const mailbox = new Mailbox(join(base, "mailboxes", agentId), {
				agentId,
			});
			mailboxes.set(agentId, mailbox);
			return mailbox;
		},
		/** Every mailbox of the deployment, including the empty ones. */
		all(...agentIds) {
			return agentIds.map((agentId) => this.mailbox(agentId));
		},
	};
}

/**
 * A message of a handoff that waits in the mailbox of a recipient.
 */
function messageOf(state, handoffId, correlationId, agentId, sessionId, options = {}) {
	return createPlanHandoffMessage({
		id: handoffId,
		correlationId,
		sender: {
			agentId: options.senderAgentId ?? "claude",
			sessionId: options.senderSessionId ?? "claude-session",
			workspace: options.workspace ?? state.workspace,
			...(options.senderLabel ? { label: options.senderLabel } : {}),
		},
		recipient: {
			agentId,
			sessionId,
			generation: options.generation ?? 1,
			workspace: options.workspace ?? state.workspace,
		},
		plan: {
			revision: options.revision ?? "bridge-1",
			hash: options.hash ?? "hash-of-the-plan",
			summary: options.summary ?? "the plan of the fixture",
			payload: options.payload ?? "the plan",
		},
		action: options.action ?? "inform",
		...(options.held !== undefined ? { held: options.held } : {}),
		...(options.replyRef ? { replyRef: options.replyRef } : {}),
	});
}

/**
 * The fixture of a reclaim: a workspace, a departed agent and a live one.
 */
function fixture() {
	const state = deployment();
	state.workspace = temporary("plan-handoff-reclaim-workspace-");
	return state;
}

/**
 * The options of a reclaim over a fixture.
 */
function options(state, registrations, extra = {}) {
	return {
		retained: state.retained,
		registrations,
		mailbox: (agentId) => state.mailbox(agentId),
		mailboxes: state.all("agent-gone", "agent-live", "agent-other"),
		workspace: state.workspace,
		now: () => 2_000,
		...extra,
	};
}

test("the work of an agent that runs no more reaches the instance that runs", () => {
	const state = fixture();
	const live = registration("agent-live", "session-live", state.workspace);

	// The copy of the work waits in the mailbox of an agent that exited.
	const built = messageOf(state, "handoff-1", "exchange-1", "agent-gone", "session-gone");
	state.mailbox("agent-gone").publish(built);

	const result = reclaimOrphanedWork(options(state, [live]));

	assert.equal(result.reclaimed.length, 1, "the work of the departed agent was not reclaimed");
	assert.equal(result.reclaimed[0].id, "handoff-1");
	assert.equal(result.reclaimed[0].correlationId, "exchange-1");
	assert.equal(result.reclaimed[0].recipient?.agentId, "agent-live");

	// The work is published in the mailbox of the instance that runs, and
	// it keeps the identity of the work that waited.
	const queued = state.mailbox("agent-live").pending();
	assert.equal(queued.length, 1, "the work was not published in the mailbox of the live instance");
	const message = queued[0].message;
	assert.equal(message.id, "handoff-1", "the work lost its message id");
	assert.equal(message.correlationId, "exchange-1", "the work lost its exchange");
	assert.equal(message.sender.agentId, "claude", "the work lost its sender");
	assert.equal(message.sender.sessionId, "claude-session");
	assert.equal(message.sender.label, undefined);
	assert.equal(message.action, "inform", "the work lost its intent");
	assert.equal(message.plan.revision, "bridge-1", "the work lost its revision");
	assert.equal(message.plan.hash, "hash-of-the-plan", "the work lost its artifact");
	assert.equal(message.plan.payload, "the plan");
	assert.equal(message.recipient.agentId, "agent-live");
	assert.equal(message.recipient.sessionId, "session-live");
});

test("the address of the reply survives the reclaim", () => {
	const state = fixture();
	const live = registration("agent-live", "session-live", state.workspace);
	const replyRef = {
		agentId: "claude",
		sessionId: "claude-session",
		correlationId: "exchange-1",
	};

	// The copy of the work waits in the mailbox of an agent that exited.
	const built = messageOf(state, "handoff-1", "exchange-1", "agent-gone", "session-gone", {
		replyRef,
	});
	state.mailbox("agent-gone").publish(built);

	const result = reclaimOrphanedWork(options(state, [live]));
	assert.equal(result.reclaimed.length, 1, "the work of the departed agent was not reclaimed");

	// The address of the reply travels with the work: a reply that comes
	// back after the handoff was handed over still reaches the side that
	// asked.
	const queued = state.mailbox("agent-live").pending();
	assert.equal(queued.length, 1, "the work was not published in the mailbox of the live instance");
	const message = queued[0].message;
	assert.deepEqual(
		message.replyRef,
		replyRef,
		"the work lost the address of its reply",
	);
});

test("the copy of the departed agent becomes the tombstone of the move", () => {
	const state = fixture();
	const live = registration("agent-live", "session-live", state.workspace);

	state
		.mailbox("agent-gone")
		.publish(messageOf(state, "handoff-1", "exchange-1", "agent-gone", "session-gone"));

	reclaimOrphanedWork(options(state, [live]));

	// The copy is not deleted: it is the tombstone of the move, so the
	// owner of the flow can see what happened to the work.
	const copy = state.mailbox("agent-gone").lookup("handoff-1");
	assert.equal(copy.outcome, "found");
	assert.equal(copy.entry.state, "cancelled");
	assert.equal(copy.entry.cancelledBy, "migration");

	// The work is not delivered twice: the mailbox of the live instance
	// holds exactly one entry.
	assert.equal(state.mailbox("agent-live").entries().length, 1);
});

test("the work of an agent that runs is not touched", () => {
	const state = fixture();
	const live = registration("agent-live", "session-live", state.workspace);

	// The copy of the work waits in the mailbox of an agent that runs:
	// that agent delivers it itself.
	state
		.mailbox("agent-live")
		.publish(messageOf(state, "handoff-1", "exchange-1", "agent-live", "session-live"));

	const result = reclaimOrphanedWork(options(state, [live]));

	assert.equal(result.reclaimed.length, 0, "the work of a running agent was reclaimed");
	assert.equal(result.waiting.length, 0);
	const copy = state.mailbox("agent-live").lookup("handoff-1");
	assert.equal(copy.outcome, "found");
	assert.equal(copy.entry.state, "pending", "the copy of a running agent was moved");
});

test("the copy of a running owner is not taken over, even for a departed addressee", () => {
	const state = fixture();
	const live = registration("agent-live", "session-live", state.workspace);

	// The copy waits in the mailbox of an owner that runs, but it waits
	// for an addressee that runs no more. The owner delivers its own
	// copy: a second copy would fork the work.
	state
		.mailbox("agent-live")
		.publish(messageOf(state, "handoff-1", "exchange-1", "agent-gone", "session-gone"));

	const result = reclaimOrphanedWork(options(state, [live]));

	assert.equal(result.reclaimed.length, 0, "the copy of a running owner was reclaimed");
	assert.equal(result.waiting.length, 0);
	const copy = state.mailbox("agent-live").lookup("handoff-1");
	assert.equal(copy.outcome, "found");
	assert.equal(copy.entry.state, "pending", "the copy of a running owner was moved");
});

test("the copy of a departed owner is not taken over for a running addressee", () => {
	const state = fixture();
	// The addressee runs, but it runs in another session than the one the
	// copy names: the copy waits for that addressee, and a second copy of
	// the work would fork it.
	const live = registration("agent-live", "session-live", state.workspace);

	// The copy waits in the mailbox of an owner that runs no more, but it
	// waits for an addressee that runs: that addressee is the one the copy
	// waits for.
	state
		.mailbox("agent-gone")
		.publish(messageOf(state, "handoff-1", "exchange-1", "agent-live", "session-old"));

	const result = reclaimOrphanedWork(options(state, [live]));

	assert.equal(result.reclaimed.length, 0, "the copy of a running addressee was reclaimed");
	assert.equal(result.waiting.length, 0);
	const copy = state.mailbox("agent-gone").lookup("handoff-1");
	assert.equal(copy.outcome, "found");
	assert.equal(copy.entry.state, "pending", "the copy of a running addressee was moved");
});

test("a copy without an addressee is never taken over", () => {
	const state = fixture();
	const live = registration("agent-live", "session-live", state.workspace);

	// The copy names no addressee: the work cannot be routed, so the
	// sweep hands nothing over and the copy waits where it is.
	const { recipient, ...withoutRecipient } = messageOf(
		state,
		"handoff-1",
		"exchange-1",
		"agent-gone",
		"session-gone",
	);
	void recipient;
	state.mailbox("agent-gone").publish(withoutRecipient);

	const result = reclaimOrphanedWork(options(state, [live]));

	assert.equal(result.reclaimed.length, 0, "a copy without an addressee was reclaimed");
	assert.equal(result.waiting.length, 0);
	const copy = state.mailbox("agent-gone").lookup("handoff-1");
	assert.equal(copy.outcome, "found");
	assert.equal(copy.entry.state, "pending", "a copy without an addressee was moved");
});

test("the work of another project is not taken over", () => {
	const state = fixture();
	const live = registration("agent-live", "session-live", state.workspace);
	const elsewhere = temporary("plan-handoff-reclaim-other-");

	// The copy of the work was sent from another project.
	state
		.mailbox("agent-gone")
		.publish(
			messageOf(state, "handoff-1", "exchange-1", "agent-gone", "session-gone", {
				workspace: elsewhere,
			}),
		);

	const result = reclaimOrphanedWork(options(state, [live]));

	assert.equal(result.reclaimed.length, 0, "the work of another project was reclaimed");
	const copy = state.mailbox("agent-gone").lookup("handoff-1");
	assert.equal(copy.entry.state, "pending", "the copy of another project was moved");
});

test("a copy that was delivered, claimed or refused is not reclaimed", () => {
	for (const state of ["delivered", "claimed", "refused"]) {
		const world = fixture();
		const live = registration("agent-live", "session-live", world.workspace);

		world
			.mailbox("agent-gone")
			.publish(
				messageOf(world, "handoff-1", "exchange-1", "agent-gone", "session-gone"),
			);
		if (state === "claimed" || state === "delivered") {
			world.mailbox("agent-gone").claim("handoff-1");
		}
		if (state === "delivered") {
			world.mailbox("agent-gone").acknowledge("handoff-1");
		}
		if (state === "refused") {
			world.mailbox("agent-gone").refuse("handoff-1");
		}

		const result = reclaimOrphanedWork(options(world, [live]));

		assert.equal(result.reclaimed.length, 0, `the ${state} copy was reclaimed`);
		const copy = world.mailbox("agent-gone").lookup("handoff-1");
		assert.equal(copy.entry.state, state, `the ${state} copy was moved`);
	}
});

test("a copy that the user cancelled is not reclaimed", () => {
	const state = fixture();
	const live = registration("agent-live", "session-live", state.workspace);

	state
		.mailbox("agent-gone")
		.publish(messageOf(state, "handoff-1", "exchange-1", "agent-gone", "session-gone"));
	state.mailbox("agent-gone").cancel("handoff-1", "user");

	const result = reclaimOrphanedWork(options(state, [live]));

	assert.equal(result.reclaimed.length, 0, "the cancelled copy was reclaimed");
	const copy = state.mailbox("agent-gone").lookup("handoff-1");
	assert.equal(copy.entry.state, "cancelled");
	assert.equal(copy.entry.cancelledBy, "user", "the decision of the user was overwritten");
});

test("the tombstone of an earlier move is not reclaimed again", () => {
	const state = fixture();
	const live = registration("agent-live", "session-live", state.workspace);

	state
		.mailbox("agent-gone")
		.publish(messageOf(state, "handoff-1", "exchange-1", "agent-gone", "session-gone"));
	state.mailbox("agent-gone").cancel("handoff-1", "migration");

	const result = reclaimOrphanedWork(options(state, [live]));

	assert.equal(result.reclaimed.length, 0, "the tombstone of a move was reclaimed again");
	assert.equal(
		state.mailbox("agent-live").entries().length,
		0,
		"the work of a moved copy was published a second time",
	);
});

test("the hold of the human survives the reclaim", () => {
	const state = fixture();
	const live = registration("agent-live", "session-live", state.workspace);

	state
		.mailbox("agent-gone")
		.publish(
			messageOf(state, "handoff-1", "exchange-1", "agent-gone", "session-gone", {
				held: true,
			}),
		);

	const result = reclaimOrphanedWork(options(state, [live]));

	// The work is held, so it waits for the release of the human instead
	// of reaching a session.
	assert.equal(result.reclaimed.length, 0, "the held work reached a session");
	assert.equal(result.waiting.length, 1);
	assert.match(result.waiting[0].reason, /held by the human/);
	assert.equal(
		state.mailbox("agent-live").entries().length,
		0,
		"the held work was published in the mailbox of the live instance",
	);
});

test("a deployment whose mailboxes cannot be listed hands nothing over", () => {
	const state = fixture();
	const live = registration("agent-live", "session-live", state.workspace);

	state
		.mailbox("agent-gone")
		.publish(messageOf(state, "handoff-1", "exchange-1", "agent-gone", "session-gone"));

	const result = reclaimOrphanedWork(
		options(state, [live], {
			mailboxEnumerationError: "the mailboxes of the deployment cannot be listed",
		}),
	);

	assert.equal(result.reclaimed.length, 0, "the work was handed over over an unknown state");
	const copy = state.mailbox("agent-gone").lookup("handoff-1");
	assert.equal(copy.entry.state, "pending", "the copy was moved over an unknown state");
});

test("a copy that cannot be decoded is never taken over", () => {
	const state = fixture();
	const live = registration("agent-live", "session-live", state.workspace);

	state
		.mailbox("agent-gone")
		.publish(messageOf(state, "handoff-1", "exchange-1", "agent-gone", "session-gone"));

	// The copy of the work cannot be decoded any more.
	writeFileSync(
		join(state.base, "mailboxes", "agent-gone", "handoff-2.json"),
		"{ this is not a message",
	);

	const result = reclaimOrphanedWork(options(state, [live]));

	// The work that can be read is reclaimed, and the copy that cannot be
	// decoded is left alone: it is not a copy that is gone.
	assert.equal(result.reclaimed.length, 1);
	assert.equal(result.reclaimed[0].id, "handoff-1");
});

test("the reclaim is idempotent: a second round hands nothing over again", () => {
	const state = fixture();
	const live = registration("agent-live", "session-live", state.workspace);

	state
		.mailbox("agent-gone")
		.publish(messageOf(state, "handoff-1", "exchange-1", "agent-gone", "session-gone"));

	const first = reclaimOrphanedWork(options(state, [live]));
	assert.equal(first.reclaimed.length, 1);

	const second = reclaimOrphanedWork(options(state, [live]));
	assert.equal(second.reclaimed.length, 0, "the work was handed over a second time");
	assert.equal(
		state.mailbox("agent-live").entries().length,
		1,
		"a second copy of the work was published",
	);
});

test("the work of an agent that runs no more waits when no instance runs in the workspace", () => {
	const state = fixture();

	state
		.mailbox("agent-gone")
		.publish(messageOf(state, "handoff-1", "exchange-1", "agent-gone", "session-gone"));

	const result = reclaimOrphanedWork(options(state, []));

	assert.equal(result.reclaimed.length, 0);
	assert.equal(result.waiting.length, 1);
	assert.match(result.waiting[0].reason, /no instance runs/);

	// The work is in the store of the retained handoffs, so a later round
	// finds it.
	const record = state.retained.read("handoff-1");
	assert.equal(record?.state, "awaiting-recipient");
	assert.equal(record?.correlationId, "exchange-1");
});

test("the receiver of the live instance delivers the reclaimed work in the same round", async () => {
	const state = fixture();
	const live = registration("agent-live", "session-live", state.workspace);

	// The copy of the work waits in the mailbox of an agent that exited.
	state
		.mailbox("agent-gone")
		.publish(
			messageOf(state, "handoff-1", "exchange-1", "agent-gone", "session-gone", {
				senderLabel: "Claude Code",
			}),
		);

	// The receiver of the live instance rebinds before it reads its own
	// mailbox: the reclaim publishes the work in the same round.
	const delivered = [];
	const receiver = startPlanReceiver({
		registration: live,
		mailbox: state.mailbox("agent-live"),
		deliver: (message) => {
			delivered.push(message);
		},
		rebind: () => {
			reclaimOrphanedWork(options(state, [live]));
		},
	});

	const handed = await receiver.poll();

	assert.equal(handed, 1, "the reclaimed work did not reach the session");
	assert.equal(delivered.length, 1);
	// The session receives the work under the identity of the first
	// publication, so the answer of the session comes back under the
	// exchange that was published first.
	assert.equal(delivered[0].id, "handoff-1");
	assert.equal(delivered[0].correlationId, "exchange-1");
	assert.equal(delivered[0].sender.agentId, "claude");
	assert.equal(delivered[0].sender.label, "Claude Code");
	assert.equal(delivered[0].action, "inform");

	// The copy of the departed agent is the tombstone of the move, and the
	// work of the live instance is delivered exactly once.
	const copy = state.mailbox("agent-gone").lookup("handoff-1");
	assert.equal(copy.entry.state, "cancelled");
	assert.equal(copy.entry.cancelledBy, "migration");
	assert.equal(state.mailbox("agent-live").entries().length, 1);
});
