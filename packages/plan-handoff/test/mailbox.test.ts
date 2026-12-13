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
	unlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createPlanHandoffMessage,
	Mailbox,
	ReplyStore,
	type PlanHandoffMessage,
} from "../src/index.js";
import { releaseLock } from "../src/lock.js";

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

/**
 * Wait without giving the process to another task.
 */
function sleep(milliseconds: number): void {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}

/**
 * The state of a process: "R", "S", "T", "Z" and so on.
 */
function stateOf(pid: number): string {
	try {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		const tail = stat.slice(stat.lastIndexOf(")") + 1).trim().split(/\s+/);
		return tail[0] ?? "";
	} catch {
		return "";
	}
}

/**
 * The start time of a process.
 */
function startTimeOf(pid: number): string {
	try {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		const tail = stat.slice(stat.lastIndexOf(")") + 1).trim().split(/\s+/);
		return tail[19] ?? "";
	} catch {
		return "";
	}
}

/**
 * A process that ended and that nobody reaped.
 *
 * The helper forks a child that ends at once and never waits for it, so
 * the child stays a zombie: the name of the process is there and the
 * process answers to the signal 0, but it will never write again.
 */
function zombieOwner(): { pid: number; startedAt: string; stop: () => void } {
	const directory = temporary("plan-handoff-zombie-");
	const file = join(directory, "pid");
	const script = [
		"import os, time",
		"pid = os.fork()",
		"if pid == 0:",
		"    os._exit(0)",
		`open(${JSON.stringify(file)}, "w").write(str(pid))`,
		"time.sleep(30)",
	].join("\n");
	const helper = spawn("python3", ["-c", script], { stdio: "ignore" });
	const deadline = Date.now() + 10_000;
	let pid = 0;
	while (Date.now() < deadline && pid === 0) {
		if (existsSync(file)) {
			const written = Number(readFileSync(file, "utf8").trim());
			if (Number.isFinite(written) && written > 0) pid = written;
		}
		if (pid === 0) sleep(20);
	}
	if (pid === 0) {
		helper.kill("SIGKILL");
		throw new Error("the helper did not report the process that ended");
	}
	// The process waits until it is a zombie: it ended and nobody reaped
	// it.
	let state = "";
	while (Date.now() < deadline && state !== "Z") {
		state = stateOf(pid);
		if (state !== "Z") sleep(20);
	}
	return {
		pid,
		startedAt: startTimeOf(pid),
		stop: () => helper.kill("SIGKILL"),
	};
}

describe("the entry that a writer changes", () => {
	it("reports a message that cannot be decoded instead of reading it as absent", () => {
		const directory = join(temporary("plan-handoff-mailbox-"), "inbox");
		const mailbox = new Mailbox(directory);
		const built = message();
		mkdirSync(directory, { recursive: true });
		writeFileSync(
			join(directory, `${built.id}.json`),
			"{ this is not a message",
			"utf8",
		);

		// The state of the work is unknown: the writers say so, and they
		// never replace the evidence of a prior delivery or cancellation.
		expect(() => mailbox.claim(built.id)).toThrow(/cannot be claimed/);
		expect(() => mailbox.acknowledge(built.id)).toThrow(
			/cannot be acknowledged/,
		);
		expect(() => mailbox.cancel(built.id)).toThrow(/cannot be cancelled/);
		expect(() => mailbox.refuse(built.id)).toThrow(/cannot be refused/);
		expect(readFileSync(join(directory, `${built.id}.json`), "utf8")).toContain(
			"not a message",
		);
	});

	it("never writes the state of another message", () => {
		const directory = join(temporary("plan-handoff-mailbox-"), "inbox");
		const mailbox = new Mailbox(directory);
		const built = message();
		mkdirSync(directory, { recursive: true });
		// The file holds another message than the one it is named after.
		writeFileSync(
			join(directory, `${built.id}.json`),
			`${JSON.stringify({
				state: "pending",
				publishedAt: 1,
				message: { ...built, id: "another-message" },
			})}\n`,
			"utf8",
		);

		expect(() => mailbox.claim(built.id)).toThrow(
			/holds the message another-message/,
		);
		// The file keeps the message it held, and no second file appeared.
		expect(existsSync(join(directory, "another-message.json"))).toBe(false);
		expect(
			readFileSync(join(directory, `${built.id}.json`), "utf8"),
		).toContain("another-message");
	});
});

describe("the hold of a message", () => {
	it("clears the hold of a published message", () => {
		const mailbox = new Mailbox(join(temporary("plan-handoff-mailbox-"), "inbox"));
		const built = message({ held: true });
		mailbox.publish(built);

		const released = mailbox.releaseHold(built.id);

		expect(released?.message.held).toBe(false);
		expect(released?.state).toBe("pending");
	});

	it("clears the hold of a claimed message without changing its state", () => {
		const mailbox = new Mailbox(join(temporary("plan-handoff-mailbox-"), "inbox"));
		const built = message({ held: true });
		mailbox.publish(built);
		mailbox.claim(built.id);

		const released = mailbox.releaseHold(built.id);

		expect(released?.message.held).toBe(false);
		expect(released?.state).toBe("claimed");
	});
});

