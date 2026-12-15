/**
 * The blackboard of the handoffs.
 *
 * A handoff leaves one agent and waits for another. The session that
 * receives it may restart, lose its context or be compacted, and the work
 * that it did is then only as good as the notes it left. The blackboard
 * is where those notes live: the facts that were verified and the work
 * items that are open, each of them attributed to the agent that recorded
 * it.
 *
 * The design follows the blackboard of ARTEX. There, an exploration holds
 * nodes of different kinds and a linked task reads the context of its
 * source tasks. Here, a handoff holds the entries and a handoff that
 * continues the work of another handoff reads the entries of its source
 * handoffs.
 *
 * The rules of the inheritance are the rules of ARTEX:
 *
 * - The sources are resolved when they are read, so a source that is gone
 *   leaves no stale context behind.
 * - The sources of a source are never expanded. The context of a handoff
 *   is one level deep.
 * - An inherited entry carries the source it comes from, so a reader can
 *   keep it read-only and show its provenance.
 * - A fact of a source is always inherited. A work item of a source is
 *   inherited only when it is terminal: the work that still runs in
 *   another agent is not a fact about this handoff.
 * - The limit holds per board, so one large source cannot hide the
 *   context of another source.
 *
 * The store holds nothing but the notes of the work. It never holds a
 * transcript, a key or a cookie.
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
import { isStoreName, storePath } from "./mailbox.js";
import { acquireLock, LOCK_TIMEOUT_MS, type LockLease } from "./lock.js";
import type { HandoffReply } from "./mailbox.js";

/**
 * The version of the shape of an entry.
 */
export const BLACKBOARD_SCHEMA_VERSION = 1;

/**
 * The longest text an entry may carry.
 *
 * The text of an entry is a note, not a transcript: a note that does not
 * fit is a note that was written wrong.
 */
export const BLACKBOARD_MAX_TEXT = 2000;

/**
 * The longest text the projection shows.
 *
 * The projection is read by a model and by a human: the whole note is
 * kept on the board, the read shows enough of it to be useful.
 */
export const BLACKBOARD_MAX_SUMMARY = 500;

/**
 * The number of entries a board may hold.
 *
 * The board is a summary of a piece of work, not a log: a board that
 * reached its bound refuses new entries instead of growing without end.
 */
export const BLACKBOARD_MAX_ENTRIES = 200;

/**
 * The number of source handoffs a handoff may name.
 */
export const BLACKBOARD_MAX_SOURCES = 16;

/**
 * The number of entries one board contributes to a read.
 */
export const BLACKBOARD_DEFAULT_LIMIT = 20;

/**
 * The kind of an entry of the blackboard.
 *
 * - "fact": something that was verified. It is either confirmed or
 *   dismissed, and it never waits for anything.
 * - "work": something that still has to be done. It is open until it is
 *   done, blocked or exhausted.
 */
export type BlackboardEntryKind = "fact" | "work";

/**
 * The state of a fact.
 */
export type BlackboardFactState = "confirmed" | "dismissed";

/**
 * The state of a work item.
 */
export type BlackboardWorkState = "open" | "done" | "blocked" | "exhausted";

/**
 * The state of an entry.
 */
export type BlackboardEntryState = BlackboardFactState | BlackboardWorkState;

/**
 * What an entry is about.
 *
 * The topic is what makes a board readable: the latest entry of the topic
 * "checkpoint" is the checkpoint of the work, and the latest entry of the
 * topic "next-action" is what happens next.
 */
export type BlackboardTopic =
	| "checkpoint"
	| "next-action"
	| "blocker"
	| "evidence"
	| "note";

/**
 * The topics the entries may carry.
 */
const TOPICS: readonly BlackboardTopic[] = [
	"checkpoint",
	"next-action",
	"blocker",
	"evidence",
	"note",
];

/**
 * One entry of the blackboard.
 */
