/**
 * The durable record of a move of the work of a handoff.
 *
 * The record names the copy that the work moves from, the place that the
 * work moves to and the last durable step of the move. The tests cover the
 * properties the resume of a move needs: the record is written before the
 * move runs, the step only moves forward, the completion of a move removes
 * the marker of an earlier version in the same write, and a record that
 * cannot be decoded is not a record that is gone.
 */

import { describe, expect, it } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	isMoveUnfinished,
	moveOf,
	PendingHandoffStore,
	type AgentRegistration,
	type PendingHandoff,
} from "../src/index.js";

/**
 * A temporary directory for a fixture.
 */
function temporary(prefix: string): string {
	return mkdtempSync(join(tmpdir(), prefix));
}

/**
 * A record of the store of the retained handoffs.
 */
function record(overrides: Partial<PendingHandoff> = {}): PendingHandoff {
	return {
		id: "handoff-1",
		correlationId: "correlation-1",
		workspace: "/home/frappe/pi-harness-runtime",
		state: "awaiting-recipient",
		createdAt: 1_000,
		expiresAt: 1_000 + 60_000,
		summary: "the plan in one line",
		...overrides,
	};
}

/**
 * The registration of the instance that claims a handoff.
 */
function registration(): AgentRegistration {
	return {
		agentId: "agent-a",
		sessionId: "session-a",
		generation: 1,
		workspace: "/home/frappe/pi-harness-runtime",
		host: "localhost",
		pid: 4242,
	};
}

