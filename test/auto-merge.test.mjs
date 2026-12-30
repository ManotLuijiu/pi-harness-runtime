/**
 * The auto merge of a pull request from `develop` into `main`.
 *
 * `main` is the branch npm publishes, so a change that reaches it is a
 * change that can be published. The merge is therefore not a matter of
 * taste: the gates have to be green before it happens, and the gates
 * are named, because a check that does not exist is not a check that
 * passed.
 *
 * The decision is a pure function of what is known about the pull
 * request and about its checks, so it is tested here without a network.
 * The workflow around it is read as text, because the invariants that
 * matter are about its shape: what triggers it, what it is allowed to
 * do, and what it never runs.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { parse as parseYaml } from "yaml";

import {
	CI_CHECK,
	SENSITIVE_TERMS_CHECK,
	evaluateChecks,
	findCheckRun,
	mergePullRequest,
	waitForChecks,
} from "../scripts/lib/github-checks.mjs";
import {
	MERGE_TARGETS,
	REQUIRED_CHECKS,
	buildSummary,
	decideAutoMerge,
} from "../scripts/auto-merge.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = join(here, "..");
const workflow = readFileSync(
	join(ROOT, ".github", "workflows", "auto-merge.yml"),
	"utf8",
);

/** The pull request the tests work with. */
function pullRequest(overrides = {}) {
	return {
		node_id: "PR_node",
		number: 7,
		state: "open",
		draft: false,
		merged: false,
		user: { login: "github-actions[bot]", type: "Bot" },
		base: { ref: "main" },
		head: {
			ref: "develop",
			sha: "abc1234",
			repo: { full_name: "ManotLuijiu/pi-harness-runtime" },
		},
		...overrides,
	};
}

/** The check runs that say every gate is green. */
function greenChecks() {
	return [
		{ name: SENSITIVE_TERMS_CHECK, status: "completed", conclusion: "success" },
		{ name: CI_CHECK, status: "completed", conclusion: "success" },
	];
}

/**
 * The clearance of a candidate whose approval of the reviewer holds.
 *
 * The clearance is the reading of the review status of the exact
 * commit of the pull request. A pull request without a clearance is not
 * merged.
 */
function clearance(overrides = {}) {
	return {
		cleared: true,
		source: "reviewer",
		reasons: ["the status carries the approval of the reviewer"],
		payload: null,
		...overrides,
	};
}

test("the gates are the two named checks", () => {
	assert.deepEqual(REQUIRED_CHECKS, [SENSITIVE_TERMS_CHECK, CI_CHECK]);
	assert.equal(SENSITIVE_TERMS_CHECK, "No sensitive terms");
	assert.equal(CI_CHECK, "Tests");
});

test("the merge target is the release branch", () => {
	assert.deepEqual(MERGE_TARGETS, ["main"]);
});

test("a check that is missing is not a passed check", () => {
	const evaluation = evaluateChecks([], REQUIRED_CHECKS);
	assert.equal(evaluation.ready, false);
	assert.equal(evaluation.passed, false);
	assert.deepEqual(evaluation.missing, [
		SENSITIVE_TERMS_CHECK,
		CI_CHECK,
	]);
});

test("a check that is running is not a passed check", () => {
	const evaluation = evaluateChecks(
		[
			{
				name: SENSITIVE_TERMS_CHECK,
				status: "in_progress",
				conclusion: null,
			},
			{ name: CI_CHECK, status: "completed", conclusion: "success" },
		],
		REQUIRED_CHECKS,
	);
	assert.equal(evaluation.ready, false);
	assert.equal(evaluation.passed, false);
	assert.deepEqual(evaluation.pending, [SENSITIVE_TERMS_CHECK]);
});

test("every conclusion that is not success is a failure", () => {
	for (const conclusion of [
		"failure",
		"cancelled",
		"skipped",
		"neutral",
		"timed_out",
		"action_required",
		"stale",
	]) {
		const evaluation = evaluateChecks(
			[
				{
					name: SENSITIVE_TERMS_CHECK,
					status: "completed",
					conclusion,
				},
				{ name: CI_CHECK, status: "completed", conclusion: "success" },
			],
			REQUIRED_CHECKS,
		);
		assert.equal(evaluation.passed, false, `${conclusion} counted as green`);
		assert.equal(evaluation.failed.length, 1);
	}
});

