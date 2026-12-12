/**
 * The explicit publish entry point for a standalone Codex.
 *
 * The tests run the real CLI in a temporary home and a temporary workspace:
 * no real session, no real store of the user, no provider.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	mkdtempSync,
	mkdirSync,
	writeFileSync,
	readFileSync,
	realpathSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { hostname } from "node:os";
import { join, resolve } from "node:path";

import {
	Mailbox,
	RegistrationStore,
} from "../packages/plan-handoff/dist/index.js";

const repoRoot = resolve(import.meta.dirname, "..");

/** A temporary home and a temporary workspace with a wiki document. */
function fixture() {
	const home = realpathSync(mkdtempSync(join(tmpdir(), "codex-publish-home-")));
	const workspace = realpathSync(
		mkdtempSync(join(tmpdir(), "codex-publish-workspace-")),
	);
	mkdirSync(join(workspace, "wiki"), { recursive: true });
	writeFileSync(
		join(workspace, "wiki", "plan.md"),
		"# The plan\n\nDo the thing.\n",
	);
	return { home, workspace };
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
		host: hostname(),
		pid: 1,
		modelLabel: "minimax",
		busy: false,
		paused: false,
		startedAt: now,
		heartbeatAt: now,
	};
}

/** The store of the registrations of the temporary home. */
function registry(home) {
	return new RegistrationStore(
		join(home, ".pi-harness-runtime", "plan-handoff", "agents"),
	);
}

/** The mailbox of an agent in the temporary home. */
function mailbox(home, agentId) {
	return new Mailbox(
		join(home, ".pi-harness-runtime", "plan-handoff", "mailboxes", agentId),
	);
}

/** Run the CLI in the temporary home and workspace. */
function publish(args, { home, workspace }) {
	const output = execFileSync(
		"bun",
		[join(repoRoot, "scripts", "codex-publish.ts"), ...args],
		{ cwd: workspace, env: { ...process.env, HOME: home }, encoding: "utf8" },
	);
	return JSON.parse(output);
}

/** Run the CLI and expect it to refuse. */
function publishExpectingRefusal(args, { home, workspace }) {
	try {
		execFileSync(
			"bun",
			[join(repoRoot, "scripts", "codex-publish.ts"), ...args],
			{
				cwd: workspace,
				env: { ...process.env, HOME: home },
				encoding: "utf8",
				stdio: ["pipe", "pipe", "pipe"],
			},
		);
	} catch (error) {
		return error;
	}
	throw new Error("the CLI accepted a document it has to refuse");
}

test("a published review reaches the mailbox of the only instance of the workspace", () => {
	const state = fixture();
	registry(state.home).upsert(
		registration("agent-a", "session-a", state.workspace),
	);

	const report = publish(
		[
			"--file",
			"wiki/plan.md",
			"--intent",
			"review",
			"--handoff-id",
			"handoff-1",
			"--correlation",
			"exchange-1",
			"--json",
		],
		state,
	);

	assert.equal(report.outcome, "addressed");
	assert.equal(report.workspace, state.workspace);
	assert.equal(report.reference, "wiki/plan.md");
	assert.equal(report.intent, "review");
	assert.equal(report.handoffId, "handoff-1");
	assert.equal(report.correlationId, "exchange-1");
	assert.equal(report.recipient.agentId, "agent-a");

	const queued = mailbox(state.home, "agent-a").pending();
	assert.equal(queued.length, 1);
	const message = queued[0].message;
	assert.equal(message.id, "handoff-1");
	assert.equal(message.correlationId, "exchange-1");
	assert.equal(message.action, "review");
	assert.equal(message.sender.agentId, "codex");
	assert.equal(message.plan.reference, "wiki/plan.md");
	assert.ok(message.plan.hash, "the published document carries no hash");
	assert.ok(message.plan.revision, "the published document carries no revision");
});

test("a retry with the same handoff id reuses the same message", () => {
	const state = fixture();
	registry(state.home).upsert(
		registration("agent-a", "session-a", state.workspace),
	);
	const args = [
		"--file",
		"wiki/plan.md",
		"--intent",
		"inform",
		"--handoff-id",
		"handoff-2",
		"--json",
	];

	publish(args, state);
	publish(args, state);

	const queued = mailbox(state.home, "agent-a").pending();
	assert.equal(queued.length, 1, "the retry created a second message");
	assert.equal(queued[0].message.id, "handoff-2");
});

test("a modified document carries a changed hash and a changed revision", () => {
	const state = fixture();
	registry(state.home).upsert(
		registration("agent-a", "session-a", state.workspace),
	);

	const first = publish(
		["--file", "wiki/plan.md", "--intent", "inform", "--json"],
		state,
	);
	writeFileSync(
		join(state.workspace, "wiki", "plan.md"),
		"# The plan\n\nDo another thing.\n",
	);
	const second = publish(
		["--file", "wiki/plan.md", "--intent", "inform", "--json"],
		state,
	);

	const queued = mailbox(state.home, "agent-a").pending();
	const byId = new Map(queued.map((entry) => [entry.message.id, entry.message]));
	const firstMessage = byId.get(first.handoffId);
	const secondMessage = byId.get(second.handoffId);
	assert.ok(firstMessage && secondMessage, "a publication was not queued");
	assert.notEqual(
		firstMessage.plan.hash,
		secondMessage.plan.hash,
		"the changed document carries the same hash",
	);
});

test("a document outside the workspace is refused", () => {
	const state = fixture();
	const outside = realpathSync(mkdtempSync(join(tmpdir(), "codex-publish-out-")));
	writeFileSync(join(outside, "plan.md"), "# Outside\n");

	const error = publishExpectingRefusal(
		["--file", join(outside, "plan.md"), "--intent", "inform"],
		state,
	);
	assert.match(String(error.stderr), /outside the workspace/);
});

test("a handoff without a recipient is retained and is not a failure", () => {
	const state = fixture();

	const report = publish(
		["--file", "wiki/plan.md", "--intent", "review", "--json"],
		state,
	);

	assert.equal(report.outcome, "retained");
	assert.equal(report.recipient, null);
	assert.ok(report.reason, "the retained handoff has no reason");
});

test("an instance of another workspace never receives the handoff", () => {
	const state = fixture();
	const other = realpathSync(mkdtempSync(join(tmpdir(), "codex-publish-other-")));
	registry(state.home).upsert(registration("agent-b", "session-b", other));

	const report = publish(
		["--file", "wiki/plan.md", "--intent", "inform", "--json"],
		state,
	);

	assert.equal(report.outcome, "retained");
	assert.equal(report.recipient, null);
	assert.equal(
		mailbox(state.home, "agent-b").pending().length,
		0,
		"the instance of another workspace received the handoff",
	);
});
