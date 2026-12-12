/**
 * The durable mailbox of the plan handoff.
 *
 * The mailbox is the recoverable source of the delivery state. Every message
 * owns one file, so two senders never overwrite each other, and the write of
 * a file is atomic: a reader never sees half a message.
 *
 * The delivery is at-least-once and the handling is idempotent by the
 * message id: a message that is published twice is one message, and a
 * message that is claimed after a crash is claimed again by the recipient
 * that finds it pending.
 *
 * The mailbox holds nothing but the plan. It never holds cookies, keys or
 * conversation transcripts.
 */
import { closeSync, linkSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync, } from "node:fs";
import { randomBytes } from "node:crypto";
import { join, resolve, sep } from "node:path";
import { decideTransition } from "./transitions.js";
/**
 * The longest name a store may hold.
 */
const MAX_NAME_LENGTH = 128;
/**
 * The name of the lock of a mailbox.
 *
 * The lock is a file of the mailbox, so the processes of a deployment
 * share it: the receiver claims and acknowledges a message while a move of
 * the work invalidates the copy that the receiver waits for.
 */
const LOCK_NAME = ".lock";
/**
 * The longest a transition waits for the lock of a mailbox.
 */
const LOCK_TIMEOUT_MS = 10_000;
/**
 * The pause between two attempts at the lock.
 */
const LOCK_POLL_MS = 25;
/**
 * The start time of a process, where the system can be asked for it.
 *
 * The start time tells a reused process id from the process that holds
 * the lock: the kernel keeps the start time of every process, so a pid
 * that was reused belongs to another process. A system that cannot be
 * asked returns null, and the process id is then the only evidence.
 */
function processStartTime(pid) {
    try {
        const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
        // The command of the process may hold spaces and parentheses, so
        // the fields are counted from the last parenthesis.
        const tail = stat.slice(stat.lastIndexOf(")") + 1).trim().split(/\s+/);
        // The start time is the 22nd field of the line, and the command is
        // the second one: 19 fields follow it.
        return tail[19] ?? null;
    }
    catch {
        return null;
    }
}
/**
 * The owner of a lock, when the lock carries one.
 *
 * The lock carries one line: the process, the start time of the process
 * (where the system can be asked for it) and the nonce of the owner.
 *
 * A lock that cannot be read carries no owner: the caller treats it as
 * unknown and never takes it over on the strength of a timeout.
 */
function readLockOwner(lock) {
    try {
        const [pid, startedAt, nonce] = readFileSync(lock, "utf8").trim().split(" ");
        if (!pid || !nonce)
            return null;
        const parsed = Number.parseInt(pid, 10);
        if (!Number.isInteger(parsed))
            return null;
        return {
            pid: parsed,
            startedAt: startedAt && startedAt !== "-" ? startedAt : null,
            nonce,
        };
    }
    catch {
        return null;
    }
}
/**
 * Release the lock of a mailbox.
 *
 * Only the lock that the owner took is removed: the lock carries the nonce
 * of its owner, and a process whose lock was taken over because it was gone
 * never removes the lock of the process that took it over.
 *
 * The function is exported so that the fence can be tested: the release of
 * an old owner must never delete the lock of a new owner.
 */
export function releaseLock(lock, nonce) {
    const current = readLockOwner(lock);
    if (!current || current.nonce !== nonce)
        return;
    try {
        unlinkSync(lock);
    }
    catch {
        // The lock is gone: another process took it over.
    }
}
/**
 * Is the owner of a lock still alive?
 *
 * A process that is gone leaves a lock behind, and that lock must not
 * close the mailbox of a deployment forever. A process that runs must
 * keep its lock: the lock is what keeps two processes from writing the
 * same mailbox at the same time.
 *
 * The process id alone is not enough: the system reuses the ids of the
 * processes that ended, so the start time decides whether the pid still
 * belongs to the process that took the lock.
 */
function ownerIsAlive(owner) {
    try {
        process.kill(owner.pid, 0);
    }
    catch (error) {
        const code = error?.code;
        // ESRCH: the process is gone. EPERM: the process runs, but it
        // belongs to another user.
        if (code === "ESRCH")
            return false;
    }
    const startedAt = processStartTime(owner.pid);
    if (owner.startedAt && startedAt && owner.startedAt !== startedAt) {
        // The pid was reused: another process holds the name now.
        return false;
    }
    return true;
}
/**
 * Is the value a name that may name a file or a folder of a store?
 *
 * A name is never a path. A separator, a null byte and the two names of
 * a folder of the parent would let a caller of the store reach outside
 * of it, so an identity that is not a name is refused before it is used.
 */
