/**
 * The reverse bridge between a worker of another vendor and a Pi session.
 *
 * The rules that must hold:
 *
 * - a message names the instance it is for: the agent id, the session id,
 *   the generation and the workspace,
 * - an instance that is not live any more never receives a message,
 * - an instance of another workspace never receives a message,
 * - the globally newest session never decides: with several live
 *   instances the caller has to name one,
 * - a message is accepted, not completed: the answer of the session comes
 *   later, as a reply of the exchange,
 * - a busy instance defers the message,
 * - the cancel of a message that was delivered already is refused.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { RegistrationStore, Mailbox, ReplyStore } from "../packages/plan-handoff/dist/index.js";
import {
	planWaitingReason,
	startPlanReceiver,
} from "../harness/plan-handoff-receiver.ts";
import {
	acknowledgePlan,
	claimPlan,
	receivePlans,
} from "../harness/plan-handoff-bridge.ts";
import {
	BRIDGE_TOOLS,
	callBridgeTool,
	cancelMessage,
	handleBridgeRequest,
	listAgents,
	readLines,
	readResult,
	sendToAgent,
} from "../packages/agent-bridge/dist/index.js";

/**
 * A temporary directory that goes away with the test.
 */
function temporary() {
	const dir = mkdtempSync(join(tmpdir(), "agent-bridge-"));
	return {
		dir,
		cleanup: () => rmSync(dir, { recursive: true, force: true }),
	};
}

/**
 * The state of the bridge in a temporary directory.
 */
function bridgeState() {
	const home = temporary();
	const registryDir = join(home.dir, "agents");
	const mailboxDir = join(home.dir, "mailboxes");
	const replyDir = join(home.dir, "replies");
	const workspace = join(home.dir, "workspace");
	return {
		home,
		registryDir,
		mailboxDir,
		replyDir,
		workspace,
		cleanup: home.cleanup,
	};
}

/**
 * A live instance of the bridge.
 */
function register(state, options = {}) {
	const registration = {
		agentId: options.agentId ?? "agent-one",
		sessionId: options.sessionId ?? "session-one",
		generation: options.generation ?? 1,
		workspace: options.workspace ?? state.workspace,
		host: options.host ?? "the-host",
		pid: 4242,
		busy: options.busy ?? false,
		paused: false,
		startedAt: 1,
		heartbeatAt: Date.now(),
	};
	new RegistrationStore(state.registryDir).upsert(registration);
	return registration;
}

/**
 * The options of the bridge in the state.
 */
function options(state, over = {}) {
	return {
		registryDir: state.registryDir,
		mailboxDir: state.mailboxDir,
		replyDir: state.replyDir,
		workspace: state.workspace,
		host: "the-host",
		sender: { agentId: "codex", sessionId: "codex-session" },
		...over,
	};
}

test("the bridge lists the live instances", () => {
	const state = bridgeState();
	try {
		register(state);
		const agents = listAgents(options(state));
		assert.equal(agents.length, 1);
		assert.equal(agents[0].agentId, "agent-one");
		assert.equal(agents[0].sessionId, "session-one");
		assert.equal(agents[0].generation, 1);
		assert.equal(agents[0].busy, false);
	} finally {
		state.cleanup();
	}
});

test("a message reaches the instance it names", () => {
	const state = bridgeState();
	try {
		register(state);
		const result = sendToAgent(options(state), {
			agentId: "agent-one",
			action: "inform",
			summary: "the plan is ready",
			payload: "the plan",
		});
		assert.equal(result.status, "accepted");
		assert.ok(result.messageId);
		const mailbox = new Mailbox(join(state.mailboxDir, "agent-one"));
		const entries = mailbox.entries();
		assert.equal(entries.length, 1);
		assert.equal(entries[0].message.plan.summary, "the plan is ready");
		assert.equal(entries[0].message.recipient.generation, 1);
		assert.equal(entries[0].message.recipient.sessionId, "session-one");
	} finally {
		state.cleanup();
	}
});

test("a message for an instance that is not live any more is refused", () => {
	const state = bridgeState();
	try {
		const result = sendToAgent(options(state), {
			agentId: "agent-gone",
			action: "inform",
			summary: "hello",
		});
		assert.equal(result.status, "refused");
		assert.match(result.reason, /not running any more/);
	} finally {
		state.cleanup();
	}
});

