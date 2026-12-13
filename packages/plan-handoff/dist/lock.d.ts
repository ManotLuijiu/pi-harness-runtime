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
/**
 * The name of the lock of a store.
 *
 * The lock is a file of the store, so the processes of a deployment share
 * it.
 */
export declare const LOCK_NAME = ".lock";
/**
 * The longest a transition waits for the lock of a store.
 */
export declare const LOCK_TIMEOUT_MS = 10000;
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
 * The owner of a lock, when the content of the lock names one.
 *
 * The lock carries one line: the process, the start time of the process
 * (where the system can be asked for it) and the nonce of the owner.
 *
 * A content that names no owner carries none: the caller treats it as
 * unknown and never takes it over on the strength of a timeout.
 */
export declare function parseLockOwner(content: string): LockOwner | null;
/**
 * Read the owner of a lock.
 *
 * A lock that cannot be read carries no owner: the caller treats it as
 * unknown and never takes it over on the strength of a timeout.
 */
export declare function readLockOwner(lock: string): LockOwner | null;
/**
 * Observe the lock at a path.
 *
 * The observation returns null when the lock cannot be read: the caller
 * waits for the lock and tries again.
 */
export declare function observeLock(lock: string): LockIdentity | null;
/**
 * Is the observed lock the lock that was moved aside?
 *
 * The inode and the device tell the files apart, and the content tells
 * them apart when a filesystem reuses the inode of a file that was
 * removed. A lock that answers the question is the lock that was
 * observed.
 */
export declare function sameLock(left: LockIdentity, right: LockIdentity): boolean;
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
export declare function takeOverLock(lock: string, observed: LockIdentity): boolean;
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
export declare function releaseLock(lock: string, nonce: string): void;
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
export declare function acquireLock(directory: string, options?: LockOptions): LockLease;
//# sourceMappingURL=lock.d.ts.map