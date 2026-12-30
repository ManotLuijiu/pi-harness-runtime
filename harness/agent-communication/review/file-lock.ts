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
	mkdirSync,
	openSync,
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
 * Whether the lock of a path is the lock of a session that is gone.
 */
export function lockIsStale(path: string, staleMs = STALE_MS): boolean {
	try {
		return Date.now() - statSync(path).mtimeMs > staleMs;
	} catch {
		return false;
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
				try {
					unlinkSync(path);
				} catch {
					// Another session took the lock in the meantime.
				}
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
		try {
			unlinkSync(path);
		} catch {
			// The lock is gone already.
		}
	}
}
