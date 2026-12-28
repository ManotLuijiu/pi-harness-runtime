/**
 * The isolation of the langchain test suite.
 *
 * The langchain tests must not touch the live state of the machine:
 * the blackboard of this repository (`.write-review/status.json`) and the
 * loop-completion directory of the live session, which the harness
 * extension turns into a "Loop completed" message.
 *
 * These tests prove that the runner gives every child process a temporary
 * home and a temporary project directory, and that the isolation module
 * points nothing at the live state.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	statSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import {
	APPROVED_PATTERNS_FILE_ENV,
	createLangchainTestIsolation,
	isolatedChildEnv,
	ISOLATED_HERDR_WORKSPACE_DIR,
	HERDR_WORKSPACE_ENV,
	RUN_ID_ENV,
	TRAJECTORY_DIR_ENV,
} from "../scripts/langchain-test-isolation.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..");
const runnerSource = readFileSync(
	join(repoRoot, "scripts", "run-langchain-tests.mjs"),
	"utf8",
);

/** The directory the live session watches for the loop completions. */
const LIVE_LOOP_COMPLETIONS = join(homedir(), ".pi-harness-runtime", "loop-completions");

/** The shared workspace of the bus of the live daemon. */
const LIVE_HERDR_WORKSPACE = "/tmp/herdr-workspace";

/** The trajectories of the live session. */
const LIVE_TRAJECTORIES = join(homedir(), ".pi-harness", "trajectories");

/** The approved patterns of the live session. */
const LIVE_APPROVED_PATTERNS = join(
	homedir(),
	".pi-harness",
	"approved-patterns.json",
);

/** The files of a directory, sorted, for a comparison. */
function fileList(directory) {
	if (!existsSync(directory)) return [];
	return readdirSync(directory).sort();
}

/**
 * The lines of a file that belong to a run of the daemon tests.
 *
 * The tests name their tasks `test-T*` and their agents `test-daemon-*`.
 */
function linesOfRun(file, marker) {
	if (!existsSync(file)) return [];
	return readFileSync(file, "utf8")
		.split("\n")
		.filter((line) => line.includes(marker));
}

/**
 * The lines of a directory tree that belong to a run.
 *
 * The id of the run is unique, so a line that carries it belongs to this
 * run and to no other.
 */
function linesOfRunIn(directory, marker) {
	if (!existsSync(directory)) return [];
	const found = [];
	for (const entry of readdirSync(directory, { recursive: true })) {
		const full = join(directory, entry);
		if (!existsSync(full) || !statSync(full).isFile()) continue;
		for (const line of linesOfRun(full, marker)) found.push(`${entry}: ${line}`);
	}
	return found;
}

/**
 * The artifacts of a run, in the directories of an isolation.
 *
 * The id of the run is in the paths of the isolation and in the request
 * of every task, so the artifacts of the run carry it. A search in the
 * live state is only meaningful when the id reaches the artifacts at
 * all: this function proves that it does.
 */
function artifactsOfRun(isolation, marker) {
	return [
		...linesOfRunIn(isolation.loopCompletions, marker),
		...linesOfRunIn(isolation.herdrWorkspace, marker),
		...linesOfRunIn(isolation.trajectories, marker),
		...linesOfRunIn(isolation.project, marker),
	];
}

/**
 * The content of a file, or an empty string when there is none.
 */
function readFileOrEmpty(path) {
	return existsSync(path) ? readFileSync(path, "utf8") : "";
}

/**
 * The blackboard of the repository, as it is.
 *
 * The blackboard of this repository is one of the two things a test run
 * must not change.
 */
function readBlackboard() {
	const path = join(repoRoot, ".write-review", "status.json");
	return existsSync(path) ? readFileSync(path, "utf8") : "";
}

/** A temporary isolation root for one test. */
function tempRoot(prefix) {
	return mkdtempSync(join(tmpdir(), prefix));
}