test("a message for another session or another generation is refused", () => {
	const state = bridgeState();
	try {
		register(state);
		const otherSession = sendToAgent(options(state), {
			agentId: "agent-one",
			sessionId: "session-other",
			action: "inform",
			summary: "hello",
		});
		assert.equal(otherSession.status, "refused");
		assert.match(otherSession.reason, /another session/);
		const otherGeneration = sendToAgent(options(state), {
			agentId: "agent-one",
			generation: 7,
			action: "inform",
			summary: "hello",
		});
		assert.equal(otherGeneration.status, "refused");
		assert.match(otherGeneration.reason, /another generation/);
	} finally {
		state.cleanup();
	}
});

test("a message for an instance of another workspace is refused", () => {
	const state = bridgeState();
	try {
		register(state, { workspace: join(state.home.dir, "other-project") });
		const result = sendToAgent(options(state), {
			agentId: "agent-one",
			action: "inform",
			summary: "hello",
		});
		assert.equal(result.status, "refused");
		assert.match(result.reason, /another workspace/);
	} finally {
		state.cleanup();
	}
});

test("several live instances never decide by the newest one", () => {
	const state = bridgeState();
	try {
		register(state, { agentId: "agent-old", sessionId: "session-old" });
		register(state, { agentId: "agent-new", sessionId: "session-new" });
		const result = sendToAgent(options(state), {
			action: "inform",
			summary: "hello",
		});
		assert.equal(result.status, "refused");
		assert.match(result.reason, /has to name one of them/);
		assert.match(result.reason, /agent-old/);
		assert.match(result.reason, /agent-new/);
	} finally {
		state.cleanup();
	}
});

test("a busy instance defers the message", () => {
	const state = bridgeState();
	try {
		register(state, { busy: true });
		const result = sendToAgent(options(state), {
			agentId: "agent-one",
			action: "inform",
			summary: "hello",
		});
		assert.equal(result.status, "deferred");
		// The message waits in the mailbox: it is not lost.
		const mailbox = new Mailbox(join(state.mailboxDir, "agent-one"));
		assert.equal(mailbox.pending().length, 1);
	} finally {
		state.cleanup();
	}
});

test("the result of an exchange tells accepted from completed", () => {
	const state = bridgeState();
	try {
		const replies = new ReplyStore(state.replyDir);
		const pending = readResult(options(state), "exchange-1");
		assert.equal(pending.status, "pending");
		replies.write({
			id: "reply-1",
			correlationId: "exchange-1",
			event: "received",
			createdAt: 1,
		});
		const accepted = readResult(options(state), "exchange-1");
		assert.equal(accepted.status, "accepted");
		replies.write({
			id: "reply-2",
			correlationId: "exchange-1",
			event: "completed",
			createdAt: 2,
			detail: "the plan is done",
		});
		const completed = readResult(options(state), "exchange-1");
		assert.equal(completed.status, "completed");
		assert.equal(completed.replies.length, 2);
		assert.equal(completed.replies[1].detail, "the plan is done");
	} finally {
		state.cleanup();
	}
});

test("the result names the receiver that holds the message", () => {
	const state = bridgeState();
	try {
		register(state);
		const sent = sendToAgent(options(state), {
			agentId: "agent-one",
			action: "implement",
			summary: "the plan",
			correlationId: "exchange-1",
		});
		assert.equal(sent.status, "accepted");
		// The receiver polled the message and holds it: the durable
		// queued reply names the reason.
		new ReplyStore(state.replyDir).write({
			id: `${sent.messageId}-queued`,
			correlationId: "exchange-1",
			event: "queued",
			createdAt: 1,
			detail: "the session is paused, so the plan waits",
		});
		const result = readResult(options(state), "exchange-1");
		assert.equal(result.status, "pending");
		assert.equal(
			result.reason,
			"the session is paused, so the plan waits",
		);
		assert.ok(result.receiver, "the receiver of the exchange is named");
		assert.equal(result.receiver.agentId, "agent-one");
		assert.equal(result.receiver.sessionId, "session-one");
		assert.equal(result.receiver.generation, 1);
		assert.equal(result.receiver.workspace, state.workspace);
		assert.equal(result.receiver.live, true);
		assert.equal(result.receiver.polled, true);
		assert.equal(result.receiver.gate, "the session is paused, so the plan waits");
	} finally {
		state.cleanup();
	}
});

