/**
 * The durable move of the work of a handoff.
 *
 * A handoff whose recipient runs no more waits in the mailbox of that
 * recipient. The work moves into the store of the retained handoffs, and
 * the move is durable: the record of the work names the copy that the
 * work moves from, the place that the work moves to and the last durable
 * step of the move.
 *
 * What the move has to keep:
 *
 * - the order: the record is written before the copy is invalidated, so a
 *   write that fails loses nothing,
 * - the proof: the step of the move says that the copy does not own the
 *   work any more, so a restart does not have to read the source mailbox
 *   to finish the move,
 * - one delivery: a record whose move is not finished is never dispatched,
 *   and the copy that waits in a mailbox and the record never hand the
 *   work over at the same time,
 * - the visibility: a move that cannot be finished is named by the status,
 *   with the next safe action and the operator that has to act.
 *
 * The tests use temporary directories and the real stores: no real
 * session, no real store of the user, no provider.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir, hostname } from "node:os";
import { join } from "node:path";

import {
	Mailbox,
	PendingHandoffStore,
	RegistrationStore,
	ReplyStore,
	createPlanHandoffMessage,
} from "../packages/plan-handoff/dist/index.js";
import { resolveMigrations } from "../harness/plan-handoff-migration.ts";
import { rebindRetainedHandoffs } from "../harness/plan-handoff-rebind.ts";
import { returnUndeliveredWork } from "../harness/plan-handoff-retry.ts";
import { handoffStatus } from "../harness/plan-handoff-status.ts";

/**
 * A temporary home and a temporary workspace.
 */
function fixture() {
	const home = realpathSync(mkdtempSync(join(tmpdir(), "codex-move-home-")));
	const workspace = realpathSync(mkdtempSync(join(tmpdir(), "codex-move-workspace-")));
	const base = join(home, ".pi-harness-runtime", "plan-handoff");
	const mailboxes = new Map();
	return {
		home,
		workspace,
		base,
		retained: new PendingHandoffStore(join(base, "retained")),
		registry: new RegistrationStore(join(base, "agents")),
		replies: new ReplyStore(join(base, "replies")),
		mailbox(agentId) {
			const existing = mailboxes.get(agentId);
			if (existing) return existing;
			const mailbox = new Mailbox(join(base, "mailboxes", agentId), {
				agentId,
			});
			mailboxes.set(agentId, mailbox);
			return mailbox;
		},
		mailboxes() {
			return [...mailboxes.values()];
		},
	};
}

/**
 * A registration of an instance, as the store of the runtime writes it.
 */
function registration(agentId, sessionId, workspace) {
	return {
		agentId,
		sessionId,
		generation: 1,
		workspace,
		host: hostname(),
		pid: 1,
		modelLabel: "minimax",
		busy: false,
		paused: false,
		startedAt: 1_000,
		heartbeatAt: Date.now(),
	};
}

/**
 * A message of a plan, as the publication writes it.
 */
function messageOf(state, options = {}) {
	const id = options.id ?? "move-1";
	const correlationId = options.correlationId ?? "exchange-1";
	return createPlanHandoffMessage({
		id,
		correlationId,
		sender: {
			agentId: "codex-1",
			sessionId: "codex-session-1",
			workspace: state.workspace,
		},
		recipient: {
			agentId: options.agentId ?? "agent-a",
			sessionId: options.sessionId ?? "session-a",
			generation: 1,
			workspace: state.workspace,
		},
		plan: {
			revision: "r1",
			summary: "the plan in one line",
			payload: "the plan itself",
		},
		action: "inform",
	});
}

/**
 * The copy of a handoff that waits in a mailbox.
 */
function storedCopy(state, message) {
	return {
		place: "a mailbox of the deployment",
		assignment: {
			id: message.id,
			correlationId: message.correlationId,
			workspace: state.workspace,
		},
		correlationId: message.correlationId,
		held: undefined,
		state: "pending",
		message,
		mailbox: state.mailbox(message.recipient.agentId),
	};
}