test("both checks green means the change is ready", () => {
	const evaluation = evaluateChecks(greenChecks(), REQUIRED_CHECKS);
	assert.equal(evaluation.ready, true);
	assert.equal(evaluation.passed, true);
});

test("the check that is found is the check that is named", () => {
	const runs = [{ name: "Something else" }, { name: SENSITIVE_TERMS_CHECK }];
	assert.equal(findCheckRun(runs, SENSITIVE_TERMS_CHECK)?.name, SENSITIVE_TERMS_CHECK);
	assert.equal(findCheckRun(runs, CI_CHECK), undefined);
});

test("every run of a required name counts, not only the first", () => {
	// The push of the head commit and the pull request of its merge ref
	// are both reported on that commit, and both are called "Tests".
	const evaluation = evaluateChecks(
		[
			{
				name: SENSITIVE_TERMS_CHECK,
				status: "completed",
				conclusion: "success",
			},
			{ name: CI_CHECK, status: "completed", conclusion: "success" },
			{ name: CI_CHECK, status: "completed", conclusion: "failure" },
		],
		REQUIRED_CHECKS,
	);
	assert.equal(evaluation.passed, false);
	assert.equal(evaluation.failed.length, 1);
	assert.equal(evaluation.failed[0].name, CI_CHECK);
	assert.equal(evaluation.failed[0].conclusion, "failure");
});

/** A check run of a workflow run, with the url that names the run. */
function checkRunOf(run, overrides = {}) {
	return {
		details_url: `https://github.com/ManotLuijiu/pi-harness-runtime/actions/runs/${run}/job/1`,
		started_at: "2026-10-28T18:00:00Z",
		...overrides,
	};
}

test("a re-run of a failed run decides the gate", () => {
	// The attempt that failed stays on the commit. The newest attempt of
	// the run is its state now, so the re-run is what makes the gate
	// green again.
	const evaluation = evaluateChecks(
		[
			{
				name: SENSITIVE_TERMS_CHECK,
				status: "completed",
				conclusion: "success",
			},
			checkRunOf(40740365097, {
				name: CI_CHECK,
				status: "completed",
				conclusion: "failure",
				id: 100,
				started_at: "2026-10-28T17:55:00Z",
			}),
			checkRunOf(40740365097, {
				name: CI_CHECK,
				status: "completed",
				conclusion: "success",
				id: 200,
				started_at: "2026-10-28T18:11:00Z",
			}),
		],
		REQUIRED_CHECKS,
	);
	assert.equal(evaluation.ready, true);
	assert.equal(evaluation.passed, true);
	assert.deepEqual(evaluation.failed, []);
});

test("the newest attempt of a run decides, even when it is red", () => {
	const evaluation = evaluateChecks(
		[
			{
				name: SENSITIVE_TERMS_CHECK,
				status: "completed",
				conclusion: "success",
			},
			checkRunOf(40740365097, {
				name: CI_CHECK,
				status: "completed",
				conclusion: "success",
				id: 100,
				started_at: "2026-10-28T17:55:00Z",
			}),
			checkRunOf(40740365097, {
				name: CI_CHECK,
				status: "completed",
				conclusion: "failure",
				id: 200,
				started_at: "2026-10-28T18:11:00Z",
			}),
		],
		REQUIRED_CHECKS,
	);
	assert.equal(evaluation.passed, false);
	assert.equal(evaluation.failed.length, 1);
	assert.equal(evaluation.failed[0].name, CI_CHECK);
});

test("a run that is still going decides, even when an attempt was green", () => {
	const evaluation = evaluateChecks(
		[
			{
				name: SENSITIVE_TERMS_CHECK,
				status: "completed",
				conclusion: "success",
			},
			checkRunOf(40740365097, {
				name: CI_CHECK,
				status: "completed",
				conclusion: "success",
				id: 100,
				started_at: "2026-10-28T17:55:00Z",
			}),
			checkRunOf(40740365097, {
				name: CI_CHECK,
				status: "in_progress",
				conclusion: null,
				id: 200,
				started_at: "2026-10-28T18:11:00Z",
			}),
		],
		REQUIRED_CHECKS,
	);
	assert.equal(evaluation.ready, false);
	assert.equal(evaluation.passed, false);
	assert.deepEqual(evaluation.pending, [CI_CHECK]);
});