test("the result drops the gate of the receiver after a later acknowledgement", () => {
	const state = bridgeState();
	try {
		register(state);
		const sent = sendToAgent(options(state), {
			agentId: "agent-one",
			action: "implement",
			summary: "the plan",
			correlationId: "exchange-1",
		});
		const replies = new ReplyStore(state.replyDir);
		replies.write({
			id: `${sent.messageId}-queued`,
			correlationId: "exchange-1",
			event: "queued",
			createdAt: 1,
			detail: "the session is paused, so the plan waits",
		});
		const waiting = readResult(options(state), "exchange-1");
		assert.equal(waiting.status, "pending");
		assert.equal(
			waiting.receiver.gate,
			"the session is paused, so the plan waits",
		);
		// The session took the plan afterwards: the queued reply is
		// superseded, so the gate is gone and the exchange is accepted.
		replies.write({
			id: `${sent.messageId}-received`,
			correlationId: "exchange-1",
			event: "received",
			createdAt: 2,
		});
		const taken = readResult(options(state), "exchange-1");
		assert.equal(taken.status, "accepted");
		assert.equal(taken.receiver.gate, undefined);
		assert.equal(taken.reason, "the exchange is accepted");
	} finally {
		state.cleanup();
	}
});

test("the result names every live gate of the receiver", async () => {
	const state = bridgeState();
	try {
		const registration = register(state);
		const mailbox = new Mailbox(join(state.mailboxDir, "agent-one"));
		const gates = [
			{
				state: { paused: () => true },
				gate: "the session is paused, so the plan waits",
			},
			{
				state: { busy: () => true },
				gate: "the session is busy with other work, so the plan waits",
			},
			{
				state: { pendingMessages: () => true },
				gate: "the session has messages that wait, so the plan waits",
			},
		];
		for (const [index, entry] of gates.entries()) {
			const correlationId = `exchange-${index}`;
			sendToAgent(options(state), {
				agentId: "agent-one",
				action: "implement",
				summary: "the plan",
				correlationId,
			});
			// The receiver of the session defers the plan and reports the
			// reason itself: the gate is the one the producer makes, not a
			// string the test wrote.
			const receiver = startPlanReceiver({
				registration,
				mailbox,
				bridge: {
					receive: (over) => receivePlans(over),
					claim: (agentId, messageId, box) =>
						claimPlan(agentId, messageId, box),
					acknowledge: (agentId, messageId, box) =>
						acknowledgePlan(agentId, messageId, box),
					reply: (message, event, detail) => {
						new ReplyStore(state.replyDir).write({
							id: `${message.id}-${event}`,
							correlationId: message.correlationId,
							event,
							createdAt: index + 1,
							detail,
						});
					},
				},
				defer: () => planWaitingReason(entry.state),
				deliver: () => {},
			});
			assert.equal(await receiver.poll(), 0);
			receiver.stop();
			const result = readResult(options(state), correlationId);
			assert.equal(result.receiver.gate, entry.gate);
			assert.equal(result.reason, entry.gate);
		}
	} finally {
		state.cleanup();
	}
});

test("the result does not name a receiver of another generation", () => {
	const state = bridgeState();
	try {
		register(state, { generation: 1 });
		const sent = sendToAgent(options(state), {
			agentId: "agent-one",
			action: "implement",
			summary: "the plan",
			correlationId: "exchange-1",
		});
		new ReplyStore(state.replyDir).write({
			id: `${sent.messageId}-queued`,
			correlationId: "exchange-1",
			event: "queued",
			createdAt: 1,
			detail: "the session is paused, so the plan waits",
		});
		// The session was restarted: the live instance has another
		// generation, so it is not the receiver of this message.
		register(state, { generation: 2 });
		const result = readResult(options(state), "exchange-1");
		assert.ok(result.receiver, "the receiver of the exchange is named");
		assert.equal(result.receiver.generation, 1);
		assert.equal(result.receiver.live, false);
		assert.equal(result.receiver.polled, false);
		assert.equal(result.receiver.gate, undefined);
	} finally {
		state.cleanup();
	}
});