export interface BlackboardEntry {
	/** The version of the shape of the entry. */
	schemaVersion: number;
	/**
	 * The identity of the entry.
	 *
	 * The identity is stable: the same entry that is written twice is one
	 * entry, and the same identity with another content is refused.
	 */
	id: string;
	/** The handoff the entry belongs to. */
	handoffId: string;
	/** The canonical workspace the entry belongs to. */
	workspace: string;
	/** The kind of the entry. */
	kind: BlackboardEntryKind;
	/** The state of the entry. */
	state: BlackboardEntryState;
	/** What the entry is about. */
	topic: BlackboardTopic;
	/** The note itself. */
	text: string;
	/**
	 * Who recorded the entry.
	 *
	 * An entry without an actor is not a fact about the work: it is a
	 * line of text, and the board refuses it.
	 */
	actor: string;
	/** When the entry was recorded. */
	recordedAt: number;
}

/**
 * The outcome of a write.
 *
 * - "recorded": the entry is on the board.
 * - "duplicate": the entry was already there, with the same content.
 * - "id-reused": the identity is already on the board with another
 *   content, and the write was refused.
 * - "refused": the entry could not be written, and the reason says why.
 */
export type BlackboardWriteStatus =
	| "recorded"
	| "duplicate"
	| "id-reused"
	| "refused";

/**
 * Why a write was refused.
 */
export type BlackboardRefusalReason =
	| "not-a-name"
	| "not-an-entry"
	| "board-full";

/**
 * The outcome of a write of an entry.
 */
export interface BlackboardWriteResult {
	/** The outcome of the write. */
	status: BlackboardWriteStatus;
	/** Why the write was refused. */
	reason?: BlackboardRefusalReason;
	/** The entry, when the write was recorded or was a duplicate. */
	entry?: BlackboardEntry;
}

/**
 * An entry that a reader inherited from a source handoff.
 */
export interface InheritedBlackboardEntry extends BlackboardEntry {
	/** The entry is the context of another handoff. */
	inherited: true;
	/** The handoff the entry comes from. */
	sourceHandoffId: string;
}

/**
 * The entry of a board, in the form a reader sees it.
 */
export interface HandoffBoardEntry {
	/** The identity of the entry. */
	id: string;
	/** The kind of the entry. */
	kind: BlackboardEntryKind;
	/** The state of the entry. */
	state: BlackboardEntryState;
	/** What the entry is about. */
	topic: BlackboardTopic;
	/** The note, bounded. */
	text: string;
	/** Who recorded the entry. */
	actor: string;
	/** When the entry was recorded. */
	recordedAt: number;
	/** The entry is the context of another handoff. */
	inherited?: boolean;
	/** The handoff the entry comes from. */
	sourceHandoffId?: string;
}

/**
 * The version of the projection of a board.
 */
export const HANDOFF_BOARD_VERSION = 1;

/**
 * The board of one handoff.
 */
export interface HandoffBoard {
	/** The version of the shape of the board. */
	version: number;
	/** The handoff the board belongs to. */
	handoffId: string;
	/** The canonical workspace of the handoff. */
	workspace: string;
	/** The latest verified checkpoint of the work. */
	checkpoint?: HandoffBoardEntry;
	/** What happens next, when the work is not done. */
	nextAction?: HandoffBoardEntry;
	/** The blocker, when the work waits for a human. */
	blocker?: HandoffBoardEntry;
	/** The facts that are confirmed, newest first. */
	facts: HandoffBoardEntry[];
	/** The work items that are open, newest first. */
	work: HandoffBoardEntry[];
	/** The context that the source handoffs contributed, newest first. */
	inherited: HandoffBoardEntry[];
	/** The source handoffs of this handoff. */
	sources: string[];
	/**
	 * The sources that could not be read.
	 *
	 * A source that cannot be read is unknown, never empty: a board that
	 * hides a failure is worse than a board that names it.
	 */
	unreadable: string[];
}

/**
 * The board of a handoff, with the entries of its sources.
 */
export interface HandoffBoardRead {
	/** The entries of the handoff, newest first. */
	entries: BlackboardEntry[];
	/** The entries that the sources contributed, newest first. */
	inherited: InheritedBlackboardEntry[];
	/** The source handoffs. */
	sources: string[];
	/** The sources that could not be read. */
	unreadable: string[];
}

/**
 * Is the state of the kind?
 */
