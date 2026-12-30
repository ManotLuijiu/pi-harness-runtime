/**
 * The validation run is bound to the candidate that ran.
 *
 * A run of the ledger says that the tests were green, but not on which code.
 * The digest of the candidate closes that gap: it names the content of the
 * files of the scope, and a later comparison with the code of the moment
 * tells whether the code changed after the run.
 *
 * The facts that are proven here:
 *
 * - the digest of the record is the digest of the candidate that ran, and
 *   not the digest of the worktree at the moment of the record: a code that
 *   changed after the test does not take the credit of the test;
 * - the scope of the code resolves against the workspace under test, and not
 *   against the checkout of the script;
 * - a path that the scope cannot cover is refused and named, so a scope that
 *   lost a file never becomes a digest that looks complete;
 * - a run that passed and names no candidate is refused: a green result
 *   without the code it measured says nothing about the code.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { codeDigestOfRepository } from "../harness/code-digest.ts";
import { writeTaskIdentity } from "../harness/agent-communication/review/task-identity.ts";
import { parseLedgerContent } from "../packages/jev-judge/dist/validation-ledger.js";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const script = join(repoRoot, "scripts", "validation-run.ts");

function tempDir(prefix) {
	return mkdtempSync(join(tmpdir(), prefix));
}

/**
 * A repository with one changed file: the file is the scope of the code.
 */
function workspaceWithChange(prefix) {
	const root = tempDir(prefix);
	execFileSync("git", ["init", "-q"], { cwd: root });
	execFileSync("git", ["config", "user.email", "t@example.com"], { cwd: root });
	execFileSync("git", ["config", "user.name", "test"], { cwd: root });
	writeFileSync(join(root, "a.ts"), "export const a = 1;\n");
	return root;
}

/**
 * Run the recorder and report how it ended.
 */
function recorder(args, options = {}) {
	const env = { ...process.env };
	if (options.ledger) env.PI_VALIDATION_LEDGER = options.ledger;
	// The home of the run decides where the identity of the task is read
	// from, so a test never reads the identity of the machine.
	if (options.home) env.HOME = options.home;
	return spawnSync("bun", [script, ...args], {
		cwd: options.cwd ?? repoRoot,
		encoding: "utf8",
		env,
	});
}

/**
 * Publish the identity of a task in the home of a test.
 */
function publishIdentity(home, identity) {
	const before = process.env.HOME;
	process.env.HOME = home;
	try {
		return writeTaskIdentity(identity);
	} finally {
		if (before === undefined) delete process.env.HOME;
		else process.env.HOME = before;
	}
}

/**
 * The runs of a ledger.
 */
function runsOf(ledger) {
	if (!existsSync(ledger)) return [];
	return parseLedgerContent(readFileSync(ledger, "utf8"));
}

test("the recorded digest is the digest of the candidate that ran, not of the worktree of the moment", () => {
	const workspace = workspaceWithChange("validation-candidate-");
	const home = tempDir("validation-ledger-");
	const ledger = join(home, "runs.jsonl");
	const candidate = join(home, "candidate.json");
	try {
		// The candidate is captured before the test runs.
		const captured = recorder(["--capture", "--workspace", workspace, "--out", candidate], {
			ledger,
		});
		assert.equal(captured.status, 0, captured.stderr);

		// The code changes after the test: the credit of the test belongs to
		// the code that ran, and not to the code that came later.
		writeFileSync(join(workspace, "a.ts"), "export const a = 2;\n");
		const changed = codeDigestOfRepository(workspace);
		const capturedDigest = JSON.parse(readFileSync(candidate, "utf8")).digest;
		assert.notEqual(changed, capturedDigest, "the fixture changed the code");

		const done = recorder(
			[
				"--item",
				"84",
				"--tier",
				"full",
				"--status",
				"passed",
				"--candidate",
				candidate,
				"--workspace",
				workspace,
				"--session",
				"session-1",
				"--workflow",
				"workflow-1",
			],
			{ ledger },
		);
		assert.equal(done.status, 0, done.stderr);

		const run = runsOf(ledger)[0];
		assert.equal(run.status, "passed");
		assert.equal(run.sessionId, "session-1");
		assert.equal(run.workflowId, "workflow-1");
		assert.equal(run.workspace, workspace);
		assert.equal(run.codeDigest, capturedDigest);
		assert.notEqual(
			run.codeDigest,
			changed,
			"the record does not carry the digest of the worktree after the test",
		);
	} finally {
		rmSync(workspace, { recursive: true, force: true });
		rmSync(home, { recursive: true, force: true });
	}
});

test("the capture names the files of the scope and the digest of the code of the moment", () => {
	const workspace = workspaceWithChange("validation-scope-");
	const home = tempDir("validation-capture-");
	try {
		const captured = recorder(
			["--capture", "--workspace", workspace, "--out", join(home, "candidate.json")],
			{},
		);
		assert.equal(captured.status, 0, captured.stderr);
		const capture = JSON.parse(readFileSync(join(home, "candidate.json"), "utf8"));
		assert.equal(capture.schema, 1);
		assert.deepEqual(capture.files, ["a.ts"]);
		assert.equal(capture.digest, codeDigestOfRepository(workspace));
	} finally {
		rmSync(workspace, { recursive: true, force: true });
		rmSync(home, { recursive: true, force: true });
	}
});

