/**
 * The gate that holds a message while the session is busy.
 *
 * A plan that reaches a session that is busy on other work waits in the
 * mailbox of the instance instead of being handed over, and the sender
 * learns why the handover has not happened. The gate of that wait is the
 * one of the receiver, and the live binding of that gate is the one of the
 * extension: it reads the real state of the session.
 *
 * The tests use temporary directories and a fake session: no real session,
 * no real store of the machine, no provider. The store of the replies is
 * the production one, in a temporary directory, so the proof of the reason
 * that the sender receives is the proof of the real store.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { deliverPlanToWorkspace } from "../harness/plan-handoff-delivery.ts";
import {
	claimPlan,
	receivePlans,
	acknowledgePlan,
} from "../harness/plan-handoff-bridge.ts";
import {
	planWaitingReason,
	startPlanReceiver,
} from "../harness/plan-handoff-receiver.ts";
import {
	Mailbox,
	PairingStore,
	PendingHandoffStore,
	ReplyStore,
} from "../packages/plan-handoff/dist/index.js";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const indexSource = readFileSync(join(root, "index.ts"), "utf8");

/**
 * A temporary directory for a fixture.
 *
 * The directory is returned with its path, so the test can remove it when
 * it is done: a fixture that leaves its directories behind fills the disk
 * of the machine with the runs of the suite.
 */
function temporary() {
	return mkdtempSync(join(tmpdir(), "plan-handoff-busy-gate-"));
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
		host: "host-a",
		pid: 1,
		modelLabel: "minimax",
		busy: false,
		paused: false,
		startedAt: 1_000,
		heartbeatAt: 1_000,
	};
}

/**
 * The stores of a fixture.
 *
 * The stores live in one temporary directory, so the test removes it when
 * it is done.
 */
function stores() {
	const base = temporary();
	const mailboxes = new Map();
	return {
		base,
		mailbox(agentId) {
			const existing = mailboxes.get(agentId);
			if (existing) return existing;
			const mailbox = new Mailbox(join(base, "mailboxes", agentId));
			mailboxes.set(agentId, mailbox);
			return mailbox;
		},
		retained: new PendingHandoffStore(join(base, "retained")),
		pairings: new PairingStore(join(base, "pairings.json")),
		/**
		 * The store of the replies, the production one in a temporary
		 * directory. The directory of the real store is fixed to the home
		 * of the user, so a test that used it would write into the state
		 * of the machine.
		 */
		replies: new ReplyStore(join(base, "replies")),
		cleanup() {
			rmSync(base, { recursive: true, force: true });
		},
	};
}

/**
 * Route a plan into the mailbox of the recipient the routing selects.
 */
function route(fixture, { workspace, registrations }) {
	return deliverPlanToWorkspace({
		workspace,
		sender: { agentId: "codex", sessionId: "codex-1" },
		summary: "Codex finished a plan",
		reference: join(workspace, "plan.md"),
		registrations,
		host: "host-a",
		mailbox: fixture.mailbox,
		retained: fixture.retained,
		correlationId: "exchange-1",
		now: () => 1_000,
	});
}

/**
 * A bridge that writes the replies into the store of the fixture.
 *
 * The bridge of the receiver is the real one, so the plan is claimed and
 * acknowledged as it is in a session. Only the replies go into the store
 * of the fixture, so the sender can read the reason of the wait back and
 * the state of the machine stays untouched.
 */
function bridgeOf(fixture) {
	return {
		receive: (options) => receivePlans(options),
		claim: (agentId, messageId, mailbox) =>
			claimPlan(agentId, messageId, mailbox),
		acknowledge: (agentId, messageId, mailbox) =>
			acknowledgePlan(agentId, messageId, mailbox),
		reply: (message, event, detail) => {
			fixture.replies.write({
				id: `${message.id}-${event}`,
				correlationId: message.correlationId,
				event,
				createdAt: 1_000,
				...(detail ? { detail } : {}),
			});
		},
	};
}

test("the gate names the busy session as the reason a message waits", () => {
	const busy = planWaitingReason({ busy: () => true });
	assert.equal(
		busy,
		"the session is busy with other work, so the plan waits",
		"the gate names the busy session",
	);
	assert.equal(
		planWaitingReason({ busy: () => false }),
		null,
		"a free session takes the plan",
	);
	assert.equal(
		planWaitingReason({}),
		null,
		"a session that says nothing waits for nothing",
	);
});