/**
 * The options of the retry of a handoff.
 */
function retryOptions(state, registrations = []) {
	return {
		retained: state.retained,
		registrations,
		mailbox: (agentId) => state.mailbox(agentId),
		mailboxes: state.mailboxes(),
	};
}

/**
 * A mailbox that cannot be read.
 *
 * A directory that cannot be listed is a mailbox whose copies are unknown:
 * a copy that is not found is not a proof that the copy is gone.
 */
function unreadableMailbox(state, agentId, messageId = "move-1") {
	const directory = join(state.base, "broken-mailboxes", agentId);
	mkdirSync(directory, { recursive: true });
	writeFileSync(join(directory, `${messageId}.json`), "{not json");
	return new Mailbox(directory, { agentId });
}

/**
 * A record of the store of the retained handoffs.
 */
function recordOf(state, overrides = {}) {
	return {
		id: "move-1",
		correlationId: "exchange-1",
		workspace: state.workspace,
		state: "awaiting-recipient",
		createdAt: Date.now(),
		expiresAt: Date.now() + 60_000,
		summary: "the plan in one line",
		...overrides,
	};
}

test("the retry names the copy it moves from and the place it moves to", () => {
	const state = fixture();
	const message = messageOf(state);
	state.mailbox("agent-a").publish(message);

	const outcome = returnUndeliveredWork(
		retryOptions(state),
		storedCopy(state, message),
	);

	assert.equal(outcome?.outcome, "retained");
	const record = state.retained.read("move-1");
	assert.ok(record, "the work of the recipient that ended was lost");
	assert.deepEqual(record.move, {
		source: { kind: "mailbox", agentId: "agent-a", messageId: "move-1" },
		destination: { kind: "store" },
		step: "copy-invalidated",
	});
	assert.equal(
		record.migration,
		undefined,
		"the record carries a second name of the copy",
	);

	// The copy in the mailbox is the tombstone of the move: it is not a
	// copy that can be claimed any more.
	const copy = state.mailbox("agent-a").read("move-1");
	assert.equal(copy.state, "cancelled");
	assert.equal(copy.cancelledBy, "migration");
});

test("a move that cannot be proven keeps the step of a move that is not finished", () => {
	const state = fixture();
	const message = messageOf(state);
	state.mailbox("agent-a").publish(message);

	// The copy in the mailbox belongs to another exchange: the move waits,
	// because a copy that is another work is never invalidated.
	const other = messageOf(state, { correlationId: "exchange-2" });
	const outcome = returnUndeliveredWork(
		retryOptions(state),
		storedCopy(state, { ...message, correlationId: other.correlationId }),
	);

	assert.equal(outcome?.outcome, "retained");
	const record = state.retained.read("move-1");
	assert.equal(
		record?.move?.step,
		"copy-pending",
		"an unproven move was written as a finished one",
	);
});

test("a restart dispatches a proven move without the source mailbox", () => {
	const state = fixture();
	state.retained.retain(
		recordOf(state, {
			move: {
				source: { kind: "mailbox", agentId: "agent-a", messageId: "move-1" },
				destination: { kind: "store" },
				step: "copy-invalidated",
			},
		}),
	);
	const broken = unreadableMailbox(state, "agent-a");
	state.registry.upsert(registration("agent-b", "session-b", state.workspace));

	const result = rebindRetainedHandoffs({
		retained: state.retained,
		registrations: state.registry.list(),
		mailbox: (agentId) => (agentId === "agent-a" ? broken : state.mailbox(agentId)),
		mailboxes: state.mailboxes(),
		workspace: state.workspace,
	});

	assert.equal(result.rebound.length, 1, "the work was not handed over");
	const copies = state
		.mailboxes()
		.flatMap((mailbox) => mailbox.claimable())
		.filter((entry) => entry.message.id === "move-1");
	assert.equal(copies.length, 1, "the work waits in two mailboxes");
	assert.equal(state.retained.read("move-1")?.move?.step, "copy-invalidated");
});

