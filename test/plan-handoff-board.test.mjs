/**
 * The blackboard of a handoff, read from the outside.
 *
 * The board holds what the lifecycle of a handoff verified: the
 * checkpoint of the work, what happens next, the blocker, the facts, the
 * open work items and the context of the source handoffs.
 *
 * The rules that must hold:
 *
 * - the read is read-only: it never writes an entry and never starts work,
 * - the id of a handoff is a name, never a path: the store is never read
 *   outside of itself,
 * - the workspace is a filter: a board of another worktree is not read
 *   when the reader names one,
 * - the command and the tool of the bridge show the same projection,
 * - a board that cannot be written never stops the report of the
 *   lifecycle: the reply is the proof of the work.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, readdirSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import {
	BlackboardStore,
	createPlanHandoffMessage,
	Mailbox,
	ReplyStore,
} from "../packages/plan-handoff/dist/index.js";
import { callBridgeTool } from "../packages/agent-bridge/dist/index.js";
import { watchHandoffLifecycles } from "../harness/plan-handoff-lifecycle-watcher.ts";

/** A temporary directory for a fixture. */
function temporary(prefix = "plan-handoff-board-") {
	return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

/**
 * An entry of a board.
 */
function entry(overrides = {}) {
	return {
		schemaVersion: 1,
		id: "e1",
		handoffId: "h1",
		workspace: "/workspace",
		kind: "fact",
		state: "confirmed",
		topic: "checkpoint",
		text: "the plan was implemented",
		actor: "agent-a",
		recordedAt: 1_000,
		...overrides,
	};
}

/**
 * The options of the bridge, with the board of the fixture.
 */
function bridgeOptions(blackboardDir) {
	return {
		workspace: "/workspace",
		sender: { agentId: "codex", sessionId: "codex-1" },
		blackboardDir,
	};
}

test("the tool of the bridge reads the board of a handoff", () => {
	const base = temporary();
	const store = new BlackboardStore(join(base, "blackboard"));
	store.write(entry());
	store.write(
		entry({
			id: "e2",
			kind: "work",
			state: "open",
			topic: "next-action",
			text: "publish the release",
		}),
	);

	const result = callBridgeTool(bridgeOptions(join(base, "blackboard")), "agent_board", {
		handoffId: "h1",
	});

	assert.notEqual(result.isError, true);
	const payload = JSON.parse(result.content[0].text);
	assert.equal(payload.handoffId, "h1");
	assert.equal(payload.board.version, 1);
	assert.equal(payload.board.checkpoint.text, "the plan was implemented");
	assert.equal(payload.board.checkpoint.actor, "agent-a");
	assert.equal(payload.board.nextAction.text, "publish the release");
	assert.equal(payload.board.facts.length, 1);
});

test("the read of the board never writes", () => {
	const base = temporary();
	const directory = join(base, "blackboard");
	const store = new BlackboardStore(directory);
	store.write(entry());

	const before = readdirSync(join(directory, "entries", "h1")).sort();
	callBridgeTool(bridgeOptions(directory), "agent_board", { handoffId: "h1" });
	const after = readdirSync(join(directory, "entries", "h1")).sort();

	assert.deepEqual(after, before);
});

test("an id that is not a name is refused", () => {
	const base = temporary();
	const result = callBridgeTool(
		bridgeOptions(join(base, "blackboard")),
		"agent_board",
		{ handoffId: "../secrets" },
	);

	assert.equal(result.isError, true);
	const payload = JSON.parse(result.content[0].text);
	assert.match(payload.reason ?? "", /not a name/);
	assert.equal(payload.refused, true);
});

test("the board of another worktree is not read when the reader names one", () => {
	const base = temporary();
	const store = new BlackboardStore(join(base, "blackboard"));
	store.write(entry({ workspace: "/workspace-a" }));

	const other = callBridgeTool(bridgeOptions(join(base, "blackboard")), "agent_board", {
		handoffId: "h1",
		workspace: "/workspace-b",
	});
	assert.notEqual(other.isError, true);
	const otherPayload = JSON.parse(other.content[0].text);
	assert.equal(otherPayload.board.facts.length, 0);
	assert.match(otherPayload.reason ?? "", /no board yet/);

	const own = callBridgeTool(bridgeOptions(join(base, "blackboard")), "agent_board", {
		handoffId: "h1",
		workspace: "/workspace-a",
	});
	assert.notEqual(own.isError, true);
	const ownPayload = JSON.parse(own.content[0].text);
	assert.equal(ownPayload.board.facts.length, 1);
});

test("the command shows the same projection as the tool", () => {
	const home = temporary("plan-handoff-board-home-");
	const directory = join(
		home,
		".pi-harness-runtime",
		"plan-handoff",
		"blackboard",
	);
	const store = new BlackboardStore(directory);
	store.write(entry());
	store.write(
		entry({
			id: "e2",
			kind: "work",
			state: "open",
			topic: "next-action",
			text: "publish the release",
		}),
	);

	const command = spawnSync(
		process.execPath,
		["scripts/codex-board.ts", "--handoff", "h1", "--json"],
		{
			cwd: process.cwd(),
			encoding: "utf8",
			env: { ...process.env, HOME: home },
		},
	);
	assert.equal(command.status, 0, command.stderr);
	const board = JSON.parse(command.stdout);

	assert.equal(board.version, 1);
	assert.equal(board.handoffId, "h1");
	assert.equal(board.checkpoint.text, "the plan was implemented");
	assert.equal(board.nextAction.text, "publish the release");
	assert.equal(board.facts.length, 1);
	assert.equal(board.work.length, 1);

	// The two surfaces show the same projection: the command and the tool
	// of the bridge read the same board in the same shape.
	const throughTool = callBridgeTool(
		bridgeOptions(directory),
		"agent_board",
		{ handoffId: "h1" },
	);
	const boardOfTool = JSON.parse(throughTool.content[0].text).board;
	assert.deepEqual(board, boardOfTool);
});

test("a reader that names a symlinked workspace finds the board", () => {
	const base = temporary();
	const workspace = temporary("plan-handoff-board-workspace-");
	const link = join(base, "link");
	symlinkSync(workspace, link);

	const store = new BlackboardStore(join(base, "blackboard"));
	store.write(entry({ workspace: realpathSync(workspace) }));

	const result = callBridgeTool(bridgeOptions(join(base, "blackboard")), "agent_board", {
		handoffId: "h1",
		workspace: link,
	});
	const payload = JSON.parse(result.content[0].text);
	assert.equal(payload.board.facts.length, 1, "the symlink names the same worktree");
});

test("the command finds the board through a symlinked workspace", () => {
	const home = temporary("plan-handoff-board-home-");
	const workspace = temporary("plan-handoff-board-workspace-");
	const link = join(home, "link");
	symlinkSync(workspace, link);
	const directory = join(
		home,
		".pi-harness-runtime",
		"plan-handoff",
		"blackboard",
	);
	const store = new BlackboardStore(directory);
	store.write(entry({ workspace: realpathSync(workspace) }));

	const command = spawnSync(
		process.execPath,
		["scripts/codex-board.ts", "--handoff", "h1", "--workspace", link, "--json"],
		{
			cwd: process.cwd(),
			encoding: "utf8",
			env: { ...process.env, HOME: home },
		},
	);
	assert.equal(command.status, 0, command.stderr);
	const board = JSON.parse(command.stdout);
	assert.equal(board.facts.length, 1, "the symlink names the same worktree");
});

test("importing the command does not read a board and does not end the process", () => {
	const command = spawnSync(
		process.execPath,
		[
			"-e",
			`import(${JSON.stringify(pathToFileURL(join(process.cwd(), "scripts", "codex-board.ts")).href)}).then(() => console.log("the import returned"))`,
		],
		{ cwd: process.cwd(), encoding: "utf8" },
	);
	assert.equal(command.status, 0, command.stderr);
	assert.match(command.stdout, /the import returned/);
	assert.doesNotMatch(command.stdout, /usage:/, "an import does not read a board");
});

test("the reply of the lifecycle is written when the board cannot be written", async () => {
	const base = temporary();
	const workspace = temporary();
	const mailbox = new Mailbox(join(base, "mailbox"));
	const replies = new ReplyStore(join(base, "replies"));
	mailbox.publish(
		createPlanHandoffMessage({
			id: "h1",
			correlationId: "e1",
			sender: { agentId: "codex", sessionId: "codex-1", workspace },
			recipient: {
				agentId: "agent-a",
				sessionId: "session-a",
				generation: 1,
				workspace,
			},
			plan: { revision: "1", summary: "The plan" },
			action: "inform",
			now: () => 1_000,
		}),
	);

	const failing = {
		write() {
			throw new Error("the board is not writable");
		},
		link() {
			throw new Error("the board is not writable");
		},
	};

	const result = await watchHandoffLifecycles({
		mailbox,
		replies,
		blackboard: failing,
		readTodos: () => [
			{
				id: 1,
				subject: "The work of the handoff",
				status: "completed",
				metadata: {
					handoffId: "h1",
					result: "the plan was implemented",
				},
			},
		],
		checksOf: () => ({ passed: true }),
	});

	assert.equal(result.written.length, 1);
	const written = replies.read("e1");
	assert.equal(written.length, 1);
	assert.equal(written[0].event, "completed");
	assert.match(written[0].detail ?? "", /the plan was implemented/);
});

test("the reply of the lifecycle carries the board of the work", async () => {
	const base = temporary();
	const workspace = temporary();
	const mailbox = new Mailbox(join(base, "mailbox"));
	const replies = new ReplyStore(join(base, "replies"));
	const board = new BlackboardStore(join(base, "blackboard"));
	mailbox.publish(
		createPlanHandoffMessage({
			id: "h1",
			correlationId: "e1",
			sender: { agentId: "codex", sessionId: "codex-1", workspace },
			recipient: {
				agentId: "agent-a",
				sessionId: "session-a",
				generation: 1,
				workspace,
			},
			plan: { revision: "1", summary: "The plan" },
			action: "inform",
			now: () => 1_000,
		}),
	);

	await watchHandoffLifecycles({
		mailbox,
		replies,
		blackboard: board,
		readTodos: () => [
			{
				id: 1,
				subject: "The work of the handoff",
				status: "completed",
				metadata: {
					handoffId: "h1",
					result: "the plan was implemented",
					resultArtifact: "wiki/review.md",
				},
			},
		],
		checksOf: () => ({ passed: true }),
	});

	const written = replies.read("e1");
	assert.ok(written[0].board, "the reply carries the board");
	assert.ok(
		(written[0].board?.checkpoint ?? "").includes("the plan was implemented"),
		"the checkpoint of the work is on the board of the reply",
	);
	assert.deepEqual(written[0].board?.evidence, ["wiki/review.md"]);

	const entries = board.read("h1");
	assert.equal(entries.length, 2);
	assert.equal(entries[0].actor, "agent-a");
	assert.equal(entries[0].topic, "checkpoint");
	assert.ok(
		entries.some((row) => row.topic === "evidence" && row.text === "wiki/review.md"),
		"the artifact of the work is on the board",
	);
});
