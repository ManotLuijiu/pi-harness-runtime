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

import {
	mkdirSync,
	readFileSync,
	readdirSync,
	renameSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { AgentRegistration } from "./registry.js";
import type { PlanHandoffReplyRef, PlanHandoffScope } from "./message.js";
import { isStoreName, storePath } from "./mailbox.js";
import { acquireLock, LOCK_TIMEOUT_MS, type LockLease } from "./lock.js";
import { canonicalizePath } from "./workspace.js";

/**
 * How long a retained handoff waits for a recipient.
 */
export const DEFAULT_HANDOFF_RETENTION_MS = 7 * 24 * 60 * 60 * 1_000;

/**
 * The state of a retained handoff.
 */
export type HandoffState = "awaiting-recipient" | "claimed" | "cancelled";

/**
 * Who cancelled a handoff.
 *
 * - "user": the user cancelled the work. The cancellation is final.
 * - "move": the move of the work took it away, because the mailbox that
 *   held it owns the work (a session that took it, a delivery that was
 *   acknowledged or a recipient that still runs).
 */
export type HandoffCancelReason = "user" | "move";

/**
 * The last durable step of a move of the work of a handoff.
 *
 * - "copy-pending": the copy that the work moves from is not proven to be
 *   gone. The record does not own the work yet, and it is never dispatched.
 * - "copy-invalidated": the copy that the work moves from does not own the
 *   work any more. It was invalidated under the guard of the mailbox, it is
 *   gone, or it released the work: the record owns the work.
 * - "published": the work was published into the mailbox of the destination.
 */
export type HandoffMoveStep = "copy-pending" | "copy-invalidated" | "published";

/**
 * One end of a move of the work of a handoff.
 *
 * The store of the retained handoffs is one end, and the mailbox of an
 * instance of the deployment is the other.
 */
export type HandoffMoveEndpoint =
	| { kind: "store" }
	| { kind: "mailbox"; agentId: string; messageId: string };

/**
 * The durable record of a move of the work of a handoff.
 *
 * The record names the copy that the work moves from, the place that the
 * work moves to and the last durable step of the move, so a round that
 * starts after a restart knows what is proven and what is not.
 */
export interface HandoffMove {
	/** The end that the work moves from. */
	source: HandoffMoveEndpoint;
	/** The end that the work moves to. */
	destination: HandoffMoveEndpoint;
	/** The last durable step of the move. */
	step: HandoffMoveStep;
}

/**
 * A handoff that waits for its recipient.
 */
export interface PendingHandoff {
	/** The identity of the message. */
	id: string;
	/** The correlation id of the exchange. */
	correlationId: string;
	/** The canonical workspace the handoff belongs to. */
	workspace: string;
	/** The agent id the handoff was addressed to, when one was chosen. */
	requestedAgentId?: string;
	/** The session the handoff was addressed to, when one was chosen. */
	requestedSessionId?: string;
	/** The state of the handoff. */
	state: HandoffState;
	/** When the handoff was retained. */
	createdAt: number;
	/** When the handoff expires. */
	expiresAt: number;
	/** The summary of the plan, for the user. */
	summary: string;
	/** The path of the plan, when it is a file. */
	reference?: string;
	/**
	 * The sender of the handoff.
	 *
	 * The sender survives the retention: a handoff that waits for an
	 * instance keeps the hand it came from, so the receiver of the plan
	 * knows who sent it.
	 */
	sender?: {
		agentId: string;
		sessionId: string;
		label?: string;
	};
	/**
	 * The intent of the handoff.
	 *
	 * The intent survives the retention: a plan that waits for an instance
	 * keeps what it asked for, so it is never delivered as another kind of
	 * work than the one that was published.
	 */
	action?: "inform" | "review" | "implement";
	/** The revision of the plan, so a rebind delivers the same revision. */
	revision?: string;
	/** The hash of the plan, so a rebind delivers the same content. */
	hash?: string;
	/** The plan itself, when it is small enough to travel in the message. */
	payload?: string;
	/**
	 * The hold of the handoff.
	 *
	 * A handoff that the human holds stays held when it is rebound: the
	 * hold belongs to the handoff and not to the moment of the retention.
	 */
	held?: boolean;
	/**
	 * Where the reply of the handoff goes.
	 *
	 * The address survives the retention: a handoff that waits for an
	 * instance keeps the address of its reply, so a rebind delivers a
	 * message whose reply can still go back to the side that asked.
	 */
	replyRef?: PlanHandoffReplyRef;
	/**
	 * The scope the action is authorized for.
	 *
	 * The scope survives the retention: a plan that waits for an instance
	 * keeps the paths it may touch, so a rebind never widens the scope of
	 * the work it delivers.
	 */
	scope?: PlanHandoffScope;
	/**
	 * The move of the work that is not finished.
	 *
	 * A handoff that returns from a mailbox into the store of the retained
	 * handoffs moves in two steps: the durable record is written first
	 * and the copy that waits in the mailbox is invalidated afterwards.
	 * The marker names the copy that is still there and the mailbox that
	 * holds it, so a round that finds the marker finishes the move
	 * instead of handing the work over a second time, and a record that
	 * carries it is never dispatched.
	 */
	migration?: { messageId: string; agentId: string };
	/**
	 * The durable record of the move of the work.
	 *
	 * The record names the copy that the work moves from, the place that
	 * the work moves to and the last durable step of the move. A record
	 * whose move is not finished is never dispatched, so the old path and
	 * the new path never own the work at the same time. The record survives
	 * the completion of the move, so the state of the work is named after
	 * the move is done.
	 */
	move?: HandoffMove;
	/**
	 * Who cancelled the handoff.
	 *
	 * The reason is kept, so a report names the decision that ended the
	 * work instead of naming the user for every cancellation.
	 */
	cancelledBy?: HandoffCancelReason;
	/**
	 * The instance a handoff was claimed for.
	 *
	 * The claim names the destination of the handoff with the generation
	 * of its session: a restart of the session raises the generation, so
	 * a claim of an earlier generation names a run that is gone. The claim
	 * is what a round that starts after an interrupted publication reads:
	 * it names the mailbox the publication was headed for, so the round
	 * can tell whether the publication happened.
	 */
	claim?: {
		agentId: string;
		sessionId: string;
		generation: number;
		claimedAt: number;
	};
	/**
	 * The disagreement of the copies of the handoff.
	 *
	 * A copy that belongs to another exchange says nothing about this
	 * work, and a copy that names no reason of its cancellation is not a
	 * proven tombstone of a move. Both records are preserved in that case,
	 * and this marker names the reason, so the operator sees which copy
	 * disagrees and decides which one owns the work.
	 *
	 * The marker never changes the state of the record, and a record that
	 * carries it is never dispatched: a handoff whose ownership is unknown
	 * is not handed over.
	 */
	unresolved?: {
		/** Why the copies of the handoff disagree. */
		reason: string;
		/** When the disagreement was noticed. */
		decidedAt: number;
	};
}

/**
 * The state of a record of the store of the retained handoffs.
 *
 * A record that is there and cannot be decoded is not a record that is
 * gone: the state of the work it names is unknown, and a caller that
 * reads it as absent hands the work over a second time.
 */
export type PendingHandoffLookup =
	PendingHandoffFound | PendingHandoffAbsent | PendingHandoffUnreadable;

/**
 * The record is there and it was decoded.
 */
export interface PendingHandoffFound {
	/** The outcome of the lookup. */
	outcome: "found";
	/** The record of the store. */
	handoff: PendingHandoff;
}

/**
 * The store holds no record under this identity.
 */
export interface PendingHandoffAbsent {
	/** The outcome of the lookup. */
	outcome: "absent";
}

/**
 * The record is there and it cannot be decoded.
 */
export interface PendingHandoffUnreadable {
	/** The outcome of the lookup. */
	outcome: "unreadable";
	/** Why the record cannot be read. */
	reason: string;
}

/**
 * The store of the retained handoffs.
 *
 * Every handoff owns one file of the store, so two senders never overwrite
 * each other. The write of a file is atomic.
 */
export class PendingHandoffStore {
	private readonly directory: string;
	private readonly retentionMs: number;
	/**
	 * The longest a mutation waits for the lock of the store.
	 */
	private readonly lockTimeoutMs: number;
	/**
	 * The seam of the regression of the ownership of the lock.
	 *
	 * The seam runs right before a record is written, so a test can take
	 * the lock away and see that the mutation refuses to write.
	 */
	private readonly beforeWrite?: (id: string) => void;

	constructor(
		directory: string,
		options: {
			retentionMs?: number;
			/**
			 * The longest a mutation waits for the lock of the store.
			 *
			 * The wait is the same for every store of a deployment: a
			 * process that holds the lock for longer than the wait is a
			 * process that runs, and its lock is never taken away from it.
			 * The value is an option so that the behaviour can be tested
			 * without waiting for the whole wait.
			 */
			lockTimeoutMs?: number;
			/**
			 * The seam of the regression of the ownership of the lock.
			 *
			 * The seam runs right before a record is written, so a test
			 * can take the lock away and see that the mutation refuses to
			 * write.
			 */
			beforeWrite?: (id: string) => void;
		} = {},
	) {
		this.directory = directory;
		this.retentionMs = options.retentionMs ?? DEFAULT_HANDOFF_RETENTION_MS;
		this.lockTimeoutMs = options.lockTimeoutMs ?? LOCK_TIMEOUT_MS;
		this.beforeWrite = options.beforeWrite;
	}

	/**
	 * The retained handoffs, expired ones included.
	 */
	list(): PendingHandoff[] {
		let names: string[];
		try {
			names = readdirSync(this.directory);
		} catch {
			return [];
		}
		const handoffs: PendingHandoff[] = [];
		for (const name of names) {
			if (!name.endsWith(".json")) continue;
			try {
				const parsed: unknown = JSON.parse(
					readFileSync(join(this.directory, name), "utf8"),
				);
				if (!isPendingHandoff(parsed)) continue;
				handoffs.push(parsed);
			} catch {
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
	unreadableIds(): string[] {
		let names: string[];
		try {
			names = readdirSync(this.directory);
		} catch {
			return [];
		}
		const ids: string[] = [];
		for (const name of names) {
			if (!name.endsWith(".json")) continue;
			const id = name.slice(0, -".json".length);
			if (!isStoreName(id)) continue;
			if (this.lookup(id).outcome === "unreadable") ids.push(id);
		}
		return ids.sort();
	}

	/**
	 * The handoffs that wait for a recipient and did not expire.
	 */
	awaiting(now: number = Date.now()): PendingHandoff[] {
		return this.list().filter(
			(handoff) =>
				handoff.state === "awaiting-recipient" && handoff.expiresAt > now,
		);
	}

	/**
	 * Retain a handoff.
	 *
	 * The write takes the lock of the store, so a record that is written
	 * here never overwrites a record that another process wrote while it
	 * was reading.
	 */
	retain(handoff: PendingHandoff): void {
		this.transition((lease) => {
			this.write(handoff, lease);
		});
	}

	/**
	 * Write one record of the store.
	 *
	 * The store holds a name, never a path: an identity that carries a
	 * separator would write a record that cannot be read again, and it
	 * would write it outside the store.
	 *
	 * The ownership of the lock is checked right before the write: the
	 * lock can be taken away while the mutation runs, and a writer whose
	 * lock was taken away must not change the store.
	 */
	private write(handoff: PendingHandoff, lease: LockLease): void {
		const target = storePath(this.directory, `${handoff.id}.json`);
		if (!target) {
			throw new Error(
				"the handoff carries an identity that is not a name: it cannot be written into the store",
			);
		}
		mkdirSync(this.directory, { recursive: true });
		const temporary = `${target}.${process.pid}.tmp`;
		writeFileSync(temporary, `${JSON.stringify(handoff, null, 2)}\n`, {
			mode: 0o600,
		});
		try {
			this.beforeWrite?.(handoff.id);
			lease.assertHeld();
			renameSync(temporary, target);
		} catch (error) {
			try {
				unlinkSync(temporary);
			} catch {
				// The temporary file is gone already.
			}
			throw error;
		}
	}

	/**
	 * Run a change of the store under the lock of the store.
	 *
	 * The store of a deployment is shared by the processes of that
	 * deployment: the receiver claims a handoff while a move of the work
	 * cancels it. The lock serializes the changes, so a decision that
	 * arrives while a change runs is never lost: the change reads the
	 * state that the other change wrote, and it keeps it.
	 *
	 * The lease that carries the ownership of the lock is handed to the
	 * change: a change whose lock was taken over refuses to write, so a
	 * writer that lost the lock never changes the store.
	 */
	private transition<T>(fn: (lease: LockLease) => T): T {
		const lease = acquireLock(this.directory, {
			timeoutMs: this.lockTimeoutMs,
			label: "store",
		});
		try {
			return fn(lease);
		} finally {
			lease.release();
		}
	}

	/**
	 * Retain a handoff with the expiry of the store.
	 *
	 * The caller names the handoff and the store names its expiry: the
	 * retention of the deployment is one number, and it is not written
	 * twice in two callers.
	 */
	retainWithExpiry(
		handoff: Omit<PendingHandoff, "expiresAt">,
		now: number = Date.now(),
	): PendingHandoff {
		const retained: PendingHandoff = {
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
	claim(id: string, registration: AgentRegistration, now: number = Date.now()): PendingHandoff | undefined {
		return this.transition((lease) => {
			const handoff = this.read(id);
			if (!handoff) return undefined;
			if (handoff.state !== "awaiting-recipient") return undefined;
			if (handoff.expiresAt <= now) return undefined;
			const claimed: PendingHandoff = {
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
			this.write(claimed, lease);
			return claimed;
		});
	}

	/**
	 * Release the claim of a handoff.
	 *
	 * A claim that was made for an instance that runs no more is
	 * released: the handoff waits for a recipient once more, and the
	 * routing starts again. The identity of the work, its exchange and
	 * its hold survive the release: only the destination is given up.
	 */
	releaseClaim(id: string): PendingHandoff | undefined {
		return this.transition((lease) => {
			const handoff = this.read(id);
			if (!handoff) return undefined;
			if (handoff.state !== "claimed") return handoff;
			const { claim: _claim, ...rest } = handoff;
			const {
				requestedAgentId: _agentId,
				requestedSessionId: _sessionId,
				...withoutDestination
			} = rest;
			const released: PendingHandoff = {
				...withoutDestination,
				state: "awaiting-recipient",
			};
			this.write(released, lease);
			return released;
		});
	}

	/**
	 * Cancel a retained handoff.
	 *
	 * A cancelled handoff is final: the move that was in flight is gone
	 * with it, so no round finishes that move later.
	 */
	cancel(id: string, reason: HandoffCancelReason = "user"): boolean {
		return this.transition((lease) => {
			const handoff = this.read(id);
			if (!handoff) return false;
			const {
				migration: _migration,
				move: _move,
				unresolved: _unresolved,
				...rest
			} = handoff;
			this.write(
				{ ...rest, state: "cancelled", cancelledBy: reason },
				lease,
			);
			return true;
		});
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
	markUnresolved(
		id: string,
		reason: string,
		decidedAt: number = Date.now(),
	): PendingHandoff | undefined {
		return this.transition((lease) => {
			const handoff = this.read(id);
			if (!handoff) return undefined;
			if (handoff.unresolved?.reason === reason) return handoff;
			const marked: PendingHandoff = {
				...handoff,
				unresolved: { reason, decidedAt },
			};
			this.write(marked, lease);
			return marked;
		});
	}

	/**
	 * Remove the marker of an unresolved handoff.
	 *
	 * The copies of the handoff agree again, or the work left the state
	 * that was unknown: the marker is gone, and the record is dispatched
	 * by the rules that hold it. A record that carries no marker is not
	 * written again.
	 */
	clearUnresolved(id: string): PendingHandoff | undefined {
		return this.transition((lease) => {
			const handoff = this.read(id);
			if (!handoff) return undefined;
			if (!handoff.unresolved) return handoff;
			const { unresolved: _unresolved, ...rest } = handoff;
			this.write(rest, lease);
			return rest;
		});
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
	setMove(id: string, move: HandoffMove): PendingHandoff | undefined {
		return this.transition((lease) => {
			const handoff = this.read(id);
			if (!handoff) return undefined;
			const existing = handoff.move;
			const step =
				existing && sameMoveEnds(existing, move)
					? strongestStep(existing.step, move.step)
					: move.step;
			const moved: PendingHandoff = { ...handoff, move: { ...move, step } };
			this.write(moved, lease);
			return moved;
		});
	}

	/**
	 * Advance the durable step of the move of a handoff.
	 *
	 * The step only moves forward. A step that goes back would make a
	 * record dispatchable that was not proven to be safe, so it is ignored
	 * and the record keeps the step it has.
	 */
	advanceMove(
		id: string,
		step: HandoffMoveStep,
	): PendingHandoff | undefined {
		return this.transition((lease) => {
			const handoff = this.read(id);
			if (!handoff) return undefined;
			const move = handoff.move;
			if (!move) return handoff;
			if (moveStepRank(step) <= moveStepRank(move.step)) return handoff;
			const advanced: PendingHandoff = {
				...handoff,
				move: { ...move, step },
			};
			this.write(advanced, lease);
			return advanced;
		});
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
	completeMove(
		id: string,
		step: HandoffMoveStep,
	): PendingHandoff | undefined {
		return this.transition((lease) => {
			const handoff = this.read(id);
			if (!handoff) return undefined;
			const move = moveOf(handoff);
			if (!move) return handoff;
			const {
				migration: _migration,
				unresolved: _unresolved,
				...rest
			} = handoff;
			const finished: PendingHandoff = {
				...rest,
				move: { ...move, step: strongestStep(move.step, step) },
			};
			this.write(finished, lease);
			return finished;
		});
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
	clearMigration(
		id: string,
		step: HandoffMoveStep = "copy-invalidated",
	): PendingHandoff | undefined {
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
	releaseHold(id: string): PendingHandoff | undefined {
		return this.transition((lease) => {
			const handoff = this.read(id);
			if (!handoff) return undefined;
			const released: PendingHandoff = { ...handoff, held: false };
			this.write(released, lease);
			return released;
		});
	}

	/**
	 * Remove the handoffs that expired.
	 */
	prune(now: number = Date.now()): number {
		return this.transition((lease) => {
			let removed = 0;
			for (const handoff of this.list()) {
				if (handoff.expiresAt > now) continue;
				// The proof of a move stays: a claimed record, a record
				// that carries the marker of an earlier version and a record
				// whose move waits for the copy to be invalidated are the
				// evidence that the copy of the mailbox does not own the
				// work any more.
				if (handoff.state === "claimed") continue;
				if (isMoveUnfinished(handoff)) continue;
				const file = storePath(this.directory, `${handoff.id}.json`);
				if (!file) continue;
				try {
					// The ownership of the lock is checked right before the
					// removal: a prune whose lock was taken over removes
					// nothing.
					lease.assertHeld();
					unlinkSync(file);
					removed += 1;
				} catch {
					continue;
				}
			}
			return removed;
		});
	}

	/**
	 * Read one handoff.
	 */
	read(id: string): PendingHandoff | undefined {
		// An identity that is not a name names no record of this store.
		const file = storePath(this.directory, `${id}.json`);
		if (!file) return undefined;
		try {
			const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
			return isPendingHandoff(parsed) ? parsed : undefined;
		} catch {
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
	lookup(id: string): PendingHandoffLookup {
		// An identity that is not a name names no record of this store.
		const file = storePath(this.directory, `${id}.json`);
		if (!file) {
			return {
				outcome: "unreadable",
				reason: "the identity of the handoff is not a name",
			};
		}
		let raw: string;
		try {
			raw = readFileSync(file, "utf8");
		} catch (error) {
			const code = (error as NodeJS.ErrnoException | undefined)?.code;
			if (code === "ENOENT") return { outcome: "absent" };
			return {
				outcome: "unreadable",
				reason: `the handoff could not be read (${code ?? "an unknown error"})`,
			};
		}
		let parsed: unknown;
		try {
			parsed = JSON.parse(raw);
		} catch {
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
export function moveOf(handoff: PendingHandoff): HandoffMove | undefined {
	if (handoff.move) return handoff.move;
	const marker = handoff.migration as
		| { messageId?: unknown; agentId?: unknown }
		| undefined;
	if (!marker) return undefined;
	if (typeof marker.agentId !== "string") return undefined;
	if (typeof marker.messageId !== "string") return undefined;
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
export function isMoveUnfinished(handoff: PendingHandoff): boolean {
	if (handoff.migration) return true;
	const move = handoff.move;
	if (!move) return false;
	return move.step === "copy-pending";
}

/**
 * The order of the durable steps of a move.
 *
 * The step only moves forward: a record that was proven to be safe is
 * never unproven.
 */
function moveStepRank(step: HandoffMoveStep): number {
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
function strongestStep(
	current: HandoffMoveStep,
	named: HandoffMoveStep,
): HandoffMoveStep {
	return moveStepRank(named) > moveStepRank(current) ? named : current;
}

/**
 * Do two moves of the work end at the same places?
 *
 * A move that continues has the same ends, and it keeps the step it has.
 * A move that names other ends is a new move of the work, and it starts
 * where the caller says it starts.
 */
function sameMoveEnds(left: HandoffMove, right: HandoffMove): boolean {
	return (
		sameEndpoint(left.source, right.source) &&
		sameEndpoint(left.destination, right.destination)
	);
}

/**
 * Do two ends of a move name the same place?
 */
function sameEndpoint(
	left: HandoffMoveEndpoint,
	right: HandoffMoveEndpoint,
): boolean {
	if (left.kind === "store" || right.kind === "store") {
		return left.kind === "store" && right.kind === "store";
	}
	return (
		left.agentId === right.agentId && left.messageId === right.messageId
	);
}

/**
 * Whether a value is the durable record of a move.
 */
function isHandoffMove(value: unknown): value is HandoffMove {
	if (typeof value !== "object" || value === null) return false;
	const candidate = value as Partial<HandoffMove>;
	if (!isHandoffMoveEndpoint(candidate.source)) return false;
	if (!isHandoffMoveEndpoint(candidate.destination)) return false;
	return (
		candidate.step === "copy-pending" ||
		candidate.step === "copy-invalidated" ||
		candidate.step === "published"
	);
}

/**
 * Whether a value is one end of a move.
 */
function isHandoffMoveEndpoint(value: unknown): value is HandoffMoveEndpoint {
	if (typeof value !== "object" || value === null) return false;
	const candidate = value as {
		kind?: unknown;
		agentId?: unknown;
		messageId?: unknown;
	};
	if (candidate.kind === "store") return true;
	return (
		candidate.kind === "mailbox" &&
		typeof candidate.agentId === "string" &&
		typeof candidate.messageId === "string"
	);
}

/**
 * Whether a value is a retained handoff.
 */
function isPendingHandoff(value: unknown): value is PendingHandoff {
	if (typeof value !== "object" || value === null) return false;
	const candidate = value as Partial<PendingHandoff>;
	if (
		typeof candidate.id !== "string" ||
		typeof candidate.correlationId !== "string" ||
		typeof candidate.workspace !== "string" ||
		typeof candidate.state !== "string" ||
		typeof candidate.createdAt !== "number" ||
		typeof candidate.expiresAt !== "number"
	) {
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
export function awaitingInWorkspace(
	store: PendingHandoffStore,
	workspace: string,
	now: number = Date.now(),
): PendingHandoff[] {
	const target = canonicalizePath(workspace);
	return store
		.awaiting(now)
		.filter((handoff) => canonicalizePath(handoff.workspace) === target);
}