export function isStoreName(value) {
    return (typeof value === "string" &&
        value.length > 0 &&
        value.length <= MAX_NAME_LENGTH &&
        value !== "." &&
        value !== ".." &&
        !value.includes("/") &&
        !value.includes("\\") &&
        !value.includes("\0"));
}
/**
 * The path of a name inside a store, when the name stays inside it.
 *
 * The name is checked twice: once as a name, and once as a path that
 * resolves under the root of the store. The second check holds even when
 * the root of the store is a link.
 */
export function storePath(root, name) {
    if (!isStoreName(name))
        return null;
    const base = resolve(root);
    const target = resolve(join(root, name));
    if (target !== base && !target.startsWith(`${base}${sep}`))
        return null;
    return target;
}
/**
 * The store of the replies.
 *
 * The replies of an exchange live under its correlation id, so two
 * concurrent exchanges never read the results of each other.
 */
export class ReplyStore {
    directory;
    constructor(directory) {
        this.directory = directory;
    }
    /**
     * Write a reply.
     *
     * A reply that carries an identity that is not a name is refused: the
     * store holds a name, never a path.
     */
    write(reply) {
        const target = storePath(this.directory, reply.correlationId);
        if (!target || !isStoreName(reply.id)) {
            throw new Error("the reply carries an identity that is not a name: it cannot be written into the store");
        }
        mkdirSync(target, { recursive: true });
        const file = join(target, `${reply.id}.json`);
        const temporary = `${file}.${process.pid}.tmp`;
        writeFileSync(temporary, `${JSON.stringify(reply, null, 2)}\n`, {
            mode: 0o600,
        });
        renameSync(temporary, file);
    }
    /**
     * The replies of an exchange, oldest first.
     *
     * An exchange that is not named by a name has no replies: the store
     * is never read outside of itself. A reply that belongs to another
     * exchange is not the answer of this one, and it is not read.
     */
    read(correlationId) {
        const target = storePath(this.directory, correlationId);
        if (!target)
            return [];
        let names;
        try {
            names = readdirSync(target);
        }
        catch {
            return [];
        }
        const replies = [];
        for (const name of names) {
            if (!name.endsWith(".json"))
                continue;
            try {
                const parsed = JSON.parse(readFileSync(join(target, name), "utf8"));
                if (!isHandoffReply(parsed))
                    continue;
                if (parsed.correlationId !== correlationId)
                    continue;
                replies.push(parsed);
            }
            catch {
                continue;
            }
        }
        return replies.sort((left, right) => left.createdAt - right.createdAt);
    }
}
/**
 * The mailbox of the messages of one recipient.
 *
 * The mailbox of an agent is a directory of its own: the recipient reads
 * only its own messages, and another instance of the same workspace never
 * reads them.
 */
