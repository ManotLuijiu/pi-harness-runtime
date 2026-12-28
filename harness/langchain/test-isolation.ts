/**
 * The isolation of a langchain test file.
 *
 * A test of the langchain loop drives the write-review loop and the
 * daemon. Both write outside the workspace: the blackboard of the
 * project, the loop-completion file of the live session, the trajectories
 * of the learning store, the workspace of the bus that the live daemon
 * watches.
 *
 * The isolation therefore belongs to the test file itself and not only to
 * the runner of the suite: a file that is run directly
 * (`bun test harness/langchain/daemon.test.ts`) must be as safe as a file
 * that the runner starts.
 *
 * ```ts
 * // The first import of the file: it points the paths of the test at
 * // temporary directories before the modules of the test read them.
 * import "./test-isolation.js";
 * ```
 *
 * The module is imported for its effect alone; it exports nothing.
 */
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	rmSync,
	statSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";

import {
	BLACKBOARD_PROJECT_DIR_ENV,
	LOOP_COMPLETIONS_DIR_ENV,
	PLANNER_LOG_DIR_ENV,
	QUOTA_FILE_ENV,
} from "./runtime-paths.js";
import {
	APPROVED_PATTERNS_FILE_ENV,
	TRAJECTORY_DIR_ENV,
} from "../../packages/trajectory/dist/src/index.js";

/**
 * The environment that moves the workspace of the bus.
 *
 * The name is the one of `HERDR_WORKSPACE_ENV` in the event-bus package.
 */
export const HERDR_WORKSPACE_ENV = "PI_HERDR_WORKSPACE";

/**
 * The environment that names the root of an isolation.
 *
 * The runner of the suite sets it to the root of the isolation it made.
 * A path of the environment is only kept when that root holds it: a path
 * that an outer environment names (a live workspace of a shell, for
 * example) is never used by a test.
 */
export const ISOLATION_ROOT_ENV = "PI_LANGCHAIN_TEST_ISOLATION";

/**
 * The environment that names the run of a test.
 *
 * The id is unique for the run. The tests write it into the names of
 * their agents and into the request of every task, so a run can be found
 * in the live state afterwards.
 */
export const RUN_ID_ENV = "PI_LANGCHAIN_TEST_RUN_ID";

/**
 * The prefixes of the temporary directories of a run.
 *
 * The runner of the suite and a file that runs alone make their own
 * directory, and both of them can stay behind: the runtime of the tests
 * does not run the handler of the exit.
 */
const ROOT_PREFIXES = ["pi-langchain-test-", "pi-langchain-tests-"];

/**
 * The id of the run.
 *
 * The runner of the suite names it, and a file that runs alone makes one
 * for itself. Every path of the isolation carries it, so an artifact of
 * the run that records a path carries it too and a leak into the live
 * state can be found.
 */
const runId = process.env[RUN_ID_ENV]?.trim() || randomUUID();
process.env[RUN_ID_ENV] = runId;

/**
 * The root of the isolation that the runner named, if it named one.
 */
const isolationRoot = process.env[ISOLATION_ROOT_ENV]?.trim() ?? "";

/**
 * Whether a path lies below a root.
 */
function underRoot(path: string, root: string): boolean {
	const base = resolve(root);
	const target = resolve(path);
	return target === base || target.startsWith(base + sep);
}

/**
 * The root of the isolation of this process.
 *
 * A run of the runner brings its own isolation, and the paths of the
 * environment are kept: the runner owns them and removes them when the
 * run ends. A file that runs alone makes an isolation of its own.
 */
const root = isolationRoot
	? isolationRoot
	: mkdtempSync(join(tmpdir(), `${ROOT_PREFIXES[0]}${runId}-`));

