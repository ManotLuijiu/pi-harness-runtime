/**
 * The identity of the copies of a handoff.
 *
 * A recovery reads the copy that waits in a mailbox and decides what that
 * copy means for the work. A copy that belongs to another exchange says
 * nothing about this work, and a copy that names no reason of its
 * cancellation is not a proven tombstone of a move.
 *
 * What the recovery has to keep:
 *
 * - the identity: the handoff id, the correlation and the recorded source
 *   are verified before any state of a copy is interpreted,
 * - the preservation: a disagreement leaves both records untouched, and
 *   the work is not handed over,
 * - the visibility: the handoff is reported as unresolved, with the
 *   operator and the next safe action.
 *
 * The tests use temporary directories and the real stores: no real
 * session, no real store of the user, no provider.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import {
	mkdtempSync,
	readFileSync,
	realpathSync,
	writeFileSync,
} from "node:fs";
import { tmpdir, hostname } from "node:os";
import { join } from "node:path";

import {
	Mailbox,
	PendingHandoffStore,
	ReplyStore,
	createPlanHandoffMessage,
} from "../packages/plan-handoff/dist/index.js";
import { resolveMigrations } from "../harness/plan-handoff-migration.ts";
import { handoffStatus } from "../harness/plan-handoff-status.ts";

/**
 * A temporary home and a temporary workspace.
 */
