/**
 * The rule of the owner decides after the third round.
 *
 * After the third round of a task there is no approval any more, and the
 * rule of the owner decides. The rule is read, not decided by the agent:
 * the reviewer names the impact of every finding that is still open and
 * how it compares with the code of `develop`, and the code reads those
 * fields.
 *
 * The rules that must hold:
 *
 * - A third round that the reviewer approved never invokes the rule.
 * - A third round with only rare problems that are no worse than the
 *   current `develop` is released: the release is recorded beside the
 *   verdict of the reviewer and never as one.
 * - A third round with a lost data, a security hole, a crash, a
 *   comparison that is worse, a missing field or an unknown value
 *   escalates to the owner: nothing is pushed.
 * - A stale third round escalates: a fix that was made after the last
 *   review was not reviewed, and the owner decides.
 * - The rule runs once for a task: a task that has a release or an
 *   escalation does not get a second decision.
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
import {
	decideOwnerRuleForRound,
	RoundStore,
} from "../harness/agent-communication/review/rounds.ts";
import {
	ownerReleaseOf,
	writeOwnerReleaseToGate,
	writeVerdictToGate,
} from "../harness/agent-communication/review/gate.ts";
import {
	OwnerReleaseService,
	OwnerReleaseStore,
} from "../harness/agent-communication/review/owner-release.ts";
import { WriteReviewBlackboard } from "../packages/write-review/dist/index.js";

/** The task of the tests. */
const TASK = "task-under-test";

/** Who asks for the review. */
const SENDER = { agentId: "test-agent", sessionId: "test-session", generation: 1 };

