/**
 * The review starts on its own when the writer is satisfied.
 *
 * The owner decided on 2026-12-28: a reviewer of another vendor reads
 * the change only after the writer is satisfied with its own work. The
 * writer runs its tests as often as it wants, and the reviewer is not
 * called in between. Today the agent has to remember to ask, and a
 * writer that forgets never gets a review.
 *
 * The rules that must hold:
 *
 * - The decision is a check of facts: the work items are done, the last
 *   run of the final tier passed, the code did not change since that
 *   run, the own reviewer has no open finding and nothing still runs.
 * - The review starts by itself when the decision allows it.
 * - A review that is asked by hand before the writer is satisfied is
 *   refused with the reason, so the reviewer is not called in between.
 *
 * The reviewer of these tests is a stand-in: a small program that
 * behaves like the vendored CLI without a network and without a key.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { AgentCommunicationRuntime } from "../harness/agent-communication/runtime.ts";
import { JobStore } from "../harness/agent-communication/store.ts";
import { AuthorshipRegistry } from "../harness/agent-communication/review/authorship.ts";
import { ReviewRuntime } from "../harness/agent-communication/review/runtime.ts";
import { ReviewStore } from "../harness/agent-communication/review/store.ts";
import { RoundStore } from "../harness/agent-communication/review/rounds.ts";
import { evaluateSatisfaction } from "../harness/agent-communication/review/auto-start.ts";
import { ReviewAutoStarter } from "../harness/agent-communication/review/auto-starter.ts";
import { AvailabilityTracker } from "../harness/agent-communication/review/availability.ts";
import { ReviewQueue } from "../harness/agent-communication/review/queue.ts";

function temporary(prefix) {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

const SENDER = { agentId: "test-agent", sessionId: "test-session", generation: 1 };

function git(root, args) {
	return execFileSync("git", args, {
		cwd: root,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	});
}

function repository() {
	const home = temporary("auto-start-repo-");
	const root = join(home.dir, "workspace");
	mkdirSync(join(root, "src"), { recursive: true });
	git(root, ["init", "-q"]);
	git(root, ["config", "user.email", "review@example.com"]);
	git(root, ["config", "user.name", "review test"]);
	writeFileSync(join(root, "src/app.ts"), "export const value = 1;\n");
	git(root, ["add", "-A"]);
	git(root, ["commit", "-q", "-m", "the state before the task"]);
	const revision = git(root, ["rev-parse", "HEAD"]).trim();
	return { root, revision, cleanup: () => home.cleanup() };
}

function standIn(dir, name, payload) {
	const path = join(dir, name);
	writeFileSync(
		path,
		`#!/usr/bin/env node
const fs = require("node:fs");
const self = process.argv[1];
if (process.argv[2] === "sandbox") { process.exit(0); }
const mcpArgs = process.argv.slice(2);
const mcpAt = mcpArgs.indexOf("mcp");
if (mcpAt !== -1 && mcpArgs[mcpAt + 1] === "list") { process.stdout.write("[]"); process.exit(0); }
let data = "";
process.stdin.on("data", (chunk) => { data += chunk; });
process.stdin.on("end", () => {
	process.stdout.write(fs.readFileSync(self + ".answer", "utf8"));
});
`,
		"utf8",
	);
	writeFileSync(
		`${path}.answer`,
		JSON.stringify({
			type: "item.completed",
			item: { type: "agent_message", text: JSON.stringify(payload) },
			model: "gpt-5-codex",
		}),
		"utf8",
	);
	chmodSync(path, 0o755);
	return path;
}

function reviewPayload() {
	return {
		verdict: "approved",
		summary: "The change is fine.",
		coverage: ["src/app.ts"],
		limitations: ["none"],
		findings: [],
	};
}

/**
 * The facts of a satisfied writer.
 */
function satisfiedFacts(overrides = {}) {
	return {
		openWorkItems: [],
		validation: {
			kind: "planned",
			finalTierRequired: true,
			finalTierPending: false,
			full: { status: "passed" },
		},
		finalRun: { status: "passed", codeDigest: "digest-of-the-code" },
		codeDigest: "digest-of-the-code",
		openFindings: [],
		running: false,
		...overrides,
	};
}

