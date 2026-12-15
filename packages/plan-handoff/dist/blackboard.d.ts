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
import type { HandoffReply } from "./mailbox.js";
/**
 * The version of the shape of an entry.
 */
export declare const BLACKBOARD_SCHEMA_VERSION = 1;
/**
 * The longest text an entry may carry.
 *
 * The text of an entry is a note, not a transcript: a note that does not
 * fit is a note that was written wrong.
 */
export declare const BLACKBOARD_MAX_TEXT = 2000;
/**
 * The longest text the projection shows.
 *
 * The projection is read by a model and by a human: the whole note is
 * kept on the board, the read shows enough of it to be useful.
 */
export declare const BLACKBOARD_MAX_SUMMARY = 500;
/**
 * The number of entries a board may hold.
 *
 * The board is a summary of a piece of work, not a log: a board that
 * reached its bound refuses new entries instead of growing without end.
 */
export declare const BLACKBOARD_MAX_ENTRIES = 200;
/**
 * The number of source handoffs a handoff may name.
 */
export declare const BLACKBOARD_MAX_SOURCES = 16;
/**
 * The number of entries one board contributes to a read.
 */
export declare const BLACKBOARD_DEFAULT_LIMIT = 20;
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
export type BlackboardTopic = "checkpoint" | "next-action" | "blocker" | "evidence" | "note";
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
export type BlackboardWriteStatus = "recorded" | "duplicate" | "id-reused" | "refused";
/**
 * Why a write was refused.
 */
export type BlackboardRefusalReason = "not-a-name" | "not-an-entry" | "board-full";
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
export declare const HANDOFF_BOARD_VERSION = 1;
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
 * Is the state of a work item terminal?
 *
 * A terminal work item is a fact about the work of its source: the work
 * is done, it is blocked, or it cannot be done any more. An open work
 * item still belongs to the agent that owns it.
 */
export declare function isTerminalWorkState(state: BlackboardEntryState): boolean;
/**
 * Is the value an entry that may be written?
 */
export declare function isBlackboardEntry(value: unknown): value is BlackboardEntry;
/**
 * The blackboard of the handoffs.
 *
 * Every entry owns one file, so two agents never overwrite each other,
 * and the write of a file is atomic: a reader never sees half an entry.
 */
export declare class BlackboardStore {
    private readonly directory;
    private readonly lockTimeoutMs;
    constructor(directory: string, options?: {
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
    });
    /**
     * The lock of a board.
     *
     * The lock of the package is the lock that every store of a
     * deployment shares: a writer that waits for it never loses the
     * work of another writer.
     */
    private lease;
    /**
     * The directory of the entries of a handoff.
     */
    private entriesOf;
    /**
     * The file of the links of a handoff.
     */
    private linksOf;
    /**
     * Write an entry.
     *
     * The write is idempotent by the identity of the entry: the same entry
     * that is written twice is one entry, and the second write returns the
     * recorded outcome. The same identity with another content is refused,
     * because the identity of an entry is the promise that it says one
     * thing.
     */
    write(entry: BlackboardEntry): BlackboardWriteResult;
    /**
     * The entries of a handoff, newest first.
     *
     * The workspace is a filter, not a hint: a board that belongs to
     * another worktree is not read by this one, even when the identity of
     * the handoff is known.
     */
    read(handoffId: string, options?: {
        workspace?: string;
        limit?: number;
    }): BlackboardEntry[];
    /**
     * The entries of a handoff and the entries of its sources.
     *
     * The sources are resolved now: a source that was deleted leaves no
     * stale context behind. The limit holds per board, so a source with
     * many entries cannot hide the context of the next source.
     */
    readWithSources(handoffId: string, options?: {
        workspace?: string;
        limit?: number;
    }): HandoffBoardRead;
    /**
     * Does the board of a handoff exist?
     */
    boardExists(handoffId: string): boolean;
    /**
     * The source handoffs of a handoff, in the order they were linked.
     */
    sources(handoffId: string): string[];
    /**
     * Link a handoff to a source handoff.
     *
     * The link is idempotent: a link that is already there is one link.
     * A handoff that names more sources than the bound holds is refused,
     * so the read of a board stays bounded.
     */
    link(handoffId: string, sourceHandoffId: string): boolean;
}
/**
 * The board of a handoff, in the form a reader sees it.
 *
 * The projection is versioned, so a reader knows the shape of what it
 * reads, and it is bounded, so a board with many entries stays readable.
 * The inherited context carries the source it comes from.
 */
export declare function handoffBoard(store: BlackboardStore, handoffId: string, options?: {
    workspace?: string;
    limit?: number;
}): HandoffBoard;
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
    work?: {
        id: string;
        text: string;
        state?: BlackboardWorkState;
    }[];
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
export declare function boardEntriesFromReply(reply: HandoffReply, context: {
    handoffId: string;
    workspace: string;
    actor: string;
}): {
    entries: BlackboardEntry[];
    sources: string[];
};
//# sourceMappingURL=blackboard.d.ts.map