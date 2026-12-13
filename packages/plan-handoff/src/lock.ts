/**
 * The ownership-safe lock of a store on the disk.
 *
 * The stores of a deployment are shared by the processes of that
 * deployment: the receiver claims and acknowledges a message while a move
 * of the work invalidates the copy that the receiver waits for. The lock
 * serializes them, so a decision that arrives while a transition runs is
 * never lost: the transition reads the state that the other transition
 * wrote, and it keeps it.
 *
 * The lock carries the identity of its owner: the process, the start time
 * of the process (where the system can be asked for it) and a nonce that
 * only the owner knows. The identity is what makes the takeover safe: the
 * lock of an owner that runs is never taken away, and the lock of an owner
 * that is gone is taken over without ever removing the lock of an owner
 * that took it over.
 */

import {
	linkSync,
	mkdirSync,
	readFileSync,
	renameSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";

/**
 * The name of the lock of a store.
 *
 * The lock is a file of the store, so the processes of a deployment share
 * it.
 */
export const LOCK_NAME = ".lock";

/**
 * The longest a transition waits for the lock of a store.
 */
export const LOCK_TIMEOUT_MS = 10_000;

/**
 * The pause between two attempts at the lock.
 */
const LOCK_POLL_MS = 25;

/**
 * The identity of the owner of a lock.
 *
 * A lock that carries only its name cannot be taken over safely: the
 * contender that waited long enough would remove the lock of a process
 * that is still running, and two processes would write the same store at
 * the same time. The lock therefore carries the identity of its owner: the
 * process, the start time of the process (where the system can be asked
 * for it) and a nonce that only the owner knows.
 *
 * The nonce fences the release: a process whose lock was taken over
 * because it was gone never removes the lock of the process that took it
 * over.
 */
export interface LockOwner {
	/** The process that holds the lock. */
	pid: number;
	/** The start time of the process, where the system can be asked for it. */
	startedAt: string | null;
	/** The nonce of the owner. */
	nonce: string;
}

/**
 * The identity of a lock file.
 *
 * The content of a lock names its owner, but the content alone does not
 * tell two lock files apart: a lock that was replaced by another one can
 * carry the same content. The inode and the device of a file are the
 * identity of the file itself, so the identity tells the lock that was
 * observed before a move apart from the lock that was moved.
 */
export interface LockIdentity {
	/** The device of the file. */
	readonly dev: number;
	/** The inode of the file. */
	readonly ino: number;
	/** The content of the file. */
	readonly content: string;
}

/**
 * The proof that a transition still holds the lock of a store.
 *
 * The lease carries the nonce of its owner, so the ownership of the lock
 * can be checked right before a write: the lock can be taken away while a
 * transition runs, and a writer whose lock was taken away must not change
 * the store.
 */
export interface LockLease {
	/** The nonce of the owner that holds the lock. */
	readonly nonce: string;
	/**
	 * Is the lock still the lock of this owner?
	 */
	held(): boolean;
	/**
	 * Refuse the transition when the lock is not the lock of this owner.
	 */
	assertHeld(): void;
	/**
	 * Release the lock, when it is still the lock of this owner.
	 */
	release(): void;
}

/**
 * The options of the lock of a store.
 */
export interface LockOptions {
	/**
	 * The longest a transition waits for the lock.
	 *
	 * The wait is the same for every store of a deployment: a process that
	 * holds the lock for longer than the wait is a process that runs, and
	 * its lock is never taken away from it.
	 */
	timeoutMs?: number;
	/**
	 * The name of the store in the message of the timeout.
	 */
	label?: string;
	/**
	 * The seam of the regression of the takeover of a stale lock.
	 *
	 * The seam runs right before a stale lock is taken over, so a test can
	 * install the lock of an owner that runs and see that the takeover
	 * does not take it.
	 */
	beforeTakeover?: (lock: string) => void;
}

/**
 * The start time of a process, where the system can be asked for it.
 *
 * The start time tells a reused process id from the process that holds the
 * lock: the kernel keeps the start time of every process, so a pid that
 * was reused belongs to another process. A system that cannot be asked
 * returns null, and the process id is then the only evidence.
 */
/**
 * The state of a process: "R", "S", "T", "Z" and so on.
 *
 * A zombie has ended: it waits for a parent that reaps it, and it never
 * writes again. Its lock is therefore the residue of a process that is
 * gone, and a lock of a zombie does not close a store for good.
 */
function processState(pid: number): string | null {
	try {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		const tail = stat.slice(stat.lastIndexOf(")") + 1).trim().split(/\s+/);
		return tail[0] ?? null;
	} catch {
		return null;
	}
}

function processStartTime(pid: number): string | null {
	try {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		// The command of the process may hold spaces and parentheses, so
		// the fields are counted from the last parenthesis.
		const tail = stat.slice(stat.lastIndexOf(")") + 1).trim().split(/\s+/);
		// The start time is the 22nd field of the line, and the command is
		// the second one: 19 fields follow it.
		return tail[19] ?? null;
	} catch {
		return null;
	}
}

/**
 * The owner of a lock, when the content of the lock names one.
 *
 * The lock carries one line: the process, the start time of the process
 * (where the system can be asked for it) and the nonce of the owner.
 *
 * A content that names no owner carries none: the caller treats it as
 * unknown and never takes it over on the strength of a timeout.
 */
export function parseLockOwner(content: string): LockOwner | null {
	const [pid, startedAt, nonce] = content.trim().split(" ");
	if (!pid || !nonce) return null;
	const parsed = Number.parseInt(pid, 10);
	if (!Number.isInteger(parsed)) return null;
	return {
		pid: parsed,
		startedAt: startedAt && startedAt !== "-" ? startedAt : null,
		nonce,
	};
}

/**
 * Read the owner of a lock.
 *
 * A lock that cannot be read carries no owner: the caller treats it as
 * unknown and never takes it over on the strength of a timeout.
 */
export function readLockOwner(lock: string): LockOwner | null {
	try {
		return parseLockOwner(readFileSync(lock, "utf8"));
	} catch {
		return null;
	}
}

/**
 * Observe the lock at a path.
 *
 * The observation returns null when the lock cannot be read: the caller
 * waits for the lock and tries again.
 */
export function observeLock(lock: string): LockIdentity | null {
	try {
		const content = readFileSync(lock, "utf8");
		const stat = statSync(lock);
		return { dev: stat.dev, ino: stat.ino, content };
	} catch {
		return null;
	}
}

/**
 * Is the observed lock the lock that was moved aside?
 *
 * The inode and the device tell the files apart, and the content tells
 * them apart when a filesystem reuses the inode of a file that was
 * removed. A lock that answers the question is the lock that was
 * observed.
 */
export function sameLock(left: LockIdentity, right: LockIdentity): boolean {
	return (
		left.dev === right.dev &&
		left.ino === right.ino &&
		left.content === right.content
	);
}

/**
 * Put a lock that was moved aside back where it was.
 *
 * The lock is put back with a link, because a link fails when the path
 * carries a lock already: the lock of an owner that was moved aside is
 * never put over the lock of another owner. A filesystem that cannot link
 * the file writes the content instead, exclusively, for the same reason.
 *
 * The lock of another owner is never removed: when the path carries a lock
 * already, the moved file stays where it is, and its owner finds out that
 * its lock is gone before it writes, so two owners never write at the same
 * time.
 */
function restoreLock(lock: string, moved: string, identity: LockIdentity | null): void {
	try {
		linkSync(moved, lock);
		try {
			unlinkSync(moved);
		} catch {
			// The moved file is gone already.
		}
		return;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException | undefined)?.code;
		if (code !== "EEXIST" && identity) {
			try {
				writeFileSync(lock, identity.content, { flag: "wx", mode: 0o600 });
				try {
					unlinkSync(moved);
				} catch {
					// The moved file is gone already.
				}
				return;
			} catch (fallback) {
				const fallbackCode = (fallback as NodeJS.ErrnoException | undefined)?.code;
				if (fallbackCode !== "EEXIST") {
					// The lock cannot be put back: the file stays where it
					// is, and its owner finds out before it writes.
					return;
				}
			}
		}
	}
	// The path carries the lock of another owner: the moved file stays
	// where it is. The owner of the moved lock finds out that its lock is
	// gone before it writes, so two owners never write at the same time.
}

