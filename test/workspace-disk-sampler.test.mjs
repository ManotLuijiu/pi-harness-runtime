/**
 * The sampler of the disk status.
 *
 * The sampler owns the lifecycle of the measurement: the first sample, the
 * refresh at most once a minute, the deduplication of the reads, the guard
 * against overlapping reads of the same workspace, the drop of a result
 * that belongs to a previous workspace and the disposal of the timer.
 *
 * The suite uses injected measurements, an injected clock and controlled
 * pending promises, so it never touches the filesystem of the machine and
 * never depends on the wall clock.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import {
	DISK_REFRESH_INTERVAL_MS,
	DISK_STALE_LIMIT_MS,
	WorkspaceDiskSampler,
	readDiskThresholdSettings,
} from "../harness/workspace-disk-sampler.ts";

const GIB = 1024n * 1024n * 1024n;

/**
 * A measurement that succeeded.
 *
 * @param {object} options the values of the measurement
 * @returns {object} a snapshot of the disk
 */
function availableSnapshot(options = {}) {
	const available = options.availableBytes ?? 55n * GIB;
	const total = options.totalBytes ?? 100n * GIB;
	const free = options.freeBytes ?? available;
	return {
		status: "available",
		level: options.level ?? "normal",
		path: options.path ?? "/workspace",
		device: null,
		totalBytes: total,
		availableBytes: available,
		freeBytes: free,
		usedBytes: total - free,
		usedPercent: 45,
		measuredAt: options.measuredAt ?? 1_000,
		stale: false,
		error: null,
	};
}

/**
 * A measurement that failed.
 *
 * @param {object} options the values of the failure
 * @returns {object} a snapshot of the disk
 */
function unavailableSnapshot(options = {}) {
	return {
		status: "unavailable",
		level: "unknown",
		path: options.path ?? "/workspace",
		device: null,
		totalBytes: 0n,
		availableBytes: 0n,
		freeBytes: 0n,
		usedBytes: 0n,
		usedPercent: null,
		measuredAt: options.measuredAt ?? 1_000,
		stale: false,
		error: options.error ?? "unknown",
	};
}

/**
 * The thresholds that the reader of the tests returns.
 */
const THRESHOLDS = {
	thresholds: { warnFreeBytes: 15n * GIB, critFreeBytes: 5n * GIB },
	problems: [],
};

/**
 * A promise that the test resolves when it wants.
 */
