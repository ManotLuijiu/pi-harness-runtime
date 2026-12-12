/**
 * The durable mailbox of the plan handoff.
 *
 * The mailbox is the recoverable source of the delivery state. The tests
 * cover the properties the delivery needs: idempotency by the message id,
 * the claim that survives a crash, the cancellation and the replies of an
 * exchange.
 */

import { describe, expect, it } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createPlanHandoffMessage,
	Mailbox,
	ReplyStore,
	type PlanHandoffMessage,
} from "../src/index.js";
import { releaseLock } from "../src/mailbox.js";

/**
 * A temporary directory for a fixture.
 */
function temporary(prefix: string): string {
	return mkdtempSync(join(tmpdir(), prefix));
}

/**
 * A message of a plan.
 */
function message(overrides: Partial<PlanHandoffMessage> = {}): PlanHandoffMessage {
	const built = createPlanHandoffMessage({
		sender: {
			agentId: "codex-1",
			sessionId: "codex-session-1",
			workspace: "/home/frappe/pi-harness-runtime",
		},
		recipient: {
			agentId: "agent-a",
			sessionId: "session-1",
			generation: 1,
			workspace: "/home/frappe/pi-harness-runtime",
		},
		plan: {
			revision: "r1",
			summary: "the plan in one line",
			payload: "the plan itself",
		},
		action: "inform",
	});
	return { ...built, ...overrides };
}

describe("the mailbox of a plan", () => {
	it("publishes a message as pending", () => {
		const mailbox = new Mailbox(join(temporary("plan-handoff-mailbox-"), "inbox"));
		const built = message();
		const entry = mailbox.publish(built);
		expect(entry.state).toBe("pending");
		expect(mailbox.pending()).toHaveLength(1);
		expect(mailbox.pending()[0].message.id).toBe(built.id);
	});

	it("publishes the same message only once", () => {
		const mailbox = new Mailbox(join(temporary("plan-handoff-mailbox-"), "inbox"));
		const built = message();
		mailbox.publish(built);
		mailbox.publish(built);
		expect(mailbox.entries()).toHaveLength(1);
	});

	it("keeps the state of a message that is published twice", () => {
		const mailbox = new Mailbox(join(temporary("plan-handoff-mailbox-"), "inbox"));
		const built = message();
		mailbox.publish(built);
		mailbox.claim(built.id);
		mailbox.publish(built);
		expect(mailbox.read(built.id)?.state).toBe("claimed");
	});

	it("claims a message and does not claim it twice", () => {
		const mailbox = new Mailbox(join(temporary("plan-handoff-mailbox-"), "inbox"));
		const built = message();
		mailbox.publish(built);
		const claimed = mailbox.claim(built.id);
		expect(claimed?.state).toBe("claimed");
		// A second claim returns the same message: a crash between the claim
		// and the acknowledgement does not lose the message.
		const again = mailbox.claim(built.id);
		expect(again?.state).toBe("claimed");
		expect(mailbox.pending()).toHaveLength(0);
	});

	it("acknowledges the delivery of a message", () => {
		const mailbox = new Mailbox(join(temporary("plan-handoff-mailbox-"), "inbox"));
		const built = message();
		mailbox.publish(built);
		mailbox.claim(built.id);
		const delivered = mailbox.acknowledge(built.id);
		expect(delivered?.state).toBe("delivered");
	});

	it("cancels a message", () => {
		const mailbox = new Mailbox(join(temporary("plan-handoff-mailbox-"), "inbox"));
		const built = message();
		mailbox.publish(built);
		expect(mailbox.cancel(built.id)?.state).toBe("cancelled");
		expect(mailbox.pending()).toHaveLength(0);
	});

	it("refuses a message and does not hand it over again", () => {
		const mailbox = new Mailbox(join(temporary("plan-handoff-mailbox-"), "inbox"));
		const built = message();
		mailbox.publish(built);
		mailbox.claim(built.id);
		expect(mailbox.refuse(built.id)?.state).toBe("refused");
		// The refused message leaves the claimable set: the round does not
		// hand it over again and does not refuse it again.
		expect(mailbox.claimable()).toHaveLength(0);
		expect(mailbox.pending()).toHaveLength(0);
	});

	it("does not claim a refused message again", () => {
		const mailbox = new Mailbox(join(temporary("plan-handoff-mailbox-"), "inbox"));
		const built = message();
		mailbox.publish(built);
		mailbox.refuse(built.id);
		// A claim is a delivery attempt: the refusal waits for an explicit
		// publication of the message.
		expect(mailbox.claim(built.id)?.state).toBe("refused");
	});

	it("hands a refused message over again after an explicit publication", () => {
		const mailbox = new Mailbox(join(temporary("plan-handoff-mailbox-"), "inbox"));
		const built = message();
		mailbox.publish(built);
		mailbox.refuse(built.id);
		const published = mailbox.publish(built);
		expect(published.state).toBe("pending");
		expect(mailbox.claimable()).toHaveLength(1);
	});

	it("does not hand a cancelled message over again", () => {
		const mailbox = new Mailbox(join(temporary("plan-handoff-mailbox-"), "inbox"));
		const built = message();
		mailbox.publish(built);
		mailbox.cancel(built.id);
		// A cancellation is final: a publication never re-arms it.
		expect(mailbox.publish(built).state).toBe("cancelled");
		expect(mailbox.claimable()).toHaveLength(0);
	});

	it("prunes the messages that were delivered", () => {
		const mailbox = new Mailbox(join(temporary("plan-handoff-mailbox-"), "inbox"));
		const first = message();
		const second = message();
		mailbox.publish(first);
		mailbox.publish(second);
		// The delivery needs the matching claim: the recipient claims the
		// message and acknowledges it afterwards.
		mailbox.claim(first.id);
		mailbox.acknowledge(first.id);
		expect(mailbox.prune()).toBe(1);
		expect(mailbox.entries()).toHaveLength(1);
		expect(mailbox.entries()[0].message.id).toBe(second.id);
	});

	it("keeps the mailboxes of the agents apart", () => {
		const base = temporary("plan-handoff-mailbox-");
		const first = new Mailbox(join(base, "agent-a"));
		const second = new Mailbox(join(base, "agent-b"));
		first.publish(message());
		expect(first.pending()).toHaveLength(1);
		expect(second.pending()).toHaveLength(0);
	});
});