test("the result of a failed handover is blocked", () => {
	const state = bridgeState();
	try {
		register(state);
		const sent = sendToAgent(options(state), {
			agentId: "agent-one",
			action: "implement",
			summary: "the plan",
			correlationId: "exchange-1",
		});
		new ReplyStore(state.replyDir).write({
			id: `${sent.messageId}-failed`,
			correlationId: "exchange-1",
			event: "failed",
			createdAt: 1,
			detail: "the handover failed",
		});
		const result = readResult(options(state), "exchange-1");
		assert.equal(result.status, "blocked");
		assert.equal(result.reason, "the handover failed");
	} finally {
		state.cleanup();
	}
});

test("the result of an accepted handover forgets the wait", () => {
	const state = bridgeState();
	try {
		register(state);
		const sent = sendToAgent(options(state), {
			agentId: "agent-one",
			action: "implement",
			summary: "the plan",
			correlationId: "exchange-1",
		});
		const replies = new ReplyStore(state.replyDir);
		replies.write({
			id: `${sent.messageId}-queued`,
			correlationId: "exchange-1",
			event: "queued",
			createdAt: 1,
			detail: "the session is paused, so the plan waits",
		});
		replies.write({
			id: `${sent.messageId}-received`,
			correlationId: "exchange-1",
			event: "received",
			createdAt: 2,
		});
		const result = readResult(options(state), "exchange-1");
		assert.equal(result.status, "accepted");
		// The work was taken, so the wait of the session is history.
		assert.equal(result.reason, "the exchange is accepted");
		assert.equal(result.receiver.polled, true);
	} finally {
		state.cleanup();
	}
});

test("the result of a question is a question of the bridge", () => {
	const state = bridgeState();
	try {
		register(state);
		const sent = sendToAgent(options(state), {
			agentId: "agent-one",
			action: "implement",
			summary: "the plan",
			correlationId: "exchange-1",
		});
		new ReplyStore(state.replyDir).write({
			id: `${sent.messageId}-question`,
			correlationId: "exchange-1",
			event: "question",
			createdAt: 1,
			detail: "which plan do you mean?",
		});
		const result = readResult(options(state), "exchange-1");
		// The bridge publishes the state of the exchange in its own
		// words: a question of the receiver is a question here.
		assert.equal(result.status, "question");
		assert.equal(result.reason, "which plan do you mean?");
	} finally {
		state.cleanup();
	}
});

test("the result of a plan that was refused and handed over again is accepted", () => {
	const state = bridgeState();
	try {
		register(state);
		const sent = sendToAgent(options(state), {
			agentId: "agent-one",
			action: "implement",
			summary: "the plan",
			correlationId: "exchange-1",
		});
		const replies = new ReplyStore(state.replyDir);
		replies.write({
			id: `${sent.messageId}-blocked`,
			correlationId: "exchange-1",
			event: "blocked",
			createdAt: 1,
			detail: "the artifact changed on the way",
		});
		replies.write({
			id: `${sent.messageId}-received`,
			correlationId: "exchange-1",
			event: "received",
			createdAt: 2,
		});
		const result = readResult(options(state), "exchange-1");
		// The plan was handed over after the refusal, so the exchange is
		// accepted and the refusal is history.
		assert.equal(result.status, "accepted");
		assert.equal(result.reason, "the exchange is accepted");
	} finally {
		state.cleanup();
	}
});

test("the result of a handover that failed after the receipt is blocked", () => {
	const state = bridgeState();
	try {
		register(state);
		const sent = sendToAgent(options(state), {
			agentId: "agent-one",
			action: "implement",
			summary: "the plan",
			correlationId: "exchange-1",
		});
		const replies = new ReplyStore(state.replyDir);
		replies.write({
			id: `${sent.messageId}-received`,
			correlationId: "exchange-1",
			event: "received",
			createdAt: 1,
		});
		replies.write({
			id: `${sent.messageId}-failed`,
			correlationId: "exchange-1",
			event: "failed",
			createdAt: 2,
			detail: "the handover failed",
		});
		const result = readResult(options(state), "exchange-1");
		// The end of the exchange wins over its beginning: the handover
		// that failed afterwards is blocked.
		assert.equal(result.status, "blocked");
		assert.equal(result.reason, "the handover failed");
	} finally {
		state.cleanup();
	}
});

