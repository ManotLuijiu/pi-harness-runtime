/**
 * The result of a handoff on the same exchange.
 *
 * The tests use temporary directories and a fake clock: no real session, no
 * real store of the user, no provider.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { startPlanReceiver } from "../harness/plan-handoff-receiver.ts";
import {
	Mailbox,
	RegistrationStore,
	ReplyStore,
} from "../packages/plan-handoff/dist/index.js";
import { stateOfReplies } from "../scripts/codex-result.ts";

const repoRoot = resolve(import.meta.dirname, "..");

/** A temporary directory for a fixture. */
function temporary(prefix) {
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

/**
 * A message of the plan handoff, as the publication writes it.
 */
function message(id, correlationId, action = "review") {
	return {
		schemaVersion: 1,
		id,
		sender: {
			agentId: "codex",
			sessionId: "codex-1",
			workspace: "/tmp/workspace",
			label: "codex",
		},
		recipient: {
			agentId: "agent-a",
			sessionId: "session-a",
			generation: 1,
			workspace: "/tmp/workspace",
		},
		plan: {
			revision: "rev-1",
			hash: "hash-1",
			summary: "The plan",
			reference: "wiki/plan.md",
		},
		action,
		correlationId,
		createdAt: 1_000,
	};
}

/**
 * The receiver with a bridge that records the replies.
 *
 * The bridge of the real store is replaced, so the test never writes into
 * the store of the user.
 */
function receiverWith(replies, plans = [], deliver = () => {}) {
	return startPlanReceiver({
		registration: registration("agent-a", "session-a", "/tmp/workspace"),
		bridge: {
			receive: () => plans,
			claim: () => true,
			acknowledge: () => true,
			reply: (plan, event, detail) => {
				replies.push({ event, detail, plan });
			},
		},
		deliver,
		now: () => 1_000,
	});
}

test("the reply of the intake is written when the session took the work", async () => {
	const replies = [];
	const plan = message("handoff-1", "exchange-1");
	const receiver = receiverWith(replies, [plan], () => {});

	const handed = await receiver.poll();

	assert.equal(handed, 1, "the plan was not handed over");
	assert.equal(replies.length, 1, "the intake wrote no reply");
	assert.equal(replies[0].event, "received");
	assert.equal(replies[0].plan.id, "handoff-1");
});

test("a delivery that fails is reported as a failed handover", async () => {
	const replies = [];
	const plan = message("handoff-2", "exchange-2");
	const receiver = receiverWith(replies, [plan], () => {
		throw new Error("the session refused the plan");
	});

	await receiver.poll();

	// A handover that failed has its own meaning: the sender learns that
	// the delivery broke instead of waiting for a plan that never comes.
	assert.equal(replies.length, 1, "the failed delivery wrote no reply");
	assert.equal(replies[0].event, "failed");
	assert.match(replies[0].detail, /the session refused the plan/);
});

test("the state of the replies names the states of the plan", () => {
	assert.equal(stateOfReplies([]), "pending");
	assert.equal(stateOfReplies([{ event: "received" }]), "accepted");
	assert.equal(stateOfReplies([{ event: "started" }]), "accepted");
	assert.equal(stateOfReplies([{ event: "result" }]), "accepted");
	assert.equal(stateOfReplies([{ event: "blocked" }]), "blocked");
	assert.equal(stateOfReplies([{ event: "question" }]), "needs_review");
	assert.equal(stateOfReplies([{ event: "completed" }]), "completed");
});

test("the end of the work wins over its beginning", () => {
	assert.equal(
		stateOfReplies([{ event: "received" }, { event: "blocked" }]),
		"blocked",
	);
	assert.equal(
		stateOfReplies([{ event: "blocked" }, { event: "completed" }]),
		"completed",
	);
});

test("a handover that failed is blocked", () => {
	// The plan was not handed over, so the sender waits for a human: the
	// reader reports a blocked exchange and not a plan that still waits.
	assert.equal(stateOfReplies([{ event: "failed" }]), "blocked");
	assert.equal(
		stateOfReplies([{ event: "received" }, { event: "failed" }]),
		"blocked",
	);
});

test("a completed exchange stays completed when a late acknowledgement arrives", () => {
	// The receiver acknowledges a delivery after the work of the exchange
	// is done: the acknowledgement arrives later and must not reopen an
	// exchange that already reported its completion.
	assert.equal(
		stateOfReplies([{ event: "completed" }, { event: "received" }]),
		"completed",
	);
});

test("the late acknowledgement of a completed exchange keeps the completion", () => {
	// The real store: the acknowledgement of the receiver carries the id
	// of the message and the event, so it is written beside the
	// completion and sorted after it by its creation.
	const base = temporary("plan-handoff-result-");
	const store = new ReplyStore(join(base, "replies"));
	store.write({
		id: "handoff-1-received",
		correlationId: "exchange-1",
		event: "received",
		createdAt: 500,
	});
	store.write({
		id: "handoff-1-completed",
		correlationId: "exchange-1",
		event: "completed",
		createdAt: 1_000,
	});
	store.write({
		id: "handoff-1-received",
		correlationId: "exchange-1",
		event: "received",
		createdAt: 2_000,
	});

	const replies = new ReplyStore(join(base, "replies")).read("exchange-1");
	assert.equal(replies.length, 2);
	assert.equal(replies[replies.length - 1].event, "received");
	assert.equal(stateOfReplies(replies), "completed");
});

test("a plan that was blocked and handed over again is accepted", () => {
	// The end of the work wins over its beginning, so the refusal that
	// came first is history.
	assert.equal(
		stateOfReplies([{ event: "blocked" }, { event: "received" }]),
		"accepted",
	);
});

test("the reply of an exchange survives a restart of the reader", () => {
	const base = temporary("plan-handoff-result-");
	const store = new ReplyStore(join(base, "replies"));
	store.write({
		id: "handoff-1-received",
		correlationId: "exchange-1",
		event: "received",
		createdAt: 1_000,
	});

	// A new store of the same directory: the reader that starts again
	// finds the reply of the exchange.
	const reader = new ReplyStore(join(base, "replies"));
	const replies = reader.read("exchange-1");
	assert.equal(replies.length, 1);
	assert.equal(replies[0].event, "received");
	assert.equal(stateOfReplies(replies), "accepted");
});

test("the reply of another exchange is never read", () => {
	const base = temporary("plan-handoff-result-");
	const store = new ReplyStore(join(base, "replies"));
	store.write({
		id: "handoff-1-received",
		correlationId: "exchange-1",
		event: "received",
		createdAt: 1_000,
	});
	assert.equal(store.read("exchange-2").length, 0);
});

test("the command reports the state of the exchange", () => {
	const home = temporary("codex-result-home-");
	const result = spawnSync(
		"bun",
		[
			join(repoRoot, "scripts", "codex-result.ts"),
			"--correlation",
			"exchange-9",
			"--json",
		],
		{ env: { ...process.env, HOME: home }, encoding: "utf8" },
	);
	const report = JSON.parse(result.stdout);
	assert.equal(report.correlationId, "exchange-9");
	assert.equal(report.state, "pending");
	assert.equal(report.reason, "the session did not answer yet");
	// A handoff that is not finished is not a failure of the reader: the
	// exit code says that the state is still open.
	assert.equal(result.status, 1);
});

test("the command waits for the exchange and reports the state it has", () => {
	const home = temporary("codex-result-home-");
	const started = Date.now();
	const result = spawnSync(
		"bun",
		[
			join(repoRoot, "scripts", "codex-result.ts"),
			"--correlation",
			"exchange-9",
			"--wait",
			"600",
			"--json",
		],
		{ env: { ...process.env, HOME: home }, encoding: "utf8" },
	);
	const report = JSON.parse(result.stdout);
	assert.equal(report.state, "pending");
	// The wait is bounded: the command returns after its bound and never
	// reports a state that the replies do not carry.
	assert.ok(Date.now() - started >= 550, "the wait returned too early");
	assert.ok(Date.now() - started < 20_000, "the wait did not stay bounded");
});

test("the command finds the exchange of a handoff by its own name", () => {
	const home = temporary("codex-result-home-");
	const base = join(home, ".pi-harness-runtime", "plan-handoff");
	const registry = new RegistrationStore(join(base, "agents"));
	const now = Date.now();
	registry.upsert({
		agentId: "agent-a",
		sessionId: "session-a",
		generation: 1,
		workspace: "/tmp/workspace",
		host: "host-a",
		pid: 1,
		startedAt: now,
		heartbeatAt: now,
	});
	const mailbox = new Mailbox(join(base, "mailboxes", "agent-a"));
	mailbox.publish({
		schemaVersion: 1,
		id: "handoff-7",
		correlationId: "exchange-7",
		createdAt: new Date(now).toISOString(),
		sender: {
			agentId: "codex",
			sessionId: "codex-1",
			workspace: "/tmp/workspace",
		},
		recipient: {
			agentId: "agent-a",
			sessionId: "session-a",
			generation: 1,
			workspace: "/tmp/workspace",
		},
		workspace: "/tmp/workspace",
		plan: { revision: "1", hash: "hash-1", summary: "The plan" },
		action: "inform",
	});

	const result = spawnSync(
		"bun",
		[
			join(repoRoot, "scripts", "codex-result.ts"),
			"--handoff",
			"handoff-7",
			"--json",
		],
		{ env: { ...process.env, HOME: home }, encoding: "utf8" },
	);
	const report = JSON.parse(result.stdout);
	assert.equal(report.handoffId, "handoff-7");
	assert.equal(report.correlationId, "exchange-7");
	assert.equal(report.state, "pending");
});

test("a handoff that no instance holds has no exchange", () => {
	const home = temporary("codex-result-home-");
	const result = spawnSync(
		"bun",
		[
			join(repoRoot, "scripts", "codex-result.ts"),
			"--handoff",
			"handoff-unknown",
			"--json",
		],
		{ env: { ...process.env, HOME: home }, encoding: "utf8" },
	);
	// The command never reports the state of an exchange that does not
	// exist.
	assert.equal(result.status, 1);
	assert.match(result.stderr, /no exchange yet/);
});
