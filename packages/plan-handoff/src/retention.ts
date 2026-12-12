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
import type { PlanHandoffScope } from "./message.js";
import { isStoreName, storePath } from "./mailbox.js";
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

	constructor(
		directory: string,
		options: { retentionMs?: number } = {},
	) {
		this.directory = directory;
		this.retentionMs = options.retentionMs ?? DEFAULT_HANDOFF_RETENTION_MS;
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
	 */
	retain(handoff: PendingHandoff): void {
		// The store holds a name, never a path: an identity that carries a
		// separator would write a record that cannot be read again, and it
		// would write it outside the store.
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
		renameSync(temporary, target);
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
	releaseClaim(id: string): PendingHandoff | undefined {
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
		this.retain(released);
		return released;
	}

	/**
	 * Cancel a retained handoff.
	 *
	 * A cancelled handoff is final: the move that was in flight is gone
	 * with it, so no round finishes that move later.
	 */
	cancel(id: string): boolean {
		const handoff = this.read(id);
		if (!handoff) return false;
		const { migration: _migration, ...rest } = handoff;
		this.retain({ ...rest, state: "cancelled" });
		return true;
	}

	/**
	 * Finish the move of a handoff.
	 *
	 * The marker of the move is removed once the copy that waited in the
	 * mailbox is gone: a record without the marker may be dispatched, and
	 * a record that carries it is never dispatched.
	 */
	clearMigration(id: string): PendingHandoff | undefined {
		const handoff = this.read(id);
		if (!handoff) return undefined;
		if (!handoff.migration) return handoff;
		const { migration: _migration, ...rest } = handoff;
		const cleared: PendingHandoff = { ...rest };
		this.retain(cleared);
		return cleared;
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
		const handoff = this.read(id);
		if (!handoff) return undefined;
		const released: PendingHandoff = { ...handoff, held: false };
		this.retain(released);
		return released;
	}

	/**
	 * Remove the handoffs that expired.
	 */
	prune(now: number = Date.now()): number {
		let removed = 0;
		for (const handoff of this.list()) {
			if (handoff.expiresAt > now) continue;
			const file = storePath(this.directory, `${handoff.id}.json`);
			if (!file) continue;
			try {
				unlinkSync(file);
				removed += 1;
			} catch {
				continue;
			}
		}
		return removed;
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
 * Whether a value is a retained handoff.
 */
function isPendingHandoff(value: unknown): value is PendingHandoff {
	if (typeof value !== "object" || value === null) return false;
	const candidate = value as Partial<PendingHandoff>;
	return (
		typeof candidate.id === "string" &&
		typeof candidate.correlationId === "string" &&
		typeof candidate.workspace === "string" &&
		typeof candidate.state === "string" &&
		typeof candidate.createdAt === "number" &&
		typeof candidate.expiresAt === "number"
	);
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