test("the decision refuses while a work item of the task is open", () => {
	const decision = evaluateSatisfaction(
		satisfiedFacts({
			openWorkItems: [{ subject: "Fix the parser" }],
		}),
	);
	assert.equal(decision.satisfied, false);
	assert.match(decision.reason, /"Fix the parser" is still open/);
});

test("the decision allows the review and the commit to stay open", () => {
	const decision = evaluateSatisfaction(
		satisfiedFacts({
			openWorkItems: [
				{ subject: "[REVIEW] Review plan 2 diff", kind: "review" },
				{ subject: "Commit the change", kind: "commit" },
			],
		}),
	);
	assert.equal(decision.satisfied, true, decision.reason);
});

test("the decision refuses while the final tier is pending or did not pass", () => {
	const pending = evaluateSatisfaction(
		satisfiedFacts({
			validation: {
				kind: "planned",
				finalTierRequired: true,
				finalTierPending: true,
				full: { status: "not-run" },
			},
		}),
	);
	assert.equal(pending.satisfied, false);
	assert.match(pending.reason, /final tier of the validation is still pending/);

	const failed = evaluateSatisfaction(
		satisfiedFacts({ finalRun: { status: "failed", codeDigest: "digest-of-the-code" } }),
	);
	assert.equal(failed.satisfied, false);
	assert.match(failed.reason, /did not pass/);
});

test("the decision refuses when the plan of the task asks for no final tier", () => {
	// A plan without a final tier has no run that proves the code: the
	// task waits, and the reason names the missing tier.
	const decision = evaluateSatisfaction(
		satisfiedFacts({
			validation: {
				kind: "planned",
				finalTierRequired: false,
				finalTierPending: false,
				full: { status: "not-run" },
			},
		}),
	);
	assert.equal(decision.satisfied, false);
	assert.match(decision.reason, /no final tier/);
});

test("the item of the test phase of the task may stay open", () => {
	// The item of the test phase stays open while the suites run, and
	// the validation facts carry the truth about it.
	const decision = evaluateSatisfaction(
		satisfiedFacts({
			validation: {
				kind: "planned",
				itemId: 7,
				finalTierRequired: true,
				finalTierPending: false,
				full: { status: "passed" },
			},
			openWorkItems: [{ id: 7, subject: "[TEST] Validate the change", kind: "test" }],
		}),
	);
	assert.equal(decision.satisfied, true, decision.reason);
});

test("an item of the test phase of another task still blocks the review", () => {
	const decision = evaluateSatisfaction(
		satisfiedFacts({
			validation: {
				kind: "planned",
				itemId: 7,
				finalTierRequired: true,
				finalTierPending: false,
				full: { status: "passed" },
			},
			openWorkItems: [{ id: 9, subject: "[TEST] Validate the change", kind: "test" }],
		}),
	);
	assert.equal(decision.satisfied, false);
	assert.match(decision.reason, /is still open/);
});

test("a task without a plan is proved by a run of the test suite", () => {
	const decision = evaluateSatisfaction(
		satisfiedFacts({
			validation: { kind: "planless", full: { status: "passed" } },
			finalRun: {
				status: "passed",
				tier: "full",
				codeDigest: "digest-of-the-code",
			},
		}),
	);
	assert.equal(decision.satisfied, true, decision.reason);
});

test("a task without a plan waits for a run of the test suite", () => {
	const missing = evaluateSatisfaction(
		satisfiedFacts({
			validation: { kind: "planless", full: { status: "not-run" } },
			finalRun: undefined,
		}),
	);
	assert.equal(missing.satisfied, false);
	assert.match(missing.reason, /no run of the test suite passed/);

	const failed = evaluateSatisfaction(
		satisfiedFacts({
			validation: { kind: "planless", full: { status: "failed" } },
			finalRun: {
				status: "failed",
				tier: "full",
				codeDigest: "digest-of-the-code",
			},
		}),
	);
	assert.equal(failed.satisfied, false);
	assert.match(failed.reason, /run of the test suite did not pass/);

	const fast = evaluateSatisfaction(
		satisfiedFacts({
			validation: { kind: "planless", full: { status: "passed" } },
			finalRun: {
				status: "passed",
				tier: "fast",
				codeDigest: "digest-of-the-code",
			},
		}),
	);
	assert.equal(fast.satisfied, false);
	assert.match(fast.reason, /not a run of the test suite/);

	const changed = evaluateSatisfaction(
		satisfiedFacts({
			validation: { kind: "planless", full: { status: "passed" } },
			finalRun: {
				status: "passed",
				tier: "full",
				codeDigest: "digest-of-another-code",
			},
		}),
	);
	assert.equal(changed.satisfied, false);
	assert.match(changed.reason, /code changed after the run of the test suite/);
});