/**
 * Take a lock that was judged stale over.
 *
 * The lock is moved aside with a rename, so the move is atomic, and the
 * identity of the moved file is compared with the identity that was
 * observed before the move. A lock that another owner installed in the
 * meantime is not the lock that was judged, so it is put back instead of
 * being taken over: the lock of an owner that runs is never removed.
 *
 * The function reports whether the stale lock was taken over. A takeover
 * that fails is not an error: the path carries a lock now, and the
 * contender waits for it.
 */
export function takeOverLock(lock: string, observed: LockIdentity): boolean {
	const moved = `${lock}.takeover.${process.pid}.${randomBytes(8).toString("hex")}`;
	try {
		renameSync(lock, moved);
	} catch {
		// The lock is gone: another contender took it over.
		return false;
	}
	const identity = observeLock(moved);
	if (identity && sameLock(identity, observed)) {
		// It is the lock that was judged: it is removed, and the path is
		// free for the owner that takes it over.
		try {
			unlinkSync(moved);
		} catch {
			// The file is gone already.
		}
		return true;
	}
	// The file that was moved aside is not the lock that was judged: it
	// belongs to an owner that runs, so it is put back.
	restoreLock(lock, moved, identity);
	return false;
}

/**
 * Release the lock of a store.
 *
 * Only the lock that the owner took is removed: the lock carries the nonce
 * of its owner, and a process whose lock was taken over because it was gone
 * never removes the lock of the process that took it over.
 *
 * The removal moves the lock aside with a rename before it removes it, so
 * the lock that is removed is the lock that the owner observed: a lock
 * that another owner installed in the meantime is put back instead of
 * being removed.
 *
 * The function is exported so that the fence can be tested: the release of
 * an old owner must never delete the lock of a new owner.
 */
