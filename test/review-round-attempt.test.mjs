/**
 * The lifecycle of a round of a task.
 *
 * The review of the owner (2026-12-28) asks for three rounds at most.
 * A round may be tried again: a review that failed does not use a round,
 * so the try that comes after it has the same number. The attempt tells
 * the tries apart, so that the verdict of a round is the verdict of its
 * last try and not the verdict of every try that ever ran. A round that
 * was split into parts is one round, and its findings are the findings
 * of all its parts.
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

/**
 * A repository with one commit, so that a change can be written into it.
 */
function repository() {
	const root = mkdtempSync(join(tmpdir(), "review-attempt-repo-"));
	const git = (args) =>
		execFileSync("git", args, { cwd: root, encoding: "utf8" });
	mkdirSync(join(root, "src"), { recursive: true });
	git(["init", "-q"]);
	git(["config", "user.email", "review@example.com"]);
	git(["config", "user.name", "review test"]);
	writeFileSync(join(root, "src/app.ts"), "export const value = 1;\n");
	git(["add", "-A"]);
	git(["commit", "-q", "-m", "base"]);
	return { root, revision: git(["rev-parse", "HEAD"]).trim() };
}

/**
 * The stand-in of the worker of the review.
 *
 * Every run of the worker counts itself, so that a test can give every
 * try its own answer.
 */
function standIn(dir, name) {
	const path = join(dir, name);
	writeFileSync(
		path,
		`#!/usr/bin/env node
const fs = require("node:fs");
const self = process.argv[1];
if (process.argv[2] === "sandbox") { process.exit(0); }
const mcpAt = process.argv.indexOf("mcp");
if (process.argv[mcpAt + 1] === "list") {
	process.stdout.write("[]");
	process.exit(0);
}
let data = "";
process.stdin.on("data", (chunk) => { data += chunk; });
process.stdin.on("end", () => {
	let count = 0;
	try { count = Number(fs.readFileSync(self + ".count", "utf8").trim()) || 0; } catch (error) { count = 0; }
	count += 1;
	fs.writeFileSync(self + ".count", String(count));
	let answer = "";
	const specific = self + ".answer." + count;
	if (fs.existsSync(specific)) answer = fs.readFileSync(specific, "utf8");
	else if (fs.existsSync(self + ".answer")) answer = fs.readFileSync(self + ".answer", "utf8");
	if (fs.existsSync(self + ".failure")) {
		process.stderr.write(fs.readFileSync(self + ".failure", "utf8"));
		process.exit(1);
	}
	process.stdout.write(answer);
});
`,
		"utf8",
	);
	chmodSync(path, 0o755);
	return path;
}

/**
 * The answer of the worker: a review of the file that is named.
 */
function codexAnswer(payload) {
	return JSON.stringify({
		type: "item.completed",
		item: { type: "agent_message", text: JSON.stringify(payload) },
		model: "gpt-5-codex",
	});
}

/**
 * A review that passes every rule of the contract.
 */
function reviewPayload(overrides = {}) {
	return {
		verdict: "approved",
		summary: "The change is as the task asked for.",
		coverage: ["src/app.ts"],
		limitations: ["The reviewer did not run the tests."],
		findings: [],
		...overrides,
	};
}

/**
 * The runtime of a review, with the stand-in of the worker.
 */
function makeReview(repo, options = {}) {
	const home = mkdtempSync(join(tmpdir(), "review-attempt-home-"));
	const clis = mkdtempSync(join(tmpdir(), "review-attempt-cli-"));
	const codex = standIn(clis, "codex");
	const env = { ...process.env, PATH: `${clis}:${process.env.PATH ?? ""}` };
	delete env.CODEX_BIN;
	delete env.CLAUDE_BIN;
	const consult = new AgentCommunicationRuntime({
		store: new JobStore(home),
		env,
		stagingRoot: join(home, "staging"),
		defaultTimeoutMs: 30_000,
		maxTimeoutMs: 120_000,
	});
	const store = new ReviewStore(home);
	const rounds = new RoundStore(home);
	const review = new ReviewRuntime({
		consult,
		store,
		authors: new AuthorshipRegistry(home),
		rounds,
		scope: () => ({
			taskId: "task-under-test",
			startRevision: repo.revision,
			baselineFiles: {},
			chunks: [{ id: "chunk-1", files: ["src/app.ts"] }],
		}),
		sessionFamily: () => "minimax",
		defaultTimeoutMs: 30_000,
		...(options.patchLimit ? { patchLimit: options.patchLimit } : {}),
		...(options.gate ? { gate: options.gate } : {}),
	});
	return {
		review,
		store,
		rounds,
		codex,
		cleanup: () => {
			rmSync(home, { recursive: true, force: true });
			rmSync(clis, { recursive: true, force: true });
		},
	};
}

/**
 * The request of a review of the task.
 */
function request(repo) {
	return {
		target: "codex",
		scope: "chunk",
		chunkId: "chunk-1",
		requirements: "the task adds a value to the module",
		workspace: repo.root,
		sender: { agentId: "minimax", sessionId: "s1", generation: 1 },
	};
}