test("two different runs of the same name both count", () => {
	// The push of the head commit and the pull request of its merge ref
	// are two runs of the same name, and both are reported on the head
	// commit.
	const evaluation = evaluateChecks(
		[
			{
				name: SENSITIVE_TERMS_CHECK,
				status: "completed",
				conclusion: "success",
			},
			checkRunOf(40740228281, {
				name: CI_CHECK,
				status: "completed",
				conclusion: "success",
				id: 100,
			}),
			checkRunOf(40740365097, {
				name: CI_CHECK,
				status: "completed",
				conclusion: "failure",
				id: 200,
			}),
		],
		REQUIRED_CHECKS,
	);
	assert.equal(evaluation.passed, false);
	assert.equal(evaluation.failed.length, 1);
	assert.equal(evaluation.failed[0].name, CI_CHECK);
});

test("a red run and a running run of the same name both count", () => {
	// The wait ends when every run of a required name has finished, so
	// the run that is still going has to be seen even when another run
	// of the name is red.
	const evaluation = evaluateChecks(
		[
			{
				name: SENSITIVE_TERMS_CHECK,
				status: "completed",
				conclusion: "success",
			},
			checkRunOf(40740228281, {
				name: CI_CHECK,
				status: "completed",
				conclusion: "failure",
				id: 100,
			}),
			checkRunOf(40740365097, {
				name: CI_CHECK,
				status: "in_progress",
				conclusion: null,
				id: 200,
			}),
		],
		REQUIRED_CHECKS,
	);
	assert.equal(evaluation.ready, false);
	assert.equal(evaluation.passed, false);
	assert.deepEqual(evaluation.pending, [CI_CHECK]);
	assert.equal(evaluation.failed.length, 1);
	assert.equal(evaluation.failed[0].conclusion, "failure");
});

test("a conclusion that can never be cleared holds the gate", () => {
	// A cancelled or a stale run stays the way it is, so it holds the
	// gate until a human looks at it.
	for (const conclusion of ["cancelled", "stale"]) {
		const evaluation = evaluateChecks(
			[
				{
					name: SENSITIVE_TERMS_CHECK,
					status: "completed",
					conclusion: "success",
				},
				checkRunOf(40740228281, {
					name: CI_CHECK,
					status: "completed",
					conclusion: "success",
					id: 100,
				}),
				checkRunOf(40740365097, {
					name: CI_CHECK,
					status: "completed",
					conclusion,
					id: 200,
				}),
			],
			REQUIRED_CHECKS,
		);
		assert.equal(evaluation.passed, false, `${conclusion} counted as green`);
		assert.equal(evaluation.failed.length, 1);
	}
});

test("the wait ends when every run of a required name has finished", async () => {
	// The first read reports a red run and a run that is still going.
	// The wait may not end there: the run that is still going has to be
	// read again.
	const answers = [
		[
			{
				name: SENSITIVE_TERMS_CHECK,
				status: "completed",
				conclusion: "success",
			},
			checkRunOf(40740228281, {
				name: CI_CHECK,
				status: "completed",
				conclusion: "failure",
				id: 100,
			}),
			checkRunOf(40740365097, {
				name: CI_CHECK,
				status: "in_progress",
				conclusion: null,
				id: 200,
			}),
		],
		[
			{
				name: SENSITIVE_TERMS_CHECK,
				status: "completed",
				conclusion: "success",
			},
			checkRunOf(40740228281, {
				name: CI_CHECK,
				status: "completed",
				conclusion: "failure",
				id: 100,
			}),
			checkRunOf(40740365097, {
				name: CI_CHECK,
				status: "completed",
				conclusion: "failure",
				id: 200,
			}),
		],
	];
	let read = 0;
	const evaluation = await waitForChecks({
		repo: "ManotLuijiu/pi-harness-runtime",
		sha: "abc1234",
		names: REQUIRED_CHECKS,
		token: "t",
		timeoutMs: 60_000,
		intervalMs: 1,
		sleepImpl: async () => {},
		fetchImpl: async () => {
			const body = answers[Math.min(read, answers.length - 1)];
			read += 1;
			return {
				ok: true,
				status: 200,
				json: async () => ({ check_runs: body }),
			};
		},
	});
	assert.equal(read, 2, "the wait ended while a run was still going");
	assert.equal(evaluation.ready, true);
	assert.equal(evaluation.passed, false);
	assert.equal(evaluation.failed.length, 1);
});