function stateFitsKind(
	kind: BlackboardEntryKind,
	state: BlackboardEntryState,
): boolean {
	if (kind === "fact") {
		return state === "confirmed" || state === "dismissed";
	}
	return (
		state === "open" ||
		state === "done" ||
		state === "blocked" ||
		state === "exhausted"
	);
}

/**
 * Is the state of a work item terminal?
 *
 * A terminal work item is a fact about the work of its source: the work
 * is done, it is blocked, or it cannot be done any more. An open work
 * item still belongs to the agent that owns it.
 */
export function isTerminalWorkState(state: BlackboardEntryState): boolean {
	return state === "done" || state === "blocked" || state === "exhausted";
}

/**
 * Is the value an entry that may be written?
 */
export function isBlackboardEntry(value: unknown): value is BlackboardEntry {
	if (typeof value !== "object" || value === null) return false;
	const candidate = value as Partial<BlackboardEntry>;
	if (
		typeof candidate.id !== "string" ||
		typeof candidate.handoffId !== "string" ||
		typeof candidate.workspace !== "string" ||
		typeof candidate.kind !== "string" ||
		typeof candidate.state !== "string" ||
		typeof candidate.topic !== "string" ||
		typeof candidate.text !== "string" ||
		typeof candidate.actor !== "string" ||
		typeof candidate.recordedAt !== "number"
	) {
		return false;
	}
	if (candidate.kind !== "fact" && candidate.kind !== "work") return false;
	if (!stateFitsKind(candidate.kind, candidate.state)) return false;
	if (!TOPICS.includes(candidate.topic)) return false;
	return true;
}

/**
 * The blackboard of the handoffs.
 *
 * Every entry owns one file, so two agents never overwrite each other,
 * and the write of a file is atomic: a reader never sees half an entry.
 */
export class BlackboardStore {
	private readonly directory: string;
	private readonly lockTimeoutMs: number;

	constructor(
		directory: string,
		options: {
			/**
			 * The longest a write waits for the lock of the board.
			 *
			 * The wait is the same for every store of a deployment: a
			 * process that holds the lock for longer than the wait is a
			 * process that runs, and its lock is never taken away from
			 * it. The value is an option so that the behaviour can be
			 * tested without waiting for the whole wait.
			 */
			lockTimeoutMs?: number;
		} = {},
	) {
		this.directory = directory;
		this.lockTimeoutMs = options.lockTimeoutMs ?? LOCK_TIMEOUT_MS;
	}

	/**
	 * The lock of a board.
	 *
	 * The lock of the package is the lock that every store of a
	 * deployment shares: a writer that waits for it never loses the
	 * work of another writer.
	 */
	private lease(directory: string): LockLease {
		return acquireLock(directory, {
			timeoutMs: this.lockTimeoutMs,
			label: "blackboard",
		});
	}

	/**
	 * The directory of the entries of a handoff.
	 */
	private entriesOf(handoffId: string): string | null {
		return storePath(join(this.directory, "entries"), handoffId);
	}

	/**
	 * The file of the links of a handoff.
	 */
	private linksOf(handoffId: string): string | null {
		const base = storePath(join(this.directory, "links"), handoffId);
		return base ? `${base}.json` : null;
	}

