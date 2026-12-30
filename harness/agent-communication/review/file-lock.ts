/**
 * The lock of a file that the sessions of the machine share.
 *
 * The file of the queue of the reviews and the file of the rounds of a
 * task are shared by the sessions of the machine: every session reads
 * them and writes them back. Without a lock, two sessions that write at
 * the same time lose the record of the other one: the second write
 * carries what the first one read, and the record that the first
 * session added is gone.
 *
 * The lock is a file that only one process can create: the sessions take
 * turns, and the wait for the lock is bounded. A lock of a process that
 * died is not a lock forever: the lock of a session that is gone is
 * taken over after its time is up.
 */

import {
	closeSync,
	linkSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname } from "node:path";

/** How long a session waits between two tries for the lock. */
const RETRY_MS = 10;

/** How long a session waits for the lock of another session. */
const TIMEOUT_MS = 5_000;

/** How long a lock of a session that is gone is respected. */
const STALE_MS = 30_000;

/**
 * Wait for a moment, without a timer of the event loop.
 */
function sleepMs(ms: number): void {
	const buffer = new Int32Array(new SharedArrayBuffer(4));
	Atomics.wait(buffer, 0, 0, ms);
}

/**
 * The pid of the session that holds a lock.
 *
 * The lock file holds the pid of its owner: the pid tells whether the
 * session that holds the lock is still there.
 */
function pidOf(path: string): number | undefined {
	try {
		const text = readFileSync(path, "utf8").trim();
		const pid = Number(text.split("\n")[0]);
		return Number.isInteger(pid) && pid > 0 ? pid : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Is the process of a pid still there?
 *
 * A process of another user exists and cannot be signalled: the answer
 * is that it is alive.
 */
export function processIsAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

/**
 * Whether the lock of a path is the lock of a session that is gone.
 *
 * The lock is stale when it is old and the session that holds it is
 * gone. The lock of a session that still runs is never the lock of a
 * dead one, however old the file is: a session that works for a long
 * time keeps its lock.
 */
export function lockIsStale(path: string, staleMs = STALE_MS): boolean {
	let mtimeMs: number;
	try {
		mtimeMs = statSync(path).mtimeMs;
	} catch {
		return false;
	}
	if (Date.now() - mtimeMs <= staleMs) return false;
	const pid = pidOf(path);
	if (pid === undefined) {
		// The lock names no session: nobody can prove that it is held.
		return true;
	}
	return !processIsAlive(pid);
}

/**
 * Take the lock of a session that is gone away.
 *
 * The lock is taken away with a rename: the rename is atomic, so that
 * only one session takes a given lock away, and the other one waits.
 * The lock that is taken away is looked at again: a lock that is not
 * old any more is put back, and it is put back with a link, because a
 * link fails when another session holds the lock. A live lock is never
 * overwritten and never removed.
 */
function takeOverStaleLock(path: string, staleMs: number): void {
	const tombstone = `${path}.${process.pid}.${Date.now()}`;
	try {
		renameSync(path, tombstone);
	} catch {
		// Another session took the lock away already.
		return;
	}
	try {
		const mtimeMs = statSync(tombstone).mtimeMs;
		if (Date.now() - mtimeMs <= staleMs) {
			// The lock is not old any more: it is not stale after all.
			try {
				linkSync(tombstone, path);
			} catch {
				// Another session holds the lock now.
			}
		}
	} catch {
		// The lock that was taken away cannot be read: it is gone.
	} finally {
		try {
			unlinkSync(tombstone);
		} catch {
			// The lock is gone already.
		}
	}
}

/**
 * Run the body while the lock of the path is held.
 *
 * The lock is taken before the body runs and released after it, also
 * when the body throws: a session that fails does not keep the lock of
 * the machine.
 */
export function withFileLock<T>(
	path: string,
	body: () => T,
	options: { staleMs?: number; timeoutMs?: number } = {},
): T {
	const staleMs = options.staleMs ?? STALE_MS;
	const timeoutMs = options.timeoutMs ?? TIMEOUT_MS;
	mkdirSync(dirname(path), { recursive: true });
	const deadline = Date.now() + timeoutMs;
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
			if (lockIsStale(path, staleMs)) {
				takeOverStaleLock(path, staleMs);
				continue;
			}
			if (Date.now() >= deadline) {
				throw new Error(
					`the file is locked by another session: ${path}`,
				);
			}
			sleepMs(RETRY_MS);
		}
	}
	try {
		return body();
	} finally {
		// The lock is released only when it is still the lock of this
		// session: the lock of another session is not removed.
		if (pidOf(path) === process.pid) {
			try {
				unlinkSync(path);
			} catch {
				// The lock is gone already.
			}
		}
	}
}