function fixture() {
	const home = realpathSync(mkdtempSync(join(tmpdir(), "codex-identity-home-")));
	const workspace = realpathSync(mkdtempSync(join(tmpdir(), "codex-identity-workspace-")));
	const base = join(home, ".pi-harness-runtime", "plan-handoff");
	const mailboxes = new Map();
	return {
		home,
		workspace,
		base,
		retained: new PendingHandoffStore(join(base, "retained")),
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
 * A message of a plan, as the publication writes it.
 */
function messageOf(state, options = {}) {
	return createPlanHandoffMessage({
		id: options.id ?? "move-1",
		correlationId: options.correlationId ?? "exchange-1",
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
 * A record of the store of the retained handoffs whose move waits.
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
		move: {
			source: { kind: "mailbox", agentId: "agent-a", messageId: "move-1" },
			destination: { kind: "store" },
			step: "copy-pending",
		},
		...overrides,
	};
}

/**
 * The options of the resolution of the moves.
 */
function migrationOptions(state) {
	return {
		retained: state.retained,
		registrations: [],
		mailbox: (agentId) => state.mailbox(agentId),
	};
}

/**
 * The entry of a mailbox without the reason of its cancellation.
 *
 * A record of an older version names no reason: it cannot be read as the
 * decision of the user and it is not the tombstone of a move either.
 */
function legacyCancellation(state, agentId, messageId) {
	const file = join(state.base, "mailboxes", agentId, `${messageId}.json`);
	const entry = JSON.parse(readFileSync(file, "utf8"));
	delete entry.cancelledBy;
	writeFileSync(file, `${JSON.stringify(entry, null, 2)}\n`);
}

test("a user cancellation of another exchange does not cancel the current work", () => {
	const state = fixture();
	state.retained.retain(recordOf(state));

	// The mailbox holds the copy of an older exchange that shares the id
	// of the handoff, and the user cancelled that one.
	const mailbox = state.mailbox("agent-a");
	mailbox.publish(messageOf(state, { correlationId: "exchange-2" }));
	mailbox.cancel("move-1", "user");

	const result = resolveMigrations(migrationOptions(state));

	const record = state.retained.read("move-1");
	assert.notEqual(
		record?.state,
		"cancelled",
		"the cancellation of another exchange cancelled the current work",
	);
	assert.equal(
		record?.unresolved?.reason,
		"the copy of the handoff carries another exchange",
		"the disagreement of the copies is not named",
	);
	assert.deepEqual(
		result.unresolved.map((entry) => entry.id),
		["move-1"],
		"the handoff is not reported as unresolved",
	);

	// Both records are preserved: the copy keeps its own exchange and its
	// own cancellation.
	const copy = mailbox.read("move-1");
	assert.equal(copy?.state, "cancelled");
	assert.equal(copy?.cancelledBy, "user");
	assert.equal(copy?.message.correlationId, "exchange-2");
});

test("a delivery acknowledgement of another exchange does not take the work", () => {
	const state = fixture();
	state.retained.retain(recordOf(state));

	// The copy of the older exchange was claimed and acknowledged: the
	// delivery of that exchange says nothing about this one.
	const mailbox = state.mailbox("agent-a");
	mailbox.publish(messageOf(state, { correlationId: "exchange-2" }));
	mailbox.claim("move-1");
	mailbox.acknowledge("move-1");

	const result = resolveMigrations(migrationOptions(state));

	const record = state.retained.read("move-1");
	assert.notEqual(
		record?.state,
		"cancelled",
		"the delivery of another exchange took the current work",
	);
	assert.equal(
		record?.unresolved?.reason,
		"the copy of the handoff carries another exchange",
		"the disagreement of the copies is not named",
	);
	assert.deepEqual(
		result.unresolved.map((entry) => entry.id),
		["move-1"],
		"the handoff is not reported as unresolved",
	);
	assert.equal(mailbox.read("move-1")?.state, "delivered");
});

test("a cancellation that names no reason proves nothing", () => {
	const state = fixture();
	state.retained.retain(recordOf(state));

	// The copy belongs to this work, but the cancellation names no reason:
	// it is not the decision of the user and not the tombstone of a move.
	const mailbox = state.mailbox("agent-a");
	mailbox.publish(messageOf(state));
	mailbox.cancel("move-1", "user");
	legacyCancellation(state, "agent-a", "move-1");

	const result = resolveMigrations(migrationOptions(state));

	const record = state.retained.read("move-1");
	assert.notEqual(
		record?.state,
		"cancelled",
		"a cancellation that names no reason was read as the decision of the user",
	);
	assert.equal(
		record?.move?.step,
		"copy-pending",
		"a cancellation that names no reason was read as a tombstone of the move",
	);
	assert.equal(
		record?.unresolved?.reason,
		"the cancellation of the copy names no reason",
		"the disagreement of the copies is not named",
	);
	assert.deepEqual(
		result.unresolved.map((entry) => entry.id),
		["move-1"],
		"the handoff is not reported as unresolved",
	);
});

test("the copies that agree still decide the work", () => {
	const state = fixture();
	state.retained.retain(recordOf(state));

	// The copy belongs to this work and the user cancelled it: the
	// cancellation of the user is final and the record goes with it.
	const mailbox = state.mailbox("agent-a");
	mailbox.publish(messageOf(state));
	mailbox.cancel("move-1", "user");

	const result = resolveMigrations(migrationOptions(state));

	const record = state.retained.read("move-1");
	assert.equal(record?.state, "cancelled");
	assert.equal(record?.cancelledBy, "user");
	assert.equal(
		record?.unresolved,
		undefined,
		"a handoff that was decided was marked unresolved",
	);
	assert.deepEqual(result.unresolved, []);
});

test("a move that waits is reported as unresolved with the operator", () => {
	const state = fixture();
	state.retained.retain(recordOf(state));

	const mailbox = state.mailbox("agent-a");
	mailbox.publish(messageOf(state, { correlationId: "exchange-2" }));
	mailbox.cancel("move-1", "user");
	resolveMigrations(migrationOptions(state));

	const rows = handoffStatus({
		mailboxes: state.mailboxes(),
		replies: state.replies,
		retained: state.retained,
		workspace: state.workspace,
	});

	const row = rows.find((candidate) => candidate.id === "move-1");
	assert.ok(row, "the record of the move is not in the status");
	assert.equal(row.state, "unknown");
	assert.equal(
		row.blocker,
		"the copy of the handoff carries another exchange",
		"the blocker does not name the disagreement",
	);
	assert.equal(row.decidedBy, "the operator");
	assert.match(
		row.nextSafeAction ?? "",
		/operator/,
		"the next safe action does not name the operator",
	);
});

test("a cancellation of a copy addressed to another agent does not cancel the work", () => {
	const state = fixture();
	state.retained.retain(recordOf(state));

	// The copy waits in the mailbox of Pi A but it is addressed to Pi B:
	// it is not the copy that the move moves from, so its cancellation
	// says nothing about the work of this handoff.
	const mailbox = state.mailbox("agent-a");
	mailbox.publish(messageOf(state, { agentId: "agent-b" }));
	mailbox.cancel("move-1", "user");

	const result = resolveMigrations(migrationOptions(state));

	const record = state.retained.read("move-1");
	assert.notEqual(
		record?.state,
		"cancelled",
		"the cancellation of a copy of another agent cancelled the current work",
	);
	assert.equal(
		record?.move?.step,
		"copy-pending",
		"the move was finished by a copy of another agent",
	);
	assert.equal(
		record?.unresolved?.reason,
		"the copy of the handoff is addressed to another agent",
		"the disagreement of the copies is not named",
	);
	assert.deepEqual(
		result.unresolved.map((entry) => entry.id),
		["move-1"],
		"the handoff is not reported as unresolved",
	);

	// Both records are preserved: the copy keeps its own cancellation and
	// its own recipient.
	const copy = mailbox.read("move-1");
	assert.equal(copy?.state, "cancelled");
	assert.equal(copy?.cancelledBy, "user");
	assert.equal(copy?.message.recipient.agentId, "agent-b");
});

test("a delivery of a copy addressed to another agent does not take the work", () => {
	const state = fixture();
	state.retained.retain(recordOf(state));

	// The copy of another agent was claimed and acknowledged: the
	// delivery of that copy says nothing about the work of this handoff.
	const mailbox = state.mailbox("agent-a");
	mailbox.publish(messageOf(state, { agentId: "agent-b" }));
	mailbox.claim("move-1");
	mailbox.acknowledge("move-1");

	const result = resolveMigrations(migrationOptions(state));

	const record = state.retained.read("move-1");
	assert.notEqual(
		record?.state,
		"cancelled",
		"the delivery of a copy of another agent took the current work",
	);
	assert.equal(
		record?.move?.step,
		"copy-pending",
		"the move was finished by a copy of another agent",
	);
	assert.equal(
		record?.unresolved?.reason,
		"the copy of the handoff is addressed to another agent",
		"the disagreement of the copies is not named",
	);
	assert.deepEqual(
		result.unresolved.map((entry) => entry.id),
		["move-1"],
		"the handoff is not reported as unresolved",
	);
	assert.equal(mailbox.read("move-1")?.state, "delivered");
});
