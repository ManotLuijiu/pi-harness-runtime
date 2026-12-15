import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
	BLACKBOARD_MAX_ENTRIES,
	BlackboardStore,
	boardEntriesFromReply,
	handoffBoard,
	isTerminalWorkState,
	type BlackboardEntry,
	type HandoffReply,
} from "../src/index.js";

/**
 * A disposable blackboard.
 */
function fixture(t: { after: (fn: () => void) => void }): BlackboardStore {
	const root = mkdtempSync(join(tmpdir(), "plan-handoff-blackboard-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	return new BlackboardStore(join(root, "blackboard"));
}

/**
 * An entry of a board.
 */
function entry(overrides: Partial<BlackboardEntry> = {}): BlackboardEntry {
	return {
		schemaVersion: 1,
		id: "entry-1",
		handoffId: "handoff-1",
		workspace: "/workspace/one",
		kind: "fact",
		state: "confirmed",
		topic: "checkpoint",
		text: "the artifact is at revision abc",
		actor: "codex:1",
		recordedAt: 1_700_000_000_000,
		...overrides,
	};
}

test("the write of an entry is idempotent by its identity", (t) => {
	const store = fixture(t);
	const first = store.write(entry());
	assert.equal(first.status, "recorded");
	const second = store.write(entry());
	assert.equal(second.status, "duplicate", "the same entry was written twice");
	assert.equal(store.read("handoff-1").length, 1);
});

test("the same identity with another content is refused", (t) => {
	const store = fixture(t);
	store.write(entry());
	const reused = store.write(entry({ text: "another claim" }));
	assert.equal(reused.status, "id-reused");
	const entries = store.read("handoff-1");
	assert.equal(entries.length, 1);
	assert.equal(entries[0].text, "the artifact is at revision abc");
});

test("an entry that is not a name is refused", (t) => {
	const store = fixture(t);
	const refused = store.write(entry({ id: "../escape" }));
	assert.equal(refused.status, "refused");
	assert.equal(refused.reason, "not-a-name");
});

test("an entry without an actor is refused", (t) => {
	const store = fixture(t);
	const refused = store.write(entry({ actor: "" }));
	assert.equal(refused.status, "refused");
});

test("a board that holds its bound refuses a new entry", (t) => {
	const store = fixture(t);
	for (let index = 0; index < BLACKBOARD_MAX_ENTRIES; index += 1) {
		const written = store.write(entry({ id: `entry-${index}` }));
		assert.equal(written.status, "recorded");
	}
	const refused = store.write(entry({ id: "one-too-many" }));
	assert.equal(refused.status, "refused");
	assert.equal(refused.reason, "board-full");
});

test("a board of another worktree is not read by this one", (t) => {
	const store = fixture(t);
	store.write(entry({ workspace: "/workspace/one" }));
	store.write(entry({ id: "entry-2", workspace: "/workspace/two" }));
	const mine = store.read("handoff-1", { workspace: "/workspace/one" });
	assert.equal(mine.length, 1);
	assert.equal(mine[0].workspace, "/workspace/one");
});

test("the entries of a board are read newest first", (t) => {
	const store = fixture(t);
	store.write(entry({ id: "old", recordedAt: 10 }));
	store.write(entry({ id: "new", recordedAt: 20 }));
	const entries = store.read("handoff-1");
	assert.deepEqual(
		entries.map((row) => row.id),
		["new", "old"],
	);
});

test("a handoff reads the facts of its sources with their provenance", (t) => {
	const store = fixture(t);
	store.write(
		entry({
			id: "source-fact",
			handoffId: "source-1",
			kind: "fact",
			state: "confirmed",
			topic: "checkpoint",
			text: "the plan was verified",
		}),
	);
	store.write(entry({ id: "own-fact" }));
	assert.equal(store.link("handoff-1", "source-1"), true);
	const board = handoffBoard(store, "handoff-1", {
		workspace: "/workspace/one",
	});
	assert.deepEqual(board.sources, ["source-1"]);
	assert.equal(board.inherited.length, 1);
	assert.equal(board.inherited[0].id, "source-fact");
	assert.equal(board.inherited[0].inherited, true);
	assert.equal(board.inherited[0].sourceHandoffId, "source-1");
});

test("the work of a source is inherited only when it is terminal", (t) => {
	const store = fixture(t);
	store.write(
		entry({
			id: "open-work",
			handoffId: "source-1",
			kind: "work",
			state: "open",
			topic: "note",
			text: "the migration still runs",
		}),
	);
	store.write(
		entry({
			id: "done-work",
			handoffId: "source-1",
			kind: "work",
			state: "done",
			topic: "note",
			text: "the migration is done",
		}),
	);
	store.link("handoff-1", "source-1");
	const board = handoffBoard(store, "handoff-1", {
		workspace: "/workspace/one",
	});
	assert.deepEqual(
		board.inherited.map((row) => row.id),
		["done-work"],
		"the work that still runs belongs to the agent that owns it",
	);
	assert.equal(isTerminalWorkState("open"), false);
	assert.equal(isTerminalWorkState("done"), true);
	assert.equal(isTerminalWorkState("blocked"), true);
	assert.equal(isTerminalWorkState("exhausted"), true);
});

test("the sources of a source are never expanded", (t) => {
	const store = fixture(t);
	store.write(
		entry({
			id: "far-fact",
			handoffId: "source-2",
			kind: "fact",
			state: "confirmed",
			topic: "note",
			text: "two levels away",
		}),
	);
	store.write(
		entry({
			id: "near-fact",
			handoffId: "source-1",
			kind: "fact",
			state: "confirmed",
			topic: "note",
			text: "one level away",
		}),
	);
	store.link("source-1", "source-2");
	store.link("handoff-1", "source-1");
	const board = handoffBoard(store, "handoff-1", {
		workspace: "/workspace/one",
	});
	assert.deepEqual(
		board.inherited.map((row) => row.id),
		["near-fact"],
	);
});

test("the limit holds per board, so a large source cannot hide another", (t) => {
	const store = fixture(t);
	for (let index = 0; index < 30; index += 1) {
		store.write(
			entry({
				id: `big-${index}`,
				handoffId: "source-1",
				kind: "fact",
				state: "confirmed",
				topic: "note",
				text: `note ${index}`,
				recordedAt: 1_700_000_000_000 + index,
			}),
		);
	}
	store.write(
		entry({
			id: "small-fact",
			handoffId: "source-2",
			kind: "fact",
			state: "confirmed",
			topic: "note",
			text: "the context of the other source",
		}),
	);
	store.link("handoff-1", "source-1");
	store.link("handoff-1", "source-2");
	const board = handoffBoard(store, "handoff-1", {
		workspace: "/workspace/one",
		limit: 5,
	});
	const fromSmall = board.inherited.filter((row) => row.id === "small-fact");
	assert.equal(fromSmall.length, 1, "the context of the second source was hidden");
});

test("a source that cannot be read is named, never empty", (t) => {
	const store = fixture(t);
	store.link("handoff-1", "source-that-is-gone");
	const board = handoffBoard(store, "handoff-1", {
		workspace: "/workspace/one",
	});
	assert.deepEqual(board.unreadable, ["source-that-is-gone"]);
});

test("the note of a board is bounded in the read", (t) => {
	const store = fixture(t);
	const long = "x".repeat(2000);
	store.write(entry({ id: "long-note", text: long }));
	const board = handoffBoard(store, "handoff-1", {
		workspace: "/workspace/one",
	});
	assert.equal(board.checkpoint?.text.length, 500);
	assert.equal(store.read("handoff-1")[0].text.length, 2000, "the board keeps the note");
});

test("the board of a handoff without entries is empty and readable", (t) => {
	const store = fixture(t);
	const board = handoffBoard(store, "handoff-1", {
		workspace: "/workspace/one",
	});
	assert.equal(board.version, 1);
	assert.equal(board.handoffId, "handoff-1");
	assert.deepEqual(board.facts, []);
	assert.deepEqual(board.work, []);
	assert.deepEqual(board.inherited, []);
	assert.deepEqual(board.sources, []);
	assert.equal(board.checkpoint, undefined);
});

test("the board names the latest checkpoint, the next action and the blocker", (t) => {
	const store = fixture(t);
	store.write(
		entry({ id: "checkpoint-1", topic: "checkpoint", text: "the first checkpoint" }),
	);
	store.write(
		entry({
			id: "checkpoint-2",
			topic: "checkpoint",
			text: "the second checkpoint",
			recordedAt: 1_700_000_000_001,
		}),
	);
	store.write(
		entry({
			id: "next-1",
			kind: "work",
			state: "open",
			topic: "next-action",
			text: "run the fast tier",
		}),
	);
	store.write(
		entry({
			id: "blocker-1",
			kind: "work",
			state: "blocked",
			topic: "blocker",
			text: "the credential is missing",
		}),
	);
	const board = handoffBoard(store, "handoff-1", {
		workspace: "/workspace/one",
	});
	assert.equal(board.checkpoint?.text, "the second checkpoint");
	assert.equal(board.nextAction?.text, "run the fast tier");
	assert.equal(board.blocker?.text, "the credential is missing");
	assert.equal(board.facts.length, 2, "both checkpoints are facts");
	assert.equal(board.work.length, 1, "the blocker is not an open work item");
});

test("the reply of an exchange puts its board on the blackboard", (t) => {
	const store = fixture(t);
	const reply: HandoffReply = {
		id: "reply-1",
		correlationId: "exchange-1",
		event: "result",
		createdAt: 1_700_000_000_000,
		detail: "the work is done",
		board: {
			checkpoint: "the fast tier passed",
			nextAction: "run the final tier",
			evidence: ["wiki/plan.md"],
			work: [{ id: "final", text: "the final tier" }],
			sources: ["handoff-0"],
		},
	};
	const { entries, sources } = boardEntriesFromReply(reply, {
		handoffId: "handoff-1",
		workspace: "/workspace/one",
		actor: "codex:1",
	});
	assert.deepEqual(sources, ["handoff-0"]);
	assert.equal(entries.length, 4);
	for (const row of entries) {
		assert.equal(row.actor, "codex:1");
		assert.equal(row.workspace, "/workspace/one");
		assert.equal(row.handoffId, "handoff-1");
		const written = store.write(row);
		assert.equal(written.status, "recorded");
	}
	const board = handoffBoard(store, "handoff-1", {
		workspace: "/workspace/one",
	});
	assert.equal(board.checkpoint?.text, "the fast tier passed");
	assert.equal(board.nextAction?.text, "run the final tier");
	assert.equal(board.facts.length, 2);
	assert.equal(board.work.length, 2);
});

test("an old reply without a board says nothing about the work", () => {
	const reply: HandoffReply = {
		id: "reply-old",
		correlationId: "exchange-1",
		event: "result",
		createdAt: 1_700_000_000_000,
		detail: "the work is done",
	};
	const { entries, sources } = boardEntriesFromReply(reply, {
		handoffId: "handoff-1",
		workspace: "/workspace/one",
		actor: "codex:1",
	});
	assert.deepEqual(entries, []);
	assert.deepEqual(sources, []);
});

test("the same reply puts one entry on the board", (t) => {
	const store = fixture(t);
	const reply: HandoffReply = {
		id: "reply-1",
		correlationId: "exchange-1",
		event: "result",
		createdAt: 1_700_000_000_000,
		board: { checkpoint: "the fast tier passed" },
	};
	const { entries } = boardEntriesFromReply(reply, {
		handoffId: "handoff-1",
		workspace: "/workspace/one",
		actor: "codex:1",
	});
	assert.equal(store.write(entries[0]).status, "recorded");
	assert.equal(store.write(entries[0]).status, "duplicate");
});

test("a link is idempotent and a handoff is not its own source", (t) => {
	const store = fixture(t);
	assert.equal(store.link("handoff-1", "source-1"), true);
	assert.equal(store.link("handoff-1", "source-1"), true);
	assert.equal(store.link("handoff-1", "handoff-1"), false);
	assert.deepEqual(store.sources("handoff-1"), ["source-1"]);
});

test("two artifacts of a reply put two entries on the board", (t) => {
	const store = fixture(t);
	const reply: HandoffReply = {
		id: "reply-1",
		correlationId: "exchange-1",
		event: "completed",
		createdAt: 1_700_000_000_000,
		board: {
			checkpoint: "the fast tier passed",
			evidence: ["wiki/a.md", "wiki/b.md"],
		},
	};
	const { entries } = boardEntriesFromReply(reply, {
		handoffId: "handoff-1",
		workspace: "/workspace/one",
		actor: "codex:1",
	});
	const artifacts = entries.filter((row) => row.topic === "evidence");
	assert.equal(artifacts.length, 2, "both artifacts are entries of their own");
	assert.notEqual(artifacts[0].id, artifacts[1].id);
	for (const entry of entries) {
		assert.equal(store.write(entry).status, "recorded");
	}
	const texts = store
		.read("handoff-1")
		.map((row) => row.text)
		.sort();
	assert.deepEqual(texts, ["the fast tier passed", "wiki/a.md", "wiki/b.md"]);
});

test("concurrent links lose no source", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "plan-handoff-blackboard-race-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const directory = join(root, "blackboard");
	const store = new BlackboardStore(directory);
	const source = new URL("../src/index.ts", import.meta.url).pathname;
	const writers = 6;
	const running: Promise<void>[] = [];
	for (let index = 0; index < writers; index += 1) {
		running.push(
			new Promise<void>((resolve, reject) => {
				const child = spawn(
					process.execPath,
					[
						"-e",
						`import { BlackboardStore } from ${JSON.stringify(source)};
const store = new BlackboardStore(process.env.BOARD_DIRECTORY);
store.link("handoff-1", process.env.BOARD_SOURCE);`,
					],
					{
						env: {
							...process.env,
							BOARD_DIRECTORY: directory,
							BOARD_SOURCE: `source-${index}`,
						},
						stdio: ["ignore", "ignore", "pipe"],
					},
				);
				let stderr = "";
				child.stderr.on("data", (chunk) => {
					stderr += String(chunk);
				});
				child.on("error", reject);
				child.on("exit", (code) => {
					if (code === 0) resolve();
					else reject(new Error(stderr.slice(0, 400)));
				});
			}),
		);
	}
	await Promise.all(running);

	const sources = store.sources("handoff-1");
	assert.equal(
		sources.length,
		writers,
		`every source survived: ${sources.join(", ")}`,
	);
});