// The home of the process is set before anything else, because the
// runtime answers os.homedir() with the value it saw when it started and
// keeps it: a call before this line would freeze the live home for the
// whole process. The stores of the home do not read the home but the
// environment (the trajectories, the approved patterns, the quota file,
// the planner log), and this module names a temporary path for each of
// them.
const inheritedHome = process.env.HOME?.trim();
const home =
	inheritedHome && isolationRoot && underRoot(inheritedHome, isolationRoot)
		? inheritedHome
		: join(root, "home");
process.env.HOME = home;
process.env.USERPROFILE = home;

/** The temporary project that holds the blackboard. */
const project = join(root, "project");
/** The temporary directory of the loop completions. */
const loopCompletions = join(root, "loop-completions");
/** The temporary workspace of the bus. */
const herdrWorkspace = join(root, "herdr-workspace");
/** The temporary directory of the trajectories. */
const trajectories = join(root, "trajectories");
/** The temporary file of the approved patterns. */
const approvedPatterns = join(root, "approved-patterns.json");
/** The temporary file of the quota. */
const quotaFile = join(root, "quota.json");
/** The temporary directory of the planner log. */
const plannerLogDir = join(root, "planner-log");

for (const dir of [
	home,
	project,
	loopCompletions,
	herdrWorkspace,
	trajectories,
	plannerLogDir,
]) {
	mkdirSync(dir, { recursive: true });
}

/**
 * A path of the environment, when the isolation of the runner holds it.
 *
 * An empty value is no value, and a path that the isolation does not
 * hold belongs to somebody else: the live session, for example. Such a
 * path is never used by a test.
 */
function isolatedPath(name: string, fallback: string): string {
	const value = process.env[name]?.trim();
	if (!value) return fallback;
	if (!isolationRoot) return fallback;
	return underRoot(value, isolationRoot) ? value : fallback;
}

process.env[BLACKBOARD_PROJECT_DIR_ENV] = isolatedPath(
	BLACKBOARD_PROJECT_DIR_ENV,
	project,
);
process.env[LOOP_COMPLETIONS_DIR_ENV] = isolatedPath(
	LOOP_COMPLETIONS_DIR_ENV,
	loopCompletions,
);
process.env[HERDR_WORKSPACE_ENV] = isolatedPath(
	HERDR_WORKSPACE_ENV,
	herdrWorkspace,
);
process.env[TRAJECTORY_DIR_ENV] = isolatedPath(TRAJECTORY_DIR_ENV, trajectories);
process.env[APPROVED_PATTERNS_FILE_ENV] = isolatedPath(
	APPROVED_PATTERNS_FILE_ENV,
	approvedPatterns,
);
process.env[QUOTA_FILE_ENV] = isolatedPath(QUOTA_FILE_ENV, quotaFile);
process.env[PLANNER_LOG_DIR_ENV] = isolatedPath(
	PLANNER_LOG_DIR_ENV,
	plannerLogDir,
);

/**
 * Remove the temporary directories of the runs that are over.
 *
 * The runtime of the tests does not run the handler of the exit, so a
 * directory that a file made for itself stays behind. A run that starts
 * removes the ones that are old enough: a running test has a fresh
 * directory, and it is not touched.
 */
function removeStaleRoots(): void {
	const now = Date.now();
	let entries: string[];
	try {
		entries = readdirSync(tmpdir());
	} catch {
		return;
	}
	for (const entry of entries) {
		if (!ROOT_PREFIXES.some((prefix) => entry.startsWith(prefix))) continue;
		const path = join(tmpdir(), entry);
		try {
			if (now - statSync(path).mtimeMs < 60 * 60 * 1000) continue;
			rmSync(path, { recursive: true, force: true });
		} catch {
			// A directory that stays behind is harmless; it is removed by
			// the next run.
		}
	}
}

removeStaleRoots();

process.on("exit", () => {
	try {
		// Only a directory that this process made is removed: the root of
		// the runner belongs to the runner.
		if (isolationRoot) return;
		rmSync(root, { recursive: true, force: true });
	} catch {
		// The temporary directory is gone either way; a failure to remove it
		// must not turn a green run into a red one.
	}
});