/**
 * True when the directory can be listed.
 */
function listable(path) {
	try {
		readdirSync(path);
		return true;
	} catch {
		return false;
	}
}

test("a mailbox that cannot be read is no proof that nobody polled", (t) => {
	const state = bridgeState();
	try {
		register(state);
		const sent = sendToAgent(options(state), {
			correlationId: "exchange-1",
			agentId: "agent-one",
			action: "inform",
			summary: "the plan is ready",
			payload: "the plan",
		});
		assert.equal(sent.status, "accepted");

		// The message of the exchange is in the mailbox of the instance,
		// so the receiver of the exchange is proved.
		const mailboxDir = join(state.mailboxDir, "agent-one");
		const mailbox = new Mailbox(mailboxDir);
		assert.equal(mailbox.entries().length, 1);
		const before = readResult(options(state), "exchange-1");
		assert.equal(before.receiver?.agentId, "agent-one");
		assert.equal(before.receiver?.polled, false);

		// The mailbox cannot be listed any more: the message may be in
		// it, so nothing is known about the receiver of the exchange.
		chmodSync(mailboxDir, 0o000);
		try {
			if (listable(mailboxDir)) {
				t.skip("the mailbox is still readable: the test cannot prove anything");
				return;
			}
			const result = readResult(options(state), "exchange-1");
			assert.equal(
				result.receiver,
				undefined,
				"no receiver is proved by a mailbox that cannot be read",
			);
			assert.equal(
				result.status,
				"pending",
				"the exchange waits: the delivery is not proved",
			);
			assert.equal(result.reason, "the instance did not answer yet");
			assert.equal(result.replies.length, 0);
		} finally {
			chmodSync(mailboxDir, 0o700);
		}
	} finally {
		state.cleanup();
	}
});

test("an empty mailbox is no proof that nobody polled", () => {
	const state = bridgeState();
	try {
		register(state);
		// No message of the exchange is in a mailbox, so nothing is known
		// about the receiver of it.
		const result = readResult(options(state), "exchange-1");
		assert.equal(result.status, "pending");
		assert.equal(result.receiver, undefined);
	} finally {
		state.cleanup();
	}
});

test("the result of an exchange never reads outside the store of the replies", () => {
	const state = bridgeState();
	try {
		// A folder that is a sibling of the store, with a reply in it.
		mkdirSync(join(state.home.dir, "outside"), { recursive: true });
		writeFileSync(
			join(state.home.dir, "outside", "reply-1.json"),
			JSON.stringify({
				id: "reply-1",
				correlationId: "../outside",
				event: "completed",
				createdAt: 1,
			}),
			"utf8",
		);
		// The id of an exchange is a name, never a path: the store of the
		// replies is never read outside of itself.
		const result = readResult(options(state), "../outside");
		assert.equal(result.replies.length, 0);
		assert.equal(result.status, "unknown");
	} finally {
		state.cleanup();
	}
});

test("a reply of another exchange is not the answer of this one", () => {
	const state = bridgeState();
	try {
		// A reply that lies about the exchange it belongs to.
		mkdirSync(join(state.replyDir, "exchange-1"), { recursive: true });
		writeFileSync(
			join(state.replyDir, "exchange-1", "reply-1.json"),
			JSON.stringify({
				id: "reply-1",
				correlationId: "exchange-2",
				event: "completed",
				createdAt: 1,
				detail: "the answer of another exchange",
			}),
			"utf8",
		);
		const result = readResult(options(state), "exchange-1");
		assert.equal(result.replies.length, 0);
		assert.equal(result.status, "pending");
	} finally {
		state.cleanup();
	}
});

test("a message with an id that is not a name never reaches a mailbox", () => {
	const state = bridgeState();
	try {
		register(state);
		const sent = sendToAgent(options(state), {
			agentId: "agent-one",
			action: "inform",
			summary: "the plan",
			correlationId: "../outside",
		});
		assert.equal(sent.status, "refused");
		// The mailbox of the instance holds no message of that id.
		const mailbox = new Mailbox(join(state.mailboxDir, "agent-one"));
		assert.equal(mailbox.entries().length, 0);
	} finally {
		state.cleanup();
	}
});