describe("the replies of an exchange", () => {
	it("keeps the replies of two exchanges apart", () => {
		const store = new ReplyStore(join(temporary("plan-handoff-replies-"), "replies"));
		store.write({
			id: "r1",
			correlationId: "correlation-1",
			event: "received",
			createdAt: 1,
		});
		store.write({
			id: "r2",
			correlationId: "correlation-2",
			event: "received",
			createdAt: 1,
		});
		expect(store.read("correlation-1")).toHaveLength(1);
		expect(store.read("correlation-2")).toHaveLength(1);
	});

	it("returns the replies of an exchange oldest first", () => {
		const store = new ReplyStore(join(temporary("plan-handoff-replies-"), "replies"));
		store.write({
			id: "r2",
			correlationId: "correlation-1",
			event: "completed",
			createdAt: 20,
		});
		store.write({
			id: "r1",
			correlationId: "correlation-1",
			event: "received",
			createdAt: 10,
		});
		const replies = store.read("correlation-1");
		expect(replies.map((reply) => reply.event)).toEqual(["received", "completed"]);
	});

	it("returns nothing for an exchange without replies", () => {
		const store = new ReplyStore(join(temporary("plan-handoff-replies-"), "replies"));
		expect(store.read("correlation-unknown")).toHaveLength(0);
	});

	it("never reads outside of the store", () => {
		const root = temporary("plan-handoff-replies-");
		const store = new ReplyStore(join(root, "replies"));
		// A folder that is a sibling of the store, with a reply in it.
		mkdirSync(join(root, "outside"), { recursive: true });
		writeFileSync(
			join(root, "outside", "r1.json"),
			JSON.stringify({
				id: "r1",
				correlationId: "../outside",
				event: "result",
				createdAt: 1,
			}),
			"utf8",
		);
		// The id of an exchange is a name, never a path.
		expect(store.read("../outside")).toHaveLength(0);
		expect(store.read("..")).toHaveLength(0);
		expect(store.read("replies/../outside")).toHaveLength(0);
	});

	it("never writes outside of the store", () => {
		const root = temporary("plan-handoff-replies-");
		const store = new ReplyStore(join(root, "replies"));
		// A reply that carries an identity that is not a name is refused.
		expect(() =>
			store.write({
				id: "r1",
				correlationId: "../outside",
				event: "result",
				createdAt: 1,
			}),
		).toThrow();
		expect(existsSync(join(root, "outside"))).toBe(false);
	});

	it("does not read a reply of another exchange", () => {
		const root = temporary("plan-handoff-replies-");
		const store = new ReplyStore(join(root, "replies"));
		// A reply that lies about the exchange it belongs to.
		mkdirSync(join(root, "replies", "correlation-1"), { recursive: true });
		writeFileSync(
			join(root, "replies", "correlation-1", "r1.json"),
			JSON.stringify({
				id: "r1",
				correlationId: "correlation-2",
				event: "completed",
				createdAt: 1,
			}),
			"utf8",
		);
		expect(store.read("correlation-1")).toHaveLength(0);
	});
});