test("a task whose validation is not known waits", () => {
	const decision = evaluateSatisfaction(
		satisfiedFacts({
			validation: {
				kind: "unknown",
				reason: "more than one open plan of the session could belong to the task",
			},
		}),
	);
	assert.equal(decision.satisfied, false);
	assert.match(decision.reason, /more than one open plan/);
});

test("the decision refuses when the code changed after the run of the final tier", () => {
	const changed = evaluateSatisfaction(
		satisfiedFacts({ codeDigest: "another-digest" }),
	);
	assert.equal(changed.satisfied, false);
	assert.match(changed.reason, /code changed after the last run/);

	const unnamed = evaluateSatisfaction(
		satisfiedFacts({ finalRun: { status: "passed" } }),
	);
	assert.equal(unnamed.satisfied, false);
	assert.match(unnamed.reason, /does not name the code it measured/);
});

test("the decision refuses while a finding of the own reviewer is open or a test runs", () => {
	const finding = evaluateSatisfaction(
		satisfiedFacts({ openFindings: ["F1"] }),
	);
	assert.equal(finding.satisfied, false);
	assert.match(finding.reason, /"F1" of the own reviewer is still open/);

	const running = evaluateSatisfaction(satisfiedFacts({ running: true }));
	assert.equal(running.satisfied, false);
	assert.match(running.reason, /a test or a subagent still runs/);
});

/**
 * The runtime of a review with a stand-in of Codex.
 */
function makeReview(repo, home, options = {}) {
	const clis = temporary("auto-start-cli-");
	standIn(clis.dir, "codex", reviewPayload());
	const env = {
		...process.env,
		PATH: `${clis.dir}:${process.env.PATH ?? ""}`,
	};
	delete env.CODEX_BIN;
	delete env.CLAUDE_BIN;
	const consult = new AgentCommunicationRuntime({
		store: new JobStore(home.dir),
		env,
		stagingRoot: join(home.dir, "staging"),
		defaultTimeoutMs: 30_000,
		maxTimeoutMs: 120_000,
	});
	const rounds = new RoundStore(home.dir);
	const review = new ReviewRuntime({
		consult,
		store: new ReviewStore(home.dir),
		authors: new AuthorshipRegistry(home.dir),
		rounds,
		scope: () => ({
			taskId: "task-under-test",
			startRevision: repo.revision,
			baselineFiles: {},
			chunks: [{ id: "chunk-1", files: ["src/app.ts"] }],
		}),
		sessionFamily: () => "minimax",
		defaultTimeoutMs: 30_000,
		// The digest of the code is read by the runtime and by the
		// starter, and both have to read the same code.
		codeDigest: () => "digest-of-the-code",
		enforceSatisfaction: options.enforceSatisfaction === true,
		...(options.availability ? { availability: options.availability } : {}),
		...(options.queue ? { queue: options.queue } : {}),
	});
	return { consult, review, rounds, cleanup: () => clis.cleanup() };
}

/**
 * The starter of the automatic review.
 */
function makeStarter(fixture, repo, facts = {}) {
	return new ReviewAutoStarter({
		review: fixture.review,
		workspace: () => repo.root,
		scope: () => ({ taskId: "task-under-test" }),
		openWorkItems: async () => facts.openWorkItems ?? [],
		validation: async () =>
			facts.validation ?? {
				kind: "planned",
				finalTierRequired: true,
				finalTierPending: false,
				full: { status: "passed" },
			},
		finalRun: async () =>
			facts.finalRun ?? { status: "passed", codeDigest: "digest-of-the-code" },
		codeDigest: () => facts.codeDigest ?? "digest-of-the-code",
		openFindings: () => facts.openFindings ?? [],
		running: () => facts.running ?? false,
		sender: () => SENDER,
		requirements: () => facts.requirements ?? "the change of the task",
	});
}