export class Mailbox {
    directory;
    now;
    /**
     * The agent whose mailbox this is, when the caller named it.
     *
     * The name tells the owner which mailbox cannot be read, so a blocker
     * that names the mailbox can be acted on.
     */
    agentId;
    /**
     * The seam of the regression of the invalidation.
     *
     * The seam runs right before a copy is invalidated, so a test can
     * write the decision that arrives while the move is running. The
     * decision is written before the lock of the transition is taken, so
     * the boundary of the invalidation is deterministic.
     */
    beforeInvalidate;
    /**
     * The longest a transition waits for the lock of the mailbox.
     */
    lockTimeoutMs;
    constructor(directory, options = {}) {
        this.directory = directory;
        this.now = options.now ?? (() => Date.now());
        this.agentId = options.agentId;
        this.beforeInvalidate = options.beforeInvalidate;
        this.lockTimeoutMs = options.lockTimeoutMs ?? LOCK_TIMEOUT_MS;
    }
    /**
     * Publish a message.
     *
     * The handling is idempotent by the message id: publishing the same
     * message again keeps the state it already has.
     *
     * A refused message is the one exception: the refusal was a decision
     * about the artifact of the plan, and a publication of the same message
     * is an explicit instruction to hand it over again. A cancelled message
     * keeps its state, because a cancellation is final.
     */
    publish(message) {
        return this.transition(() => {
            const found = this.lookup(message.id);
            if (found.outcome === "unreadable") {
                // The message is there and cannot be decoded: the evidence of a
                // prior delivery or of a cancellation is never replaced.
                throw new Error(`the message cannot be published: ${found.reason}`);
            }
            if (found.outcome === "absent") {
                const decision = decideTransition({
                    transition: "publish",
                    state: null,
                });
                if (decision.outcome !== "changed") {
                    throw new Error(`the message cannot be published: ${decision.reason}`);
                }
                const entry = {
                    state: decision.state,
                    publishedAt: this.now(),
                    message,
                };
                this.write(entry);
                return entry;
            }
            const existing = found.entry;
            const decision = decideTransition({
                transition: "publish",
                state: existing.state,
            });
            if (decision.outcome !== "changed")
                return existing;
            // The handoff is handed over again: the entry waits for a
            // recipient once more.
            const rearmed = {
                ...existing,
                state: decision.state,
                claimedAt: undefined,
            };
            this.write(rearmed);
            return rearmed;
        });
    }
    /**
     * Whether the mailbox can be read.
     *
     * A mailbox that cannot be read is not an empty mailbox: a caller
     * that reconciles a delivery has to tell the two apart, so a mailbox
     * that cannot be read never becomes a proof that a message is
     * missing. A mailbox that does not exist yet is readable: it holds
     * nothing yet.
     */
    readable() {
        try {
            readdirSync(this.directory);
            return true;
        }
        catch (error) {
            const code = error?.code;
            return code === "ENOENT";
        }
    }
    /**
     * The identities of the entries of the mailbox that cannot be decoded.
     *
     * An entry that cannot be read is not an entry that is gone: the
     * caller that reports the state of the work names it, because a
     * status that hides a failure is worse than a status that names it.
     */
    unreadableIds() {
        let names;
        try {
            names = readdirSync(this.directory);
        }
        catch {
            return [];
        }
        const ids = [];
        for (const name of names) {
            if (!name.endsWith(".json"))
                continue;
            const id = name.slice(0, -".json".length);
            if (!isStoreName(id))
                continue;
            if (this.lookup(id).outcome === "unreadable")
                ids.push(id);
        }
        return ids.sort();
    }
    /**
     * The messages that nobody claimed, oldest first.
     */
    pending() {
        return this.entries().filter((entry) => entry.state === "pending");
    }
    /**
     * The messages that still have to be delivered, oldest first.
     *
     * A message that was claimed but not acknowledged stays here: a crash
     * between the claim and the acknowledgement must not lose the plan.
     *
     * A refused message does not stay here: the recipient refused it, and
     * the plan waits for an explicit decision of the sender instead of
     * being handed over again in every round.
     */
    claimable() {
        return this.entries().filter((entry) => entry.state === "pending" || entry.state === "claimed");
    }
    /**
     * The message that is already claimed or delivered.
     *
     * A message that is not named by a name is not read: the mailbox is
     * never read outside of itself.
     */
    read(id) {
        const file = storePath(this.directory, `${id}.json`);
        if (!file)
            return undefined;
        try {
            const parsed = JSON.parse(readFileSync(file, "utf8"));
            return isMailboxEntry(parsed) ? parsed : undefined;
        }
        catch {
            return undefined;
        }
    }
    /**
     * Look one message up.
     *
     * The lookup tells three facts apart: the message is there, the
     * message is not there, and the message is there but cannot be
     * decoded. The third fact is not an absence: a file that cannot be
     * read or parsed is the evidence of a prior delivery or of a
     * cancellation, so a caller that reconciles a delivery stops there
     * instead of handing the work over a second time.
     */
    lookup(id) {
        const file = storePath(this.directory, `${id}.json`);
        if (!file) {
            return {
                outcome: "unreadable",
                reason: "the identity of the message is not a name",
            };
        }
        let raw;
        try {
            raw = readFileSync(file, "utf8");
        }
        catch (error) {
            const code = error?.code;
            if (code === "ENOENT")
                return { outcome: "absent" };
            return {
                outcome: "unreadable",
                reason: `the message could not be read (${code ?? "an unknown error"})`,
            };
        }
        let parsed;
        try {
            parsed = JSON.parse(raw);
        }
        catch {
            return {
                outcome: "unreadable",
                reason: "the message is not valid JSON",
            };
        }
        if (!isMailboxEntry(parsed)) {
            return {
                outcome: "unreadable",
                reason: "the message does not carry the shape of a mailbox entry",
            };
        }
        return { outcome: "found", entry: parsed };
    }
    /**
     * Claim a message for the recipient.
     *
     * The claim is idempotent: a message that is already claimed by this
     * recipient is returned as it is, so a crash between the claim and the
     * acknowledgement does not lose the message.
     *
     * A refused message is not claimed: the refusal waits for an explicit
     * publication of the message, and a claim is a delivery attempt.
     *
     * A cancelled message is not claimed either. The cancellation of the
     * user and the tombstone of a move are final decisions: a receiver
     * that listed the message before the cancellation and claims it
     * afterwards must not deliver a work that nobody wants any more. The
     * entry is returned as it is, so the caller reads the decision instead
     * of a claim.
     */
    claim(id) {
        return this.transition(() => {
            const entry = this.read(id);
            if (!entry)
                return undefined;
            const decision = decideTransition({
                transition: "claim",
                state: entry.state,
            });
            if (decision.outcome !== "changed")
                return entry;
            const claimed = {
                ...entry,
                state: decision.state,
                claimedAt: this.now(),
            };
            this.write(claimed);
            return claimed;
        });
    }
    /**
     * Acknowledge the delivery of a message.
     *
     * The acknowledgement is idempotent: a message that is already
     * delivered is delivered as it is.
     *
     * The acknowledgement needs the matching claim: the delivery is what
     * the recipient did with the message that it claimed, so the
     * acknowledgement of a message that nobody claimed does not describe a
     * delivery that happened. The message keeps its state.
     *
     * A cancelled or refused message keeps its decision: the delivery that
     * lost the race against the cancellation of the user (or against the
     * tombstone of a move) never overwrites it.
     */
    acknowledge(id) {
        return this.transition(() => {
            const entry = this.read(id);
            if (!entry)
                return undefined;
            const decision = decideTransition({
                transition: "acknowledge",
                state: entry.state,
            });
            if (decision.outcome !== "changed")
                return entry;
            const delivered = {
                ...entry,
                state: decision.state,
                deliveredAt: this.now(),
            };
            this.write(delivered);
            return delivered;
        });
    }
    /**
     * Cancel a message.
     *
     * The reason of the cancellation is recorded: a cancellation by the
     * user is final, and a cancellation that a move of the work caused
     * tells a later round that the work waits elsewhere.
     *
     * The first reason is the one that counts: a message that is
     * cancelled already keeps its reason, so the decision of the user is
     * never turned into the intermediate state of a move.
     */
    cancel(id, reason = "user") {
        return this.transition(() => {
            const entry = this.read(id);
            if (!entry)
                return undefined;
            const decision = decideTransition({
                transition: "cancel",
                state: entry.state,
                cancelledBy: reason,
            });
            if (decision.outcome !== "changed")
                return entry;
            const cancelled = {
                ...entry,
                state: decision.state,
                cancelledBy: reason,
            };
            this.write(cancelled);
            return cancelled;
        });
    }
    /**
     * Invalidate a copy of a work with a guarded transition.
     *
     * The transition invalidates the entry only when it still is the
     * expected one: a pending copy of the same exchange. A cancellation of
     * the user, a claim, an acknowledgement, a refusal or a changed
     * identity that arrived while the move was running is preserved, and
     * the outcome tells the caller what the copy really is.
     *
     * A move that takes the work back from a recipient that runs no more
     * may invalidate a refused copy as well: a refusal is not a decision
     * of the user, it says that the artifact was not the one that was
     * published, and the move replaces the copy with the tombstone of the
     * move. The caller says so with `allowRefused`.
     *
     * The caller reads the outcome: only the tombstone of the move proves
     * that this transition invalidated the copy, and only a tombstone lets
     * the caller publish the work somewhere else.
     *
     * The expected copy carries the agent it has to be addressed to. A
     * copy that waits in the mailbox of an agent but is addressed to
     * another one is not the copy of that mailbox: its state says nothing
     * about this work, and it is never invalidated.
     */
    invalidate(id, expected) {
        this.beforeInvalidate?.(id);
        return this.transition(() => {
            const found = this.lookup(id);
            if (found.outcome === "absent")
                return { outcome: "absent" };
            if (found.outcome === "unreadable") {
                return { outcome: "unreadable", reason: found.reason };
            }
            const entry = found.entry;
            if (entry.message.id !== id) {
                // The file holds another message: it is never invalidated.
                return { outcome: "preserved", entry };
            }
            if (entry.message.correlationId !== expected.correlationId) {
                // The copy is another exchange: its state says nothing about
                // this work, and it is never invalidated.
                return { outcome: "preserved", entry };
            }
            if (expected.recipientAgentId !== undefined &&
                entry.message.recipient?.agentId !== expected.recipientAgentId) {
                // The copy is addressed to another agent: it is not the copy
                // that this mailbox holds, and it is never invalidated.
                return { outcome: "preserved", entry };
            }
            const refusable = expected.allowRefused === true;
            const decision = decideTransition({
                transition: "invalidate",
                state: entry.state,
                allowRefused: refusable,
            });
            if (decision.outcome !== "changed") {
                // The decision that arrived is preserved: the copy is not
                // waiting for a recipient any more.
                return { outcome: "preserved", entry };
            }
            const cancelled = {
                ...entry,
                state: decision.state,
                cancelledBy: "migration",
            };
            this.write(cancelled);
            return { outcome: "invalidated", entry: cancelled };
        });
    }
    /**
     * Refuse a message.
     *
     * The refusal says that the recipient will not hand the plan over: the
     * artifact of the plan was not the one that was published. The message
     * leaves the claimable set, so the round does not refuse it again and
     * again, and an explicit publication of the same message hands it over
     * once more.
     */
    refuse(id) {
        return this.transition(() => {
            const entry = this.read(id);
            if (!entry)
                return undefined;
            const decision = decideTransition({
                transition: "refuse",
                state: entry.state,
            });
            if (decision.outcome !== "changed")
                return entry;
            const refused = { ...entry, state: decision.state };
            this.write(refused);
            return refused;
        });
    }
    /**
     * Release the hold of a message.
     *
     * The human releases the hold: the message waits for a recipient once
     * more. The release marks the message as released, so a receiver whose
     * own manual mode is on hands it over as well. The release never
     * claims the message: the receiver claims it when it hands it over.
     */
    releaseHold(id) {
        return this.transition(() => {
            const entry = this.read(id);
            if (!entry)
                return undefined;
            // The hold is not a state of the message: the release clears it and
            // leaves the state of the message alone.
            const decision = decideTransition({
                transition: "releaseHold",
                state: entry.state,
            });
            if (decision.outcome === "absent")
                return undefined;
            const released = {
                ...entry,
                message: { ...entry.message, held: false },
            };
            this.write(released);
            return released;
        });
    }
    /**
     * Every message of the mailbox.
     */
    entries() {
        let names;
        try {
            names = readdirSync(this.directory);
        }
        catch {
            return [];
        }
        const entries = [];
        for (const name of names) {
            if (!name.endsWith(".json"))
                continue;
            const entry = this.read(name.slice(0, -".json".length));
            if (entry)
                entries.push(entry);
        }
        return entries.sort((left, right) => left.publishedAt - right.publishedAt);
    }
    /**
     * Remove the messages that were delivered or cancelled.
     */
    prune() {
        return this.transition(() => this.removeSettled());
    }
    /**
     * Remove the messages that were delivered or cancelled.
     *
     * The removal takes the lock of the transitions: a prune that runs
     * while a move invalidates a copy must not remove the tombstone of the
     * move, or the copy of the work waits for a recipient again.
     */
    removeSettled() {
        let removed = 0;
        for (const entry of this.entries()) {
            if (entry.state !== "delivered" && entry.state !== "cancelled")
                continue;
            const file = storePath(this.directory, `${entry.message.id}.json`);
            if (!file)
                continue;
            try {
                unlinkSync(file);
                removed += 1;
            }
            catch {
                continue;
            }
        }
        return removed;
    }
    /**
     * Run a change of an entry under the lock of the mailbox.
     *
     * The transitions of a deployment share the entries of a mailbox: the
     * receiver claims and acknowledges a message while a move of the work
     * invalidates the copy that the receiver waits for. The lock
     * serializes them, so a decision that arrives while a transition runs
     * is never lost: the transition reads the state that the other
     * transition wrote, and it keeps it.
     */
    transition(fn) {
        const release = this.acquire();
        try {
            return fn();
        }
        finally {
            release();
        }
    }
    /**
     * Take the lock of the mailbox.
     *
     * The lock is a file of the mailbox, so the processes of a deployment
     * share it: the receiver claims and acknowledges a message while a move of
     * the work invalidates the copy that the receiver waits for.
     *
     * The lock carries the identity of its owner. A contender waits for the
     * lock and never takes it away from a process that runs: the takeover
     * happens only when the owner is proven to be gone. A lock of a process
     * that ended is therefore taken over at once, and a mailbox of a
     * deployment that crashed does not stay closed for good.
     */
    acquire() {
        mkdirSync(this.directory, { recursive: true });
        const lock = join(this.directory, LOCK_NAME);
        const deadline = Date.now() + this.lockTimeoutMs;
        const owner = {
            pid: process.pid,
            startedAt: processStartTime(process.pid),
            nonce: randomBytes(16).toString("hex"),
        };
        for (;;) {
            const taken = this.createLock(lock, owner);
            if (taken)
                return () => this.release(lock, owner.nonce);
            const current = readLockOwner(lock);
            if (current && !ownerIsAlive(current)) {
                // The owner is gone: the lock is taken over. The nonce is
                // read again, so a lock that another process took over in
                // the meantime is never removed.
                if (readLockOwner(lock)?.nonce === current.nonce) {
                    try {
                        unlinkSync(lock);
                    }
                    catch {
                        // Another process took the lock over.
                    }
                }
                continue;
            }
            if (Date.now() >= deadline) {
                throw new Error(`the mailbox ${this.directory} is locked by another process`);
            }
            sleep(LOCK_POLL_MS);
        }
    }
    /**
     * Create the lock of the mailbox with the identity of its owner.
     *
     * The lock is created with its content: the lock appears complete, so a
     * contender never reads a half written owner and mistakes it for a
     * lock without an owner. The content is written to a file of its own
     * and linked into place, because a link fails when the lock is already
     * there.
     */
    createLock(lock, owner) {
        const content = `${owner.pid} ${owner.startedAt ?? "-"} ${owner.nonce}\n`;
        const staging = join(this.directory, `${LOCK_NAME}.${owner.nonce}.tmp`);
        try {
            writeFileSync(staging, content, { mode: 0o600 });
            try {
                linkSync(staging, lock);
                return true;
            }
            finally {
                try {
                    unlinkSync(staging);
                }
                catch {
                    // The staging file is gone already.
                }
            }
        }
        catch (error) {
            const code = error?.code;
            if (code === "EEXIST")
                return false;
            // A filesystem that cannot link the lock into place still
            // creates it exclusively, and the content follows at once.
            try {
                const handle = openSync(lock, "wx", 0o600);
                try {
                    writeFileSync(handle, content);
                }
                finally {
                    closeSync(handle);
                }
                return true;
            }
            catch (fallback) {
                const fallbackCode = fallback
                    ?.code;
                if (fallbackCode === "EEXIST")
                    return false;
                throw error;
            }
        }
    }
    /**
     * Release the lock of the mailbox.
     *
     * Only the lock that this process took is removed: the lock carries the
     * nonce of its owner, and a process whose lock was taken over because it
     * was gone never removes the lock of the process that took it over.
     */
    release(lock, nonce) {
        releaseLock(lock, nonce);
    }
    /**
     * Write one message.
     *
     * A message that carries an identity that is not a name is refused:
     * the mailbox holds a name, never a path.
     */
    write(entry) {
        if (!isStoreName(entry.message.id)) {
            throw new Error("the message carries an identity that is not a name: it cannot be written into the mailbox");
        }
        mkdirSync(this.directory, { recursive: true });
        const file = join(this.directory, `${entry.message.id}.json`);
        const temporary = `${file}.${process.pid}.tmp`;
        writeFileSync(temporary, `${JSON.stringify(entry, null, 2)}\n`, {
            mode: 0o600,
        });
        renameSync(temporary, file);
    }
}
/**
 * Wait without giving the event loop of the process to another task.
 *
 * The wait of the lock is short and rare, and the transitions of the
 * mailbox are synchronous.
 */
function sleep(milliseconds) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}
/**
 * Whether a value is a message of the mailbox.
 */
function isMailboxEntry(value) {
    if (typeof value !== "object" || value === null)
        return false;
    const candidate = value;
    return (typeof candidate.state === "string" &&
        typeof candidate.publishedAt === "number" &&
        typeof candidate.message === "object" &&
        candidate.message !== null);
}
/**
 * Whether a value is a reply.
 */
function isHandoffReply(value) {
    if (typeof value !== "object" || value === null)
        return false;
    const candidate = value;
    return (typeof candidate.id === "string" &&
        typeof candidate.correlationId === "string" &&
        typeof candidate.event === "string" &&
        typeof candidate.createdAt === "number");
}
//# sourceMappingURL=mailbox.js.map