test("the report names how many runs reported a check", () => {
	const evaluation = evaluateChecks(
		[
			{
				name: SENSITIVE_TERMS_CHECK,
				status: "completed",
				conclusion: "success",
			},
			checkRunOf(40740228281, {
				name: CI_CHECK,
				status: "completed",
				conclusion: "success",
				id: 100,
			}),
			checkRunOf(40740365097, {
				name: CI_CHECK,
				status: "completed",
				conclusion: "failure",
				id: 200,
			}),
		],
		REQUIRED_CHECKS,
	);
	const summary = buildSummary({
		decision: decideAutoMerge({
			evaluation,
			pullRequest: pullRequest(),
			repository: "ManotLuijiu/pi-harness-runtime",
		}),
		evaluation,
	});
	assert.match(summary, /\| Tests \| 2 \|/);
});

test("a run of a required name that is still going is not green", () => {
	const evaluation = evaluateChecks(
		[
			{
				name: SENSITIVE_TERMS_CHECK,
				status: "completed",
				conclusion: "success",
			},
			{ name: CI_CHECK, status: "completed", conclusion: "success" },
			{ name: CI_CHECK, status: "in_progress", conclusion: null },
		],
		REQUIRED_CHECKS,
	);
	assert.equal(evaluation.ready, false);
	assert.equal(evaluation.passed, false);
	assert.deepEqual(evaluation.pending, [CI_CHECK]);
});

test("two green runs of a required name are green", () => {
	const evaluation = evaluateChecks(
		[
			{
				name: SENSITIVE_TERMS_CHECK,
				status: "completed",
				conclusion: "success",
			},
			{ name: CI_CHECK, status: "completed", conclusion: "success" },
			{ name: CI_CHECK, status: "completed", conclusion: "success" },
		],
		REQUIRED_CHECKS,
	);
	assert.equal(evaluation.ready, true);
	assert.equal(evaluation.passed, true);
	assert.deepEqual(evaluation.failed, []);
});

test("the run that decides the gate is the worst run of that name", () => {
	const runs = [
		{ name: CI_CHECK, status: "completed", conclusion: "success" },
		{ name: CI_CHECK, status: "completed", conclusion: "failure" },
	];
	assert.equal(findCheckRun(runs, CI_CHECK)?.conclusion, "failure");
	const withPending = [
		{ name: CI_CHECK, status: "completed", conclusion: "success" },
		{ name: CI_CHECK, status: "in_progress", conclusion: null },
	];
	assert.equal(findCheckRun(withPending, CI_CHECK)?.status, "in_progress");
});

test("a green pull request is merged", () => {
	const decision = decideAutoMerge({
		evaluation: evaluateChecks(greenChecks(), REQUIRED_CHECKS),
		pullRequest: pullRequest(),
		repository: "ManotLuijiu/pi-harness-runtime",
		clearance: clearance(),
	});
	assert.equal(decision.action, "merge");
});

test("a pull request without the review status of the candidate is not merged", () => {
	const decision = decideAutoMerge({
		evaluation: evaluateChecks(greenChecks(), REQUIRED_CHECKS),
		pullRequest: pullRequest(),
		repository: "ManotLuijiu/pi-harness-runtime",
	});
	assert.equal(decision.action, "hold");
	assert.match(decision.reasons.join(" "), /review status of the candidate is missing/);
});

test("a review status that does not clear the candidate holds the pull request", () => {
	const decision = decideAutoMerge({
		evaluation: evaluateChecks(greenChecks(), REQUIRED_CHECKS),
		pullRequest: pullRequest(),
		repository: "ManotLuijiu/pi-harness-runtime",
		clearance: clearance({
			cleared: false,
			source: null,
			reasons: ["the status of the candidate is about another commit"],
		}),
	});
	assert.equal(decision.action, "hold");
	assert.match(decision.reasons.join(" "), /another commit/);
});