describe("the guarded invalidation of a copy", () => {
	it("invalidates a pending copy of the same exchange", () => {
		const mailbox = new Mailbox(join(temporary("plan-handoff-mailbox-"), "inbox"));
		const built = message();
		mailbox.publish(built);
		const outcome = mailbox.invalidate(built.id, {
			correlationId: built.correlationId,
		});
		expect(outcome.outcome).toBe("invalidated");
		const entry = mailbox.lookup(built.id);
		expect(entry.outcome).toBe("found");
		if (entry.outcome !== "found") throw new Error("the copy is gone");
		expect(entry.entry.state).toBe("cancelled");
		expect(entry.entry.cancelledBy).toBe("migration");
	});

	it("preserves the cancellation of the user", () => {
		const mailbox = new Mailbox(join(temporary("plan-handoff-mailbox-"), "inbox"));
		const built = message();
		mailbox.publish(built);
		mailbox.cancel(built.id, "user");
		const outcome = mailbox.invalidate(built.id, {
			correlationId: built.correlationId,
		});
		expect(outcome.outcome).toBe("preserved");
		if (outcome.outcome !== "preserved") throw new Error("the copy is gone");
		expect(outcome.entry.state).toBe("cancelled");
		expect(outcome.entry.cancelledBy).toBe("user");
	});

	it("preserves a refused copy", () => {
		const mailbox = new Mailbox(join(temporary("plan-handoff-mailbox-"), "inbox"));
		const built = message();
		mailbox.publish(built);
		mailbox.refuse(built.id);
		const outcome = mailbox.invalidate(built.id, {
			correlationId: built.correlationId,
		});
		expect(outcome.outcome).toBe("preserved");
		if (outcome.outcome !== "preserved") throw new Error("the copy is gone");
		expect(outcome.entry.state).toBe("refused");
	});

	it("invalidates a refused copy when the caller allows it", () => {
		const mailbox = new Mailbox(join(temporary("plan-handoff-mailbox-"), "inbox"));
		const built = message();
		mailbox.publish(built);
		mailbox.refuse(built.id);
		// A move that takes the work back from a recipient that runs no
		// more replaces the refusal with the tombstone of the move.
		const outcome = mailbox.invalidate(built.id, {
			correlationId: built.correlationId,
			allowRefused: true,
		});
		expect(outcome.outcome).toBe("invalidated");
		const entry = mailbox.lookup(built.id);
		expect(entry.outcome).toBe("found");
		if (entry.outcome !== "found") throw new Error("the copy is gone");
		expect(entry.entry.state).toBe("cancelled");
		expect(entry.entry.cancelledBy).toBe("migration");
	});

	it("preserves a copy of another exchange", () => {
		const mailbox = new Mailbox(join(temporary("plan-handoff-mailbox-"), "inbox"));
		const built = message();
		mailbox.publish(built);
		const outcome = mailbox.invalidate(built.id, {
			correlationId: "exchange-other",
		});
		expect(outcome.outcome).toBe("preserved");
		if (outcome.outcome !== "preserved") throw new Error("the copy is gone");
		expect(outcome.entry.state).toBe("pending");
	});
});