describe("the durable record of a move", () => {
	it("names the source, the destination and the step in one place", () => {
		const store = new PendingHandoffStore(temporary("handoff-move-"));
		store.retain(record());

		const moved = store.setMove("handoff-1", {
			source: { kind: "mailbox", agentId: "agent-a", messageId: "message-1" },
			destination: { kind: "store" },
			step: "copy-pending",
		});

		expect(moved?.move).toEqual({
			source: { kind: "mailbox", agentId: "agent-a", messageId: "message-1" },
			destination: { kind: "store" },
			step: "copy-pending",
		});
		expect(store.read("handoff-1")?.move?.step).toBe("copy-pending");
	});

	it("reads a record of an earlier version as a move that is in flight", () => {
		const store = new PendingHandoffStore(temporary("handoff-move-legacy-"));
		store.retain(
			record({ migration: { messageId: "message-1", agentId: "agent-a" } }),
		);

		const read = store.read("handoff-1");
		expect(read?.migration).toEqual({ messageId: "message-1", agentId: "agent-a" });
		expect(moveOf(read!)).toEqual({
			source: { kind: "mailbox", agentId: "agent-a", messageId: "message-1" },
			destination: { kind: "store" },
			step: "copy-pending",
		});
	});

	it("never dispatches a record whose move is not finished", () => {
		const store = new PendingHandoffStore(temporary("handoff-move-gate-"));
		store.retain(record());
		store.setMove("handoff-1", {
			source: { kind: "mailbox", agentId: "agent-a", messageId: "message-1" },
			destination: { kind: "store" },
			step: "copy-pending",
		});
		expect(isMoveUnfinished(store.read("handoff-1")!)).toBe(true);

		store.advanceMove("handoff-1", "copy-invalidated");
		expect(isMoveUnfinished(store.read("handoff-1")!)).toBe(false);
	});

	it("never dispatches a record that carries the marker of an earlier version", () => {
		const store = new PendingHandoffStore(temporary("handoff-move-marker-"));
		store.retain(
			record({ migration: { messageId: "message-1", agentId: "agent-a" } }),
		);

		expect(isMoveUnfinished(store.read("handoff-1")!)).toBe(true);
	});

	it("moves the step forward and never back", () => {
		const store = new PendingHandoffStore(temporary("handoff-move-step-"));
		store.retain(record());
		store.setMove("handoff-1", {
			source: { kind: "mailbox", agentId: "agent-a", messageId: "message-1" },
			destination: { kind: "store" },
			step: "copy-pending",
		});

		expect(store.advanceMove("handoff-1", "copy-invalidated")?.move?.step).toBe(
			"copy-invalidated",
		);
		expect(store.advanceMove("handoff-1", "copy-pending")?.move?.step).toBe(
			"copy-invalidated",
		);
		expect(store.advanceMove("handoff-1", "published")?.move?.step).toBe(
			"published",
		);
		expect(store.advanceMove("handoff-1", "copy-invalidated")?.move?.step).toBe(
			"published",
		);
	});

	it("removes the marker of an earlier version in the same write as the step", () => {
		const store = new PendingHandoffStore(temporary("handoff-move-complete-"));
		store.retain(
			record({ migration: { messageId: "message-1", agentId: "agent-a" } }),
		);

		const completed = store.clearMigration("handoff-1");

		expect(completed?.migration).toBeUndefined();
		expect(completed?.move).toEqual({
			source: { kind: "mailbox", agentId: "agent-a", messageId: "message-1" },
			destination: { kind: "store" },
			step: "copy-invalidated",
		});
		const read = store.read("handoff-1");
		expect(read?.migration).toBeUndefined();
		expect(read?.move?.step).toBe("copy-invalidated");
	});

	it("keeps the destination of a move when the move is finished", () => {
		const store = new PendingHandoffStore(temporary("handoff-move-destination-"));
		store.retain(record());
		store.setMove("handoff-1", {
			source: { kind: "store" },
			destination: { kind: "mailbox", agentId: "agent-b", messageId: "message-2" },
			step: "copy-pending",
		});

		const completed = store.completeMove("handoff-1", "published");

		expect(completed?.move).toEqual({
			source: { kind: "store" },
			destination: { kind: "mailbox", agentId: "agent-b", messageId: "message-2" },
			step: "published",
		});
	});

	it("does not write a move for a record that has none", () => {
		const store = new PendingHandoffStore(temporary("handoff-move-none-"));
		store.retain(record());

		expect(store.completeMove("handoff-1", "copy-invalidated")).toEqual(record());
		expect(store.read("handoff-1")?.move).toBeUndefined();
	});

	it("keeps the proof of a move that crashed between the two writes", () => {
		const store = new PendingHandoffStore(temporary("handoff-move-crash-"));
		store.retain(
			record({ migration: { messageId: "message-1", agentId: "agent-a" } }),
		);
		store.setMove("handoff-1", {
			source: { kind: "mailbox", agentId: "agent-a", messageId: "message-1" },
			destination: { kind: "store" },
			step: "copy-pending",
		});
		// The invalidation was proven and written, the completion was not.
		store.advanceMove("handoff-1", "copy-invalidated");

		const read = store.read("handoff-1");
		expect(read?.migration).toEqual({ messageId: "message-1", agentId: "agent-a" });
		expect(read?.move?.step).toBe("copy-invalidated");
		expect(isMoveUnfinished(read!)).toBe(true);
	});

	it("treats a record with a move that cannot be decoded as unreadable", () => {
		const directory = temporary("handoff-move-broken-");
		const store = new PendingHandoffStore(directory);
		store.retain(record());
		writeFileSync(
			join(directory, "handoff-2.json"),
			JSON.stringify({
				...record({ id: "handoff-2" }),
				move: { source: { kind: "mailbox" }, step: "copy-pending" },
			}),
		);

		expect(store.lookup("handoff-2").outcome).toBe("unreadable");
		expect(store.unreadableIds()).toEqual(["handoff-2"]);
		expect(store.list().map((handoff) => handoff.id)).toEqual(["handoff-1"]);
	});

	it("drops the move of a cancelled handoff", () => {
		const store = new PendingHandoffStore(temporary("handoff-move-cancel-"));
		store.retain(
			record({ migration: { messageId: "message-1", agentId: "agent-a" } }),
		);
		store.setMove("handoff-1", {
			source: { kind: "mailbox", agentId: "agent-a", messageId: "message-1" },
			destination: { kind: "store" },
			step: "copy-pending",
		});

		expect(store.cancel("handoff-1")).toBe(true);
		const read = store.read("handoff-1");
		expect(read?.state).toBe("cancelled");
		expect(read?.migration).toBeUndefined();
		expect(read?.move).toBeUndefined();
	});
});