	/**
	 * Write an entry.
	 *
	 * The write is idempotent by the identity of the entry: the same entry
	 * that is written twice is one entry, and the second write returns the
	 * recorded outcome. The same identity with another content is refused,
	 * because the identity of an entry is the promise that it says one
	 * thing.
	 */
	write(entry: BlackboardEntry): BlackboardWriteResult {
		if (!isStoreName(entry?.id) || !isStoreName(entry?.handoffId)) {
			return { status: "refused", reason: "not-a-name" };
		}
		if (!isBlackboardEntry(entry)) {
			return { status: "refused", reason: "not-an-entry" };
		}
		if (entry.text.length > BLACKBOARD_MAX_TEXT) {
			return { status: "refused", reason: "not-an-entry" };
		}
		if (entry.actor.length === 0) {
			return { status: "refused", reason: "not-an-entry" };
		}
		const directory = this.entriesOf(entry.handoffId);
		if (!directory) {
			return { status: "refused", reason: "not-a-name" };
		}
		// The write of an entry is a read of the board, a count and a
		// write. Under the lock of the package a writer that waits never
		// loses the bound of the board and never overwrites the entry of
		// another writer.
		const lease = this.lease(directory);
		try {
			const file = join(directory, `${entry.id}.json`);
			const existing = readEntry(file);
			if (existing) {
				if (sameEntry(existing, entry)) {
					return { status: "duplicate", entry: existing };
				}
				return { status: "id-reused" };
			}
			if (countEntries(directory) >= BLACKBOARD_MAX_ENTRIES) {
				return { status: "refused", reason: "board-full" };
			}
			try {
				mkdirSync(directory, { recursive: true });
				const temporary = `${file}.${process.pid}.tmp`;
				writeFileSync(temporary, `${JSON.stringify(entry, null, 2)}\n`, {
					mode: 0o600,
				});
				renameSync(temporary, file);
			} catch {
				return { status: "refused", reason: "not-an-entry" };
			}
			return { status: "recorded", entry };
		} finally {
			lease.release();
		}
	}

	/**
	 * The entries of a handoff, newest first.
	 *
	 * The workspace is a filter, not a hint: a board that belongs to
	 * another worktree is not read by this one, even when the identity of
	 * the handoff is known.
	 */
	read(
		handoffId: string,
		options: { workspace?: string; limit?: number } = {},
	): BlackboardEntry[] {
		const directory = this.entriesOf(handoffId);
		if (!directory) return [];
		const limit = options.limit ?? BLACKBOARD_DEFAULT_LIMIT;
		const entries = readEntries(directory).filter(
			(entry) => !options.workspace || entry.workspace === options.workspace,
		);
		return entries.sort(byRecency).slice(0, Math.max(0, limit));
	}

	/**
	 * The entries of a handoff and the entries of its sources.
	 *
	 * The sources are resolved now: a source that was deleted leaves no
	 * stale context behind. The limit holds per board, so a source with
	 * many entries cannot hide the context of the next source.
	 */
	readWithSources(
		handoffId: string,
		options: { workspace?: string; limit?: number } = {},
	): HandoffBoardRead {
		const limit = options.limit ?? BLACKBOARD_DEFAULT_LIMIT;
		const entries = this.read(handoffId, { ...options, limit });
		const sources = this.sources(handoffId);
		const inherited: InheritedBlackboardEntry[] = [];
		const unreadable: string[] = [];
		for (const source of sources) {
			const sourceEntries = this.read(source, { ...options, limit });
			if (sourceEntries.length === 0 && !this.boardExists(source)) {
				unreadable.push(source);
				continue;
			}
			for (const entry of sourceEntries) {
				if (entry.kind === "work" && !isTerminalWorkState(entry.state)) {
					continue;
				}
				inherited.push({ ...entry, inherited: true, sourceHandoffId: source });
			}
		}
		inherited.sort(byRecency);
		return { entries, inherited, sources, unreadable };
	}

	/**
	 * Does the board of a handoff exist?
	 */
	boardExists(handoffId: string): boolean {
		const directory = this.entriesOf(handoffId);
		if (!directory) return false;
		return countEntries(directory) > 0 || existsSyncSafe(this.linksOf(handoffId));
	}

	/**
	 * The source handoffs of a handoff, in the order they were linked.
	 */
	sources(handoffId: string): string[] {
		const file = this.linksOf(handoffId);
		if (!file) return [];
		try {
			const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
			if (!Array.isArray(parsed)) return [];
			return parsed.filter(
				(value): value is string =>
					typeof value === "string" && isStoreName(value),
			);
		} catch {
			return [];
		}
	}