test("the isolation points the home and the two paths into its own root", () => {
	const root = tempRoot("langchain-isolation-");
	try {
		const isolation = createLangchainTestIsolation({ root });

		for (const value of [
			isolation.env.HOME,
			isolation.env.USERPROFILE,
			isolation.env.PI_WRITE_REVIEW_PROJECT_DIR,
			isolation.env.PI_LOOP_COMPLETIONS_DIR,
		]) {
			assert.ok(value.startsWith(root), `${value} stays inside the isolation`);
		}

		assert.notEqual(isolation.env.HOME, homedir(), "the live home is not used");
		assert.ok(
			!isolation.env.PI_WRITE_REVIEW_PROJECT_DIR.startsWith(homedir()),
			"the blackboard of the repository is not used",
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("the isolation creates the directories it names", () => {
	const root = tempRoot("langchain-isolation-dirs-");
	try {
		const isolation = createLangchainTestIsolation({ root });
		for (const dir of [
			isolation.home,
			isolation.project,
			isolation.loopCompletions,
		]) {
			assert.ok(existsSync(dir), `${dir} exists`);
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("the child keeps the environment of the parent and gets the isolation", () => {
	const root = tempRoot("langchain-isolation-env-");
	try {
		const isolation = createLangchainTestIsolation({ root });
		const child = isolatedChildEnv(
			{ PATH: "/usr/bin", PI_LOG_SINK: "off" },
			isolation.env,
		);
		assert.equal(child.PATH, "/usr/bin", "the runtime of the parent is kept");
		assert.equal(child.PI_LOG_SINK, "off", "the settings of the parent are kept");
		assert.equal(child.HOME, isolation.env.HOME, "the home is the temporary one");
		assert.equal(
			child.PI_WRITE_REVIEW_PROJECT_DIR,
			isolation.env.PI_WRITE_REVIEW_PROJECT_DIR,
			"the blackboard of the child is in the temporary project",
		);
		assert.equal(
			child.PI_LOOP_COMPLETIONS_DIR,
			isolation.env.PI_LOOP_COMPLETIONS_DIR,
			"the loop-completion file of the child is in the temporary directory",
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("the runner gives every child the isolated environment", () => {
	assert.match(
		runnerSource,
		/createLangchainTestIsolation\(\{ root: isolationRoot \}\)/,
		"the runner builds the isolation",
	);
	assert.match(
		runnerSource,
		/const childEnv = isolatedChildEnv\(process\.env, isolation\.env\)/,
		"the runner builds the environment of the child",
	);
	assert.match(
		runnerSource,
		/runFile\(file, childEnv, timeout\)/,
		"the child process runs with that environment",
	);
	assert.match(
		runnerSource,
		/rmSync\(isolationRoot, \{ recursive: true, force: true \}\)/,
		"the temporary directory is removed after the run",
	);
});

test("the isolation names the workspace of the bus", () => {
	const root = tempRoot("langchain-isolation-bus-");
	try {
		const isolation = createLangchainTestIsolation({ root });
		assert.equal(
			isolation.env[HERDR_WORKSPACE_ENV],
			join(root, `run-${isolation.runId}`, ISOLATED_HERDR_WORKSPACE_DIR),
			"the bus of the child uses a workspace of the isolation",
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("a loop that runs in an isolation writes nothing into the live state", (t) => {
	const bun = process.env.BUN_BIN ?? "bun";
	const probe = spawnSync(bun, ["--version"], { stdio: "ignore" });
	if (probe.error) {
		t.skip("bun is not installed");
		return;
	}

	const root = tempRoot("langchain-isolation-run-");
	const isolation = createLangchainTestIsolation({ root });
	const runId = isolation.runId;
	// The blackboard of the repository and the approved patterns of the
	// live session carry no id of the run: a leak into them is seen by
	// their content, not by a search.
	const blackboardBefore = readBlackboard();
	const approvedBefore = readFileOrEmpty(LIVE_APPROVED_PATTERNS);

	try {
		// The daemon test is the part of the suite that runs the daemon:
		// it writes a loop completion and the events of the bus.
		const result = spawnSync(
			bun,
			["test", join(repoRoot, "harness", "langchain", "daemon.test.ts")],
			{
				cwd: repoRoot,
				env: isolatedChildEnv(process.env, isolation.env),
				encoding: "utf8",
				timeout: 120_000,
			},
		);
		const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
		// The daemon test is a known-failing file on the bun of the CI
		// (node:sqlite is missing there). Only that symptom excuses the
		// file: a timeout of the wait for an event is the symptom of a
		// broken bus, and that is a failure of the isolation.
		if (result.status !== 0 && /node:sqlite/i.test(output)) {
			t.skip("the daemon test is a known failure on this bun");
			return;
		}
		assert.equal(result.status, 0, `the daemon test failed in the isolation:\n${output}`);

		const isolatedCompletions = fileList(isolation.loopCompletions);
		assert.ok(
			isolatedCompletions.length > 0,
			"the completion of the loop landed in the isolated directory",
		);
		assert.ok(
			existsSync(join(isolation.herdrWorkspace, "events.jsonl")),
			"the events of the bus landed in the isolated workspace",
		);
		assert.ok(
			fileList(isolation.trajectories).length > 0,
			"the trajectories landed in the isolated directory",
		);
		assert.equal(
			isolation.env[TRAJECTORY_DIR_ENV],
			isolation.trajectories,
			"the isolation names the directory of the trajectories",
		);
		assert.equal(
			isolation.env[APPROVED_PATTERNS_FILE_ENV],
			isolation.approvedPatterns,
			"the isolation names the file of the approved patterns",
		);

		// The id of the run has to reach the artifacts of the run, or the
		// search in the live state proves nothing.
		const artifacts = artifactsOfRun(isolation, runId);
		assert.ok(
			artifacts.length > 0,
			"the artifacts of the run carry the id of the run",
		);

		// The live state carries nothing of this run. The search is by the
		// id of the run, so a live session that writes at the same time
		// does not fail the test, and a leftover of an older run does not
		// hide a new one.
		assert.deepEqual(
			linesOfRunIn(LIVE_LOOP_COMPLETIONS, runId),
			[],
			"no completion of this run reached the live session",
		);
		assert.deepEqual(
			linesOfRunIn(LIVE_HERDR_WORKSPACE, runId),
			[],
			"no file of this run reached the workspace of the live bus",
		);
		assert.deepEqual(
			linesOfRunIn(LIVE_TRAJECTORIES, runId),
			[],
			"no trajectory of this run reached the live session",
		);
		assert.equal(
			readFileOrEmpty(LIVE_APPROVED_PATTERNS).includes(runId),
			false,
			"no approved pattern of this run reached the live session",
		);
		assert.equal(
			readBlackboard().includes(runId),
			false,
			"the blackboard of the repository holds nothing of this run",
		);
		assert.equal(
			readBlackboard(),
			blackboardBefore,
			"the blackboard of the repository kept its content",
		);
		assert.equal(
			readBlackboard().includes(root),
			false,
			"the blackboard of the repository holds no path of the isolation",
		);
		// The approved patterns carry the comment of an approval, not the
		// id of the run: their content is the proof.
		assert.equal(
			readFileOrEmpty(LIVE_APPROVED_PATTERNS),
			approvedBefore,
			"the approved patterns of the live session kept their content",
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("a test file that runs alone writes nothing into the live state", (t) => {
	const bun = process.env.BUN_BIN ?? "bun";
	const probe = spawnSync(bun, ["--version"], { stdio: "ignore" });
	if (probe.error) {
		t.skip("bun is not installed");
		return;
	}

	const runId = randomUUID();
	// The child gets the id of the run and nothing else: the isolation
	// of the test file itself has to point every path at a temporary
	// directory, without the runner and without the marker of the runner.
	const blackboardBefore = readBlackboard();
	const approvedBefore = readFileOrEmpty(LIVE_APPROVED_PATTERNS);
	const result = spawnSync(
		bun,
		["test", join(repoRoot, "harness", "langchain", "daemon.test.ts")],
		{
			cwd: repoRoot,
			env: { ...process.env, [RUN_ID_ENV]: runId },
			encoding: "utf8",
			timeout: 120_000,
		},
	);
	const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
	if (result.status !== 0 && /node:sqlite/i.test(output)) {
		t.skip("the daemon test is a known failure on this bun");
		return;
	}
	assert.equal(
		result.status,
		0,
		`the daemon test failed in a direct run:\n${output}`,
	);

	// Nothing of the run reached the live state.
	assert.deepEqual(
		linesOfRunIn(LIVE_LOOP_COMPLETIONS, runId),
		[],
		"no completion of this run reached the live session",
	);
	assert.deepEqual(
		linesOfRunIn(LIVE_HERDR_WORKSPACE, runId),
		[],
		"no file of this run reached the workspace of the live bus",
	);
	assert.deepEqual(
		linesOfRunIn(LIVE_TRAJECTORIES, runId),
		[],
		"no trajectory of this run reached the live session",
	);
	assert.equal(
		readBlackboard().includes(runId),
		false,
		"the blackboard of the repository holds nothing of this run",
	);
	assert.equal(
		readBlackboard(),
		blackboardBefore,
		"the blackboard of the repository kept its content",
	);
	assert.equal(
		readFileOrEmpty(LIVE_APPROVED_PATTERNS),
		approvedBefore,
		"the approved patterns of the live session kept their content",
	);
});
