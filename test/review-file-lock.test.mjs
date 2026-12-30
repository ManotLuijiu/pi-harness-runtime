/**
 * The lock of a file that the sessions of the machine share.
 *
 * The lock of the queue of the reviews and the lock of the rounds of a
 * task are held by one session at a time. The lock of a session that is
 * gone may be taken over, and the lock of a session that still runs may
 * not: a lock that is removed while its owner works lets two sessions
 * write the same file at the same time.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	lockIsStale,
	processIsAlive,
	withFileLock,
} from "../harness/agent-communication/review/file-lock.ts";

/**
 * A lock file of a session that is gone.
 *
 * The pid of the file is a pid that no process of the machine has, and
 * the file is older than the lock of a live session.
 */
function deadLock(path, ageMs = 120_000) {
	writeFileSync(path, "999999999\n", "utf8");
	const old = new Date(Date.now() - ageMs);
	utimesSync(path, old, old);
	return path;
}

/**
 * A lock file of a session that runs.
 */
function liveLock(path, ageMs = 120_000) {
	writeFileSync(path, `${process.pid}\n`, "utf8");
	const old = new Date(Date.now() - ageMs);
	utimesSync(path, old, old);
	return path;
}

test("the lock of a session that runs is never the lock of a dead one", () => {
	const dir = mkdtempSync(join(tmpdir(), "review-lock-"));
	try {
		const live = liveLock(join(dir, "live.lock"));
		const dead = deadLock(join(dir, "dead.lock"));
		assert.equal(lockIsStale(live), false, "a live session keeps its lock");
		assert.equal(lockIsStale(dead), true, "a dead session does not");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("the lock of a session that is gone is taken over", () => {
	const dir = mkdtempSync(join(tmpdir(), "review-lock-"));
	try {
		const path = join(dir, "queue.lock");
		deadLock(path);
		const inside = withFileLock(path, () => readFileSync(path, "utf8"));
		assert.equal(inside.trim(), String(process.pid), "the lock is ours now");
		// The lock is released at the end of the body.
		assert.throws(() => statSync(path));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("the release of a lock keeps the lock of another session", () => {
	const dir = mkdtempSync(join(tmpdir(), "review-lock-"));
	try {
		const path = join(dir, "queue.lock");
		withFileLock(path, () => {
			// Another session took the lock while this one worked.
			writeFileSync(path, "999999999\n", "utf8");
		});
		assert.equal(
			readFileSync(path, "utf8").trim(),
			"999999999",
			"the lock of the other session is not removed",
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("the pid of a session tells whether it is still there", () => {
	assert.equal(processIsAlive(process.pid), true);
	assert.equal(processIsAlive(999999999), false);
	assert.equal(processIsAlive(0), false);
	assert.equal(processIsAlive(-1), false);
});