	/**
	 * Link a handoff to a source handoff.
	 *
	 * The link is idempotent: a link that is already there is one link.
	 * A handoff that names more sources than the bound holds is refused,
	 * so the read of a board stays bounded.
	 */
	link(handoffId: string, sourceHandoffId: string): boolean {
		if (!isStoreName(handoffId) || !isStoreName(sourceHandoffId)) return false;
		if (handoffId === sourceHandoffId) return false;
		const file = this.linksOf(handoffId);
		if (!file) return false;
		// The link is a read of the list, an addition and a write. Without
		// the lock of the package two writers would lose the link of the
		// other, and the board would hide the context of a source.
		const lease = this.lease(join(this.directory, "links"));
		try {
			const sources = this.sources(handoffId);
			if (sources.includes(sourceHandoffId)) return true;
			if (sources.length >= BLACKBOARD_MAX_SOURCES) return false;
			try {
				mkdirSync(join(this.directory, "links"), { recursive: true });
				const temporary = `${file}.${process.pid}.tmp`;
				writeFileSync(temporary, `${JSON.stringify([...sources, sourceHandoffId], null, 2)}\n`, {
					mode: 0o600,
				});
				renameSync(temporary, file);
			} catch {
				return false;
			}
			return true;
		} finally {
			lease.release();
		}
	}
}

/**
 * The order of the entries of a read: the newest first, and the identity
 * breaks a tie, so the order of a read never depends on the order of the
 * files on disk.
 */
function byRecency(left: BlackboardEntry, right: BlackboardEntry): number {
	if (right.recordedAt !== left.recordedAt) return right.recordedAt - left.recordedAt;
	return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
}

/**
 * Do two entries say the same thing?
 */
function sameEntry(left: BlackboardEntry, right: BlackboardEntry): boolean {
	return (
		left.handoffId === right.handoffId &&
		left.workspace === right.workspace &&
		left.kind === right.kind &&
		left.state === right.state &&
		left.topic === right.topic &&
		left.text === right.text &&
		left.actor === right.actor &&
		left.recordedAt === right.recordedAt
	);
}

/**
 * Read one entry of a board.
 */
function readEntry(file: string): BlackboardEntry | null {
	try {
		const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
		return isBlackboardEntry(parsed) ? parsed : null;
	} catch {
		return null;
	}
}

/**
 * Read every entry of a board.
 */
function readEntries(directory: string): BlackboardEntry[] {
	let names: string[];
	try {
		names = readdirSync(directory);
	} catch {
		return [];
	}
	const entries: BlackboardEntry[] = [];
	for (const name of names) {
		if (!name.endsWith(".json")) continue;
		const entry = readEntry(join(directory, name));
		if (entry) entries.push(entry);
	}
	return entries;
}

/**
 * The number of entries of a board.
 */
function countEntries(directory: string): number {
	try {
		return readdirSync(directory).filter((name) => name.endsWith(".json")).length;
	} catch {
		return 0;
	}
}

/**
 * Does the file exist?
 */
function existsSyncSafe(file: string | null): boolean {
	if (!file) return false;
	try {
		readFileSync(file);
		return true;
	} catch {
		return false;
	}
}

/**
 * The board of a handoff, in the form a reader sees it.
 *
 * The projection is versioned, so a reader knows the shape of what it
 * reads, and it is bounded, so a board with many entries stays readable.
 * The inherited context carries the source it comes from.
 */
export function handoffBoard(
	store: BlackboardStore,
	handoffId: string,
	options: { workspace?: string; limit?: number } = {},
): HandoffBoard {
	const limit = options.limit ?? BLACKBOARD_DEFAULT_LIMIT;
	const read = store.readWithSources(handoffId, { ...options, limit });
	const entries = read.entries.map(toBoardEntry);
	const inherited = read.inherited.map((entry) => toBoardEntry(entry));
	const workspace =
		options.workspace ?? read.entries[0]?.workspace ?? read.inherited[0]?.workspace ?? "";
	const facts = entries.filter(
		(entry) => entry.kind === "fact" && entry.state === "confirmed",
	);
	const work = entries.filter(
		(entry) => entry.kind === "work" && entry.state === "open",
	);
	return {
		version: HANDOFF_BOARD_VERSION,
		handoffId,
		workspace,
		checkpoint: latest(entries, "checkpoint"),
		nextAction: latest(entries, "next-action"),
		blocker: latest(entries, "blocker"),
		facts,
		work,
		inherited,
		sources: read.sources,
		unreadable: read.unreadable,
	};
}

/**
 * The entry of a topic that was recorded last.
 */
