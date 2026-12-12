/**
 * The completion lifecycle of a handoff.
 *
 * The tests use temporary directories: no real session, no real store of
 * the user, no provider.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	handoffLifecycleReply,
	lifecycleReplyId,
} from "../harness/plan-handoff-completion.ts";
import { watchHandoffLifecycles } from "../harness/plan-handoff-lifecycle-watcher.ts";
import {
	createPlanHandoffMessage,
	Mailbox,
	ReplyStore,
} from "../packages/plan-handoff/dist/index.js";

/** A temporary directory for a fixture. */
function temporary(prefix = "plan-handoff-completion-") {
	return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

/** A Todo of the session, as the provider of the runtime reads it. */
function todo(overrides = {}) {
	return {
		id: 1,
		subject: "The work of the handoff",
		status: "completed",
		metadata: { handoffId: "h1" },
		...overrides,
	};
}

/** A message of a handoff. */
function message(id, correlationId, workspace) {
	return createPlanHandoffMessage({
		id,
		correlationId,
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
		plan: { revision: "1", summary: "The plan" },
		action: "inform",
		now: () => 1_000,
	});
}

test("a finished work is reported with its result", () => {
	const decision = handoffLifecycleReply({
		handoffId: "h1",
		correlationId: "e1",
		todos: [
			todo({
				metadata: {
					handoffId: "h1",
					result: "the plan was implemented",
				},
			}),
		],
		checks: { passed: true },
	});

	assert.equal(decision.event, "completed");
	assert.match(decision.detail ?? "", /the plan was implemented/);
	assert.match(decision.detail ?? "", /the required checks passed/);
});

test("a finished work names the artifact it produced", () => {
	const decision = handoffLifecycleReply({
		handoffId: "h1",
		correlationId: "e1",
		todos: [
			todo({
				metadata: {
					handoffId: "h1",
					result: "the review was written",
					resultArtifact: "wiki/review-2026-12-11.md",
				},
			}),
		],
		checks: { passed: true },
	});

	assert.equal(decision.event, "completed");
	assert.match(decision.detail ?? "", /wiki\/review-2026-12-11\.md/);
});

test("an artifact that leaves the workspace never travels into a reply", () => {
	const decision = handoffLifecycleReply({
		handoffId: "h1",
		correlationId: "e1",
		todos: [
			todo({
				metadata: {
					handoffId: "h1",
					resultArtifact: "/etc/passwd",
				},
			}),
		],
		checks: { passed: true },
	});

	assert.doesNotMatch(decision.detail ?? "", /passwd/);
});

test("a question waits for the owner before the work is done", () => {
	const decision = handoffLifecycleReply({
		handoffId: "h1",
		correlationId: "e1",
		todos: [
			todo({
				metadata: {
					handoffId: "h1",
					question: "which of the two plans do you mean?",
				},
			}),
		],
	});

	assert.equal(decision.event, "question");
	assert.equal(decision.detail, "which of the two plans do you mean?");
});

test("a blocker explains why the work stopped", () => {
	const decision = handoffLifecycleReply({
		handoffId: "h1",
		correlationId: "e1",
		todos: [
			todo({
				status: "in_progress",
				metadata: {
					handoffId: "h1",
					blockedReason: "the owner has to approve the change",
				},
			}),
		],
	});

	assert.equal(decision.event, "blocked");
	assert.equal(decision.detail, "the owner has to approve the change");
});

test("a structured blocker is read as well", () => {
	const decision = handoffLifecycleReply({
		handoffId: "h1",
		correlationId: "e1",
		todos: [
			todo({
				status: "in_progress",
				metadata: {
					handoffId: "h1",
					blockedReason: {
						reason: "the artifact changed",
						whoCanClear: "the sender",
						nextAction: "publish the plan again",
					},
				},
			}),
		],
	});

	assert.equal(decision.event, "blocked");
	assert.equal(decision.detail, "the artifact changed");
});

test("a work that is not finished is not reported", () => {
	const decision = handoffLifecycleReply({
		handoffId: "h1",
		correlationId: "e1",
		todos: [todo({ status: "in_progress" })],
	});

	assert.equal(decision.event, undefined);
	assert.match(decision.reason ?? "", /not finished/);
});

test("a list that could not be read never produces a report", () => {
	const decision = handoffLifecycleReply({
		handoffId: "h1",
		correlationId: "e1",
		todos: null,
	});

	assert.equal(decision.event, undefined);
	assert.match(decision.reason ?? "", /could not be read/);
});

test("a work that is not recorded is not reported", () => {
	const decision = handoffLifecycleReply({
		handoffId: "h1",
		correlationId: "e1",
		todos: [todo({ metadata: { handoffId: "another" } })],
	});

	assert.equal(decision.event, undefined);
	assert.match(decision.reason ?? "", /not recorded/);
});

test("a check that did not pass keeps the work blocked", () => {
	const decision = handoffLifecycleReply({
		handoffId: "h1",
		correlationId: "e1",
		todos: [todo()],
		checks: { passed: false, detail: "the final tier failed" },
	});

	assert.equal(decision.event, "blocked");
	assert.equal(decision.detail, "the final tier failed");
});

test("the watcher writes the reply of a finished work", async () => {
	const base = temporary();
	const workspace = temporary();
	const mailbox = new Mailbox(join(base, "mailbox"));
	const replies = new ReplyStore(join(base, "replies"));
	mailbox.publish(message("h1", "e1", workspace));

	const result = await watchHandoffLifecycles({
		mailbox,
		replies,
		readTodos: () => [
			todo({
				metadata: { handoffId: "h1", result: "the plan was implemented" },
			}),
		],
		checksOf: () => ({ passed: true }),
	});

	assert.equal(result.written.length, 1);
	assert.equal(result.written[0].event, "completed");
	const written = replies.read("e1");
	assert.equal(written.length, 1);
	assert.equal(written[0].event, "completed");
	assert.match(written[0].detail ?? "", /the plan was implemented/);
});

test("the watcher writes the reply once", async () => {
	const base = temporary();
	const workspace = temporary();
	const mailbox = new Mailbox(join(base, "mailbox"));
	const replies = new ReplyStore(join(base, "replies"));
	mailbox.publish(message("h1", "e1", workspace));

	const options = {
		mailbox,
		replies,
		readTodos: () => [todo()],
		checksOf: () => ({ passed: true }),
	};
	await watchHandoffLifecycles(options);
	const second = await watchHandoffLifecycles(options);

	assert.equal(second.written.length, 0);
	assert.equal(replies.read("e1").length, 1);
});

test("the watcher writes nothing when the list cannot be read", async () => {
	const base = temporary();
	const workspace = temporary();
	const mailbox = new Mailbox(join(base, "mailbox"));
	const replies = new ReplyStore(join(base, "replies"));
	mailbox.publish(message("h1", "e1", workspace));

	const result = await watchHandoffLifecycles({
		mailbox,
		replies,
		readTodos: () => null,
	});

	assert.equal(result.written.length, 0);
	assert.equal(replies.read("e1").length, 0);
});

test("the identity of the reply names the handoff and the event", () => {
	assert.equal(lifecycleReplyId("h1", "completed"), "h1-completed");
	assert.equal(lifecycleReplyId("h1", "blocked"), "h1-blocked");
});