describe("the claim of a cancelled message", () => {
	it("does not claim a cancelled message again", () => {
		const mailbox = new Mailbox(join(temporary("plan-handoff-mailbox-"), "inbox"));
		const built = message();
		mailbox.publish(built);
		mailbox.cancel(built.id, "user");
		// A receiver that listed the message before the cancellation and
		// claims it afterwards must not deliver a work that nobody wants
		// any more.
		const claimed = mailbox.claim(built.id);
		expect(claimed?.state).toBe("cancelled");
		expect(claimed?.cancelledBy).toBe("user");
		const entry = mailbox.lookup(built.id);
		expect(entry.outcome).toBe("found");
		if (entry.outcome !== "found") throw new Error("the copy is gone");
		expect(entry.entry.state).toBe("cancelled");
	});

	it("does not acknowledge a cancelled message", () => {
		const mailbox = new Mailbox(join(temporary("plan-handoff-mailbox-"), "inbox"));
		const built = message();
		mailbox.publish(built);
		mailbox.claim(built.id);
		mailbox.cancel(built.id, "user");
		// The delivery that lost the race against the cancellation of the
		// user never overwrites the cancellation.
		const delivered = mailbox.acknowledge(built.id);
		expect(delivered?.state).toBe("cancelled");
		expect(delivered?.cancelledBy).toBe("user");
		const entry = mailbox.lookup(built.id);
		expect(entry.outcome).toBe("found");
		if (entry.outcome !== "found") throw new Error("the copy is gone");
		expect(entry.entry.state).toBe("cancelled");
	});
});

describe("the lock of a mailbox", () => {
	/**
	 * The lock of a mailbox, written by hand.
	 */
	function lockOf(directory: string, owner: {
		pid: number;
		nonce: string;
	}): string {
		mkdirSync(directory, { recursive: true });
		const lock = join(directory, ".lock");
		writeFileSync(lock, `${owner.pid} - ${owner.nonce}\n`, { mode: 0o600 });
		return lock;
	}

	it("never takes the lock of a live owner away", () => {
		const directory = join(temporary("plan-handoff-mailbox-"), "inbox");
		const mailbox = new Mailbox(directory, { lockTimeoutMs: 300 });
		const built = message();
		mailbox.publish(built);
		// A process of this machine holds the lock: the process of the test
		// itself runs, so the lock is not stale.
		const lock = lockOf(directory, { pid: process.pid, nonce: "live-owner" });

		// The transition waits for the lock and gives up: it never removes
		// the lock of a process that runs.
		expect(() => mailbox.claim(built.id)).toThrow(/locked by another process/);
		expect(existsSync(lock)).toBe(true);
		expect(readFileSync(lock, "utf8")).toContain("live-owner");
	});

	it("takes the lock of an owner that is gone over", () => {
		const directory = join(temporary("plan-handoff-mailbox-"), "inbox");
		const mailbox = new Mailbox(directory, { lockTimeoutMs: 300 });
		const built = message();
		mailbox.publish(built);
		// A process that ended leaves its lock behind: the pid is gone, so
		// the lock is stale and the transition takes it over.
		lockOf(directory, { pid: 2147483646, nonce: "gone-owner" });

		const claimed = mailbox.claim(built.id);
		expect(claimed?.state).toBe("claimed");
		// The lock of the new owner is released with the transition.
		expect(existsSync(join(directory, ".lock"))).toBe(false);
	});

	it("never removes the lock of a new owner when an old owner releases", () => {
		const directory = join(temporary("plan-handoff-mailbox-"), "inbox");
		const lock = lockOf(directory, { pid: process.pid, nonce: "new-owner" });

		// The release of an owner whose lock was taken over never removes
		// the lock of the owner that took it over.
		releaseLock(lock, "old-owner");
		expect(existsSync(lock)).toBe(true);
		expect(readFileSync(lock, "utf8")).toContain("new-owner");

		// The release of the owner removes its own lock.
		releaseLock(lock, "new-owner");
		expect(existsSync(lock)).toBe(false);
	});
});