describe("the durable step never moves backwards", () => {
	it("keeps the strongest step when a move continues", () => {
		const store = new PendingHandoffStore(temporary("handoff-move-strong-"));
		store.retain(record());
		store.setMove("handoff-1", {
			source: { kind: "mailbox", agentId: "agent-a", messageId: "message-1" },
			destination: { kind: "store" },
			step: "copy-invalidated",
		});

		// A writer that names an older step cannot unprove a step that was
		// proven.
		store.setMove("handoff-1", {
			source: { kind: "mailbox", agentId: "agent-a", messageId: "message-1" },
			destination: { kind: "store" },
			step: "copy-pending",
		});

		expect(store.read("handoff-1")?.move?.step).toBe("copy-invalidated");
	});

	it("keeps the strongest step when the completion names an older step", () => {
		const store = new PendingHandoffStore(temporary("handoff-move-complete-"));
		store.retain(record());
		store.setMove("handoff-1", {
			source: { kind: "mailbox", agentId: "agent-a", messageId: "message-1" },
			destination: { kind: "store" },
			step: "published",
		});

		store.completeMove("handoff-1", "copy-pending");

		expect(store.read("handoff-1")?.move?.step).toBe("published");
	});

	it("lets a move that names other ends start at the step of the caller", () => {
		const store = new PendingHandoffStore(temporary("handoff-move-new-"));
		store.retain(record());
		store.setMove("handoff-1", {
			source: { kind: "mailbox", agentId: "agent-a", messageId: "message-1" },
			destination: { kind: "store" },
			step: "copy-invalidated",
		});

		// The work moves the other way now: this is a new move, and it
		// starts where the caller says it starts.
		store.setMove("handoff-1", {
			source: { kind: "store" },
			destination: {
				kind: "mailbox",
				agentId: "agent-b",
				messageId: "handoff-1",
			},
			step: "copy-pending",
		});

		expect(store.read("handoff-1")?.move?.step).toBe("copy-pending");
	});
});

describe("the marker of a disagreement of the copies", () => {
	it("marks a handoff as unresolved without changing its state or its step", () => {
		const store = new PendingHandoffStore(temporary("handoff-unresolved-"));
		store.retain(record());
		store.setMove("handoff-1", {
			source: { kind: "mailbox", agentId: "agent-a", messageId: "message-1" },
			destination: { kind: "store" },
			step: "copy-pending",
		});

		const marked = store.markUnresolved(
			"handoff-1",
			"the copy of the handoff carries another exchange",
			2_000,
		);

		expect(marked?.unresolved).toEqual({
			reason: "the copy of the handoff carries another exchange",
			decidedAt: 2_000,
		});
		const read = store.read("handoff-1");
		expect(read?.state).toBe("awaiting-recipient");
		expect(read?.move?.step).toBe("copy-pending");
		expect(isMoveUnfinished(read!)).toBe(true);
	});

	it("writes the marker of the same reason only once", () => {
		const store = new PendingHandoffStore(temporary("handoff-unresolved-once-"));
		store.retain(record());

		store.markUnresolved("handoff-1", "the copies disagree", 2_000);
		const again = store.markUnresolved("handoff-1", "the copies disagree", 9_000);

		expect(again?.unresolved?.decidedAt).toBe(2_000);
	});

	it("removes the marker when the copies agree again", () => {
		const store = new PendingHandoffStore(temporary("handoff-unresolved-clear-"));
		store.retain(record());
		store.markUnresolved("handoff-1", "the copies disagree");

		const cleared = store.clearUnresolved("handoff-1");

		expect(cleared?.unresolved).toBeUndefined();
		expect(store.read("handoff-1")?.unresolved).toBeUndefined();
	});

	it("drops the marker of a cancelled handoff", () => {
		const store = new PendingHandoffStore(temporary("handoff-unresolved-cancel-"));
		store.retain(record());
		store.markUnresolved("handoff-1", "the copies disagree");

		expect(store.cancel("handoff-1")).toBe(true);
		expect(store.read("handoff-1")?.unresolved).toBeUndefined();
	});

	it("drops the marker of a finished move", () => {
		const store = new PendingHandoffStore(temporary("handoff-unresolved-move-"));
		store.retain(record());
		store.setMove("handoff-1", {
			source: { kind: "mailbox", agentId: "agent-a", messageId: "message-1" },
			destination: { kind: "store" },
			step: "copy-pending",
		});
		store.markUnresolved("handoff-1", "the copies disagree");

		store.completeMove("handoff-1", "copy-invalidated");

		expect(store.read("handoff-1")?.unresolved).toBeUndefined();
	});
});