test("the scope of the code resolves against the workspace under test and not against the checkout of the script", () => {
	const workspace = workspaceWithChange("validation-workspace-");
	const home = tempDir("validation-ledger-");
	const ledger = join(home, "runs.jsonl");
	const candidate = join(home, "candidate.json");
	try {
		const captured = recorder(["--capture", "--workspace", workspace, "--out", candidate], {
			ledger,
		});
		assert.equal(captured.status, 0, captured.stderr);
		const done = recorder(
			[
				"--item",
				"84",
				"--tier",
				"full",
				"--status",
				"passed",
				"--candidate",
				candidate,
				"--workspace",
				workspace,
				"--session",
				"session-1",
				"--workflow",
				"workflow-1",
			],
			{ ledger, cwd: repoRoot },
		);
		assert.equal(done.status, 0, done.stderr);
		const run = runsOf(ledger)[0];
		assert.deepEqual(
			run.codeFiles,
			["a.ts"],
			"the scope is the scope of the workspace under test",
		);
		assert.notEqual(
			run.codeDigest,
			codeDigestOfRepository(repoRoot),
			"the digest is not the digest of the checkout of the script",
		);
	} finally {
		rmSync(workspace, { recursive: true, force: true });
		rmSync(home, { recursive: true, force: true });
	}
});

test("a path that the scope cannot cover is refused and named", () => {
	const workspace = workspaceWithChange("validation-dropped-");
	const home = tempDir("validation-ledger-");
	const ledger = join(home, "runs.jsonl");
	const outsideHome = tempDir("validation-outside-");
	const outside = join(outsideHome, "b.ts");
	try {
		writeFileSync(outside, "export const b = 1;\n");
		const done = recorder(
			[
				"--item",
				"84",
				"--tier",
				"full",
				"--status",
				"failed",
				"--code-path",
				outside,
				"--workspace",
				workspace,
			],
			{ ledger },
		);
		assert.notEqual(done.status, 0, "the run was refused");
		assert.match(done.stderr, /b\.ts/);
		assert.match(done.stderr, /outside-root/);
		assert.equal(runsOf(ledger).length, 0, "a refused run is not recorded");
	} finally {
		rmSync(workspace, { recursive: true, force: true });
		rmSync(home, { recursive: true, force: true });
		rmSync(outsideHome, { recursive: true, force: true });
	}
});

test("a run that passed and names no candidate is refused", () => {
	const home = tempDir("validation-ledger-");
	const ledger = join(home, "runs.jsonl");
	try {
		const done = recorder(["--item", "84", "--tier", "full", "--status", "passed"], {
			ledger,
		});
		assert.notEqual(done.status, 0, "the run was refused");
		assert.match(done.stderr, /candidate/);
		assert.equal(runsOf(ledger).length, 0, "a refused run is not recorded");
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test("a run that passed and names no identity is refused", () => {
	const home = tempDir("validation-identity-");
	const ledger = join(home, "runs.jsonl");
	const workspace = workspaceWithChange("validation-no-identity-");
	try {
		const done = recorder(
			[
				"--item",
				"84",
				"--tier",
				"full",
				"--status",
				"passed",
				"--code-digest",
				"a".repeat(64),
				"--workspace",
				workspace,
			],
			{ ledger, home },
		);
		assert.notEqual(done.status, 0, "the run was refused");
		assert.match(done.stderr, /identity/);
		assert.equal(runsOf(ledger).length, 0, "a refused run is not recorded");
	} finally {
		rmSync(workspace, { recursive: true, force: true });
		rmSync(home, { recursive: true, force: true });
	}
});

test("the published identity of the workspace names the run", () => {
	const home = tempDir("validation-published-");
	const ledger = join(home, "runs.jsonl");
	const workspace = workspaceWithChange("validation-published-");
	try {
		const published = publishIdentity(home, {
			workspace,
			sessionId: "session-9",
			workflowId: "workflow-9",
		});
		assert.equal(published, true, "the identity was published");

		const done = recorder(
			[
				"--item",
				"84",
				"--tier",
				"full",
				"--status",
				"passed",
				"--code-digest",
				"a".repeat(64),
				"--workspace",
				workspace,
			],
			{ ledger, home },
		);
		assert.equal(done.status, 0, done.stderr);
		const run = runsOf(ledger)[0];
		assert.equal(run.sessionId, "session-9");
		assert.equal(run.workflowId, "workflow-9");
		assert.equal(run.workspace, workspace);
	} finally {
		rmSync(workspace, { recursive: true, force: true });
		rmSync(home, { recursive: true, force: true });
	}
});

test("a failed run names no code and is still recorded", () => {
	const home = tempDir("validation-ledger-");
	const ledger = join(home, "runs.jsonl");
	try {
		const done = recorder(
			["--item", "84", "--tier", "fast", "--status", "failed", "--note", "1 of 3 failed"],
			{ ledger },
		);
		assert.equal(done.status, 0, done.stderr);
		const run = runsOf(ledger)[0];
		assert.equal(run.status, "failed");
		assert.equal(run.codeDigest, undefined);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test("the capture of another workspace is refused", () => {
	const workspace = workspaceWithChange("validation-other-");
	const home = tempDir("validation-ledger-");
	const ledger = join(home, "runs.jsonl");
	const candidate = join(home, "candidate.json");
	try {
		const captured = recorder(["--capture", "--workspace", workspace, "--out", candidate], {
			ledger,
		});
		assert.equal(captured.status, 0, captured.stderr);
		const done = recorder(
			[
				"--item",
				"84",
				"--tier",
				"full",
				"--status",
				"passed",
				"--candidate",
				candidate,
				"--workspace",
				repoRoot,
			],
			{ ledger },
		);
		assert.notEqual(done.status, 0, "the run was refused");
		assert.match(done.stderr, /another workspace/);
		assert.equal(runsOf(ledger).length, 0, "a refused run is not recorded");
	} finally {
		rmSync(workspace, { recursive: true, force: true });
		rmSync(home, { recursive: true, force: true });
	}
});
