/**
 * The identity of a validation run.
 *
 * The ledger of the runs is shared by every session of the machine, and
 * the ids of the items are session-local: the run 42 of one session and
 * the run 42 of another session are two different runs. A run is
 * therefore evidence of the work of the session that recorded it, and
 * the record says which session that was.
 */
import { test } from "node:test";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import assert from "node:assert/strict";

import {
	ValidationLedger,
	parseRunRecord,
	runMatchesIdentity,
} from "../packages/jev-judge/dist/validation-ledger.js";
import {
	identityIsKnown,
	validationSelectionOf,
} from "../harness/agent-communication/review/validation-item.ts";
import {
	readTaskIdentity,
	taskIdentityPath,
	writeTaskIdentity,
} from "../harness/agent-communication/review/task-identity.ts";

const DIGEST = "b".repeat(64);

/**
 * The identity of the task that reads the runs.
 */
function identity(overrides = {}) {
	return {
		workspace: "/work/space",
		sessionId: "session-1",
		workflowId: "workflow-1",
		...overrides,
	};
}

/**
 * A run of the ledger, as the selection reads it.
 */
function runFact(overrides = {}) {
	return {
		tier: "full",
		status: "passed",
		codeDigest: DIGEST,
		...overrides,
	};
}

/**
 * A ledger of its own, in a directory of its own.
 */
function ledgerOf() {
	const home = mkdtempSync(join(tmpdir(), "validation-identity-"));
	const ledger = new ValidationLedger({ path: join(home, "validation-runs.jsonl") });
	return { home, ledger };
}

/**
 * An item of the session that carries a plan.
 */
function plannedItem(id = 42) {
	return {
		id,
		status: "pending",
		metadata: {
			validationPlan: {
				fast: { command: "bun test tests/fast" },
				full: { command: "bun test tests/full" },
				finalTierRequired: true,
			},
		},
	};
}

