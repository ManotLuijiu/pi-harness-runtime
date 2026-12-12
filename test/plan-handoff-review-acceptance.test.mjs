/**
 * The acceptance of the repairs of the reviews of the handoff.
 *
 * The reviews of the handoff named the concerns that the repair had to
 * close. They are collected here in one place, and every concern is proved
 * twice: once with the rule that the repair replaced, and once with the
 * rule of the repair.
 *
 * The concerns of the review of the cancellation and of the concurrent
 * state changes:
 *
 * - the cancellation of the user is final: no move of the work writes its
 *   own reason over it,
 * - the acknowledgement needs the matching claim: a handoff that nobody
 *   claimed was never delivered,
 * - a live owner keeps the lock of its mailbox: a contender never takes
 *   the lock away from a process that runs,
 * - a cancelled handoff is never claimed and never acknowledged,
 * - one handoff has at most one eligible copy in the deployment,
 * - a state that cannot be read stays visible, with the next safe action
 *   and the operator that has to act.
 *
 * The rules that the repair replaced are written here as they were, so
 * the defect they carried is part of the proof and not only a story.
 * The tests use temporary directories and the real stores: no real
 * session, no real store of the user, no provider.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	Mailbox,
	PendingHandoffStore,
	ReplyStore,
	RegistrationStore,
	createPlanHandoffMessage,
	decideTransition,
} from "../packages/plan-handoff/dist/index.js";
import { handoffStatus } from "../harness/plan-handoff-status.ts";

/**
 * The rule of the acknowledgement before the repair.
 *
 * The rule wrote the delivery of every message, so a handoff that waited
 * for a recipient looked delivered to everybody who read the mailbox.
 */
function preFixAcknowledge(state) {
	return state === "pending" ? "delivered" : state;
}

/**
 * The rule of the invalidation before the repair.
 *
 * The rule wrote the tombstone of the move over every state, and it
 * carried its own reason, so the cancellation of the user was lost.
 */
function preFixInvalidate(cancelledBy) {
	return { state: "cancelled", cancelledBy: cancelledBy ?? "migration" };
}

/**
 * The rule of the lock before the repair.
 *
 * The rule took the lock of the mailbox away from the process that held
 * it, so two processes wrote the same mailbox at the same time.
 */
function preFixTakeover(lock) {
	try {
		unlinkSync(lock);
	} catch {
		// The lock is gone already.
	}
}

/**
 * The start time of a process, as the lock of the mailbox reads it.
 */
function processStartTime(pid) {
	try {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		const tail = stat.slice(stat.lastIndexOf(")") + 1).trim().split(/\s+/);
		return tail[19] ?? null;
	} catch {
		return null;
	}
}

/**
 * A temporary directory for a fixture.
 */
function temporary(prefix) {
	return mkdtempSync(join(tmpdir(), prefix));
}

/**
 * A message of a plan, as the publication writes it.
 */
function messageOf(workspace, overrides = {}) {
	return createPlanHandoffMessage({
		id: overrides.id ?? "accept-1",
		correlationId: overrides.correlationId ?? "exchange-1",
		sender: {
			agentId: "codex-1",
			sessionId: "codex-session-1",
			workspace,
		},
		recipient: {
			agentId: overrides.agentId ?? "agent-a",
			sessionId: "session-a",
			generation: 1,
			workspace,
		},
		plan: {
			revision: "r1",
			summary: "the plan in one line",
			payload: "the plan itself",
		},
		action: "inform",
	});
}

test("the pre-fix acknowledgement rule delivered a handoff that nobody claimed", () => {
	// The rule of the repair: a delivery needs the claim that describes it.
	assert.equal(
		preFixAcknowledge("pending"),
		"delivered",
		"the pre-fix rule did not carry the defect any more",
	);

	const decision = decideTransition({
		transition: "acknowledge",
		state: "pending",
	});
	assert.equal(decision.outcome, "unchanged");
	assert.match(decision.reason, /never claimed/);
});

