/**
 * The validation of a task that carries no plan.
 *
 * A task without a plan of a validation is proved by a run of the test
 * suite, and the run has to be the run that measured the code that is
 * now. The run of the ledger is written by the script of the
 * validation, so the run of the script and the digest of the code have
 * to be the same scope: otherwise the run of the suite says nothing
 * about the code of the task.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { codeDigestOfRepository } from "../harness/code-digest.ts";
import { writeTaskIdentity } from "../harness/agent-communication/review/task-identity.ts";
import { validationSelectionOf } from "../harness/agent-communication/review/validation-item.ts";
import { evaluateSatisfaction } from "../harness/agent-communication/review/auto-start.ts";
import { parseLedgerContent } from "../packages/jev-judge/dist/validation-ledger.js";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const index = readFileSync(new URL("../index.ts", import.meta.url), "utf8");

/**
 * The runs of a ledger, as the selection reads them.
 */
function runsOf(content) {
	return parseLedgerContent(content).map((run) => ({
		itemId: run.itemId,
		tier: run.tier,
		status: run.status,
		...(run.codeDigest ? { codeDigest: run.codeDigest } : {}),
		...(run.workspace ? { workspace: run.workspace } : {}),
		...(run.sessionId ? { sessionId: run.sessionId } : {}),
		...(run.workflowId ? { workflowId: run.workflowId } : {}),
	}));
}

/**
 * The identity of the task that reads the runs.
 */
const identity = {
	workspace: realpathSync(repoRoot),
	sessionId: "session-planless",
	workflowId: "workflow-planless",
};

test("the run of the test suite of the script measures the code of the repository", () => {
	const home = mkdtempSync(join(tmpdir(), "planless-ledger-"));
	try {
		const ledgerFile = join(home, "validation-runs.jsonl");
		const candidateFile = join(home, "candidate.json");
		// The identity of the task is published in the home of the test, so
		// the recorder of the run names the task it belongs to and the test
		// never reads the identity of the machine.
		const before = process.env.HOME;
		process.env.HOME = home;
		try {
			assert.equal(writeTaskIdentity(identity), true, "the identity was published");
		} finally {
			if (before === undefined) delete process.env.HOME;
			else process.env.HOME = before;
		}
		// The candidate of the code is captured before the test runs, and the
		// run of the suite is bound to that candidate.
		execFileSync(
			"bun",
			["scripts/validation-run.ts", "--capture", "--workspace", repoRoot, "--out", candidateFile],
			{
				cwd: repoRoot,
				encoding: "utf8",
				env: { ...process.env, HOME: home, PI_VALIDATION_LEDGER: ledgerFile },
			},
		);
		execFileSync(
			"bun",
			[
				"scripts/validation-run.ts",
				"--item",
				"42",
				"--tier",
				"full",
				"--status",
				"passed",
				"--workspace",
				repoRoot,
				"--candidate",
				candidateFile,
			],
			{
				cwd: repoRoot,
				encoding: "utf8",
				env: { ...process.env, HOME: home, PI_VALIDATION_LEDGER: ledgerFile },
			},
		);
		const runs = runsOf(readFileSync(ledgerFile, "utf8"));
		const digest = codeDigestOfRepository(repoRoot);
		const run = runs.find((entry) => entry.tier === "full");
		assert.ok(run, "the script recorded the run of the final tier");
		assert.equal(run.codeDigest, digest, "the run measured the code that is now");
		assert.equal(run.sessionId, identity.sessionId, "the run names its session");
		assert.equal(run.workflowId, identity.workflowId, "the run names its workflow");

		const selection = validationSelectionOf([], runs, digest, identity);
		assert.equal(selection.kind, "planless");
		assert.equal(selection.run?.codeDigest, digest);

		const decision = evaluateSatisfaction({
			openWorkItems: [],
			validation: { kind: "planless", full: { status: "passed" } },
			finalRun: {
				status: run.status,
				tier: run.tier,
				codeDigest: run.codeDigest,
			},
			codeDigest: digest,
			openFindings: [],
			running: false,
		});
		assert.equal(decision.satisfied, true, decision.reason);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test("the production path reads the ledger, the digest of the code and the plan of the task", () => {
	assert.match(index, /validationSelectionOf\(/);
	assert.match(index, /codeDigestOfRepository\(/);
	assert.match(index, /ledger\.read\(\)/);
	assert.match(index, /validationSelectionOf\(items, runs, digest, identity\)/);
	assert.match(index, /ledger\.stateFor\(item as never, identity\)/);
	assert.match(index, /kind: "planless"/);
	assert.match(index, /kind: "unknown"/);
	assert.match(index, /kind: "planned"/);
});