test("the review starts by itself when the writer is satisfied", async () => {
	const repo = repository();
	const home = temporary("auto-start-home-");
	const fixture = makeReview(repo, home, { enforceSatisfaction: true });
	try {
		writeFileSync(join(repo.root, "src/app.ts"), "export const value = 2;\n");
		const starter = makeStarter(fixture, repo);
		const outcome = await starter.startIfSatisfied();
		assert.equal(outcome.started, true, outcome.reason);
		assert.ok(outcome.jobId, "the review has a job");
		const record = await fixture.review.wait(outcome.jobId, 30_000);
		assert.equal(record?.status, "completed", record?.diagnostic ?? "");
		assert.equal(record?.round, 1, "the review that started by itself is round 1");
	} finally {
		fixture.cleanup();
		home.cleanup();
		repo.cleanup();
	}
});

test("a review of a code that changed after the decision of the satisfaction is refused", () => {
	const repo = repository();
	const home = temporary("auto-start-home-");
	const fixture = makeReview(repo, home, { enforceSatisfaction: true });
	try {
		writeFileSync(join(repo.root, "src/app.ts"), "export const value = 2;\n");
		// The writer was satisfied with the code of the moment.
		fixture.review.setSatisfaction("task-under-test", {
			satisfied: true,
			reason: "",
			codeDigest: "digest-of-the-code",
		});
		// The code changed after the decision, so the decision is a fact of
		// a code that is not the code of the review any more.
		fixture.review.setSatisfaction("task-under-test", {
			satisfied: true,
			reason: "",
			codeDigest: "digest-of-another-code",
		});
		const started = fixture.review.start({
			target: "codex",
			scope: "task-diff",
			workspace: repo.root,
		});
		assert.equal(started.status, "refused");
		assert.equal(started.refusal, "satisfaction");
		assert.match(
			started.diagnostic ?? "",
			/the code changed after the decision of the satisfaction/,
		);
	} finally {
		fixture.cleanup();
		home.cleanup();
		repo.cleanup();
	}
});

test("the decision of the satisfaction is made after the requirements are read", async () => {
	const repo = repository();
	const home = temporary("auto-start-home-");
	const fixture = makeReview(repo, home, { enforceSatisfaction: true });
	try {
		writeFileSync(join(repo.root, "src/app.ts"), "export const value = 2;\n");
		let requirementsRead = false;
		let digest = "digest-of-the-code";
		let releaseRequirements = () => {};
		const requirementsPending = new Promise((resolve) => {
			releaseRequirements = resolve;
		});
		const starter = new ReviewAutoStarter({
			review: fixture.review,
			workspace: () => repo.root,
			scope: () => ({ taskId: "task-under-test" }),
			openWorkItems: async () => [],
			validation: async () => ({
				kind: "planned",
				finalTierRequired: true,
				finalTierPending: false,
				full: { status: "passed" },
			}),
			finalRun: async () => ({
				status: "passed",
				codeDigest: "digest-of-the-code",
			}),
			codeDigest: () => digest,
			openFindings: () => [],
			running: () => false,
			sender: () => SENDER,
			requirements: async () => {
				await requirementsPending;
				requirementsRead = true;
				return "the change of the task";
			},
		});
		const started = starter.startIfSatisfied();
		// The code of the task changes while the requirements are read.
		digest = "digest-of-another-code";
		releaseRequirements();
		const outcome = await started;
		assert.ok(requirementsRead, "the requirements were read");
		// The decision was made after the requirements were read, so it
		// reads the code of the moment and not the code of before.
		assert.equal(
			outcome.started,
			false,
			"the decision reads the code of the moment",
		);
		assert.match(
			outcome.reason ?? "",
			/code changed after the last run/,
			"the decision names the code that changed",
		);
	} finally {
		fixture.cleanup();
		home.cleanup();
		repo.cleanup();
	}
});

test("the review does not start while the writer is not satisfied", async () => {
	const repo = repository();
	const home = temporary("auto-start-home-");
	const fixture = makeReview(repo, home, { enforceSatisfaction: true });
	try {
		writeFileSync(join(repo.root, "src/app.ts"), "export const value = 2;\n");
		const starter = makeStarter(fixture, repo, {
			openWorkItems: [{ subject: "Fix the parser" }],
		});
		const outcome = await starter.startIfSatisfied();
		assert.equal(outcome.started, false);
		assert.match(outcome.reason, /"Fix the parser" is still open/);
	} finally {
		fixture.cleanup();
		home.cleanup();
		repo.cleanup();
	}
});