function latest(
	entries: readonly HandoffBoardEntry[],
	topic: BlackboardTopic,
): HandoffBoardEntry | undefined {
	return entries.find((entry) => entry.topic === topic);
}

/**
 * The entry of a board, in the form a reader sees it.
 */
function toBoardEntry(
	entry: BlackboardEntry | InheritedBlackboardEntry,
): HandoffBoardEntry {
	const board: HandoffBoardEntry = {
		id: entry.id,
		kind: entry.kind,
		state: entry.state,
		topic: entry.topic,
		text: summarize(entry.text),
		actor: entry.actor,
		recordedAt: entry.recordedAt,
	};
	if ("inherited" in entry && entry.inherited) {
		board.inherited = true;
		board.sourceHandoffId = entry.sourceHandoffId;
	}
	return board;
}

/**
 * The note, bounded.
 */
function summarize(text: string): string {
	if (text.length <= BLACKBOARD_MAX_SUMMARY) return text;
	return `${text.slice(0, BLACKBOARD_MAX_SUMMARY - 1)}…`;
}

/**
 * The board that a reply carries.
 *
 * The board of a reply is optional: an old reply stays readable, and a
 * reply without a board says nothing about the state of the work.
 */
export interface HandoffReplyBoard {
	/** The verified checkpoint of the work. */
	checkpoint?: string;
	/** What happens next, when the work is not done. */
	nextAction?: string;
	/** The blocker, when the work waits for a human. */
	blocker?: string;
	/** The references of the artifacts or of the validation evidence. */
	evidence?: string[];
	/** The work items that the agent opened. */
	work?: { id: string; text: string; state?: BlackboardWorkState }[];
	/** The handoffs this work continues. */
	sources?: string[];
}

/**
 * The entries that a reply puts on the board.
 *
 * The identity of an entry is derived from the identity of the reply and
 * from its topic, so the same reply that is written twice puts one entry
 * on the board. The actor is the agent that wrote the reply: an entry
 * without an actor is not a fact about the work.
 */
export function boardEntriesFromReply(
	reply: HandoffReply,
	context: { handoffId: string; workspace: string; actor: string },
): { entries: BlackboardEntry[]; sources: string[] } {
	const board = reply.board;
	if (!board) return { entries: [], sources: [] };
	const recordedAt = reply.createdAt;
	const entries: BlackboardEntry[] = [];
	const push = (
		kind: BlackboardEntryKind,
		topic: BlackboardTopic,
		text: string,
		state: BlackboardEntryState,
		identity?: string,
	): void => {
		const trimmed = text.trim();
		if (trimmed.length === 0) return;
		entries.push({
			schemaVersion: BLACKBOARD_SCHEMA_VERSION,
			id: `${reply.id}:${topic}${identity === undefined ? "" : `:${identity}`}`,
			handoffId: context.handoffId,
			workspace: context.workspace,
			kind,
			state,
			topic,
			text: trimmed.slice(0, BLACKBOARD_MAX_TEXT),
			actor: context.actor,
			recordedAt,
		});
	};
	if (board.checkpoint !== undefined) {
		push("fact", "checkpoint", board.checkpoint, "confirmed");
	}
	if (board.nextAction !== undefined) {
		push("work", "next-action", board.nextAction, "open");
	}
	if (board.blocker !== undefined) {
		push("work", "blocker", board.blocker, "blocked");
	}
	const references = board.evidence ?? [];
	for (let index = 0; index < references.length; index += 1) {
		// Every artifact owns its identity: two artifacts of the same
		// reply are two entries, and neither of them hides the other.
		push("fact", "evidence", references[index], "confirmed", String(index));
	}
	for (const item of board.work ?? []) {
		if (!isStoreName(item.id)) continue;
		entries.push({
			schemaVersion: BLACKBOARD_SCHEMA_VERSION,
			id: `${reply.id}:work:${item.id}`,
			handoffId: context.handoffId,
			workspace: context.workspace,
			kind: "work",
			state: item.state ?? "open",
			topic: "note",
			text: item.text.trim().slice(0, BLACKBOARD_MAX_TEXT),
			actor: context.actor,
			recordedAt,
		});
	}
	return { entries, sources: (board.sources ?? []).filter(isStoreName) };
}