test("a crash between the two writes keeps the proof of the move", () => {
	const state = fixture();
	// The invalidation was proven and written, the completion of the move
	// was not: the record carries the marker of an earlier version and the
	// proven step.
	state.retained.retain(
		recordOf(state, {
			migration: { messageId: "move-1", agentId: "agent-a" },
			move: {
				source: { kind: "mailbox", agentId: "agent-a", messageId: "move-1" },
				destination: { kind: "store" },
				step: "copy-invalidated",
			},
		}),
	);
	const broken = unreadableMailbox(state, "agent-a");

	const result = resolveMigrations({
		retained: state.retained,
		registrations: [],
		mailbox: (agentId) => (agentId === "agent-a" ? broken : state.mailbox(agentId)),
	});

	assert.deepEqual(result.finished, ["move-1"]);
	const record = state.retained.read("move-1");
	assert.equal(record?.migration, undefined, "the marker of the move stayed");
	assert.equal(record?.move?.step, "copy-invalidated");
});

test("a record whose move is not finished is never dispatched", () => {
	const state = fixture();
	state.retained.retain(
		recordOf(state, {
			move: {
				source: { kind: "mailbox", agentId: "agent-a", messageId: "move-1" },
				destination: { kind: "store" },
				step: "copy-pending",
			},
		}),
	);
	// The mailbox of the source cannot be read: the copy that the work
	// moves from may still be there, so the move is not finished.
	const broken = unreadableMailbox(state, "agent-a");
	state.registry.upsert(registration("agent-b", "session-b", state.workspace));

	const result = rebindRetainedHandoffs({
		retained: state.retained,
		registrations: state.registry.list(),
		mailbox: (agentId) => (agentId === "agent-a" ? broken : state.mailbox(agentId)),
		mailboxes: state.mailboxes(),
		workspace: state.workspace,
	});

	assert.equal(result.rebound.length, 0, "an unproven move was dispatched");
	assert.equal(
		result.waiting[0]?.reason,
		"the move of the handoff into the store of the retained handoffs is not finished",
	);
	assert.equal(state.mailbox("agent-b").entries().length, 0);
	assert.equal(
		state.retained.read("move-1")?.move?.step,
		"copy-pending",
		"an unproven move was written as a finished one",
	);
});

test("one handoff has at most one eligible copy", () => {
	const state = fixture();
	const message = messageOf(state);
	state.mailbox("agent-a").publish(message);

	returnUndeliveredWork(retryOptions(state), storedCopy(state, message));

	// An instance of the workspace comes online and takes the work.
	state.registry.upsert(registration("agent-b", "session-b", state.workspace));
	const result = rebindRetainedHandoffs({
		retained: state.retained,
		registrations: state.registry.list(),
		mailbox: (agentId) => state.mailbox(agentId),
		mailboxes: state.mailboxes(),
		workspace: state.workspace,
	});

	assert.equal(result.rebound.length, 1, "the work was handed over more than once");
	const claimable = state
		.mailboxes()
		.flatMap((mailbox) => mailbox.claimable())
		.filter((entry) => entry.message.id === "move-1");
	assert.equal(claimable.length, 1, "the work waits in two mailboxes");
});

test("a move that waits is visible with its next safe action", () => {
	const state = fixture();
	state.retained.retain(
		recordOf(state, {
			move: {
				source: { kind: "mailbox", agentId: "agent-a", messageId: "move-1" },
				destination: { kind: "store" },
				step: "copy-pending",
			},
		}),
	);

	const rows = handoffStatus({
		mailboxes: state.mailboxes(),
		replies: state.replies,
		retained: state.retained,
		workspace: state.workspace,
	});

	const row = rows.find((candidate) => candidate.id === "move-1");
	assert.ok(row, "the record of the move is not in the status");
	assert.equal(row.state, "pending");
	assert.equal(row.decidedBy, "the move of the work");
	assert.equal(
		row.nextSafeAction,
		"the next round finishes the move of the work",
	);
});

