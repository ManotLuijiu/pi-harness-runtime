/**
 * The isolation of the langchain test suite.
 *
 * The langchain tests drive the write-review loop and the daemon. Both
 * write outside the workspace by default:
 *
 * - the blackboard lands in `.write-review/status.json` of the project, and
 * - the loop-completion file lands in `~/.pi-harness-runtime/loop-completions`,
 *   which the harness extension of the live session watches and turns into
 *   a "Loop completed" message.
 *
 * A test run therefore has to run with a temporary home and a temporary
 * project directory. This module builds that environment; the runner
 * applies it to every child process, and the root suite proves that the
 * live state stays untouched.
 */
import { mkdirSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";

/** The name of the temporary home directory inside the isolation root. */
export const ISOLATED_HOME_DIR = "home";

/** The name of the temporary project directory inside the isolation root. */
export const ISOLATED_PROJECT_DIR = "project";

/** The name of the temporary loop-completion directory. */
export const ISOLATED_LOOP_COMPLETIONS_DIR = "loop-completions";

/**
 * The name of the temporary herdr workspace inside the isolation root.
 *
 * The workspace of the bus is shared with the live daemon: the daemon
 * watches it and the events of the live session are written into it.
 */
export const ISOLATED_HERDR_WORKSPACE_DIR = "herdr-workspace";

/**
 * The environment that moves the workspace of the bus.
 *
 * The name is the one of `HERDR_WORKSPACE_ENV` in the event-bus package.
 */
export const HERDR_WORKSPACE_ENV = "PI_HERDR_WORKSPACE";

/**
 * The environment that moves the directory of the trajectories.
 *
 * The name is the one of `TRAJECTORY_DIR_ENV` in the trajectory package.
 */
export const TRAJECTORY_DIR_ENV = "PI_TRAJECTORY_DIR";

/**
 * The environment that moves the file of the approved patterns.
 *
 * The name is the one of `APPROVED_PATTERNS_FILE_ENV` in the trajectory
 * package.
 */
export const APPROVED_PATTERNS_FILE_ENV = "PI_APPROVED_PATTERNS_FILE";

/**
 * The environment that names the root of the isolation.
 *
 * A test file keeps a path of the environment only when this root holds
 * it, so an inherited path of a shell never points a test at the live
 * state.
 */
export const ISOLATION_ROOT_ENV = "PI_LANGCHAIN_TEST_ISOLATION";

/**
 * The environment that names the run.
 *
 * The id is unique for the run and the tests write it into the names of
 * their agents, so the live state can be searched for the run afterwards.
 */
export const RUN_ID_ENV = "PI_LANGCHAIN_TEST_RUN_ID";

/**
 * The environment that moves the file of the quota.
 *
 * The name is the one of `QUOTA_FILE_ENV` in the runtime paths.
 */
export const QUOTA_FILE_ENV = "PI_QUOTA_FILE";

/**
 * The environment that moves the directory of the planner log.
 *
 * The name is the one of `PLANNER_LOG_DIR_ENV` in the runtime paths.
 */
export const PLANNER_LOG_DIR_ENV = "PI_PLANNER_LOG_DIR";

/**
 * Build the isolated environment of a test run.
 *
 * @param {object} options
 * @param {string} options.root The temporary directory that holds the isolation.
 * @returns {{root: string, home: string, project: string, loopCompletions: string, env: Record<string, string>}}
 */
export function createLangchainTestIsolation({ root }) {
	if (!root || typeof root !== "string") {
		throw new Error("the isolation needs a root directory");
	}
	// The id of the run: the tests write it into the names of their
	// agents, so the live state can be searched for this run afterwards.
	const runId = randomUUID();

	// Every path of the isolation carries the id of the run: an artifact
	// of the run that records a path (the blackboard, the trajectory)
	// carries it too, so a leak into the live state can be found.
	const base = join(root, `run-${runId}`);

	const home = join(base, ISOLATED_HOME_DIR);
	const project = join(base, ISOLATED_PROJECT_DIR);
	const loopCompletions = join(base, ISOLATED_LOOP_COMPLETIONS_DIR);
	const herdrWorkspace = join(base, ISOLATED_HERDR_WORKSPACE_DIR);
	const trajectories = join(base, "trajectories");
	const approvedPatterns = join(base, "approved-patterns.json");
	const quotaFile = join(base, "quota.json");
	const plannerLogDir = join(base, "planner-log");
	mkdirSync(home, { recursive: true });
	mkdirSync(project, { recursive: true });
	mkdirSync(loopCompletions, { recursive: true });
	mkdirSync(herdrWorkspace, { recursive: true });
	mkdirSync(trajectories, { recursive: true });
	mkdirSync(plannerLogDir, { recursive: true });

	return {
		root,
		home,
		project,
		loopCompletions,
		herdrWorkspace,
		trajectories,
		approvedPatterns,
		quotaFile,
		plannerLogDir,
		runId,
		env: {
			// os.homedir() reads HOME on POSIX, so every home-derived path
			// of the child process points into the isolation.
			HOME: home,
			USERPROFILE: home,
			// The blackboard of the write-review loop.
			PI_WRITE_REVIEW_PROJECT_DIR: project,
			// The loop-completion file of the daemon.
			PI_LOOP_COMPLETIONS_DIR: loopCompletions,
			// The shared workspace of the bus of the daemon.
			[HERDR_WORKSPACE_ENV]: herdrWorkspace,
			// The trajectories and the approved patterns are written into
			// the home of the process; the runtime reads HOME when it
			// starts, so the environment names the paths as well.
			[TRAJECTORY_DIR_ENV]: trajectories,
			[APPROVED_PATTERNS_FILE_ENV]: approvedPatterns,
			// The quota file and the planner log are read from the home as
			// well, and they take their path from the environment.
			[QUOTA_FILE_ENV]: quotaFile,
			[PLANNER_LOG_DIR_ENV]: plannerLogDir,
			// The root of this isolation and the id of the run: a test
			// file keeps a path of the environment only when the root
			// holds it, and the id names the run in the live state.
			[ISOLATION_ROOT_ENV]: root,
			[RUN_ID_ENV]: runId,
		},
	};
}

/**
 * The environment of a child process of an isolated run.
 *
 * The environment of the parent is kept, so the child still finds its
 * runtime (bun, node, the PATH), and the isolation overrides the paths
 * that would touch the live state.
 *
 * @param {Record<string, string | undefined>} parentEnv
 * @param {Record<string, string>} isolationEnv
 */
export function isolatedChildEnv(parentEnv, isolationEnv) {
	const env = { ...parentEnv };
	for (const [key, value] of Object.entries(isolationEnv)) {
		if (typeof value === "string" && value.length > 0) env[key] = value;
	}
	return env;
}
