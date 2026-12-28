/**
 * The paths of the langchain loop that live outside the workspace.
 *
 * The langchain tests must not touch the live state of the machine: the
 * blackboard of this repository and the loop-completion directory that the
 * live session watches. Both paths therefore accept an environment
 * override, and these tests prove that the override is honoured.
 *
 * Run:
 *   bun test harness/langchain/runtime-paths.test.ts
 */

/**
 * The isolation of this test file: the paths of the test point at
 * temporary directories, so a direct run of the file cannot write into
 * the state of the live session. This import has to be the first one of
 * the file, so the paths are set before the modules of the test read
 * them.
 */
import "./test-isolation.js";

import { describe, it } from "node:test";
import assert from "node:assert";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import {
	BLACKBOARD_PROJECT_DIR_ENV,
	LOOP_COMPLETIONS_DIR_ENV,
	blackboardProjectDir,
	loopCompletionsDir,
} from "./runtime-paths.js";
import { buildDryRunDeps } from "./graph.js";

/** A temporary directory for one test. */
function tempDir(prefix: string): string {
	return mkdtempSync(join(tmpdir(), prefix));
}

describe("the paths of the loop", () => {
	it("the blackboard follows the environment when no directory is named", () => {
		const previous = process.env[BLACKBOARD_PROJECT_DIR_ENV];
		const temp = tempDir("blackboard-project-");
		try {
			process.env[BLACKBOARD_PROJECT_DIR_ENV] = temp;
			assert.equal(blackboardProjectDir(), temp);
		} finally {
			if (previous === undefined) delete process.env[BLACKBOARD_PROJECT_DIR_ENV];
			else process.env[BLACKBOARD_PROJECT_DIR_ENV] = previous;
			rmSync(temp, { recursive: true, force: true });
		}
	});

	it("a named directory wins over the environment", () => {
		const previous = process.env[BLACKBOARD_PROJECT_DIR_ENV];
		const temp = tempDir("blackboard-named-");
		try {
			process.env[BLACKBOARD_PROJECT_DIR_ENV] = join(temp, "from-env");
			assert.equal(blackboardProjectDir(join(temp, "named")), join(temp, "named"));
		} finally {
			if (previous === undefined) delete process.env[BLACKBOARD_PROJECT_DIR_ENV];
			else process.env[BLACKBOARD_PROJECT_DIR_ENV] = previous;
			rmSync(temp, { recursive: true, force: true });
		}
	});

	it("the loop-completion directory follows the environment", () => {
		const previous = process.env[LOOP_COMPLETIONS_DIR_ENV];
		const temp = tempDir("loop-completions-");
		try {
			process.env[LOOP_COMPLETIONS_DIR_ENV] = temp;
			assert.equal(loopCompletionsDir(), temp);
		} finally {
			if (previous === undefined) delete process.env[LOOP_COMPLETIONS_DIR_ENV];
			else process.env[LOOP_COMPLETIONS_DIR_ENV] = previous;
			rmSync(temp, { recursive: true, force: true });
		}
	});

	it("the loop of a test writes its blackboard outside the project", () => {
		const previous = process.env[BLACKBOARD_PROJECT_DIR_ENV];
		const temp = tempDir("blackboard-loop-");
		try {
			process.env[BLACKBOARD_PROJECT_DIR_ENV] = temp;
			buildDryRunDeps({ maxIterations: 1 });
			assert.ok(
				existsSync(join(temp, ".write-review", "status.json")),
				"the blackboard lands in the temporary project",
			);
		} finally {
			if (previous === undefined) delete process.env[BLACKBOARD_PROJECT_DIR_ENV];
			else process.env[BLACKBOARD_PROJECT_DIR_ENV] = previous;
			rmSync(temp, { recursive: true, force: true });
		}
	});

	it("the blackboard of the repository is not touched by the loop", () => {
		const previous = process.env[BLACKBOARD_PROJECT_DIR_ENV];
		const temp = tempDir("blackboard-live-");
		const liveStatus = join(process.cwd(), ".write-review", "status.json");
		const before = existsSync(liveStatus)
			? readFileSync(liveStatus, "utf8")
			: null;
		try {
			process.env[BLACKBOARD_PROJECT_DIR_ENV] = temp;
			buildDryRunDeps({ maxIterations: 1 });
		} finally {
			if (previous === undefined) delete process.env[BLACKBOARD_PROJECT_DIR_ENV];
			else process.env[BLACKBOARD_PROJECT_DIR_ENV] = previous;
			rmSync(temp, { recursive: true, force: true });
		}
		const after = existsSync(liveStatus)
			? readFileSync(liveStatus, "utf8")
			: null;
		assert.equal(after, before, "the live blackboard keeps its content");
	});
});
