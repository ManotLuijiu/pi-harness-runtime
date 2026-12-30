/**
 * The rounds of a review have a smaller question.
 *
 * The first round asks the whole question: the diff of the task and the
 * requirements. Every round after it asks about the change since the
 * round before it and about the findings of that round, with the answer
 * of the agent to each of them. A new full review in every round finds
 * new things every time and never ends.
 *
 * The rules that must hold:
 *
 * - The request of round 2 names the findings of round 1, the answer of
 *   the agent to each of them, and the diff since round 1.
 * - The request of round 3 asks the reviewer for the two fields the
 *   rule of the owner reads: `impact` and `comparedWithDevelop`.
 * - A fourth round is refused: the rule of the owner decides after the
 *   third one.
 *
 * The reviewer of these tests is a stand-in: a small program that
 * behaves like the vendored CLI without a network and without a key. It
 * writes the prompt it received into a file, so that the test can read
 * the question the reviewer was asked.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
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
import { roundInstruction } from "../harness/agent-communication/review/round-request.ts";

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

/**
 * A repository with one commit, so that the capture of a review has a
 * baseline to measure against.
 */
function repository() {
	const home = temporary("round-request-repo-");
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
 * The stand-in of the CLI of a vendor.
 *
 * It writes the prompt it received into `<cli>.prompt`, so that the test
 * can read the question the reviewer was asked, and it answers with the
 * payload of the file `<cli>.answer`.
 */
function standIn(dir, name) {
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
	const at = Number(fs.existsSync(self + ".counter") ? fs.readFileSync(self + ".counter", "utf8") : "0");
	fs.writeFileSync(self + ".counter", String(at + 1));
	fs.writeFileSync(self + ".prompt" + at, data);
	const answer = fs.readFileSync(self + ".answer", "utf8");
	process.stdout.write(answer);
});
`,
		"utf8",
	);
	chmodSync(path, 0o755);
	return path;
}

function codexAnswer(payload) {
	return JSON.stringify({
		type: "item.completed",
		item: { type: "agent_message", text: JSON.stringify(payload) },
		model: "gpt-5-codex",
	});
}

function reviewPayload(overrides = {}) {
	return {
		verdict: "changes_requested",
		summary: "The change of the task has a defect.",
		coverage: ["src/app.ts"],
		limitations: ["none"],
		findings: [
			{
				id: "F1",
				severity: "high",
				path: "src/app.ts",
				line: 1,
				evidence: "export const value = 1;",
				fix: "Return the value that the caller asked for.",
			},
		],
		...overrides,
	};
}

/**
 * The runtime of a review with a stand-in of Codex and the state of the
 * rounds of the tasks.
 */
function makeReview(repo, home, payload) {
	const clis = temporary("round-request-cli-");
	const cli = standIn(clis.dir, "codex");
	writeFileSync(`${cli}.answer`, codexAnswer(payload), "utf8");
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
	const review = new ReviewRuntime({
		consult,
		store: new ReviewStore(home.dir),
		authors: new AuthorshipRegistry(home.dir),
		rounds: new RoundStore(home.dir),
		scope: () => ({
			taskId: "task-under-test",
			startRevision: repo.revision,
			baselineFiles: {},
			chunks: [{ id: "chunk-1", files: ["src/app.ts"] }],
		}),
		sessionFamily: () => "minimax",
		defaultTimeoutMs: 30_000,
	});
	return {
		consult,
		review,
		cli,
		prompt: (index) => readFileSync(`${cli}.prompt${index}`, "utf8"),
		cleanup: () => clis.cleanup(),
	};
}

function startReview(fixture, repo) {
	return fixture.review.start({
		target: "codex",
		scope: "chunk",
		chunkId: "chunk-1",
		requirements: "the change of the task",
		workspace: repo.root,
		sender: SENDER,
	});
}

test("the request of round 2 names the findings of round 1, the answers and the diff since round 1", async () => {
	const repo = repository();
	const home = temporary("round-request-home-");
	const fixture = makeReview(repo, home, reviewPayload());
	try {
		// The change of the task: the review of round 1 is about it.
		writeFileSync(join(repo.root, "src/app.ts"), "export const value = 2;\n");
		const first = startReview(fixture, repo);
		assert.equal(first.status, "running");
		const firstRecord = await fixture.review.wait(first.jobId, 30_000);
		assert.equal(firstRecord?.status, "completed", firstRecord?.diagnostic ?? "");
		assert.equal(firstRecord?.round, 1, "the first review is the first round");

		// The agent decides about the finding of round 1.
		const outcome = await fixture.review.disposeFinding(
			{
				jobId: first.jobId,
				findingId: "F1",
				disposition: "confirmed",
				note: "the value is not the one the caller asked for",
				check: {
					path: "src/app.ts",
					line: 1,
					result: "defect",
					note: "the constant is 1 and the caller wants 2",
				},
				subject: "Return the value that the caller asked for",
			},
			async () => ({ ok: true, todoId: 1 }),
		);
		assert.equal(outcome.ok, true, JSON.stringify(outcome));

		// The repair: the file changes after round 1.
		writeFileSync(
			join(repo.root, "src/app.ts"),
			"export const value = 2;\nexport const fixed = true;\n",
		);

		const second = startReview(fixture, repo);
		assert.equal(second.status, "running");
		const secondRecord = await fixture.review.wait(second.jobId, 30_000);
		assert.equal(secondRecord?.status, "completed", secondRecord?.diagnostic ?? "");
		assert.equal(secondRecord?.round, 2, "the second review is the second round");

		const prompt = fixture.prompt(1);
		assert.match(prompt, /round 2 of the review of this task/);
		assert.match(prompt, /The files that changed since round 1/);
		assert.match(prompt, /src\/app\.ts/);
		assert.match(prompt, /The findings of round 1 and the answer of the agent/);
		assert.match(prompt, /F1 \(high, src\/app\.ts\)/);
		assert.match(prompt, /the agent: confirmed: the finding is a defect/);
		assert.match(prompt, /the change since the last round/);
		// The patch of the change since round 1 carries the repair.
		assert.match(prompt, /export const fixed = true;/);
	} finally {
		fixture.cleanup();
		home.cleanup();
		repo.cleanup();
	}
});

test("the answer of a finding belongs to the finding of the job that delivered it", () => {
	// Two parts of a split change may name their findings with the same
	// id. The answer of one of them is not the answer of the other one.
	const instruction = roundInstruction({
		round: 2,
		previousRound: 1,
		changedFiles: ["src/app.ts", "src/other.ts"],
		manifest: [],
		findings: [
			{
				id: "F1",
				severity: "high",
				path: "src/app.ts",
				evidence: "the finding of the first part",
				fix: "repair the first part",
				answer: {
					findingId: "F1",
					disposition: "confirmed",
					note: "the answer of the first part",
				},
			},
			{
				id: "F1",
				severity: "high",
				path: "src/other.ts",
				evidence: "the finding of the second part",
				fix: "repair the second part",
				answer: {
					findingId: "F1",
					disposition: "rejected",
					note: "the answer of the second part",
				},
			},
		],
	});
	assert.match(
		instruction,
		/the agent: confirmed: the finding is a defect - the answer of the first part/,
		"the first finding carries the answer of its own job",
	);
	assert.match(
		instruction,
		/the agent: rejected: the code is right there - the answer of the second part/,
		"the second finding carries the answer of its own job",
	);
	// A confirmation is a confirmation: it is not a proof that the defect
	// is repaired.
	assert.doesNotMatch(instruction, /confirmed and fixed/);
});

test("the request of round 3 asks for the two fields of the rule of the owner", async () => {
	const repo = repository();
	const home = temporary("round-request-home-");
	const fixture = makeReview(repo, home, reviewPayload());
	try {
		for (let round = 1; round <= 3; round += 1) {
			writeFileSync(
				join(repo.root, "src/app.ts"),
				`export const value = ${round};\nexport const step = ${round};\n`,
			);
			const started = startReview(fixture, repo);
			assert.equal(started.status, "running");
			const record = await fixture.review.wait(started.jobId, 30_000);
			assert.equal(record?.status, "completed", record?.diagnostic ?? "");
			assert.equal(record?.round, round);
		}

		const prompt = fixture.prompt(2);
		assert.match(prompt, /round 3 of the review of this task/);
		assert.match(prompt, /"impact": "data-loss" \| "security" \| "crash" \| "other"/);
		assert.match(prompt, /"comparedWithDevelop": "worse" \| "not-worse" \| "unknown"/);
	} finally {
		fixture.cleanup();
		home.cleanup();
		repo.cleanup();
	}
});

test("a fourth round is refused: the rule of the owner decides after the third one", async () => {
	const repo = repository();
	const home = temporary("round-request-home-");
	const fixture = makeReview(repo, home, reviewPayload());
	try {
		for (let round = 1; round <= 3; round += 1) {
			writeFileSync(
				join(repo.root, "src/app.ts"),
				`export const value = ${round};\nexport const step = ${round};\n`,
			);
			const started = startReview(fixture, repo);
			assert.equal(started.status, "running");
			const record = await fixture.review.wait(started.jobId, 30_000);
			assert.equal(record?.status, "completed", record?.diagnostic ?? "");
		}

		const fourth = startReview(fixture, repo);
		assert.equal(fourth.status, "refused");
		assert.match(
			fourth.diagnostic ?? "",
			/a task may have 3; the rule of the owner decides now/,
		);
	} finally {
		fixture.cleanup();
		home.cleanup();
		repo.cleanup();
	}
});