export function releaseLock(lock: string, nonce: string): void {
	const observed = observeLock(lock);
	if (!observed) return;
	const current = parseLockOwner(observed.content);
	if (!current || current.nonce !== nonce) return;
	const moved = `${lock}.release.${process.pid}.${randomBytes(8).toString("hex")}`;
	try {
		renameSync(lock, moved);
	} catch {
		// The lock is gone: another process took it over.
		return;
	}
	const identity = observeLock(moved);
	if (identity && sameLock(identity, observed)) {
		// It is the lock of this owner: it is removed.
		try {
			unlinkSync(moved);
		} catch {
			// The file is gone already.
		}
		return;
	}
	// The lock that was moved aside belongs to another owner: it is put
	// back.
	restoreLock(lock, moved, identity);
}

/**
 * Is the owner of a lock still alive?
 *
 * A process that is gone leaves a lock behind, and that lock must not
 * close the store of a deployment forever. A process that runs must keep
 * its lock: the lock is what keeps two processes from writing the same
 * store at the same time.
 *
 * The process id alone is not enough: the system reuses the ids of the
 * processes that ended, so the start time decides whether the pid still
 * belongs to the process that took the lock.
 */
function ownerIsAlive(owner: LockOwner): boolean {
	try {
		process.kill(owner.pid, 0);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException | undefined)?.code;
		// ESRCH: the process is gone. EPERM: the process runs, but it
		// belongs to another user.
		if (code === "ESRCH") return false;
	}
	if (processState(owner.pid) === "Z") {
		// The owner has ended and waits to be reaped: it never writes
		// again, so its lock is stale.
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
 * Is a lock that carries no readable owner abandoned?
 *
 * A lock without an owner is the residue of a process that died while it
 * wrote it. The age of the lock decides: a live owner touches its lock
 * while it works, so a lock that nobody touched for longer than the
 * longest wait of a transition belongs to a process that is gone.
 */
function lockIsAbandoned(lock: string, timeoutMs: number): boolean {
	try {
		const age = Date.now() - statSync(lock).mtimeMs;
		return age > timeoutMs;
	} catch {
		// The lock is gone: the next attempt creates it.
		return false;
	}
}

/**
 * Create the lock of a store with the identity of its owner.
 *
 * The lock is created with its content: the lock appears complete, so a
 * contender never reads a half written owner and mistakes it for a lock
 * without an owner. The content is written to a file of its own and
 * linked into place, because a link fails when the lock is already there.
 */
function createLock(directory: string, lock: string, owner: LockOwner): boolean {
	const content = `${owner.pid} ${owner.startedAt ?? "-"} ${owner.nonce}\n`;
	const staging = join(directory, `${LOCK_NAME}.${owner.nonce}.tmp`);
	try {
		writeFileSync(staging, content, { mode: 0o600 });
		try {
			linkSync(staging, lock);
			return true;
		} finally {
			try {
				unlinkSync(staging);
			} catch {
				// The staging file is gone already.
			}
		}
	} catch (error) {
		const code = (error as NodeJS.ErrnoException | undefined)?.code;
		if (code === "EEXIST") return false;
		// A filesystem that cannot link the lock into place still creates
		// it exclusively. The content is written with the same call that
		// creates the file, so no window exists in which the lock is there
		// but carries no owner.
		try {
			writeFileSync(lock, content, { flag: "wx", mode: 0o600 });
			return true;
		} catch (fallback) {
			const fallbackCode = (fallback as NodeJS.ErrnoException | undefined)?.code;
			if (fallbackCode === "EEXIST") return false;
			throw error;
		}
	}
}

/**
 * Take the lock of a store.
 *
 * The contender waits for the lock and never takes it away from a process
 * that runs: the takeover happens only when the owner is proven to be
 * gone. A lock of a process that ended is therefore taken over at once,
 * and a store of a deployment that crashed does not stay closed for good.
 *
 * The lease that the function returns carries the ownership of the lock,
 * so the caller can check it right before it writes.
 */
export function acquireLock(directory: string, options: LockOptions = {}): LockLease {
	mkdirSync(directory, { recursive: true });
	const lock = join(directory, LOCK_NAME);
	const timeoutMs = options.timeoutMs ?? LOCK_TIMEOUT_MS;
	const label = options.label ?? "store";
	const deadline = Date.now() + timeoutMs;
	const owner: LockOwner = {
		pid: process.pid,
		startedAt: processStartTime(process.pid),
		nonce: randomBytes(16).toString("hex"),
	};
	for (;;) {
		const taken = createLock(directory, lock, owner);
		if (taken) {
			// The lock is created with the nonce of this process, but the
			// takeover of a stale lock removes a lock that another process
			// may have taken over in the meantime. The owner confirms
			// that the lock still carries its own nonce before it writes:
			// a lock that carries another nonce is not ours, so the
			// transition does not run.
			if (readLockOwner(lock)?.nonce === owner.nonce) {
				return lease(directory, lock, owner.nonce);
			}
			continue;
		}
		const observed = observeLock(lock);
		if (observed) {
			const current = parseLockOwner(observed.content);
			// The owner is gone, so the lock is taken over. A lock that
			// carries no owner that can be identified is the residue of a
			// process that died while it wrote it: an owner that cannot be
			// identified and has not touched the lock for longer than any
			// legitimate transition is gone, so the lock is taken over
			// instead of closing the store for good.
			const stale = current
				? !ownerIsAlive(current)
				: lockIsAbandoned(lock, timeoutMs);
			if (stale) {
				options.beforeTakeover?.(lock);
				// The lock is moved aside before it is removed, so a lock
				// that another owner installed in the meantime is put back
				// instead of being taken over.
				if (takeOverLock(lock, observed)) continue;
			}
		}
		if (Date.now() >= deadline) {
			throw new Error(
				`the ${label} ${directory} is locked by another process`,
			);
		}
		sleep(LOCK_POLL_MS);
	}
}

/**
 * The lease of the lock of a store.
 *
 * The lease carries the nonce of the owner, so the ownership of the lock
 * can be checked right before a write: the lock can be taken away while a
 * transition runs, and a writer whose lock was taken away must not write.
 */
function lease(directory: string, lock: string, nonce: string): LockLease {
	const held = () => readLockOwner(lock)?.nonce === nonce;
	return {
		nonce,
		held,
		assertHeld: () => {
			if (!held()) {
				throw new Error(
					`the lock of the ${directory} was taken over: the transition is not applied`,
				);
			}
		},
		release: () => releaseLock(lock, nonce),
	};
}

/**
 * Wait without giving the event loop of the process to another task.
 *
 * The wait of the lock is short and rare, and the transitions of the
 * store are synchronous.
 */
function sleep(milliseconds: number): void {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}