test("a review that is asked by hand before the writer is satisfied is refused with the reason", async () => {
	const repo = repository();
	const home = temporary("auto-start-home-");
	const fixture = makeReview(repo, home, { enforceSatisfaction: true });
	try {
		writeFileSync(join(repo.root, "src/app.ts"), "export const value = 2;\n");
		const starter = makeStarter(fixture, repo, {
			openWorkItems: [{ subject: "Fix the parser" }],
		});
		await starter.decide("task-under-test");

		const refused = fixture.review.start({
			target: "codex",
			scope: "task-diff",
			requirements: "the change of the task",
			workspace: repo.root,
			sender: SENDER,
		});
		assert.equal(refused.status, "refused");
		assert.match(refused.diagnostic ?? "", /the writer is not satisfied yet/);
	} finally {
		fixture.cleanup();
		home.cleanup();
		repo.cleanup();
	}
});

test("a review that is asked by hand is allowed when the decision allows it", async () => {
	const repo = repository();
	const home = temporary("auto-start-home-");
	const fixture = makeReview(repo, home, { enforceSatisfaction: true });
	try {
		writeFileSync(join(repo.root, "src/app.ts"), "export const value = 2;\n");
		const starter = makeStarter(fixture, repo);
		await starter.decide("task-under-test");

		const started = fixture.review.start({
			target: "codex",
			scope: "task-diff",
			requirements: "the change of the task",
			workspace: repo.root,
			sender: SENDER,
		});
		assert.equal(started.status, "running");
		// The review is over before the fixtures are removed: a worker
		// that runs on may lose its answer file.
		const record = await fixture.review.wait(started.jobId, 30_000);
		assert.equal(
			record?.status,
			"completed",
			record?.diagnostic ?? "the review did not finish",
		);
	} finally {
		fixture.cleanup();
		home.cleanup();
		repo.cleanup();
	}
});

test("the automatic start does not spend a round on code that was reviewed already", async () => {
	const repo = repository();
	const home = temporary("auto-start-home-");
	const fixture = makeReview(repo, home, { enforceSatisfaction: true });
	try {
		writeFileSync(join(repo.root, "src/app.ts"), "export const value = 2;\n");
		const starter = makeStarter(fixture, repo);
		const first = await starter.startIfSatisfied();
		assert.equal(first.started, true, first.reason);
		const record = await fixture.review.wait(first.jobId, 30_000);
		assert.equal(record?.status, "completed", record?.diagnostic ?? "");

		// The code did not change: the next tick of the timer must not
		// start a second round of the same code.
		const second = await starter.startIfSatisfied();
		assert.equal(second.started, false, "the code was reviewed already");
		assert.match(second.reason, /reviewed already/);
		// The task has one round, not two.
		const state = fixture.rounds.read("task-under-test");
		assert.equal(state.rounds.length, 1, "the task has one round");
	} finally {
		fixture.cleanup();
		home.cleanup();
		repo.cleanup();
	}
});

test("the automatic start does not run while the reviewer is away", async () => {
	const repo = repository();
	const home = temporary("auto-start-home-");
	const availability = new AvailabilityTracker();
	const queue = new ReviewQueue(home.dir);
	// The reviewer failed twice with a reason the owner knows: it is
	// not available. A failure that names no reason is a failed review,
	// not a missing worker.
	availability.observe("codex", "blocked-auth-or-quota", "usage limit");
	availability.observe("codex", "blocked-auth-or-quota", "usage limit");
	const fixture = makeReview(repo, home, {
		enforceSatisfaction: true,
		availability,
		queue,
	});
	try {
		writeFileSync(join(repo.root, "src/app.ts"), "export const value = 2;\n");
		const starter = makeStarter(fixture, repo);
		const outcome = await starter.startIfSatisfied();
		assert.equal(outcome.started, false);
		assert.match(outcome.reason, /not available/);
		// The review waits in the queue of the reviews.
		const entries = queue.list();
		assert.equal(entries.length, 1, "the review waits in the queue");
		assert.equal(entries[0].target, "codex");
	} finally {
		fixture.cleanup();
		home.cleanup();
		repo.cleanup();
	}
});