test("a refused source becomes the real tombstone of the move", () => {
	const state = fixture();
	const message = messageOf(state);
	state.mailbox("agent-a").publish(message);
	// The recipient refuses the work: a refusal is not a decision of the
	// user, so the move takes the work back.
	state.mailbox("agent-a").refuse("move-1");

	state.retained.retain(
		recordOf(state, {
			move: {
				source: { kind: "mailbox", agentId: "agent-a", messageId: "move-1" },
				destination: { kind: "store" },
				step: "copy-pending",
			},
		}),
	);

	const result = resolveMigrations({
		retained: state.retained,
		registrations: [],
		mailbox: (agentId) => state.mailbox(agentId),
	});

	assert.deepEqual(result.finished, ["move-1"]);

	// The copy is the tombstone of the move: the durable step names a
	// tombstone that really exists.
	const copy = state.mailbox("agent-a").read("move-1");
	assert.equal(copy.state, "cancelled");
	assert.equal(copy.cancelledBy, "migration");

	const record = state.retained.read("move-1");
	assert.equal(record?.move?.step, "copy-invalidated");
	assert.equal(record?.migration, undefined);
});

test("a refused source that cannot be invalidated leaves the move unfinished", () => {
	const state = fixture();
	const message = messageOf(state);
	state.mailbox("agent-a").publish(message);
	state.mailbox("agent-a").refuse("move-1");

	state.retained.retain(
		recordOf(state, {
			move: {
				source: { kind: "mailbox", agentId: "agent-a", messageId: "move-1" },
				destination: { kind: "store" },
				step: "copy-pending",
			},
		}),
	);

	// The mailbox of the source cannot be written: the move waits, and the
	// record does not own the work beside a copy that still refuses it.
	const broken = unreadableMailbox(state, "agent-a");
	const result = resolveMigrations({
		retained: state.retained,
		registrations: [],
		mailbox: (agentId) => (agentId === "agent-a" ? broken : state.mailbox(agentId)),
	});

	assert.deepEqual(result.unfinished, ["move-1"]);
	assert.deepEqual(result.finished, []);

	const record = state.retained.read("move-1");
	assert.equal(
		record?.move?.step,
		"copy-pending",
		"an unproven move was written as a finished one",
	);
});

test("a record cancelled by the move names the move as the decision", () => {
	const state = fixture();
	state.retained.retain(recordOf(state));
	state.retained.cancel("move-1", "move");

	const rows = handoffStatus({
		mailboxes: state.mailboxes(),
		replies: state.replies,
		retained: state.retained,
		workspace: state.workspace,
	});

	const row = rows.find((candidate) => candidate.id === "move-1");
	assert.ok(row, "the cancelled record is not in the status");
	assert.equal(row.state, "cancelled");
	assert.equal(row.decidedBy, "the move of the work");
});

test("a record cancelled by the user names the user as the decision", () => {
	const state = fixture();
	state.retained.retain(recordOf(state));
	state.retained.cancel("move-1");

	const rows = handoffStatus({
		mailboxes: state.mailboxes(),
		replies: state.replies,
		retained: state.retained,
		workspace: state.workspace,
	});

	const row = rows.find((candidate) => candidate.id === "move-1");
	assert.ok(row, "the cancelled record is not in the status");
	assert.equal(row.state, "cancelled");
	assert.equal(row.decidedBy, "the user");
});

test("the move that took the work away records the reason of the cancellation", () => {
	const state = fixture();
	const message = messageOf(state);
	state.mailbox("agent-a").publish(message);
	// The recipient took the work: the session that took it holds it.
	state.mailbox("agent-a").claim("move-1");

	const outcome = returnUndeliveredWork(
		retryOptions(state),
		storedCopy(state, message),
	);

	assert.equal(outcome?.outcome, "addressed");
	const record = state.retained.read("move-1");
	assert.equal(
		record?.cancelledBy,
		"move",
		"the cancellation of the record names the user for a move",
	);
});