function temporary(prefix) {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function git(root, args) {
	return execFileSync("git", args, {
		cwd: root,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	});
}

/**
 * A repository with one commit, so that the capture of a review has a
 * baseline to measure against.
 */
function repository() {
	const home = temporary("owner-rule-repo-");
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

/**
 * A stand-in of the CLI of a vendor.
 *
 * It prints the answer of a file next to itself, and it waits for the
 * file `<cli>.go` when it is told to wait for it.
 */
function standIn(dir, name, answer, { wait = false } = {}) {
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
${wait ? `	// The reviewer holds its answer until the test lets it go: the
	// code of the scope changes while the reviewer is reading it.
	const tick = () => {
		if (fs.existsSync(self + ".go")) { print(); return; }
		setTimeout(tick, 20);
	};
	tick();` : "	print();"}
});
function print() { process.stdout.write(fs.readFileSync(self + ".answer", "utf8")); }
`,
		"utf8",
	);
	writeFileSync(`${path}.answer`, answer, "utf8");
	chmodSync(path, 0o755);
	return path;
}

function codexAnswer(payload, model = "gpt-5-codex") {
	return JSON.stringify({
		type: "item.completed",
		item: { type: "agent_message", text: JSON.stringify(payload) },
		model,
	});
}

/**
 * The answer of a reviewer that names the fields of the rule of the
 * owner.
 */
function ownerPayload(overrides = {}) {
	return {
		verdict: "changes_requested",
		summary: "The change of the task has a defect that is still open.",
		coverage: ["src/app.ts"],
		limitations: ["The reviewer did not run the tests."],
		findings: [
			{
				id: "F1",
				severity: "low",
				path: "src/app.ts",
				line: 1,
				evidence: "export const value = 2;",
				fix: "Return the value that the caller asked for.",
				impact: "other",
				comparedWithDevelop: "not-worse",
			},
		],
		...overrides,
	};
}

/**
 * The state of the rounds of the task, with two rounds already done.
 *
 * The third round is the one the rule of the owner decides about.
 */
function seededRounds(home, options = {}) {
	const rounds = new RoundStore(home.dir);
	rounds.recordRound(TASK, {
		round: 1,
		jobId: "job-of-round-1",
		digest: "digest-of-round-1",
		verdict: "changes_requested",
		findings: options.findings ?? [],
		at: 1_700_000_000_000,
	});
	rounds.recordRound(TASK, {
		round: 2,
		jobId: "job-of-round-2",
		digest: "digest-of-round-2",
		verdict: "changes_requested",
		findings: [],
		at: 1_700_000_001_000,
	});
	if (options.third) {
		rounds.recordRound(TASK, {
			round: 3,
			jobId: "job-of-round-3",
			digest: "digest-of-round-3",
			verdict: "changes_requested",
			findings: [],
			at: 1_700_000_002_000,
			...options.third,
		});
	}
	return rounds;
}

/**
 * The runtime of a review with a stand-in of Codex, a store of rounds
 * and a gate that writes into the blackboard of the project.
 */
function makeReview(repo, home, options = {}) {
	const clis = temporary("owner-rule-cli-");
	const path = standIn(
		clis.dir,
		"codex",
		codexAnswer(options.payload ?? ownerPayload()),
		{ wait: options.wait === true },
	);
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
	const events = [];
	const review = new ReviewRuntime({
		consult,
		store: new ReviewStore(home.dir),
		authors: new AuthorshipRegistry(home.dir),
		rounds: seededRounds(home, {
			findings: options.seedFindings ?? [],
			...(options.seedThirdRound ? { third: options.seedThirdRound } : {}),
		}),
		scope: () => ({
			taskId: TASK,
			startRevision: repo.revision,
			baselineFiles: {},
			chunks: [{ id: "chunk-1", files: ["src/app.ts"] }],
		}),
		sessionFamily: () => "minimax",
		defaultTimeoutMs: 30_000,
		gate: (verdict, meta) => {
			writeVerdictToGate(repo.root, verdict, meta);
		},
		ownerRelease: (release) => {
			writeOwnerReleaseToGate(repo.root, ownerReleaseOf(release));
		},
		events: (event) => {
			events.push(event);
		},
	});
	return {
		consult,
		review,
		events,
		cli: path,
		cleanup: () => clis.cleanup(),
	};
}

function gateStatus(repo) {
	const blackboard = new WriteReviewBlackboard(repo.root);
	return blackboard.load();
}

/**
 * Run the third round of the task.
 */
async function runThirdRound(fixture, repo) {
	writeFileSync(join(repo.root, "src/app.ts"), "export const value = 2;\n");
	const started = fixture.review.start({
		target: "codex",
		scope: "chunk",
		chunkId: "chunk-1",
		requirements: "the change of the task",
		workspace: repo.root,
		sender: SENDER,
	});
	assert.equal(started.status, "running", started.diagnostic ?? "the review did not start");
	const record = await fixture.review.wait(started.jobId, 30_000);
	assert.equal(record?.status, "completed", record?.diagnostic ?? "the review did not finish");
	return record;
}

test("the rule of the owner releases the code after the third round", async () => {
	const repo = repository();
	const home = temporary("owner-rule-home-");
	const fixture = makeReview(repo, home);
	try {
		await runThirdRound(fixture, repo);

		const rounds = new RoundStore(home.dir);
		const state = rounds.read(TASK);
		assert.equal(state.rounds.length, 3, "the third round is recorded");
		assert.ok(state.release, "the rule of the owner released the code");
		assert.equal(state.release.round, 3);
		assert.ok(state.release.reason.length > 0, "the release names its reason");
		assert.equal(state.release.findings.length, 1, "the release names the open findings");
		assert.equal(state.release.findings[0].id, "F1");
		assert.equal(state.release.findings[0].impact, "other");
		assert.equal(state.release.findings[0].comparedWithDevelop, "not-worse");
		assert.equal(state.escalation, undefined, "a release is not an escalation");

		const status = gateStatus(repo);
		assert.ok(status?.release, "the gate holds the release");
		assert.equal(status.release.round, 3);
		assert.equal(status.release.findings.length, 1);
		assert.equal(status.release.findings[0].id, "F1");
		assert.equal(status.release.findings[0].severity, "low");
		assert.equal(
			status.release.findings[0].summary,
			"export const value = 2;",
			"the words of the finding become its summary",
		);
		assert.ok(
			!Number.isNaN(Date.parse(status.release.at)),
			"the time of the release is a date",
		);
		assert.equal(
			status.verdict,
			"changes_requested",
			"a release never changes the verdict of the reviewer",
		);
		assert.equal(
			status.phase,
			"changes_requested",
			"a release never approves the code",
		);
		assert.equal(status.verdictSource, "reviewer");

		const decided = fixture.events.filter(
			(event) => event.kind === "decided-for-owner",
		);
		assert.equal(decided.length, 1, "the release is one event");
		assert.equal(decided[0].needsOwner, false, "the release does not ask the owner");
		assert.equal(decided[0].round, 3);
	} finally {
		fixture.cleanup();
		home.cleanup();
		repo.cleanup();
	}
});

test("the rule of the owner escalates a finding that is worse than develop", async () => {
	const repo = repository();
	const home = temporary("owner-rule-home-");
	const fixture = makeReview(repo, home, {
		payload: ownerPayload({
			findings: [
				{
					id: "F1",
					severity: "high",
					path: "src/app.ts",
					line: 1,
					evidence: "export const value = 2;",
					fix: "Return the value that the caller asked for.",
					impact: "security",
					comparedWithDevelop: "not-worse",
				},
			],
		}),
	});
	try {
		await runThirdRound(fixture, repo);

		const state = new RoundStore(home.dir).read(TASK);
		assert.ok(state.escalation, "the owner has to decide");
		assert.equal(state.escalation.round, 3);
		assert.ok(
			state.escalation.reason.includes("security"),
			"the escalation names what blocks the release",
		);
		assert.equal(state.release, undefined, "an escalation is not a release");

		const status = gateStatus(repo);
		assert.equal(
			status?.release,
			undefined,
			"nothing is released into the gate when the owner decides",
		);

		const asked = fixture.events.filter((event) => event.kind === "owner-question");
		assert.equal(asked.length, 1, "the escalation is one event");
		assert.equal(asked[0].needsOwner, true, "the owner is asked");
		assert.equal(asked[0].round, 3);
	} finally {
		fixture.cleanup();
		home.cleanup();
		repo.cleanup();
	}
});

test("a missing field of the rule of the owner means that the owner decides", async () => {
	const repo = repository();
	const home = temporary("owner-rule-home-");
	const fixture = makeReview(repo, home, {
		payload: ownerPayload({
			findings: [
				{
					id: "F1",
					severity: "low",
					path: "src/app.ts",
					line: 1,
					evidence: "export const value = 2;",
					fix: "Return the value that the caller asked for.",
				},
			],
		}),
	});
	try {
		await runThirdRound(fixture, repo);

		const state = new RoundStore(home.dir).read(TASK);
		assert.ok(state.escalation, "the owner decides about an unknown impact");
		assert.equal(state.release, undefined, "nothing is released");
		assert.equal(
			gateStatus(repo)?.release,
			undefined,
			"the gate holds no release",
		);
	} finally {
		fixture.cleanup();
		home.cleanup();
		repo.cleanup();
	}
});

test("an approved third round never invokes the rule of the owner", async () => {
	const repo = repository();
	const home = temporary("owner-rule-home-");
	const fixture = makeReview(repo, home, {
		payload: {
			verdict: "approved",
			summary: "The change of the task is good.",
			coverage: ["src/app.ts"],
			limitations: ["The reviewer did not run the tests."],
			findings: [],
		},
	});
	try {
		await runThirdRound(fixture, repo);

		const state = new RoundStore(home.dir).read(TASK);
		assert.equal(state.rounds.length, 3, "the third round is recorded");
		assert.equal(state.release, undefined, "an approval is not a release");
		assert.equal(state.escalation, undefined, "an approval needs no owner");
		assert.equal(
			gateStatus(repo)?.release,
			undefined,
			"the gate holds no release",
		);
		const ownerEvents = fixture.events.filter(
			(event) =>
				event.kind === "decided-for-owner" || event.kind === "owner-question",
		);
		assert.equal(ownerEvents.length, 0, "the rule of the owner did not run");
	} finally {
		fixture.cleanup();
		home.cleanup();
		repo.cleanup();
	}
});

test("a stale third round escalates and never releases", async () => {
	const repo = repository();
	const home = temporary("owner-rule-home-");
	const fixture = makeReview(repo, home, { wait: true });
	try {
		writeFileSync(join(repo.root, "src/app.ts"), "export const value = 2;\n");
		const started = fixture.review.start({
			target: "codex",
			scope: "chunk",
			chunkId: "chunk-1",
			requirements: "the change of the task",
			workspace: repo.root,
			sender: SENDER,
		});
		assert.equal(started.status, "running");
		// The code changes while the reviewer reads it: the review is
		// about something that is not there any more.
		await new Promise((resolve) => setTimeout(resolve, 300));
		writeFileSync(join(repo.root, "src/app.ts"), "export const value = 3;\n");
		writeFileSync(`${fixture.cli}.go`, "go\n");
		const record = await fixture.review.wait(started.jobId, 30_000);
		assert.equal(record?.status, "completed", record?.diagnostic ?? "the review did not finish");
		assert.equal(record?.stale, true, "the edit of the scope makes the review stale");

		const state = new RoundStore(home.dir).read(TASK);
		assert.equal(state.rounds.length, 3, "the third round is recorded");
		assert.equal(state.rounds[2].stale, true, "the round knows that it is stale");
		assert.ok(state.escalation, "a stale round is not a release");
		assert.equal(state.release, undefined, "a stale round never releases");
		assert.equal(
			gateStatus(repo)?.release,
			undefined,
			"the gate holds no release",
		);
		const asked = fixture.events.filter((event) => event.kind === "owner-question");
		assert.equal(asked.length, 1, "the owner is asked about the stale round");
		assert.equal(asked[0].needsOwner, true);
	} finally {
		fixture.cleanup();
		home.cleanup();
		repo.cleanup();
	}
});

test("the rule of the owner runs once for a task", async () => {
	const repo = repository();
	const home = temporary("owner-rule-home-");
	const fixture = makeReview(repo, home);
	try {
		await runThirdRound(fixture, repo);

		const state = new RoundStore(home.dir).read(TASK);
		assert.ok(state.release, "the rule released the code");

		// A fourth round is refused, and the refusal runs the rule once
		// more: the task already has its decision.
		const refused = fixture.review.start({
			target: "codex",
			scope: "chunk",
			chunkId: "chunk-1",
			requirements: "the change of the task",
			workspace: repo.root,
			sender: SENDER,
		});
		assert.equal(refused.status, "refused");
		assert.equal(refused.refusal, "rounds");

		const after = new RoundStore(home.dir).read(TASK);
		assert.equal(after.release?.at, state.release?.at, "the release is not recorded twice");
		assert.equal(after.escalation, undefined, "a task with a release does not escalate");
		const decided = fixture.events.filter(
			(event) => event.kind === "decided-for-owner",
		);
		assert.equal(decided.length, 1, "the rule of the owner decided once");
	} finally {
		fixture.cleanup();
		home.cleanup();
		repo.cleanup();
	}
});

test("the release of the rule of the owner names the task, the code and the branch", async () => {
	const repo = repository();
	const home = temporary("owner-rule-home-");
	const fixture = makeReview(repo, home);
	try {
		await runThirdRound(fixture, repo);

		const state = new RoundStore(home.dir).read(TASK);
		const release = state.release;
		assert.ok(release, "the rule of the owner released the code");
		assert.equal(release.taskId, TASK, "the release names the task");
		assert.ok(release.digest.length > 0, "the release names the code it cleared");
		assert.equal(release.branch, "develop", "the rule is for develop");

		// The gate holds the same facts: a reader of the gate knows
		// which code the release covers and where it may go.
		const status = gateStatus(repo);
		assert.equal(status.release.taskId, TASK, "the gate names the task");
		assert.equal(status.release.digest, release.digest, "the gate names the code");
		assert.equal(status.release.branch, "develop", "the gate names the branch");
	} finally {
		fixture.cleanup();
		home.cleanup();
		repo.cleanup();
	}
});

test("the push of the rule of the owner carries the code it cleared", async () => {
	const repo = repository();
	const home = temporary("owner-rule-home-");
	const fixture = makeReview(repo, home);
	try {
		await runThirdRound(fixture, repo);

		const rounds = new RoundStore(home.dir);
		const release = rounds.read(TASK).release;
		assert.ok(release, "the rule of the owner released the code");
		const files = [{ path: "src/app.ts", status: "modified" }];

		const service = (digest) =>
			new OwnerReleaseService({
				store: new OwnerReleaseStore(home.dir),
				world: {
					release: (taskId) => rounds.read(taskId).release,
					pushDigestOfCommit: () => digest,
				},
				now: () => 1_700_000_000_000,
			});

		// The code the rule cleared goes to develop, and the record says
		// what it is: a release of the rule, never an approval.
		const authorized = service(release.digest).authorize({
			taskId: TASK,
			commit: "commit-1",
			target: "develop",
			files,
		});
		assert.equal(authorized.kind, "authorized");
		assert.equal(authorized.record.kind, "released-by-owner-rule");
		assert.notEqual(authorized.record.kind, "approved");
		assert.equal(authorized.record.commit, "commit-1");
		assert.equal(authorized.record.digest, release.digest);
		assert.equal(authorized.record.taskId, TASK);
		assert.equal(authorized.record.branch, "develop");
		assert.equal(authorized.record.findings.length, 1, "the record names the open finding");

		// The same commit and the same code is recorded once.
		const again = service(release.digest).authorize({
			taskId: TASK,
			commit: "commit-1",
			target: "develop",
			files,
		});
		assert.equal(again.kind, "authorized");
		assert.equal(again.record.id, authorized.record.id, "the record is written once");

		// Another code is not covered by the release.
		const other = service("the-digest-of-another-code").authorize({
			taskId: TASK,
			commit: "commit-2",
			target: "develop",
			files,
		});
		assert.equal(other.kind, "refused", "the rule releases the code it cleared");
		assert.ok(
			other.reasons.some((reason) => reason.includes("the code changed")),
			`the refusal names the code: ${other.reasons.join("; ")}`,
		);

		// Another branch is not covered by the release: main belongs to
		// the owner.
		const main = service(release.digest).authorize({
			taskId: TASK,
			commit: "commit-3",
			target: "main",
			files,
		});
		assert.equal(main.kind, "refused", "the rule releases develop only");

		// Another task is not covered by the release.
		const otherTask = service(release.digest).authorize({
			taskId: "another-task",
			commit: "commit-4",
			target: "develop",
			files,
		});
		assert.equal(otherTask.kind, "refused", "the rule releases the task it cleared");
	} finally {
		fixture.cleanup();
		home.cleanup();
		repo.cleanup();
	}
});

test("a release whose digest of the code is unknown releases nothing", () => {
	const home = temporary("owner-rule-unknown-home-");
	const service = new OwnerReleaseService({
		store: new OwnerReleaseStore(home.dir),
		world: {
			release: () => ({
				taskId: "todo-1",
				round: 3,
				digest: "digest-a",
				branch: "develop",
				reason: "the owner cleared the task",
				findings: [],
				time: new Date().toISOString(),
			}),
			pushDigestOfCommit: () => undefined,
		},
	});
	const decision = service.decide({
		taskId: "todo-1",
		commit: "abc1234",
		target: "develop",
		files: [{ path: "docs/readme.md" }],
	});
	assert.equal(decision.allowed, false);
	assert.ok(
		decision.reasons.some((reason) => reason.includes("digest")),
		`the reason names the digest: ${decision.reasons.join("; ")}`,
	);
});

test("a blocker of an earlier round that nobody resolved still blocks the release", async () => {
	const repo = repository();
	const home = temporary("owner-rule-home-");
	const fixture = makeReview(repo, home, {
		seedFindings: [
			{
				id: "F7",
				severity: "high",
				impact: "crash",
				comparedWithDevelop: "worse",
				evidence: "the change drops the value that the caller asked for",
			},
		],
	});
	try {
		await runThirdRound(fixture, repo);

		const state = new RoundStore(home.dir).read(TASK);
		assert.ok(
			state.escalation,
			"the owner decides: the crash of the first round is still open",
		);
		assert.equal(state.release, undefined, "nothing is released");
		assert.ok(
			state.escalation.reason.includes("F7"),
			"the escalation names the finding of the earlier round",
		);
		assert.ok(
			state.escalation.findings.some((finding) => finding.id === "F7"),
			"the escalation carries the finding of the earlier round",
		);
		assert.equal(
			gateStatus(repo)?.release,
			undefined,
			"the gate holds no release",
		);
		const asked = fixture.events.filter((event) => event.kind === "owner-question");
		assert.equal(asked.length, 1, "the owner is asked");
		assert.equal(asked[0].needsOwner, true);
	} finally {
		fixture.cleanup();
		home.cleanup();
		repo.cleanup();
	}
});

test("a finding of an earlier round that the agent answered does not block the release", async () => {
	const repo = repository();
	const home = temporary("owner-rule-home-");
	const fixture = makeReview(repo, home, {
		seedFindings: [
			{
				id: "F7",
				severity: "low",
				impact: "other",
				comparedWithDevelop: "not-worse",
				evidence: "the change names a value in a way that reads oddly",
			},
		],
	});
	try {
		// The agent answered the finding of the first round: nobody
		// waits for it any more, so it does not block the release.
		new ReviewStore(home.dir).writeDisposition({
			jobId: "job-of-round-1",
			findingId: "F7",
			path: "src/app.ts",
			evidence: "the change names a value in a way that reads oddly",
			issueKey: "src/app.ts::the change names a value in a way that reads oddly",
			disposition: "rejected",
			at: 1_700_000_003_000,
		});

		await runThirdRound(fixture, repo);

		const state = new RoundStore(home.dir).read(TASK);
		assert.ok(state.release, "the rule released the code");
		assert.equal(state.escalation, undefined, "an answered finding does not block");
		assert.equal(
			state.release.findings.length,
			1,
			"the release names the open findings",
		);
		assert.equal(state.release.findings[0].id, "F1");
	} finally {
		fixture.cleanup();
		home.cleanup();
		repo.cleanup();
	}
});

test("a stale approval of the third round escalates and never releases", async () => {
	const repo = repository();
	const home = temporary("owner-rule-home-");
	const fixture = makeReview(repo, home, {
		wait: true,
		payload: {
			verdict: "approved",
			summary: "The change of the task is good.",
			coverage: ["src/app.ts"],
			limitations: ["The reviewer did not run the tests."],
			findings: [],
		},
	});
	try {
		writeFileSync(join(repo.root, "src/app.ts"), "export const value = 2;\n");
		const started = fixture.review.start({
			target: "codex",
			scope: "chunk",
			chunkId: "chunk-1",
			requirements: "the change of the task",
			workspace: repo.root,
			sender: SENDER,
		});
		assert.equal(started.status, "running");
		// The code changes while the reviewer reads it: the approval is
		// about a code that is not there any more.
		await new Promise((resolve) => setTimeout(resolve, 300));
		writeFileSync(join(repo.root, "src/app.ts"), "export const value = 3;\n");
		writeFileSync(`${fixture.cli}.go`, "go\n");
		const record = await fixture.review.wait(started.jobId, 30_000);
		assert.equal(
			record?.status,
			"completed",
			record?.diagnostic ?? "the review did not finish",
		);
		assert.equal(record?.stale, true, "the edit of the scope makes the review stale");
		assert.equal(
			record?.payload?.verdict,
			"approved",
			"the reviewer approved the code",
		);

		const state = new RoundStore(home.dir).read(TASK);
		assert.equal(state.rounds.length, 3, "the third round is recorded");
		assert.equal(state.rounds[2].stale, true, "the round knows that it is stale");
		assert.ok(
			state.escalation,
			"a stale approval is about a code that nobody reviewed, so the owner decides",
		);
		assert.ok(
			state.escalation.reason.includes("the code changed while the reviewer was reading it"),
			"the escalation names the staleness of the round",
		);
		assert.equal(state.release, undefined, "nothing is released");
		assert.equal(
			gateStatus(repo)?.release,
			undefined,
			"the gate holds no release",
		);
		const asked = fixture.events.filter((event) => event.kind === "owner-question");
		assert.equal(asked.length, 1, "the owner is asked about the stale round");
		assert.equal(asked[0].needsOwner, true);
	} finally {
		fixture.cleanup();
		home.cleanup();
		repo.cleanup();
	}
});

test("the rule of the owner reads the staleness before the approval", () => {
	const staleApproval = decideOwnerRuleForRound({
		round: 3,
		jobId: "job-of-round-3",
		digest: "digest-of-round-3",
		verdict: "approved",
		findings: [],
		at: 1_700_000_002_000,
		stale: true,
	});
	assert.equal(
		staleApproval.action,
		"escalate",
		"an approval of a code that changed is about a code that nobody reviewed",
	);
	assert.ok(
		staleApproval.reason.includes("the code changed while the reviewer was reading it"),
		"the escalation names the staleness of the round",
	);

	const cleanApproval = decideOwnerRuleForRound({
		round: 3,
		jobId: "job-of-round-3",
		digest: "digest-of-round-3",
		verdict: "approved",
		findings: [],
		at: 1_700_000_002_000,
	});
	assert.equal(
		cleanApproval.action,
		"none",
		"an approval that is not stale needs no rule",
	);

	const blocked = decideOwnerRuleForRound({
		round: 3,
		jobId: "job-of-round-3",
		digest: "digest-of-round-3",
		verdict: "blocked",
		findings: [],
		at: 1_700_000_002_000,
	});
	assert.equal(
		blocked.action,
		"escalate",
		"a round that did not read the change completely needs the owner",
	);
});

test("the comparison of the reviewer reaches the decision of the owner", async () => {
	const repo = repository();
	const home = temporary("owner-rule-home-");
	const fixture = makeReview(repo, home, {
		payload: ownerPayload({
			findings: [
				{
					id: "F1",
					severity: "low",
					path: "src/app.ts",
					line: 1,
					evidence: "export const value = 2;",
					fix: "Return the value that the caller asked for.",
					impact: "other",
					comparedWithDevelop: "worse",
				},
			],
		}),
	});
	try {
		await runThirdRound(fixture, repo);

		const state = new RoundStore(home.dir).read(TASK);
		assert.ok(state.escalation, "the owner decides");
		assert.ok(
			state.escalation.reason.includes("worse"),
			"the escalation names the comparison of the reviewer",
		);
		assert.ok(
			!state.escalation.reason.includes("the impact is"),
			"the impact of the finding does not block the release",
		);
		assert.equal(state.release, undefined, "nothing is released");
	} finally {
		fixture.cleanup();
		home.cleanup();
		repo.cleanup();
	}
});