describe("the settled messages of a mailbox", () => {
	it("prunes the cancellation of the user", () => {
		const mailbox = new Mailbox(join(temporary("plan-handoff-mailbox-"), "inbox"));
		const built = message();
		mailbox.publish(built);
		mailbox.cancel(built.id, "user");

		expect(mailbox.prune()).toBe(1);
		expect(mailbox.entries()).toHaveLength(0);
	});

	it("keeps the tombstone of a move when the settled messages are pruned", () => {
		const mailbox = new Mailbox(join(temporary("plan-handoff-mailbox-"), "inbox"));
		const built = message();
		mailbox.publish(built);
		const outcome = mailbox.invalidate(built.id, {
			correlationId: built.correlationId,
		});
		expect(outcome.outcome).toBe("invalidated");

		// The tombstone is the proof that the copy was invalidated, so it
		// survives the prune: a move that lost its proof can never be
		// finished.
		expect(mailbox.prune()).toBe(0);
		const entry = mailbox.lookup(built.id);
		expect(entry.outcome).toBe("found");
		if (entry.outcome !== "found") throw new Error("the tombstone is gone");
		expect(entry.entry.cancelledBy).toBe("migration");
	});

	it("prunes under the lock of the mailbox", () => {
		const directory = join(temporary("plan-handoff-mailbox-"), "inbox");
		const mailbox = new Mailbox(directory, { lockTimeoutMs: 300 });
		const built = message();
		mailbox.publish(built);
		mailbox.claim(built.id);
		mailbox.acknowledge(built.id);
		// A process of this machine holds the lock: the prune waits for it
		// and gives up, and it removes nothing.
		const lock = join(directory, ".lock");
		writeFileSync(lock, `${process.pid} - live-owner\n`, { mode: 0o600 });

		expect(() => mailbox.prune()).toThrow(/locked by another process/);
		expect(mailbox.entries()).toHaveLength(1);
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

	it("takes over a lock that carries no owner that can be read", () => {
		const directory = join(temporary("plan-handoff-mailbox-"), "inbox");
		mkdirSync(directory, { recursive: true });
		const lock = join(directory, ".lock");
		// The residue of a process that died while it wrote the lock: the
		// lock carries no owner that can be read.
		writeFileSync(lock, "", { mode: 0o600 });
		const old = new Date(Date.now() - 60_000);
		utimesSync(lock, old, old);
		const mailbox = new Mailbox(directory, { lockTimeoutMs: 300 });
		const built = message();

		// The lock is taken over, so the transition runs.
		mailbox.publish(built);
		const entry = mailbox.lookup(built.id);
		expect(entry.outcome).toBe("found");
		// The lock of the transition is released with the transition.
		expect(existsSync(lock)).toBe(false);
	});

	it("does not write when the lock was taken over while the transition runs", () => {
		const directory = join(temporary("plan-handoff-mailbox-"), "inbox");
		const lock = join(directory, ".lock");
		const mailbox = new Mailbox(directory, {
			lockTimeoutMs: 300,
			beforeWrite: () => {
				// Another owner takes the lock over while the transition
				// runs.
				unlinkSync(lock);
				writeFileSync(lock, `${process.pid} - other-owner\n`, { mode: 0o600 });
			},
		});
		const built = message();

		// The transition refuses to write, and the message is not in the
		// mailbox.
		expect(() => mailbox.publish(built)).toThrow(/was taken over/);
		const entry = mailbox.lookup(built.id);
		expect(entry.outcome).toBe("absent");
	});

	it("takes over the lock of an owner that ended and waits to be reaped", () => {
		const directory = join(temporary("plan-handoff-mailbox-"), "inbox");
		const mailbox = new Mailbox(directory, { lockTimeoutMs: 300 });
		const built = message();
		mailbox.publish(built);
		const zombie = zombieOwner();
		try {
			// The owner of the lock answers to the signal 0 and its start
			// time is the one of the process that ended, so only the state
			// of the process proves that the owner is gone.
			const lock = join(directory, ".lock");
			writeFileSync(
				lock,
				`${zombie.pid} ${zombie.startedAt} zombie-owner\n`,
				{ mode: 0o600 },
			);

			const claimed = mailbox.claim(built.id);

			expect(claimed?.state).toBe("claimed");
			expect(existsSync(lock)).toBe(false);
		} finally {
			zombie.stop();
		}
	});

	it("takes over the lock of a process id that was reused", () => {
		const directory = join(temporary("plan-handoff-mailbox-"), "inbox");
		const mailbox = new Mailbox(directory, { lockTimeoutMs: 300 });
		const built = message();
		mailbox.publish(built);
		// The process of the test runs, but the lock carries another start
		// time: the system reused the process id, so the owner of the lock
		// is a process that is gone.
		const lock = join(directory, ".lock");
		writeFileSync(lock, `${process.pid} 1 reused-owner\n`, { mode: 0o600 });

		const claimed = mailbox.claim(built.id);

		expect(claimed?.state).toBe("claimed");
		expect(existsSync(lock)).toBe(false);
	});

	it("never takes the lock of an owner that runs while a stale lock is taken over", () => {
		const directory = join(temporary("plan-handoff-mailbox-"), "inbox");
		mkdirSync(directory, { recursive: true });
		const lock = join(directory, ".lock");
		// A process that ended leaves its lock behind: the lock is stale
		// and the contender takes it over.
		writeFileSync(lock, `${2147483646} - gone-owner\n`, { mode: 0o600 });
		const mailbox = new Mailbox(directory, {
			lockTimeoutMs: 300,
			beforeTakeover: () => {
				// The owner that runs installs its lock while the
				// contender waits for the stale one.
				unlinkSync(lock);
				writeFileSync(lock, `${process.pid} - live-owner\n`, { mode: 0o600 });
			},
		});
		const built = message();

		// The takeover does not take the lock of the owner that runs, so
		// the transition waits for it and gives up.
		expect(() => mailbox.publish(built)).toThrow(/locked by another process/);
		expect(existsSync(lock)).toBe(true);
		expect(readFileSync(lock, "utf8")).toContain("live-owner");
	});
});