test("release automation never merges human or unrelated third-party bot PRs", () => {
	for (const user of [
		{ login: "maintainer", type: "User" },
		{ login: "outside-user", type: "User" },
		{ login: "external-service[bot]", type: "Bot" },
		{ login: "github-actions[bot]", type: "User" },
	]) {
		assert.equal(decideAutoMerge({ evaluation: evaluateChecks(greenChecks(), REQUIRED_CHECKS),
			pullRequest: pullRequest({ user }), repository: "ManotLuijiu/pi-harness-runtime",
			releaseBotLogin: "repository-release[bot]" }).action, "skip");
	}
});

test("only the explicitly configured release App identity is trusted", () => {
	const options = { evaluation: evaluateChecks(greenChecks(), REQUIRED_CHECKS),
		pullRequest: pullRequest({ user: { login: "repository-release[bot]", type: "Bot" } }),
		repository: "ManotLuijiu/pi-harness-runtime", clearance: clearance() };
	assert.equal(decideAutoMerge(options).action, "skip");
	assert.equal(decideAutoMerge({ ...options, releaseBotLogin: "repository-release[bot]" }).action, "merge");
});

test("a release with missing source repository identity never merges", () => {
	assert.equal(decideAutoMerge({ evaluation: evaluateChecks(greenChecks(), REQUIRED_CHECKS),
		pullRequest: pullRequest({ head: { ref: "develop", sha: "abc1234" } }),
		repository: "ManotLuijiu/pi-harness-runtime" }).action, "skip");
});

test("a change from another repository waits for a human", () => {
	const decision = decideAutoMerge({
		evaluation: evaluateChecks(greenChecks(), REQUIRED_CHECKS),
		pullRequest: pullRequest({
			head: {
				sha: "abc1234",
				repo: { full_name: "someone-else/pi-harness-runtime" },
			},
		}),
		repository: "ManotLuijiu/pi-harness-runtime",
	});
	assert.equal(decision.action, "skip");
});

test("a draft, a closed and a merged pull request are left alone", () => {
	for (const overrides of [
		{ draft: true },
		{ state: "closed" },
		{ merged: true },
	]) {
		const decision = decideAutoMerge({
			evaluation: evaluateChecks(greenChecks(), REQUIRED_CHECKS),
			pullRequest: pullRequest(overrides),
			repository: "ManotLuijiu/pi-harness-runtime",
		});
		assert.equal(decision.action, "skip");
	}
});

test("a pull request into another branch is left alone", () => {
	const decision = decideAutoMerge({
		evaluation: evaluateChecks(greenChecks(), REQUIRED_CHECKS),
		pullRequest: pullRequest({ base: { ref: "develop" } }),
		repository: "ManotLuijiu/pi-harness-runtime",
	});
	assert.equal(decision.action, "skip");
});

test("a missing gate holds the pull request", () => {
	const decision = decideAutoMerge({
		evaluation: evaluateChecks(
			[
				{
					name: SENSITIVE_TERMS_CHECK,
					status: "completed",
					conclusion: "success",
				},
			],
			REQUIRED_CHECKS,
		),
		pullRequest: pullRequest(),
		repository: "ManotLuijiu/pi-harness-runtime",
	});
	assert.equal(decision.action, "hold");
});

test("a failed gate holds the pull request", () => {
	const decision = decideAutoMerge({
		evaluation: evaluateChecks(
			[
				{
					name: SENSITIVE_TERMS_CHECK,
					status: "completed",
					conclusion: "failure",
				},
				{ name: CI_CHECK, status: "completed", conclusion: "success" },
			],
			REQUIRED_CHECKS,
		),
		pullRequest: pullRequest(),
		repository: "ManotLuijiu/pi-harness-runtime",
	});
	assert.equal(decision.action, "hold");
});

test("a gate that is still running holds the pull request", () => {
	const decision = decideAutoMerge({
		evaluation: evaluateChecks(
			[
				{
					name: SENSITIVE_TERMS_CHECK,
					status: "in_progress",
					conclusion: null,
				},
				{ name: CI_CHECK, status: "completed", conclusion: "success" },
			],
			REQUIRED_CHECKS,
		),
		pullRequest: pullRequest(),
		repository: "ManotLuijiu/pi-harness-runtime",
	});
	assert.equal(decision.action, "hold");
});