test("a paused session waits before a busy one does", () => {
	// The order of the reasons is the order of the waits: a paused
	// session does not act at all, a busy session has other work.
	const reason = planWaitingReason({
		paused: () => true,
		busy: () => true,
		pendingMessages: () => true,
	});
	assert.equal(reason, "the session is paused, so the plan waits");
});

test("the gate holds the message in the mailbox while the session is busy", async () => {
	const fixture = stores();
	const workspace = temporary();
	const reg = registration("agent-a", "session-a", workspace);

	try {
		route(fixture, { workspace, registrations: [reg] });

		const delivered = [];
		let busy = true;
		const receiver = startPlanReceiver({
			registration: reg,
			mailbox: fixture.mailbox(reg.agentId),
			bridge: bridgeOf(fixture),
			deliver: (message) => {
				delivered.push(message);
			},
			defer: () => planWaitingReason({ busy: () => busy }),
		});

		// The session is busy on other work: the message waits.
		assert.equal(await receiver.poll(), 0, "nothing was handed over");
		assert.equal(delivered.length, 0, "the session saw nothing");
		const waiting = fixture.mailbox("agent-a").pending();
		assert.equal(waiting.length, 1, "the message waits in the mailbox");
		assert.equal(waiting[0].state, "pending", "the message is still pending");
		// The sender reads the reason of the wait out of the store of the
		// replies: the exchange carries the reason of the gate.
		const replies = fixture.replies.read("exchange-1");
		const queued = replies.filter((reply) => reply.event === "queued");
		assert.equal(queued.length, 1, "the sender learns that the plan waits");
		assert.equal(
			queued[0].detail,
			"the session is busy with other work, so the plan waits",
			"the reason of the wait names the busy session",
		);

		// The session is free again: the message is handed over.
		busy = false;
		assert.equal(await receiver.poll(), 1, "the message is handed over");
		assert.equal(delivered.length, 1, "the session saw the message");
		assert.equal(
			fixture.mailbox("agent-a").read(delivered[0].id).state,
			"delivered",
			"the message leaves the mailbox as delivered",
		);
	} finally {
		fixture.cleanup();
		rmSync(workspace, { recursive: true, force: true });
	}
});

test("the live binding of the gate reads the state of the session", () => {
	// The gate of the receiver is bound with the extension: the busy
	// branch of the gate is the idle state of the session, and a session
	// that has messages that wait reads them first. A binding that names
	// another state lets a message reach a session that cannot take it.
	const at = indexSource.indexOf("planWaitingReason({");
	assert.notEqual(at, -1, "the extension binds the gate of the receiver");
	const binding = indexSource.slice(at, at + 900);
	assert.match(
		binding,
		/busy: \(\) => !ctx\.isIdle\(\)/,
		"the busy branch of the gate reads the idle state of the session",
	);
	assert.match(
		binding,
		/pendingMessages: \(\) => ctx\.hasPendingMessages\(\)/,
		"the gate reads the messages that wait",
	);
	assert.match(
		binding,
		/isExplicitlyPaused\?\.\(\) === true/,
		"the paused branch of the gate reads the pause of the session",
	);
	// The reason of the gate has to reach the receiver: a binding that
	// computes the reason and answers something else holds every message
	// without a reason, and the sender learns nothing.
	assert.match(
		binding,
		/return reason \?\? false;/,
		"the binding answers the reason of the gate to the receiver",
	);
	assert.match(
		indexSource,
		/defer: \(\) => \{[\s\S]{0,1200}?planWaitingReason\(\{/,
		"the gate is the defer of the receiver",
	);
});

test("a message that is held by the human waits in the mailbox as well", async () => {
	const fixture = stores();
	const workspace = temporary();
	const reg = registration("agent-a", "session-a", workspace);

	try {
		route(fixture, { workspace, registrations: [reg] });

		const delivered = [];
		const receiver = startPlanReceiver({
			registration: reg,
			mailbox: fixture.mailbox(reg.agentId),
			bridge: bridgeOf(fixture),
			deliver: (message) => {
				delivered.push(message);
			},
			hold: () => true,
		});

		assert.equal(await receiver.poll(), 0, "nothing was handed over");
		assert.equal(delivered.length, 0, "the session saw nothing");
		assert.equal(
			fixture.mailbox("agent-a").pending().length,
			1,
			"the message waits in the mailbox",
		);
	} finally {
		fixture.cleanup();
		rmSync(workspace, { recursive: true, force: true });
	}
});