test("the cancel of a message never reads outside the mailboxes", () => {
	const state = bridgeState();
	try {
		// A folder that is a sibling of the mailboxes, with a file in it.
		mkdirSync(join(state.home.dir, "outside"), { recursive: true });
		writeFileSync(
			join(state.home.dir, "outside", "secret.json"),
			JSON.stringify({ state: "pending", publishedAt: 1, message: { id: "m1" } }),
			"utf8",
		);
		// The id of an instance is a name, never a path.
		const cancelled = cancelMessage(options(state), {
			agentId: "../outside",
			messageId: "secret",
		});
		assert.equal(cancelled.status, "refused");
		// The message of the folder outside was never touched.
		assert.equal(readFileSync(join(state.home.dir, "outside", "secret.json"), "utf8").includes("pending"), true);
	} finally {
		state.cleanup();
	}
});

test("a request that never ends does not grow the buffer of the server", () => {
	// A worker that writes a line without an end does not make the server
	// hold it without a bound.
	const first = readLines("", "x".repeat(500_000));
	assert.equal(first.overflow, false);
	const second = readLines(first.buffer, "x".repeat(600_000));
	assert.equal(second.overflow, true);
	assert.equal(second.buffer, "");
});

test("a message that was not delivered yet may be cancelled", () => {
	const state = bridgeState();
	try {
		register(state);
		const sent = sendToAgent(options(state), {
			agentId: "agent-one",
			action: "inform",
			summary: "hello",
		});
		const cancelled = cancelMessage(options(state), {
			agentId: "agent-one",
			messageId: sent.messageId,
		});
		assert.equal(cancelled.status, "cancelled");
		const mailbox = new Mailbox(join(state.mailboxDir, "agent-one"));
		assert.equal(mailbox.pending().length, 0);
	} finally {
		state.cleanup();
	}
});

test("a message that was delivered already is not cancelled", () => {
	const state = bridgeState();
	try {
		register(state);
		const sent = sendToAgent(options(state), {
			agentId: "agent-one",
			action: "inform",
			summary: "hello",
		});
		const mailbox = new Mailbox(join(state.mailboxDir, "agent-one"));
		mailbox.claim(sent.messageId);
		mailbox.acknowledge(sent.messageId);
		const cancelled = cancelMessage(options(state), {
			agentId: "agent-one",
			messageId: sent.messageId,
		});
		assert.equal(cancelled.status, "refused");
		assert.match(cancelled.reason, /delivered already/);
	} finally {
		state.cleanup();
	}
});

test("the bridge speaks MCP over stdio", () => {
	const state = bridgeState();
	try {
		register(state);
		const initialize = handleBridgeRequest(options(state), {
			jsonrpc: "2.0",
			id: 1,
			method: "initialize",
		});
		assert.ok(initialize?.result);
		const listed = handleBridgeRequest(options(state), {
			jsonrpc: "2.0",
			id: 2,
			method: "tools/list",
		});
		const tools = listed.result.tools;
		assert.deepEqual(
			tools.map((tool) => tool.name).sort(),
			["agent_board", "agent_cancel", "agent_list", "agent_result", "agent_send"],
		);
		const called = handleBridgeRequest(options(state), {
			jsonrpc: "2.0",
			id: 3,
			method: "tools/call",
			params: { name: "agent_list", arguments: {} },
		});
		const content = called.result.content;
		const parsed = JSON.parse(content[0].text);
		assert.equal(parsed.agents.length, 1);
		const unknown = handleBridgeRequest(options(state), {
			jsonrpc: "2.0",
			id: 4,
			method: "tools/call",
			params: { name: "agent_nothing" },
		});
		assert.ok(unknown?.result);
	} finally {
		state.cleanup();
	}
});

test("the tools of the bridge talk to a session and read the board", () => {
	assert.deepEqual(
		BRIDGE_TOOLS.map((tool) => tool.name).sort(),
		["agent_board", "agent_cancel", "agent_list", "agent_result", "agent_send"],
	);
	const send = callBridgeTool(options({}), "agent_send", {});
	assert.ok(send.isError);
});