test("the report names the checks and never the terms", () => {
	const summary = buildSummary({
		decision: decideAutoMerge({
			evaluation: evaluateChecks(greenChecks(), REQUIRED_CHECKS),
			pullRequest: pullRequest(),
			repository: "ManotLuijiu/pi-harness-runtime",
			clearance: clearance(),
		}),
		evaluation: evaluateChecks(greenChecks(), REQUIRED_CHECKS),
	});
	assert.match(summary, /No sensitive terms/);
	assert.match(summary, /Tests/);
	assert.match(summary, /merge/);
});

test("the workflow runs on the pull request, not on its code", () => {
	// `pull_request_target` runs the workflow with the base of the
	// repository and the rights of the repository. `pull_request` would
	// run the code of the change, which is the thing the guard is for.
	assert.match(workflow, /pull_request_target:/);
	assert.doesNotMatch(workflow, /^\s{2}pull_request:/m);
});

test("the workflow checks out the base and keeps no credentials", () => {
	assert.match(workflow, /actions\/checkout@v4/);
	assert.match(workflow, /persist-credentials: false/);
	// The checkout is of the base of the pull request.
	assert.match(workflow, /ref:\s*\$\{\{\s*github\.event\.pull_request\.base\.ref\s*\}\}/);
});

test("the workflow runs only the script of the base", () => {
	assert.match(workflow, /scripts\/auto-merge\.mjs/);
	// Nothing of the change is installed, built or run.
	assert.doesNotMatch(workflow, /bun install/);
	assert.doesNotMatch(workflow, /npm install/);
	assert.doesNotMatch(workflow, /build-packages/);
});

test("the workflow has the rights it needs and no more", () => {
	assert.match(workflow, /contents:\s*read/);
	assert.match(workflow, /pull-requests:\s*write/);
	assert.match(workflow, /checks:\s*read/);
	// The merge of a pull request writes to the repository contents.
	// The permission is on the job that merges, and that job runs the
	// merger of the base branch - never the code of the pull request.
	assert.match(workflow, /contents:\s*write/);
	// The scanner of the sensitive terms is the privileged workflow that
	// looks at the change of somebody else. It only reads.
	const scanner = readFileSync(
		join(ROOT, ".github", "workflows", "sensitive-terms.yml"),
		"utf8",
	);
	assert.doesNotMatch(scanner, /contents:\s*write/);
	assert.doesNotMatch(scanner, /pull-requests:\s*write/);
});

test("the workflow waits for the checks of the pull request", () => {
	// The checks of the reviewed commit are the gates, and a new push
	// changes the commit.
	assert.match(workflow, /PR_NUMBER/);
	assert.match(workflow, /GITHUB_TOKEN/);
});

test("the workflow merges only the release branch", () => {
	assert.match(workflow, /branches:\s*\[main\]/);
	assert.doesNotMatch(workflow, /branches:\s*\[[^\]]*develop/);
});

test("a manual run can open the release pull request", () => {
	// The token of a machine does not always have the permission to
	// open a pull request. The token of a workflow has it.
	assert.match(workflow, /workflow_dispatch:/);
	assert.match(workflow, /open_release_pr/);
	assert.match(workflow, /gh pr create --base main --head develop/);
	// The pull request is opened once, not again and again.
	assert.match(workflow, /gh pr list --base main --head develop/);
});

test("release PR creation uses a repository-scoped App token without changing the gates", () => {
	const config = parseYaml(workflow);
	const steps = config.jobs["open-release-pr"].steps;
	const token = steps.find((step) => step.id === "release-app");
	assert.equal(token.uses, "actions/create-github-app-token@v3");
	assert.deepEqual(token.with, {
		"client-id": "${{ secrets.RELEASE_CLIENT_ID }}",
		"private-key": "${{ secrets.RELEASE_APP_PRIVATE_KEY }}",
		"permission-contents": "read",
		"permission-pull-requests": "write",
	});
	const creation = steps.find((step) => step.id === "pr");
	assert.ok(steps.indexOf(token) < steps.indexOf(creation));
	assert.equal(creation.env.GH_TOKEN, "${{ steps.release-app.outputs.token }}");
	const merge = steps.find((step) => step.name === "Merge or hold");
	assert.equal(merge.env.GITHUB_TOKEN, "${{ secrets.GITHUB_TOKEN }}");
	assert.equal(merge.run, "node scripts/auto-merge.mjs");
	assert.ok(config.jobs.merge.steps.every((step) => step.id !== "release-app"));
});

