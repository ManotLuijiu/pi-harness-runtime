/**
 * The lifecycle of a plan whose artifact was refused.
 *
 * The tests use temporary directories and a fake clock: no real session, no
 * real store of the user, no provider.
 *
 * What is proved here:
 *
 * 1. A refused handoff is not handed over again: the round of the receiver
 *    finds nothing in the mailbox, so the refusal is written once and not
 *    once per round.
 * 2. An explicit publication hands the refused handoff over again.
 * 3. A cancellation stays final: a publication never re-arms it.
 * 4. The reply of the blocker keeps its reason, and the compact status
 *    names the refusal as blocked.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	acknowledgePlan,
	claimPlan,
	receivePlans,
	refusePlan,
} from "../harness/plan-handoff-bridge.ts";
import { startPlanReceiver } from "../harness/plan-handoff-receiver.ts";
import { stateOfEntry } from "../harness/plan-handoff-status.ts";
import {
	Mailbox,
	hashPlanPayload,
} from "../packages/plan-handoff/dist/index.js";

/** A temporary workspace. */
function workspace() {
	return realpathSync(mkdtempSync(join(tmpdir(), "plan-handoff-refusal-")));
}

/**
 * A registration of an instance, as the store of the runtime writes it.
 */
function registration(agentId, sessionId, workspacePath) {
	return {
		agentId,
		sessionId,
		generation: 1,
		workspace: workspacePath,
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
 * A message of the plan handoff whose artifact does not match the file.
 *
 * The hash of the message is the hash of a content that is not the content
 * of the file, so the validation of the artifact refuses the plan.
 */
function message(options = {}) {
	const { root, id = "handoff-1" } = options;
	return {
		schemaVersion: 1,
		id,
		sender: {
			agentId: "codex",
			sessionId: "codex-1",
			workspace: root,
			label: "codex",
		},
		recipient: {
			agentId: "agent-a",
			sessionId: "session-a",
			generation: 1,
			workspace: root,
		},
		plan: {
			revision: "rev-1",
			hash: hashPlanPayload("# Another content\n"),
			summary: "The plan",
			reference: "wiki/plan.md",
			payload: "# The plan\n",
		},
		action: "implement",
		correlationId: "exchange-1",
		createdAt: 1_000,
	};
}

/**
 * A bridge of the real store that keeps the replies of the exchange.
 */
function bridgeThatKeepsReplies(replies) {
	return {
		receive: (options) => receivePlans(options),
		claim: (agentId, messageId, mailbox) =>
			claimPlan(agentId, messageId, mailbox),
		acknowledge: (agentId, messageId, mailbox) =>
			acknowledgePlan(agentId, messageId, mailbox),
		refuse: (agentId, messageId, mailbox) =>
			refusePlan(agentId, messageId, mailbox),
		reply: (received, event, detail) => {
			replies.push({ id: received.id, event, detail });
		},
	};
}

test("a refused handoff is not handed over again", async () => {
	const root = workspace();
	mkdirSync(join(root, "wiki"), { recursive: true });
	writeFileSync(join(root, "wiki", "plan.md"), "# The plan\n");

	const mailbox = new Mailbox(join(root, "mailboxes", "agent-a"));
	const plan = message({ root });
	mailbox.publish(plan);

	const delivered = [];
	const replies = [];
	const receiver = startPlanReceiver({
		registration: registration("agent-a", "session-a", root),
		mailbox,
		bridge: bridgeThatKeepsReplies(replies),
		deliver: (received) => {
			delivered.push(received);
		},
		now: () => 2_000,
	});

	try {
		// The first round refuses the plan: the artifact is not the one
		// that was published.
		await receiver.poll();
		assert.equal(delivered.length, 0, "the plan was handed over");
		assert.equal(replies.length, 1, "the refusal wrote one reply");
		assert.equal(replies[0].event, "blocked");
		assert.ok(
			typeof replies[0].detail === "string" &&
				replies[0].detail.length > 0,
			"the refusal kept its reason",
		);
		assert.equal(
			mailbox.read(plan.id)?.state,
			"refused",
			"the plan left the claimable set",
		);

		// The second round finds nothing: the plan is not handed over and
		// not refused again.
		await receiver.poll();
		assert.equal(delivered.length, 0, "the plan was handed over again");
		assert.equal(replies.length, 1, "the refusal was written again");
	} finally {
		receiver.stop();
	}
});

test("an explicit publication hands the refused handoff over again", async () => {
	const root = workspace();
	mkdirSync(join(root, "wiki"), { recursive: true });
	writeFileSync(join(root, "wiki", "plan.md"), "# The plan\n");

	const mailbox = new Mailbox(join(root, "mailboxes", "agent-a"));
	const plan = message({ root });
	mailbox.publish(plan);

	const delivered = [];
	const receiver = startPlanReceiver({
		registration: registration("agent-a", "session-a", root),
		mailbox,
		deliver: (received) => {
			delivered.push(received);
		},
		now: () => 2_000,
	});

	try {
		await receiver.poll();
		assert.equal(delivered.length, 0, "the plan was handed over");
		assert.equal(mailbox.read(plan.id)?.state, "refused");

		// The sender corrects the artifact and publishes the handoff again:
		// the publication is an explicit instruction to hand it over.
		writeFileSync(join(root, "wiki", "plan.md"), "# Another content\n");
		const corrected = {
			...plan,
			plan: {
				...plan.plan,
				hash: hashPlanPayload("# Another content\n"),
			},
		};
		mailbox.publish(corrected);
		assert.equal(
			mailbox.read(plan.id)?.state,
			"pending",
			"the publication re-armed the refused handoff",
		);

		await receiver.poll();
		assert.equal(delivered.length, 1, "the plan was not handed over again");
		assert.equal(mailbox.read(plan.id)?.state, "delivered");
	} finally {
		receiver.stop();
	}
});

test("a cancellation stays final", () => {
	const root = workspace();
	const mailbox = new Mailbox(join(root, "mailboxes", "agent-a"));
	const plan = message({ root });
	mailbox.publish(plan);

	mailbox.cancel(plan.id);
	assert.equal(mailbox.read(plan.id)?.state, "cancelled");

	// A publication of a cancelled handoff never re-arms it.
	mailbox.publish(plan);
	assert.equal(
		mailbox.read(plan.id)?.state,
		"cancelled",
		"the cancellation was undone by a publication",
	);
	assert.equal(
		mailbox.claimable().some((entry) => entry.message.id === plan.id),
		false,
		"a cancelled handoff is still claimable",
	);
});

test("the bridge refuses a plan and the status names the refusal", () => {
	const root = workspace();
	const mailbox = new Mailbox(join(root, "mailboxes", "agent-a"));
	const plan = message({ root });
	mailbox.publish(plan);

	assert.equal(claimPlan("agent-a", plan.id, mailbox), true);
	assert.equal(refusePlan("agent-a", plan.id, mailbox), true);
	assert.equal(mailbox.read(plan.id)?.state, "refused");
	assert.equal(
		claimPlan("agent-a", plan.id, mailbox),
		false,
		"a refused plan was claimed again",
	);
	assert.equal(
		receivePlans({
			registration: registration("agent-a", "session-a", root),
			mailbox,
			now: () => 2_000,
		}).length,
		0,
		"the refused plan is still received",
	);
	assert.equal(stateOfEntry(mailbox.read(plan.id)), "blocked");
});