describe("the prune of the store of the retained handoffs", () => {
	it("keeps the proof of a move that is not finished", () => {
		const store = new PendingHandoffStore(
			temporary("handoff-store-prune-move-"),
			{ lockTimeoutMs: 200 },
		);
		store.retain(record({ expiresAt: Date.now() - 1 }));
		store.setMove("handoff-1", {
			source: {
				kind: "mailbox",
				agentId: "agent-a",
				messageId: "message-1",
			},
			destination: { kind: "store" },
			step: "copy-pending",
		});

		// The record is the proof that the copy of the mailbox does not own
		// the work any more: it survives the prune.
		expect(store.prune()).toBe(0);
		expect(store.read("handoff-1")).toBeDefined();
	});

	it("keeps a claimed record", () => {
		const store = new PendingHandoffStore(
			temporary("handoff-store-prune-claim-"),
			{ lockTimeoutMs: 200 },
		);
		store.retain(record({ expiresAt: Date.now() + 60_000 }));
		store.claim("handoff-1", registration());

		// The record is expired when the prune runs, but a claimed record
		// is the proof that a recipient holds the work.
		expect(store.prune(Date.now() + 10 * 60_000)).toBe(0);
		expect(store.read("handoff-1")?.state).toBe("claimed");
	});

	it("removes a record that is settled", () => {
		const store = new PendingHandoffStore(
			temporary("handoff-store-prune-settled-"),
			{ lockTimeoutMs: 200 },
		);
		store.retain(record({ expiresAt: Date.now() - 1 }));

		expect(store.prune()).toBe(1);
		expect(store.read("handoff-1")).toBeUndefined();
	});
});

describe("the lock of the store of the retained handoffs", () => {
	it("never lets a claim and a cancellation write at the same time", () => {
		const directory = temporary("handoff-store-lock-");
		const store = new PendingHandoffStore(directory, { lockTimeoutMs: 200 });
		store.retain(record({ expiresAt: Date.now() + 60_000 }));

		let competing: string | undefined;
		const claiming = new PendingHandoffStore(directory, {
			lockTimeoutMs: 200,
			beforeWrite: () => {
				// A cancellation that runs while the claim holds the lock
				// of the store.
				const other = new PendingHandoffStore(directory, {
					lockTimeoutMs: 200,
				});
				try {
					other.cancel("handoff-1", "user");
					competing = "written";
				} catch {
					competing = "refused";
				}
			},
		});

		const claimed = claiming.claim("handoff-1", registration());

		// The cancellation could not write while the claim held the lock,
		// so the two writes never interleave and the cancellation is never
		// lost.
		expect(competing).toBe("refused");
		expect(claimed?.state).toBe("claimed");
		expect(store.read("handoff-1")?.state).toBe("claimed");
	});

	it("never loses a cancellation that ran before a claim", () => {
		const store = new PendingHandoffStore(temporary("handoff-store-cancel-"), {
			lockTimeoutMs: 200,
		});
		store.retain(record({ expiresAt: Date.now() + 60_000 }));

		expect(store.cancel("handoff-1", "user")).toBe(true);
		const claimed = store.claim("handoff-1", registration());

		// The claim finds the cancellation and never overwrites it.
		expect(claimed).toBeUndefined();
		expect(store.read("handoff-1")?.state).toBe("cancelled");
		expect(store.read("handoff-1")?.cancelledBy).toBe("user");
	});

	it("keeps the cancellation that runs after a claim", () => {
		const store = new PendingHandoffStore(temporary("handoff-store-after-"), {
			lockTimeoutMs: 200,
		});
		store.retain(record({ expiresAt: Date.now() + 60_000 }));

		store.claim("handoff-1", registration());
		store.cancel("handoff-1", "user");

		// The cancellation that ran after the claim is the state of the
		// record: the claim never hides it.
		expect(store.read("handoff-1")?.state).toBe("cancelled");
		expect(store.read("handoff-1")?.cancelledBy).toBe("user");
	});
});