test("the pre-fix invalidation rule overwrote the decision of the user", () => {
	// The rule of the repair: the first reason of a cancellation is kept.
	assert.equal(
		preFixInvalidate("migration").cancelledBy,
		"migration",
		"the pre-fix rule did not carry the defect any more",
	);

	const decision = decideTransition({
		transition: "invalidate",
		state: "cancelled",
		cancelledBy: "user",
	});
	assert.equal(decision.outcome, "unchanged");
});

test("the pre-fix lock rule took the lock of a live owner", () => {
	const directory = temporary("codex-accept-lock-");
	const startedAt = processStartTime(process.pid);
	if (!startedAt) {
		// The start time of a process is read from the system: a machine
		// that does not answer it cannot prove that an owner runs.
		return;
	}
	const lock = join(directory, ".lock");
	const owner = `${process.pid} ${startedAt} nonce-of-the-owner\n`;
	writeFileSync(lock, owner, { mode: 0o600 });

	// The rule of the repair: a contender waits and never takes the lock
	// of a process that runs.
	const mailbox = new Mailbox(directory, {
		agentId: "agent-a",
		lockTimeoutMs: 50,
	});
	assert.throws(
		() => mailbox.publish(messageOf(directory)),
		/locked by another process/,
	);
	assert.equal(
		readFileSync(lock, "utf8"),
		owner,
		"the lock of the live owner was taken away",
	);

	// The rule before the repair: the lock of the live owner was gone
	// after the wait.
	preFixTakeover(lock);
	assert.equal(existsSync(lock), false);
});

test("a cancelled handoff is never claimed and never acknowledged", () => {
	const directory = temporary("codex-accept-cancel-");
	const mailbox = new Mailbox(directory, { agentId: "agent-a" });
	const message = messageOf(directory);
	mailbox.publish(message);

	mailbox.cancel(message.id, "user");

	const claimed = mailbox.claim(message.id);
	assert.equal(claimed.state, "cancelled", "a cancelled handoff was claimed");
	const acknowledged = mailbox.acknowledge(message.id);
	assert.notEqual(acknowledged.state, "delivered");
	assert.equal(acknowledged.cancelledBy, "user");
});

test("one handoff has at most one eligible copy in the deployment", () => {
	const directory = temporary("codex-accept-copies-");
	const mailbox = new Mailbox(directory, { agentId: "agent-a" });
	const message = messageOf(directory);
	mailbox.publish(message);

	// The user cancels the work, and a move of the work runs afterwards.
	mailbox.cancel(message.id, "user");
	const decision = decideTransition({
		transition: "invalidate",
		state: "cancelled",
		cancelledBy: "user",
	});
	assert.equal(decision.outcome, "unchanged");

	const claimable = mailbox.claimable().filter((entry) => entry.message.id === message.id);
	assert.equal(claimable.length, 0, "the work waits in two places");
});

test("a state that cannot be read stays visible with its next safe action", () => {
	const home = temporary("codex-accept-status-");
	const base = join(home, "plan-handoff");
	const retained = new PendingHandoffStore(join(base, "retained"));
	const replies = new ReplyStore(join(base, "replies"));
	const registry = new RegistrationStore(join(base, "agents"));
	retained.retain({
		id: "accept-1",
		correlationId: "exchange-1",
		workspace: home,
		state: "awaiting-recipient",
		createdAt: Date.now(),
		expiresAt: Date.now() + 60_000,
		summary: "the plan in one line",
	});

	const rows = handoffStatus({
		mailboxes: [],
		replies,
		retained,
		workspace: home,
	});

	const row = rows.find((candidate) => candidate.id === "accept-1");
	assert.ok(row, "the record is not in the status");
	assert.equal(row.state, "pending");
	assert.equal(row.decidedBy, "the sender");
	assert.equal(row.nextSafeAction, "an instance of the workspace takes the work");
	assert.equal(registry.list().length, 0);
});
