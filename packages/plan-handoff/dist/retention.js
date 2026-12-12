/**
 * The handoffs that wait for a recipient.
 *
 * A handoff whose recipient does not exist yet is not delivered to another
 * project and is not thrown away. It is retained until a Pi instance of the
 * workspace appears, until the user cancels it, or until it expires.
 *
 * The rebinding of a retained handoff to a later instance is explicit and
 * recorded: the agent id of the recipient is never substituted silently.
 */
import { mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync, } from "node:fs";
import { join } from "node:path";
import { isStoreName, storePath } from "./mailbox.js";
import { canonicalizePath } from "./workspace.js";
/**
 * How long a retained handoff waits for a recipient.
 */
export const DEFAULT_HANDOFF_RETENTION_MS = 7 * 24 * 60 * 60 * 1_000;
/**
 * The store of the retained handoffs.
 *
 * Every handoff owns one file of the store, so two senders never overwrite
 * each other. The write of a file is atomic.
 */
export class PendingHandoffStore {
    directory;
    retentionMs;
    constructor(directory, options = {}) {
        this.directory = directory;
        this.retentionMs = options.retentionMs ?? DEFAULT_HANDOFF_RETENTION_MS;
    }
    /**
     * The retained handoffs, expired ones included.
     */
    list() {
        let names;
        try {
            names = readdirSync(this.directory);
        }
        catch {
            return [];
        }
        const handoffs = [];
        for (const name of names) {
            if (!name.endsWith(".json"))
                continue;
            try {
                const parsed = JSON.parse(readFileSync(join(this.directory, name), "utf8"));
                if (!isPendingHandoff(parsed))
                    continue;
                handoffs.push(parsed);
            }
            catch {
                continue;
            }
        }
        return handoffs;
    }
    /**
     * The identities of the records of the store that cannot be decoded.
     *
     * A record that cannot be read is not a record that is gone: the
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
     * The handoffs that wait for a recipient and did not expire.
     */
    awaiting(now = Date.now()) {
        return this.list().filter((handoff) => handoff.state === "awaiting-recipient" && handoff.expiresAt > now);
    }
    /**
     * Retain a handoff.
     */
    retain(handoff) {
        // The store holds a name, never a path: an identity that carries a
        // separator would write a record that cannot be read again, and it
        // would write it outside the store.
        const target = storePath(this.directory, `${handoff.id}.json`);
        if (!target) {
            throw new Error("the handoff carries an identity that is not a name: it cannot be written into the store");
        }
        mkdirSync(this.directory, { recursive: true });
        const temporary = `${target}.${process.pid}.tmp`;
        writeFileSync(temporary, `${JSON.stringify(handoff, null, 2)}\n`, {
            mode: 0o600,
        });
        renameSync(temporary, target);
    }
    /**
     * Retain a handoff with the expiry of the store.
     *
     * The caller names the handoff and the store names its expiry: the
     * retention of the deployment is one number, and it is not written
     * twice in two callers.
     */
    retainWithExpiry(handoff, now = Date.now()) {
        const retained = {
            ...handoff,
            expiresAt: now + this.retentionMs,
        };
        this.retain(retained);
        return retained;
    }
    /**
     * Claim a retained handoff for an instance.
     *
     * The claim is explicit: the caller names the instance the handoff goes
     * to, and the state of the handoff records it.
     */
    claim(id, registration, now = Date.now()) {
        const handoff = this.read(id);
        if (!handoff)
            return undefined;
        if (handoff.state !== "awaiting-recipient")
            return undefined;
        if (handoff.expiresAt <= now)
            return undefined;
        const claimed = {
            ...handoff,
            state: "claimed",
            requestedAgentId: registration.agentId,
            requestedSessionId: registration.sessionId,
            claim: {
                agentId: registration.agentId,
                sessionId: registration.sessionId,
                generation: registration.generation,
                claimedAt: now,
            },
        };
        this.retain(claimed);
        return claimed;
    }
    /**
     * Release the claim of a handoff.
     *
     * A claim that was made for an instance that runs no more is
     * released: the handoff waits for a recipient once more, and the
     * routing starts again. The identity of the work, its exchange and
     * its hold survive the release: only the destination is given up.
     */
    releaseClaim(id) {
        const handoff = this.read(id);
        if (!handoff)
            return undefined;
        if (handoff.state !== "claimed")
            return handoff;
        const { claim: _claim, ...rest } = handoff;
        const { requestedAgentId: _agentId, requestedSessionId: _sessionId, ...withoutDestination } = rest;
        const released = {
            ...withoutDestination,
            state: "awaiting-recipient",
        };
        this.retain(released);
        return released;
    }
    /**
     * Cancel a retained handoff.
     *
     * A cancelled handoff is final: the move that was in flight is gone
     * with it, so no round finishes that move later.
     */
    cancel(id, reason = "user") {
        const handoff = this.read(id);
        if (!handoff)
            return false;
        const { migration: _migration, move: _move, unresolved: _unresolved, ...rest } = handoff;
        this.retain({ ...rest, state: "cancelled", cancelledBy: reason });
        return true;
    }
    /**
     * Mark a handoff as unresolved.
     *
     * The copies of a handoff can disagree: a copy that belongs to another
     * exchange says nothing about this work, and a copy that was cancelled
     * without naming a reason is not a proven tombstone of a move. Both
     * records are preserved then, and the marker names the disagreement.
     *
     * The marker never changes the state of the record and never changes
     * the step of its move: a record that carries it keeps waiting for the
     * operator, and it is never dispatched. A record whose reason is
     * already the marked one is not written again.
     */
    markUnresolved(id, reason, decidedAt = Date.now()) {
        const handoff = this.read(id);
        if (!handoff)
            return undefined;
        if (handoff.unresolved?.reason === reason)
            return handoff;
        const marked = {
            ...handoff,
            unresolved: { reason, decidedAt },
        };
        this.retain(marked);
        return marked;
    }
    /**
     * Remove the marker of an unresolved handoff.
     *
     * The copies of the handoff agree again, or the work left the state
     * that was unknown: the marker is gone, and the record is dispatched
     * by the rules that hold it. A record that carries no marker is not
     * written again.
     */
    clearUnresolved(id) {
        const handoff = this.read(id);
        if (!handoff)
            return undefined;
        if (!handoff.unresolved)
            return handoff;
        const { unresolved: _unresolved, ...rest } = handoff;
        this.retain(rest);
        return rest;
    }
    /**
     * Write the durable record of the move of a handoff.
     *
     * The record names the copy that the work moves from, the place that
     * the work moves to and the step of the move. A handoff that is gone
     * moves nothing.
     *
     * The step of a move never moves backwards: a move that continues keeps
     * the strongest step it has, so a writer that names an older step
     * cannot unprove a step that was proven. A move that names other ends
     * is a new move, and it takes the step the caller names.
     */
    setMove(id, move) {
        const handoff = this.read(id);
        if (!handoff)
            return undefined;
        const existing = handoff.move;
        const step = existing && sameMoveEnds(existing, move)
            ? strongestStep(existing.step, move.step)
            : move.step;
        const moved = { ...handoff, move: { ...move, step } };
        this.retain(moved);
        return moved;
    }
    /**
     * Advance the durable step of the move of a handoff.
     *
     * The step only moves forward. A step that goes back would make a
     * record dispatchable that was not proven to be safe, so it is ignored
     * and the record keeps the step it has.
     */
    advanceMove(id, step) {
        const handoff = this.read(id);
        if (!handoff)
            return undefined;
        const move = handoff.move;
        if (!move)
            return handoff;
        if (moveStepRank(step) <= moveStepRank(move.step))
            return handoff;
        const advanced = {
            ...handoff,
            move: { ...move, step },
        };
        this.retain(advanced);
        return advanced;
    }
    /**
     * Finish the move of a handoff.
     *
     * The marker of the move is removed and the durable record of the move
     * is written in one write, so a round that reads the record either sees
     * a move in flight or sees a finished move, never a state in between.
     * The step that is written is the last durable step of the move, and it
     * never moves backwards: a step that was proven is not unproven by the
     * completion of the move.
     */
    completeMove(id, step) {
        const handoff = this.read(id);
        if (!handoff)
            return undefined;
        const move = moveOf(handoff);
        if (!move)
            return handoff;
        const { migration: _migration, unresolved: _unresolved, ...rest } = handoff;
        const finished = {
            ...rest,
            move: { ...move, step: strongestStep(move.step, step) },
        };
        this.retain(finished);
        return finished;
    }
    /**
     * Finish the move of a handoff.
     *
     * The marker of the move is removed once the copy that waited in the
     * mailbox is gone: a record without the marker may be dispatched, and
     * a record that carries it is never dispatched. The durable record of
     * the move is written in the same write, so the record names the last
     * durable step of the move once the move is done.
     */
    clearMigration(id, step = "copy-invalidated") {
        return this.completeMove(id, step);
    }
    /**
     * Release the hold of a retained handoff.
     *
     * The human releases the hold: the handoff waits for a recipient once
     * more. The release is recorded, so a rebind hands the handoff over
     * even to a receiver whose own manual mode is on. A handoff that is
     * gone releases nothing.
     */
    releaseHold(id) {
        const handoff = this.read(id);
        if (!handoff)
            return undefined;
        const released = { ...handoff, held: false };
        this.retain(released);
        return released;
    }
    /**
     * Remove the handoffs that expired.
     */
    prune(now = Date.now()) {
        let removed = 0;
        for (const handoff of this.list()) {
            if (handoff.expiresAt > now)
                continue;
            const file = storePath(this.directory, `${handoff.id}.json`);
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
     * Read one handoff.
     */
    read(id) {
        // An identity that is not a name names no record of this store.
        const file = storePath(this.directory, `${id}.json`);
        if (!file)
            return undefined;
        try {
            const parsed = JSON.parse(readFileSync(file, "utf8"));
            return isPendingHandoff(parsed) ? parsed : undefined;
        }
        catch {
            return undefined;
        }
    }
    /**
     * The record of this store under an identity, with its state named.
     *
     * A record that is there and cannot be decoded is not a record that is
     * gone: the state of the work it names is unknown, and a caller that
     * reads it as absent would hand the work over a second time. The
     * lookup tells the three states apart, so a caller can tell a proven
     * absence from an unknown state.
     */
    lookup(id) {
        // An identity that is not a name names no record of this store.
        const file = storePath(this.directory, `${id}.json`);
        if (!file) {
            return {
                outcome: "unreadable",
                reason: "the identity of the handoff is not a name",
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
                reason: `the handoff could not be read (${code ?? "an unknown error"})`,
            };
        }
        let parsed;
        try {
            parsed = JSON.parse(raw);
        }
        catch {
            return {
                outcome: "unreadable",
                reason: "the handoff is not valid JSON",
            };
        }
        if (!isPendingHandoff(parsed)) {
            return {
                outcome: "unreadable",
                reason: "the handoff does not carry the shape of a retained handoff",
            };
        }
        return { outcome: "found", handoff: parsed };
    }
}
/**
 * The move of the work of a handoff.
 *
 * A record that carries the legacy marker of a move is a move that is in
 * flight: the copy that the work moves from waits in the mailbox that the
 * marker names, and the step of that move is "copy-pending", because
 * nothing durable was written about it. The marker is read as a move, so a
 * record of an earlier version is resumed like a record of this one.
 */
export function moveOf(handoff) {
    if (handoff.move)
        return handoff.move;
    const marker = handoff.migration;
    if (!marker)
        return undefined;
    if (typeof marker.agentId !== "string")
        return undefined;
    if (typeof marker.messageId !== "string")
        return undefined;
    return {
        source: {
            kind: "mailbox",
            agentId: marker.agentId,
            messageId: marker.messageId,
        },
        destination: { kind: "store" },
        step: "copy-pending",
    };
}
/**
 * Whether the move of the work of a handoff is not finished.
 *
 * A record whose move is not finished is never dispatched: the copy that
 * the work moves from may still own the work.
 */
export function isMoveUnfinished(handoff) {
    if (handoff.migration)
        return true;
    const move = handoff.move;
    if (!move)
        return false;
    return move.step === "copy-pending";
}
/**
 * The order of the durable steps of a move.
 *
 * The step only moves forward: a record that was proven to be safe is
 * never unproven.
 */
function moveStepRank(step) {
    switch (step) {
        case "copy-pending":
            return 0;
        case "copy-invalidated":
            return 1;
        case "published":
            return 2;
    }
}
/**
 * The strongest of two durable steps of a move.
 *
 * The store owns the rule: a step that was proven is never unproven by a
 * writer that names an older step.
 */
function strongestStep(current, named) {
    return moveStepRank(named) > moveStepRank(current) ? named : current;
}
/**
 * Do two moves of the work end at the same places?
 *
 * A move that continues has the same ends, and it keeps the step it has.
 * A move that names other ends is a new move of the work, and it starts
 * where the caller says it starts.
 */
function sameMoveEnds(left, right) {
    return (sameEndpoint(left.source, right.source) &&
        sameEndpoint(left.destination, right.destination));
}
/**
 * Do two ends of a move name the same place?
 */
function sameEndpoint(left, right) {
    if (left.kind === "store" || right.kind === "store") {
        return left.kind === "store" && right.kind === "store";
    }
    return (left.agentId === right.agentId && left.messageId === right.messageId);
}
/**
 * Whether a value is the durable record of a move.
 */
function isHandoffMove(value) {
    if (typeof value !== "object" || value === null)
        return false;
    const candidate = value;
    if (!isHandoffMoveEndpoint(candidate.source))
        return false;
    if (!isHandoffMoveEndpoint(candidate.destination))
        return false;
    return (candidate.step === "copy-pending" ||
        candidate.step === "copy-invalidated" ||
        candidate.step === "published");
}
/**
 * Whether a value is one end of a move.
 */
function isHandoffMoveEndpoint(value) {
    if (typeof value !== "object" || value === null)
        return false;
    const candidate = value;
    if (candidate.kind === "store")
        return true;
    return (candidate.kind === "mailbox" &&
        typeof candidate.agentId === "string" &&
        typeof candidate.messageId === "string");
}
/**
 * Whether a value is a retained handoff.
 */
function isPendingHandoff(value) {
    if (typeof value !== "object" || value === null)
        return false;
    const candidate = value;
    if (typeof candidate.id !== "string" ||
        typeof candidate.correlationId !== "string" ||
        typeof candidate.workspace !== "string" ||
        typeof candidate.state !== "string" ||
        typeof candidate.createdAt !== "number" ||
        typeof candidate.expiresAt !== "number") {
        return false;
    }
    // A record that carries a move that cannot be decoded is a record that
    // cannot be read: the state of the work it names is unknown, and a
    // caller that reads it as absent hands the work over a second time.
    if (candidate.move !== undefined && !isHandoffMove(candidate.move)) {
        return false;
    }
    return true;
}
/**
 * The handoffs of a workspace that wait for a recipient.
 */
export function awaitingInWorkspace(store, workspace, now = Date.now()) {
    const target = canonicalizePath(workspace);
    return store
        .awaiting(now)
        .filter((handoff) => canonicalizePath(handoff.workspace) === target);
}
//# sourceMappingURL=retention.js.map