test("a try that failed and its retry have the same round and a different attempt", async () => {
	const repo = repository();
	const fixture = makeReview(repo);
	try {
		writeFileSync(
			join(repo.root, "src/app.ts"),
			"export const value = 1;\nexport const extra = 2;\n",
		);
		writeFileSync(
			`${fixture.codex}.failure`,
			"the reviewer did not answer\n",
			"utf8",
		);
		const first = fixture.review.start(request(repo));
		const failed = await fixture.review.wait(first.jobId, 30_000);
		assert.notEqual(failed.status, "completed");
		// The reviewer answers the second time.
		rmSync(`${fixture.codex}.failure`);
		writeFileSync(
			`${fixture.codex}.answer`,
			codexAnswer(reviewPayload()),
			"utf8",
		);
		const second = fixture.review.start(request(repo));
		const approved = await fixture.review.wait(second.jobId, 30_000);
		assert.equal(approved.status, "completed");
		// The same round, another attempt.
		assert.equal(approved.round, failed.round);
		assert.notEqual(approved.attempt, failed.attempt);
		assert.ok(approved.attempt, "the attempt is named");
	} finally {
		fixture.cleanup();
		rmSync(repo.root, { recursive: true, force: true });
	}
});

test("a try that failed does not keep the verdict of the round blocked", async () => {
	const repo = repository();
	const gate = [];
	const fixture = makeReview(repo, {
		gate: (verdict, meta) => gate.push({ verdict, meta }),
	});
	try {
		writeFileSync(
			join(repo.root, "src/app.ts"),
			"export const value = 1;\nexport const extra = 2;\n",
		);
		writeFileSync(
			`${fixture.codex}.failure`,
			"the reviewer did not answer\n",
			"utf8",
		);
		const first = fixture.review.start(request(repo));
		await fixture.review.wait(first.jobId, 30_000);
		rmSync(`${fixture.codex}.failure`);
		writeFileSync(
			`${fixture.codex}.answer`,
			codexAnswer(reviewPayload()),
			"utf8",
		);
		const second = fixture.review.start(request(repo));
		await fixture.review.wait(second.jobId, 30_000);
		// The gate receives the verdict of the try that came last.
		const last = gate[gate.length - 1];
		assert.ok(last, "the gate was written");
		assert.equal(last.verdict, "approved");
		assert.equal(last.meta.verdictSource, undefined);
	} finally {
		fixture.cleanup();
		rmSync(repo.root, { recursive: true, force: true });
	}
});

test("the findings of every part of a split round stay open", async () => {
	const repo = repository();
	// The limit is above the patch of every file and below the patch of
	// the two files together: the change is read in two parts.
	const fixture = makeReview(repo, { patchLimit: 700 });
	try {
		// Two files, and a small limit, so that the change is split.
		writeFileSync(join(repo.root, "src/app.ts"), "export const value = 1;\n");
		writeFileSync(join(repo.root, "src/other.ts"), "export const other = 1;\n");
		execFileSync("git", ["add", "-A"], { cwd: repo.root });
		execFileSync("git", ["commit", "-q", "-m", "second"], { cwd: repo.root });
		writeFileSync(
			join(repo.root, "src/app.ts"),
			"export const value = 1;\nexport const extra = 2;\n",
		);
		writeFileSync(
			join(repo.root, "src/other.ts"),
			"export const other = 1;\nexport const more = 2;\n",
		);
		// The first part asks for a change, the second one is clean.
		writeFileSync(
			`${fixture.codex}.answer.1`,
			codexAnswer(
				reviewPayload({
					verdict: "changes_requested",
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
				}),
			),
			"utf8",
		);
		writeFileSync(
			`${fixture.codex}.answer.2`,
			codexAnswer(
				reviewPayload({
					verdict: "changes_requested",
					coverage: ["src/other.ts"],
					findings: [
						{
							id: "F2",
							severity: "medium",
							path: "src/other.ts",
							line: 1,
							evidence: "export const other = 1;",
							fix: "Return the other that the caller asked for.",
						},
					],
				}),
			),
			"utf8",
		);
		const started = fixture.review.start({
			...request(repo),
			scope: "task-diff",
		});
		assert.equal(started.status, "running");
		// Wait for the second part.
		const deadline = Date.now() + 30_000;
		let parts = [];
		while (Date.now() < deadline) {
			parts = fixture.store
				.list()
				.filter(
					(record) =>
						record.part !== undefined && record.status === "completed",
				);
			if (parts.length >= 2) break;
			await new Promise((resolve) => setTimeout(resolve, 50));
		}
		assert.equal(parts.length, 2, "the change was read in two parts");
		// The finding of the first part is open: the second part does
		// not close it.
		const open = fixture.review.openFindingsOf("task-under-test");
		assert.deepEqual(open, ["F1", "F2"]);
		// The round is recorded once, and it carries the finding of the
		// first part.
		const state = fixture.rounds.read("task-under-test");
		assert.equal(state.rounds.length, 1, "the split is one round");
		assert.equal(state.rounds[0].verdict, "changes_requested");
		assert.deepEqual(
			state.rounds[0].findings.map((finding) => finding.id),
			["F1", "F2"],
		);
	} finally {
		fixture.cleanup();
		rmSync(repo.root, { recursive: true, force: true });
	}
}, 60_000);
