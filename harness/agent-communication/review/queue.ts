/**
 * The queue of the reviews that could not run.
 *
 * The owner decided on 2026-12-28: when Codex is not available, the
 * review of the task is queued and it runs when Codex is back. The
 * queue is a file outside the repository, so a restart does not lose it,
 * and it is read oldest first: the review that waits the longest is the
 * first one that runs.
 *
 * The queue holds the facts of the request, not a promise: a queued
 * review that cannot run again (a scope that is gone, a task that is not
 * the one of the session) waits for the owner. The entry stays in the
 * file with the words of the refusal, and it is not tried again by
 * itself: a refusal is not a completion.
 *
 * The file is shared by the sessions of the machine. An entry of another
 * task or of another workspace waits for its own session: it is not run
 * and it is not deleted here.
 */
import {
	closeSync,
	existsSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { createHash } from "node:crypto";

/**
 * The state of an entry of the queue.
 *
 * - "waiting": the entry may run again by itself.
 * - "running": a review of this entry runs right now.
 * - "owner": the entry waits for a decision of the owner.
 */
export type QueuedReviewState = "waiting" | "running" | "owner";

/**
 * The facts of a review that waits.
 */
export interface QueuedReview {
	/** The id of the entry: the hash of the facts of the request. */
	id: string;
	/** The task of the review. */
	taskId: string;
	/** The worker that has to review. */
	target: string;
	/** The scope of the review: a chunk of the task or the whole diff. */
	scope: "chunk" | "task-diff";
	/** The chunk of the task, when the scope is a chunk. */
	chunkId?: string;
	/** The requirements of the task, as they were given to the reviewer. */
	requirements?: string;
	/** The question of the slice, when there was one. */
	question?: string;
	/** The checkpoint of the reviewer, when there was one. */
	checkpoint?: string;
	/** The workspace of the reviewer. */
	workspace: string;
	/** The session that asked. */
	sender: { agentId: string; sessionId: string; generation: number };
	/** Why the review waits. */
	reason: string;
	/** The time the worker is back, when it is known. */
	backAt?: string;
	/** When the review was queued. */
	queuedAt: string;
	/** The state of the entry. */
	state?: QueuedReviewState;
	/** How many times the entry was tried. */
	attempts?: number;
	/** When the entry was tried the last time. */
	lastAttemptAt?: string;
}

/**
 * The first wait between two tries of an entry.
 */
export const QUEUE_RETRY_BASE_MS = 60_000;

/**
 * The longest wait between two tries of an entry.
 */
export const QUEUE_RETRY_MAX_MS = 30 * 60_000;

/**
 * The wait before the next try of an entry.
 *
 * The wait grows with every try and never passes the longest wait: a
 * reviewer that is away is not asked again and again.
 */
export function queueRetryDelayMs(attempts: number): number {
	const growth = Math.max(0, attempts);
	return Math.min(QUEUE_RETRY_BASE_MS * 2 ** growth, QUEUE_RETRY_MAX_MS);
}

/**
 * The wait between two tries of the lock.
 */
const LOCK_RETRY_MS = 10;

/**
 * The longest wait for the lock of the queue.
 */
const LOCK_TIMEOUT_MS = 5_000;

/**
 * The age after which a lock is the lock of a process that died.
 */
const LOCK_STALE_MS = 30_000;

/**
 * The wait, without a timer.
 */
function sleepMs(ms: number): void {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Is the lock the lock of a process that died?
 *
 * A session that is killed while it holds the lock leaves it behind, and
 * the queue would wait for it forever.
 */
function lockIsStale(path: string): boolean {
	try {
		return Date.now() - statSync(path).mtimeMs > LOCK_STALE_MS;
	} catch {
		return false;
	}
}

/**
 * Run the body while the lock of the file is held.
 *
 * The file of the queue is shared by the sessions of the machine, and
 * every session reads it and writes it back. Without a lock, two
 * sessions that write at the same time lose the entry of the other one:
 * the second write carries the entries of the first read, and the entry
 * that the first session added is gone.
 *
 * The lock is a file that only one process can create: the sessions take
 * turns, and the wait for the lock is bounded.
 */
function withLock<T>(path: string, body: () => T): T {
	mkdirSync(dirname(path), { recursive: true });
	const deadline = Date.now() + LOCK_TIMEOUT_MS;
	for (;;) {
		try {
			const handle = openSync(path, "wx");
			try {
				writeFileSync(handle, `${process.pid}\n`);
			} finally {
				closeSync(handle);
			}
			break;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			// The lock of a process that died is not a lock forever.
			if (lockIsStale(path)) {
				try {
					unlinkSync(path);
				} catch {
					// Another session took the lock in the meantime.
				}
				continue;
			}
			if (Date.now() >= deadline) {
				throw new Error(
					`the queue of the reviews is locked by another session: ${path}`,
				);
			}
			sleepMs(LOCK_RETRY_MS);
		}
	}
	try {
		return body();
	} finally {
		try {
			unlinkSync(path);
		} catch {
			// The lock is gone already.
		}
	}
}

/**
 * May the entry run now?
 *
 * An entry with a known time runs when that time has passed. An entry
 * without one waits a bounded time and is tried again: the time of the
 * worker is unknown, and the review still has to run when the worker is
 * back.
 *
 * An entry that waits for the owner does not run by itself.
 *
 * An entry whose review runs right now does not run a second time. A run
 * that never came back (a session that died) is tried again after the
 * longest wait, so that a crash does not strand the review of the task.
 */
function isDue(entry: QueuedReview, now: number): boolean {
	const state = entry.state ?? "waiting";
	if (state === "owner") return false;
	const last = entry.lastAttemptAt
		? Date.parse(entry.lastAttemptAt)
		: Date.parse(entry.queuedAt);
	if (Number.isNaN(last)) return false;
	if (state === "running") {
		// The review of this entry runs. It is tried again when the
		// longest wait has passed: a run that never came back does not
		// keep the review of the task forever.
		return now - last >= QUEUE_RETRY_MAX_MS;
	}
	if (entry.backAt) {
		const at = Date.parse(entry.backAt);
		if (!Number.isNaN(at) && at > now) return false;
	}
	const delay = queueRetryDelayMs(entry.attempts ?? 0);
	return now - last >= delay;
}

/**
 * The queue of the reviews that could not run.
 */
export class ReviewQueue {
	private readonly path: string;

	/**
	 * The queue of a root outside the repository.
	 *
	 * The file is `<root>/review-queue.json`: a plain file of JSON, so
	 * that a person can read it when something waits.
	 */
	constructor(root: string) {
		this.path = join(root, "review-queue.json");
	}

	/**
	 * The path of the file of the queue.
	 */
	get file(): string {
		return this.path;
	}

	/**
	 * The path of the lock of the queue.
	 *
	 * The lock is a file beside the queue: the sessions of the machine
	 * take turns on it, and a session that dies leaves it behind only
	 * until the lock is stale.
	 */
	get lockFile(): string {
		return `${this.path}.lock`;
	}

	/**
	 * The entries of the queue, oldest first.
	 */
	list(): QueuedReview[] {
		const { entries } = this.read();
		return entries.sort((a, b) => a.queuedAt.localeCompare(b.queuedAt));
	}

	/**
	 * Put a review in the queue.
	 *
	 * The same review is one entry: a review that is queued twice does
	 * not run twice. The second time, the entry learns what is known now:
	 * a return time that was named later replaces the old one.
	 *
	 * The second time is a poll, and a poll is not a try. The try is
	 * counted when the review of the entry runs, and the wait between two
	 * tries grows with every try: a poll that counted itself would keep
	 * the entry from ever waiting long enough, and it would turn a
	 * running entry back into a waiting one. The state of the entry is
	 * therefore the state it had: an entry that waits keeps waiting, an
	 * entry whose review runs keeps running, and an entry that waits for
	 * the owner keeps waiting for the owner.
	 */
	add(entry: Omit<QueuedReview, "id">): QueuedReview {
		return this.update((entries) => {
			const id = idOf(entry);
			const index = entries.findIndex((other) => other.id === id);
			if (index >= 0) {
				const existing = entries[index];
				const updated: QueuedReview = {
					...existing,
					reason: entry.reason,
					// A return time that is learned now is the truth now.
					backAt: entry.backAt ?? existing.backAt,
					...(entry.question !== undefined
						? { question: entry.question }
						: {}),
					...(entry.checkpoint !== undefined
						? { checkpoint: entry.checkpoint }
						: {}),
					// The state of the entry is the state it had.
					state: existing.state ?? "waiting",
				};
				entries[index] = updated;
				return { entries, result: updated };
			}
			const queued: QueuedReview = {
				...entry,
				id,
				state: "waiting",
				attempts: 0,
			};
			entries.push(queued);
			return { entries, result: queued };
		});
	}

	/**
	 * Take a review out of the queue.
	 */
	remove(id: string): boolean {
		return this.update((entries) => {
			const rest = entries.filter((entry) => entry.id !== id);
			if (rest.length === entries.length) {
				return { entries, result: false };
			}
			return { entries: rest, result: true };
		});
	}

	/**
	 * The entries that may run now.
	 *
	 * An entry with a known time runs when that time has passed. An
	 * entry without one waits a bounded time and is tried again: the
	 * time of the worker is unknown, and the review still has to run
	 * when the worker is back.
	 *
	 * An entry that waits for the owner does not run by itself.
	 *
	 * An entry whose review runs right now does not run a second time.
	 * A run that never came back (a session that died) is tried again
	 * after the longest wait, so that a crash does not strand the
	 * review of the task.
	 */
	due(now: number = Date.now()): QueuedReview[] {
		return this.list().filter((entry) => isDue(entry, now));
	}

	/**
	 * Take the entry for this session.
	 *
	 * The entry is taken under the lock of the queue: two sessions that
	 * poll at the same time do not start the same review twice. The
	 * entry that another session took is not returned, and the try of
	 * this one is counted here.
	 *
	 * An entry that is not due any more is not taken: another session
	 * took it, or the time of the reviewer has not come yet.
	 */
	claim(id: string, now: number = Date.now()): QueuedReview | undefined {
		return this.update((entries) => {
			const index = entries.findIndex((entry) => entry.id === id);
			if (index < 0) return { entries, result: undefined };
			const entry = entries[index];
			if (!isDue(entry, now)) return { entries, result: undefined };
			const claimed: QueuedReview = {
				...entry,
				state: "running",
				attempts: (entry.attempts ?? 0) + 1,
				lastAttemptAt: new Date(now).toISOString(),
			};
			entries[index] = claimed;
			return { entries, result: claimed };
		});
	}

	/**
	 * Record that the entry was tried.
	 *
	 * The next try waits longer than the last one.
	 */
	markAttempt(id: string, at: string): QueuedReview | undefined {
		return this.update((entries) => {
			const index = entries.findIndex((entry) => entry.id === id);
			if (index < 0) return { entries, result: undefined };
			const updated: QueuedReview = {
				...entries[index],
				attempts: (entries[index].attempts ?? 0) + 1,
				lastAttemptAt: at,
			};
			entries[index] = updated;
			return { entries, result: updated };
		});
	}

	/**
	 * Say that the review of the entry runs right now.
	 *
	 * The entry is not tried again while its review runs.
	 */
	markRunning(id: string): QueuedReview | undefined {
		return this.update((entries) => {
			const index = entries.findIndex((entry) => entry.id === id);
			if (index < 0) return { entries, result: undefined };
			const updated: QueuedReview = { ...entries[index], state: "running" };
			entries[index] = updated;
			return { entries, result: updated };
		});
	}

	/**
	 * Say that the entry waits again.
	 *
	 * The entry comes back after a try that did not finish, and it
	 * comes back with the words of the failure.
	 */
	markWaiting(
		id: string,
		reason?: string,
		backAt?: string,
	): QueuedReview | undefined {
		return this.update((entries) => {
			const index = entries.findIndex((entry) => entry.id === id);
			if (index < 0) return { entries, result: undefined };
			const updated: QueuedReview = {
				...entries[index],
				state: "waiting",
				...(reason !== undefined ? { reason } : {}),
				...(backAt !== undefined ? { backAt } : {}),
			};
			entries[index] = updated;
			return { entries, result: updated };
		});
	}

	/**
	 * Put the entry in the state of the entries that wait for the owner.
	 *
	 * The entry stays in the file with the words of the refusal: the
	 * refusal is not a completion, and the owner decides what happens
	 * with it.
	 */
	markOwner(id: string, reason: string): QueuedReview | undefined {
		return this.update((entries) => {
			const index = entries.findIndex((entry) => entry.id === id);
			if (index < 0) return { entries, result: undefined };
			const updated: QueuedReview = {
				...entries[index],
				state: "owner",
				reason,
			};
			entries[index] = updated;
			return { entries, result: updated };
		});
	}

	/**
	 * The entries of the file.
	 *
	 * The file is read as it is: a file that cannot be read is not an
	 * empty queue, and it is never replaced. The flag says whether the
	 * entries of the file are known.
	 */
	private read(): { entries: QueuedReview[]; intact: boolean } {
		try {
			if (!existsSync(this.path)) return { entries: [], intact: true };
			const parsed = JSON.parse(readFileSync(this.path, "utf8"));
			if (!Array.isArray(parsed)) return { entries: [], intact: false };
			return { entries: parsed as QueuedReview[], intact: true };
		} catch {
			// The entries of the file are unknown. The file is left as it
			// is: a write over it would lose the entries it holds.
			return { entries: [], intact: false };
		}
	}

	/**
	 * Change the entries of the file.
	 *
	 * The change is read from the file inside the lock of the queue, so
	 * that the entry of another session is never lost.
	 */
	private update<T>(
		mutate: (entries: QueuedReview[]) => {
			entries: QueuedReview[];
			result: T;
		},
	): T {
		return withLock(this.lockFile, () => {
			const { entries, intact } = this.read();
			if (!intact) {
				throw new Error(
					`the queue of the reviews cannot be read and is not replaced: ${this.path}`,
				);
			}
			const { entries: next, result } = mutate(entries);
			this.write(next);
			return result;
		});
	}

	/**
	 * Write the entries of the file.
	 *
	 * The file is written beside the queue and moved over it: a session
	 * that reads the queue while another one writes it sees the old
	 * file or the new one, never half a file.
	 */
	private write(entries: QueuedReview[]): void {
		mkdirSync(dirname(this.path), { recursive: true });
		const temporary = `${this.path}.${process.pid}.tmp`;
		try {
			writeFileSync(temporary, `${JSON.stringify(entries, null, 2)}\n`, "utf8");
			renameSync(temporary, this.path);
		} catch (error) {
			try {
				unlinkSync(temporary);
			} catch {
				// The file is not there.
			}
			throw error;
		}
	}
}

/**
 * The id of an entry: the hash of the facts of the request.
 *
 * The separator is a NUL byte: it cannot occur in a path and it cannot
 * occur in the text of a requirement, so two different requests never
 * share an id.
 */
function idOf(entry: Omit<QueuedReview, "id">): string {
	return createHash("sha256")
		.update(
			[
				entry.taskId,
				entry.target,
				entry.scope,
				entry.chunkId ?? "",
				entry.requirements ?? "",
				entry.workspace,
			].join("\u0000"),
		)
		.digest("hex")
		.slice(0, 32);
}