test("the manual run never runs the change it pulls", () => {
	// The job that opens the pull request checks out the branch the
	// release was prepared on. It names the head of the pull request
	// and does nothing else with it.
	const job = workflow.slice(
		workflow.indexOf("open-release-pr:"),
		workflow.length,
	);
	assert.match(job, /ref:\s*\$\{\{\s*github\.ref\s*\}\}/);
	// It opens a pull request, it does not merge one by itself.
	assert.doesNotMatch(job, /gh pr merge/);
	// The judge of the repository is the script, and the script is the
	// one that decides whether the pull request is merged.
	assert.match(job, /scripts\/auto-merge\.mjs/);
	assert.match(job, /PR_NUMBER/);
});

test("a manual run can open the pull request and leave the merge to the event", () => {
	// A pull request that a workflow opened starts no workflow of its
	// own. A run that is told not to merge opens the pull request, and
	// the next push to the head branch starts the pull request event,
	// and the merge job of that event merges the pull request.
	assert.match(workflow, /merge_now/);
	// The input is a boolean. A comparison with the string 'false'
	// would coerce the string to a number, and the step would run
	// either way.
	assert.match(workflow, /if:\s*inputs\.merge_now\s*$/m);
	assert.doesNotMatch(workflow, /merge_now != 'false'/);
});

test("the manual run and the merge are separate jobs", () => {
	// The merge only happens for a pull request event, so a manual run
	// cannot merge anything by accident.
	assert.match(
		workflow,
		/merge:\n[\s\S]*?if:\s*github\.event_name == 'pull_request_target'/,
	);
	assert.match(
		workflow,
		/open-release-pr:\n[\s\S]*?if:\s*github\.event_name == 'workflow_dispatch'/,
	);
});

test("the merge is bound to the head commit that was checked", async () => {
	// The merge names the head commit. A pull request that moved on
	// after the check is refused by GitHub, so the commit that was
	// checked is the commit that is merged.
	let seen = null;
	const fetchImpl = async (url, init) => {
		seen = { url, body: JSON.parse(init.body) };
		return {
			ok: true,
			status: 200,
			json: async () => ({
				data: { mergePullRequest: { pullRequest: { number: 7, state: "MERGED", merged: true } } },
			}),
		};
	};

	const result = await mergePullRequest({
		nodeId: "PR_1",
		headSha: "abc123",
		token: "t",
		fetchImpl,
	});

	assert.equal(result.merged, true);
	// The merge is the GraphQL mutation. The REST endpoint of this
	// repository answers 404 for a merge, so a workflow that used it
	// never merged anything.
	assert.match(seen.url, /\/graphql$/);
	assert.match(seen.body.query, /mergePullRequest/);
	assert.deepEqual(seen.body.variables, {
		pr: "PR_1",
		method: "MERGE",
		head: "abc123",
	});
});

test("a refused merge is a report and not a crash", async () => {
	// A branch rule can refuse the merge. That is not an error of the
	// script: the pull request waits for a human.
	const fetchImpl = async () => ({
		ok: true,
		status: 200,
		json: async () => ({
			errors: [{ message: "Pull Request is not mergeable" }],
		}),
	});

	const result = await mergePullRequest({
		nodeId: "PR_1",
		headSha: "abc123",
		token: "t",
		fetchImpl,
	});

	assert.equal(result.merged, false);
	assert.match(result.message, /not mergeable/);
});

test("the release pull request names the version of the release branch", () => {
	// The job checks out the ref of the manual run, which is usually
	// `main`. The version of the release branch is the one that names the
	// release, so it is read through the API and nothing of the release
	// branch is checked out or run.
	assert.match(workflow, /RELEASE_BRANCH:\s*develop/);
	assert.match(workflow, /contents\/package\.json/);
	assert.match(workflow, /\?ref=\$RELEASE_BRANCH/);
	// The manifest of the checked out ref is not the version of the
	// release branch.
	assert.doesNotMatch(workflow, /node -p "require\('\.\/package\.json'\)\.version"/);
});