function deferred() {
	let resolve;
	let reject;
	const promise = new Promise((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

/**
 * Wait for the microtasks of the pending promises.
 */
async function settle() {
	await new Promise((resolve) => setTimeout(resolve, 0));
}

test("the sampler reads the disk once when it starts", async () => {
	let reads = 0;
	const sampler = new WorkspaceDiskSampler({
		measure: async () => {
			reads += 1;
			return availableSnapshot();
		},
		readThresholds: async () => THRESHOLDS,
		now: () => 1_000,
	});

	sampler.start("/workspace");
	await settle();

	assert.equal(reads, 1);
	assert.equal(sampler.current?.status, "available");
	assert.equal(sampler.getWorkspace(), "/workspace");
	sampler.dispose();
});

test("the sampler refreshes at most once a minute", async () => {
	let reads = 0;
	let clock = 1_000;
	const sampler = new WorkspaceDiskSampler({
		measure: async () => {
			reads += 1;
			return availableSnapshot();
		},
		readThresholds: async () => THRESHOLDS,
		now: () => clock,
	});

	sampler.start("/workspace");
	await settle();
	assert.equal(reads, 1);

	// A refresh inside the interval is skipped.
	clock += DISK_REFRESH_INTERVAL_MS - 1;
	await sampler.sample("/workspace");
	assert.equal(reads, 1);

	// A refresh after the interval runs.
	clock += 1;
	await sampler.sample("/workspace");
	assert.equal(reads, 2);
	sampler.dispose();
});

test("the sampler never runs two measurements of the same workspace at once", async () => {
	let reads = 0;
	const pending = deferred();
	const sampler = new WorkspaceDiskSampler({
		measure: async () => {
			reads += 1;
			await pending.promise;
			return availableSnapshot();
		},
		readThresholds: async () => THRESHOLDS,
		now: () => 1_000,
	});

	sampler.start("/workspace");
	await settle();
	// The first measurement is still running.
	const joined = sampler.sample("/workspace", { force: true });
	assert.equal(reads, 1);

	pending.resolve();
	await joined;
	await settle();
	assert.equal(sampler.current?.status, "available");
	sampler.dispose();
});

test("the sampler drops the result of a workspace that is no longer measured", async () => {
	const pending = deferred();
	const updates = [];
	const sampler = new WorkspaceDiskSampler({
		measure: async (path) => {
			if (path === "/workspace") {
				await pending.promise;
				return availableSnapshot({ path });
			}
			return availableSnapshot({ path });
		},
		readThresholds: async () => THRESHOLDS,
		now: () => 1_000,
		onUpdate: (snapshot) => updates.push(snapshot),
	});

	sampler.start("/workspace");
	await settle();
	// The workspace changes while the first measurement is still running.
	sampler.setWorkspace("/other");
	await settle();

	// The late result of the first workspace must not be published.
	pending.resolve();
	await settle();

	assert.equal(sampler.getWorkspace(), "/other");
	assert.equal(sampler.current?.path, "/other");
	assert.equal(
		updates.filter((snapshot) => snapshot?.path === "/workspace").length,
		0,
	);
	sampler.dispose();
});

test("the sampler keeps a last known value as stale after a failed refresh", async () => {
	let clock = 1_000;
	let reads = 0;
	const sampler = new WorkspaceDiskSampler({
		measure: async () => {
			reads += 1;
			if (reads === 1) return availableSnapshot({ measuredAt: clock });
			return unavailableSnapshot({ error: "permission", measuredAt: clock });
		},
		readThresholds: async () => THRESHOLDS,
		now: () => clock,
	});

	sampler.start("/workspace");
	await settle();
	assert.equal(sampler.current?.status, "available");
	assert.equal(sampler.current?.stale, false);

	// The next refresh fails: the last known value stays, but it is stale.
	clock += DISK_REFRESH_INTERVAL_MS;
	await sampler.sample("/workspace", { force: true });
	assert.equal(sampler.current?.status, "available");
	assert.equal(sampler.current?.stale, true);
	assert.equal(sampler.current?.error, "permission");

	// A stale value that is too old is dropped: an old healthy value must
	// never be read as the current state.
	clock += DISK_STALE_LIMIT_MS + 1;
	await sampler.sample("/workspace", { force: true });
	assert.equal(sampler.current?.status, "unavailable");
	assert.equal(sampler.current?.stale, false);
	sampler.dispose();
});

test("the sampler stops its timer and drops a late result when it is disposed", async () => {
	const pending = deferred();
	const updates = [];
	let reads = 0;
	const sampler = new WorkspaceDiskSampler({
		measure: async () => {
			reads += 1;
			await pending.promise;
			return availableSnapshot();
		},
		readThresholds: async () => THRESHOLDS,
		now: () => 1_000,
		onUpdate: (snapshot) => updates.push(snapshot),
	});

	sampler.start("/workspace");
	await settle();
	sampler.dispose();

	// The measurement that was still running must not publish anything.
	pending.resolve();
	await settle();
	assert.equal(updates.length, 0);
	assert.equal(sampler.current, null);

	// A disposed sampler never reads again.
	await sampler.sample("/workspace", { force: true });
	assert.equal(reads, 1);
});

test("the sampler refreshes itself on its own timer", async () => {
	let reads = 0;
	const sampler = new WorkspaceDiskSampler({
		measure: async () => {
			reads += 1;
			return availableSnapshot();
		},
		readThresholds: async () => THRESHOLDS,
		now: () => Date.now(),
		refreshIntervalMs: 20,
	});

	sampler.start("/workspace");
	await settle();
	assert.equal(reads, 1);

	await new Promise((resolve) => setTimeout(resolve, 120));
	assert.ok(reads >= 2, `the timer must refresh the value, reads: ${reads}`);

	sampler.dispose();
	const readsAfterDispose = reads;
	await new Promise((resolve) => setTimeout(resolve, 80));
	assert.equal(reads, readsAfterDispose);
});

test("the timer of the sampler refreshes the value even when the rate limit would skip it", async () => {
	// The clock of the sampler stands still, so the rate limit of a
	// measurement would skip every tick of the timer. The timer is the
	// pacer of the refresh, so its tick has to measure: otherwise the
	// value of the row is never refreshed.
	let reads = 0;
	const sampler = new WorkspaceDiskSampler({
		measure: async () => {
			reads += 1;
			return availableSnapshot();
		},
		readThresholds: async () => THRESHOLDS,
		now: () => 1_000,
		refreshIntervalMs: 20,
	});

	sampler.start("/workspace");
	await settle();
	assert.equal(reads, 1);

	await new Promise((resolve) => setTimeout(resolve, 120));
	assert.ok(
		reads >= 2,
		`the timer must refresh the value, reads: ${reads}`,
	);
	sampler.dispose();
});

test("the timer of the sampler reads the disk at most once per interval", async () => {
	// The timer paces the refresh, so the reads of one interval must not
	// pile up: the sampler measures once per interval and no more.
	let reads = 0;
	const sampler = new WorkspaceDiskSampler({
		measure: async () => {
			reads += 1;
			return availableSnapshot();
		},
		readThresholds: async () => THRESHOLDS,
		now: () => Date.now(),
		refreshIntervalMs: 40,
	});

	sampler.start("/workspace");
	await settle();
	assert.equal(reads, 1);

	await new Promise((resolve) => setTimeout(resolve, 100));
	// The first read plus one read per elapsed interval.
	assert.ok(
		reads <= 4,
		`the timer must not read the disk more than once per interval, reads: ${reads}`,
	);
	assert.ok(
		reads >= 2,
		`the timer must refresh the value, reads: ${reads}`,
	);
	sampler.dispose();
});

test("the settings of the project override the settings of the agent", async () => {
	const files = {
		"/agent/settings.json": JSON.stringify({
			diskStatus: { warnFreeGiB: 40, critFreeGiB: 20 },
		}),
		"/project/.pi/settings.json": JSON.stringify({
			diskStatus: { warnFreeGiB: 10, critFreeGiB: 2 },
		}),
	};

	const resolved = await readDiskThresholdSettings({
		cwd: "/project",
		agentDir: "/agent",
		readFile: async (path) => files[path],
	});

	assert.equal(resolved.thresholds.warnFreeBytes, 10n * GIB);
	assert.equal(resolved.thresholds.critFreeBytes, 2n * GIB);
	assert.deepEqual(resolved.problems, []);
});

test("the settings of the agent are used when the project has none", async () => {
	const files = {
		"/agent/settings.json": JSON.stringify({
			diskStatus: { warnFreeGiB: 40, critFreeGiB: 20 },
		}),
	};

	const resolved = await readDiskThresholdSettings({
		cwd: "/project",
		agentDir: "/agent",
		readFile: async (path) => files[path],
	});

	assert.equal(resolved.thresholds.warnFreeBytes, 40n * GIB);
	assert.equal(resolved.thresholds.critFreeBytes, 20n * GIB);
});

test("a broken settings file leaves the defaults in place", async () => {
	const resolved = await readDiskThresholdSettings({
		cwd: "/project",
		agentDir: "/agent",
		readFile: async () => "{ this is not json",
	});

	assert.equal(resolved.thresholds.warnFreeBytes, 15n * GIB);
	assert.equal(resolved.thresholds.critFreeBytes, 5n * GIB);
});

test("an impossible threshold falls back to the defaults and reports the problem", async () => {
	const files = {
		"/project/.pi/settings.json": JSON.stringify({
			diskStatus: { warnFreeGiB: 5, critFreeGiB: 15 },
		}),
	};

	const resolved = await readDiskThresholdSettings({
		cwd: "/project",
		agentDir: "/agent",
		readFile: async (path) => files[path],
	});

	assert.equal(resolved.thresholds.warnFreeBytes, 15n * GIB);
	assert.equal(resolved.thresholds.critFreeBytes, 5n * GIB);
	assert.equal(resolved.problems.length, 1);
});

test("a workspace switch during an outstanding read keeps one measurement in flight", async () => {
	const pending = deferred();
	let reads = 0;
	let running = 0;
	let mostConcurrent = 0;
	const sampler = new WorkspaceDiskSampler({
		measure: async (path) => {
			reads += 1;
			running += 1;
			mostConcurrent = Math.max(mostConcurrent, running);
			try {
				if (path === "/workspace") await pending.promise;
				return availableSnapshot({ path });
			} finally {
				running -= 1;
			}
		},
		readThresholds: async () => THRESHOLDS,
		now: () => 1_000,
	});

	sampler.start("/workspace");
	await settle();
	assert.equal(reads, 1);

	// The workspace changes while the first measurement is still running.
	sampler.setWorkspace("/other");
	await settle();

	// The second measurement must not run beside the first one.
	assert.equal(reads, 1);
	assert.equal(mostConcurrent, 1);

	// The first measurement settles and only then the new workspace is read.
	pending.resolve();
	await settle();
	await settle();

	assert.equal(reads, 2);
	assert.equal(mostConcurrent, 1);
	sampler.dispose();
});

test("the deferred measurement of a new workspace is the one that is published", async () => {
	const pending = deferred();
	const updates = [];
	const sampler = new WorkspaceDiskSampler({
		measure: async (path) => {
			if (path === "/workspace") await pending.promise;
			return availableSnapshot({ path });
		},
		readThresholds: async () => THRESHOLDS,
		now: () => 1_000,
		onUpdate: (snapshot) => updates.push(snapshot),
	});

	sampler.start("/workspace");
	await settle();
	sampler.setWorkspace("/other");
	await settle();

	// The late result of the old workspace is dropped and the deferred
	// measurement of the new workspace is the one that is published.
	pending.resolve();
	await settle();
	await settle();

	assert.equal(sampler.getWorkspace(), "/other");
	assert.equal(sampler.current?.path, "/other");
	assert.equal(
		updates.filter((snapshot) => snapshot?.path === "/workspace").length,
		0,
	);
	assert.equal(
		updates.filter((snapshot) => snapshot?.path === "/other").length,
		1,
	);
	sampler.dispose();
});