test("a record of a run carries the workspace, the session and the workflow", () => {
	const { home, ledger } = ledgerOf();
	try {
		const record = ledger.record({
			tier: "full",
			status: "passed",
			itemId: 42,
			workspace: "/work/space",
			sessionId: "session-1",
			workflowId: "workflow-1",
		});
		assert.equal(record.workspace, "/work/space");
		assert.equal(record.sessionId, "session-1");
		assert.equal(record.workflowId, "workflow-1");
		const parsed = parseRunRecord(JSON.stringify(record));
		assert.equal(parsed.sessionId, "session-1");
		assert.equal(parsed.workflowId, "workflow-1");
		assert.equal(parsed.workspace, "/work/space");
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test("the run of another session is not a run of this item", () => {
	const { home, ledger } = ledgerOf();
	try {
		ledger.record({ tier: "full", status: "passed", itemId: 42, sessionId: "session-1" });
		ledger.record({ tier: "full", status: "passed", itemId: 42, sessionId: "session-2" });
		assert.equal(ledger.runsFor(42).length, 2);
		assert.equal(ledger.runsFor(42, { sessionId: "session-1" }).length, 1);
		assert.equal(
			ledger.runsFor(42, { sessionId: "session-1" })[0].sessionId,
			"session-1",
		);
		assert.equal(ledger.runsFor(42, { sessionId: "session-3" }).length, 0);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test("a run that names no session is evidence of nothing", () => {
	const { home, ledger } = ledgerOf();
	try {
		ledger.record({ tier: "full", status: "passed", itemId: 42 });
		assert.equal(ledger.runsFor(42).length, 1);
		assert.equal(ledger.runsFor(42, { sessionId: "session-1" }).length, 0);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test("the state of an item reads the runs of its own session only", () => {
	const { home, ledger } = ledgerOf();
	try {
		ledger.record({
			tier: "full",
			status: "passed",
			itemId: 42,
			sessionId: "session-2",
		});
		const other = ledger.stateFor(plannedItem(), { sessionId: "session-1" });
		assert.equal(other.full.status, "not-run");
		assert.equal(other.finalTierPending, true);
		const own = ledger.stateFor(plannedItem(), { sessionId: "session-2" });
		assert.equal(own.full.status, "passed");
		assert.equal(own.finalTierPending, false);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test("a run of another workspace is not a run of this item", () => {
	const { home, ledger } = ledgerOf();
	try {
		ledger.record({
			tier: "full",
			status: "passed",
			itemId: 42,
			workspace: "/work/one",
			sessionId: "session-1",
		});
		assert.equal(
			ledger.runsFor(42, { workspace: "/work/one", sessionId: "session-1" }).length,
			1,
		);
		assert.equal(
			ledger.runsFor(42, { workspace: "/work/two", sessionId: "session-1" }).length,
			0,
		);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test("a run of another workflow is not a run of this item", () => {
	const { home, ledger } = ledgerOf();
	try {
		ledger.record({
			tier: "full",
			status: "passed",
			itemId: 42,
			sessionId: "session-1",
			workflowId: "workflow-1",
		});
		assert.equal(
			ledger.runsFor(42, {
				sessionId: "session-1",
				workflowId: "workflow-1",
			}).length,
			1,
		);
		assert.equal(
			ledger.runsFor(42, {
				sessionId: "session-1",
				workflowId: "workflow-2",
			}).length,
			0,
		);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test("the comparison of an identity is strict", () => {
	const run = {
		ts: "2026-12-30T00:00:00.000Z",
		tier: "full",
		status: "passed",
		sessionId: "session-1",
	};
	assert.equal(runMatchesIdentity(run, { sessionId: "session-1" }), true);
	assert.equal(runMatchesIdentity(run, { sessionId: "session-2" }), false);
	assert.equal(runMatchesIdentity(run, { workflowId: "workflow-1" }), false);
	assert.equal(runMatchesIdentity(run, { workspace: "/work/one" }), false);
});

test("a run of another session is not evidence of the task", () => {
	const selection = validationSelectionOf(
		[],
		[runFact({ sessionId: "session-2" })],
		DIGEST,
		identity(),
	);
	assert.equal(selection.kind, "planless");
	assert.equal(selection.run, undefined);
});

test("a run of another workflow is not evidence of the task", () => {
	const selection = validationSelectionOf(
		[],
		[runFact({ workflowId: "workflow-2" })],
		DIGEST,
		identity(),
	);
	assert.equal(selection.kind, "planless");
	assert.equal(selection.run, undefined);
});

test("a run of another workspace is not evidence of the task", () => {
	const selection = validationSelectionOf(
		[],
		[runFact({ workspace: "/work/other" })],
		DIGEST,
		identity(),
	);
	assert.equal(selection.kind, "planless");
	assert.equal(selection.run, undefined);
});

test("a run that names no session is not evidence of the task", () => {
	const selection = validationSelectionOf([], [runFact()], DIGEST, identity());
	assert.equal(selection.kind, "planless");
	assert.equal(selection.run, undefined);
});

test("a run of the identity of the task is its evidence", () => {
	const selection = validationSelectionOf(
		[],
		[
			runFact({
				workspace: "/work/space",
				sessionId: "session-1",
				workflowId: "workflow-1",
			}),
		],
		DIGEST,
		identity(),
	);
	assert.equal(selection.kind, "planless");
	assert.equal(selection.run?.codeDigest, DIGEST);
});

test("a task whose identity is not known gets no evidence at all", () => {
	const selection = validationSelectionOf(
		[],
		[runFact({ workspace: "/work/space", sessionId: "session-1" })],
		DIGEST,
		{ workspace: "/work/space" },
	);
	assert.equal(selection.kind, "ambiguous");
	assert.match(selection.reason, /identity of the task is not known/);
});

test("the identity of a task needs the workspace and the workflow", () => {
	assert.equal(identityIsKnown(identity()), true);
	assert.equal(identityIsKnown({ workspace: "/work/space" }), false);
	assert.equal(identityIsKnown({ workflowId: "workflow-1" }), false);
	assert.equal(identityIsKnown(undefined), false);
});

test("the identity of the task is published for the recorder of the runs", () => {
	const home = mkdtempSync(join(tmpdir(), "identity-home-"));
	const before = process.env.HOME;
	process.env.HOME = home;
	try {
		const workspace = "/work/space/one";
		assert.equal(
			writeTaskIdentity({ workspace, sessionId: "session-1", workflowId: "workflow-1" }),
			true,
		);
		const read = readTaskIdentity(workspace);
		assert.deepEqual(read, {
			workspace,
			sessionId: "session-1",
			workflowId: "workflow-1",
		});
		assert.equal(
			readTaskIdentity("/work/space/two"),
			undefined,
			"the identity of another workspace is never read",
		);
	} finally {
		if (before === undefined) delete process.env.HOME;
		else process.env.HOME = before;
		rmSync(home, { recursive: true, force: true });
	}
});

test("an identity that names no session or no workflow is never published", () => {
	const home = mkdtempSync(join(tmpdir(), "identity-home-"));
	const before = process.env.HOME;
	process.env.HOME = home;
	try {
		assert.equal(
			writeTaskIdentity({
				workspace: "/work/space/one",
				sessionId: "",
				workflowId: "workflow-1",
			}),
			false,
		);
		assert.equal(readTaskIdentity("/work/space/one"), undefined);
	} finally {
		if (before === undefined) delete process.env.HOME;
		else process.env.HOME = before;
		rmSync(home, { recursive: true, force: true });
	}
});

test("the harness publishes the identity and reads the runs with it", () => {
	const source = readFileSync(new URL("../index.ts", import.meta.url), "utf8");
	assert.match(source, /function publishTaskIdentity\(\)/);
	assert.match(source, /writeTaskIdentity\(identity\)/);
	assert.match(source, /validationSelectionOf\(items, runs, digest, identity\)/);
	assert.match(source, /ledger\.stateFor\(item as never, identity\)/);
});

test("an identity file that names another workspace is never read", () => {
	const home = mkdtempSync(join(tmpdir(), "identity-home-"));
	const before = process.env.HOME;
	process.env.HOME = home;
	try {
		const workspace = "/work/space/one";
		const path = taskIdentityPath(workspace);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(
			path,
			JSON.stringify({
				workspace: "/work/space/two",
				sessionId: "session-1",
				workflowId: "workflow-1",
			}),
			"utf8",
		);
		assert.equal(
			readTaskIdentity(workspace),
			undefined,
			"the identity of another workspace is never read",
		);
	} finally {
		if (before === undefined) delete process.env.HOME;
		else process.env.HOME = before;
		rmSync(home, { recursive: true, force: true });
	}
});
