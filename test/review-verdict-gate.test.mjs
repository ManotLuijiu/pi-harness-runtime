/**
 * The verdict of the reviewer reaches the gate.
 *
 * The gate of the write review is the file `.write-review/status.json`
 * of the project. Until now the result of an outside review never
 * reached it, so the gate waited although the reviewer had answered.
 *
 * The rules that must hold:
 *
 * - The verdict of the reviewer is copied into the gate, with the job it
 *   comes from and the digest of the code it is about.
 * - A stale review does not reach the gate: it is about something that
 *   is not there any more.
 * - The agent has no tool that writes a verdict. The disposition of a
 *   finding is an answer about a finding, and it never changes the
 *   verdict of the gate.
 *
 * The reviewer of these tests is a stand-in: a small program that
 * behaves like the vendored CLI without a network and without a key.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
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
import {
	writeVerdictToGate,
	writeReviewVerdictToGate,
} from "../harness/agent-communication/review/gate.ts";
import {
	AGENT_CONSULT_TOOL,
	AGENT_JOB_CANCEL_TOOL,
	AGENT_JOB_STATUS_TOOL,
	AGENT_BRIDGE_SETUP_TOOL,
} from "../harness/agent-communication/tools.ts";
import {
	AGENT_REVIEW_TOOL,
	AGENT_REVIEW_DISPOSITION_TOOL,
	agentReviewDispositionTool,
} from "../harness/agent-communication/review/tools.ts";
import { WriteReviewBlackboard, createBlackboard } from "../packages/write-review/dist/index.js";
import { checkBuildGate } from "../packages/write-review/dist/index.js";
import { codeDigestOfPaths } from "../harness/code-digest.ts";

function temporary(prefix) {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/**
 * Who asks for the review.
 */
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
	const home = temporary("verdict-gate-repo-");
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
 * file `<cli>.go` when the file `<cli>.gate` is there.
 */
function standIn(dir, name, answer) {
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
	if (fs.existsSync(self + ".gate")) {
		const tick = () => {
			if (fs.existsSync(self + ".go")) { print(); return; }
			setTimeout(tick, 20);
		};
		tick();
		return;
	}
	print();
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

function reviewPayload(overrides = {}) {
	return {
		verdict: "changes_requested",
		summary: "The change of the task has a defect.",
		coverage: ["src/app.ts"],
		limitations: ["The reviewer did not run the tests."],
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
 * The runtime of a review with a stand-in of Codex and a gate that
 * writes into the blackboard of the project.
 */
function makeReview(repo, home, options = {}) {
	const clis = temporary("verdict-gate-cli-");
	standIn(clis.dir, "codex", codexAnswer(reviewPayload(options.payload ?? {})));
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
		scope: () => ({
			taskId: "task-under-test",
			startRevision: repo.revision,
			baselineFiles: {},
			chunks: [{ id: "chunk-1", files: ["src/app.ts"] }],
		}),
		sessionFamily: () => "minimax",
		defaultTimeoutMs: 30_000,
		gate: (verdict, meta) => {
			// The production path of the gate: the scope of the review
			// travels with the verdict.
			writeReviewVerdictToGate(repo.root, verdict, meta);
		},
	});
	return { consult, review, cleanup: () => clis.cleanup() };
}

function gateStatus(repo) {
	const blackboard = new WriteReviewBlackboard(repo.root);
	return blackboard.load();
}

test("the verdict of the reviewer reaches the gate of the project", async () => {
	const repo = repository();
	const home = temporary("verdict-gate-home-");
	const fixture = makeReview(repo, home);
	try {
		writeFileSync(join(repo.root, "src/app.ts"), "export const value = 2;\n");
		const started = fixture.review.start({
			target: "codex",
			scope: "task-diff",
			requirements: "the change of the task",
			workspace: repo.root,
			sender: SENDER,
		});
		assert.equal(started.status, "running");
		const record = await fixture.review.wait(started.jobId, 30_000);
		assert.equal(record?.status, "completed", record?.diagnostic ?? "the review did not finish");

		const status = gateStatus(repo);
		assert.ok(status, "the gate holds a state");
		assert.equal(status.verdict, "changes_requested");
		assert.equal(status.verdictSource, "reviewer");
		assert.equal(status.verdictJobId, started.jobId);
		assert.ok(status.verdictDigest, "the gate names the code the verdict is about");
		assert.equal(status.phase, "changes_requested");
	} finally {
		fixture.cleanup();
		home.cleanup();
		repo.cleanup();
	}
});

test("an approval of a part of the task does not approve the project", async () => {
	const repo = repository();
	const home = temporary("verdict-gate-home-");
	const fixture = makeReview(repo, home);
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
		const record = await fixture.review.wait(started.jobId, 30_000);
		assert.equal(record?.status, "completed", record?.diagnostic ?? "the review did not finish");

		const blackboard = new WriteReviewBlackboard(repo.root);
		blackboard.load();
		// The approval of the chunk is copied as it is, and the scope
		// travels with it: the reader of the gate knows how far the
		// approval reaches.
		blackboard.setVerdict("approved", "the chunk is fine", {
			source: "reviewer",
			jobId: started.jobId,
			digest: "digest-of-the-chunk",
			scope: "chunk-1",
		});
		const status = gateStatus(repo);
		assert.equal(status.partVerdicts?.["chunk-1"]?.verdict, "approved", "the verdict of the part is kept");
		assert.notEqual(status.phase, "approved", "a part does not approve the project");

		const blocked = checkBuildGate("npm run build", blackboard);
		assert.equal(blocked.allowed, false, "a build waits for the approval of the whole task");
		assert.equal(blocked.reason, "REVIEW_NOT_APPROVED");

		// The approval of the whole task with the digest of the code of
		// the moment allows the build.
		blackboard.setVerdict("approved", "the task is fine", {
			source: "reviewer",
			jobId: started.jobId,
			digest: "digest-of-the-code",
			scope: "task-diff",
		});
		const allowed = checkBuildGate("npm run build", blackboard, "digest-of-the-code");
		assert.equal(allowed.allowed, true, "the approval of the whole task allows the build");

		// An approval of another version of the code does not allow it.
		const stale = checkBuildGate(
			"npm run build",
			blackboard,
			"digest-of-another-code",
		);
		assert.equal(stale.allowed, false, "an approval of another code does not allow the build");
		assert.equal(stale.reason, "REVIEW_STALE");
	} finally {
		fixture.cleanup();
		home.cleanup();
		repo.cleanup();
	}
});

test("a stale review does not reach the gate", async () => {
	const repo = repository();
	const home = temporary("verdict-gate-home-");
	const clis = temporary("verdict-gate-cli-");
	const path = join(clis.dir, "codex");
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
	const tick = () => {
		if (fs.existsSync(self + ".go")) { print(); return; }
		setTimeout(tick, 20);
	};
	tick();
});
function print() { process.stdout.write(fs.readFileSync(self + ".answer", "utf8")); }
`,
		"utf8",
	);
	writeFileSync(
		`${path}.answer`,
		codexAnswer(reviewPayload()),
		"utf8",
	);
	chmodSync(path, 0o755);
	const env = { ...process.env, PATH: `${clis.dir}:${process.env.PATH ?? ""}` };
	delete env.CODEX_BIN;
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
		scope: () => ({
			taskId: "task-under-test",
			startRevision: repo.revision,
			baselineFiles: {},
			chunks: [{ id: "chunk-1", files: ["src/app.ts"] }],
		}),
		sessionFamily: () => "minimax",
		defaultTimeoutMs: 30_000,
		gate: (verdict, meta) => {
			// The production path of the gate: the scope of the review
			// travels with the verdict.
			writeReviewVerdictToGate(repo.root, verdict, meta);
		},
	});
	try {
		writeFileSync(join(repo.root, "src/app.ts"), "export const value = 2;\n");
		const started = review.start({
			target: "codex",
			scope: "chunk",
			chunkId: "chunk-1",
			requirements: "the change of the task",
			workspace: repo.root,
			sender: SENDER,
		});
		// The code changes while the reviewer reads it: the review is
		// about something that is not there any more.
		await new Promise((resolve) => setTimeout(resolve, 300));
		writeFileSync(join(repo.root, "src/app.ts"), "export const value = 3;\n");
		writeFileSync(`${path}.go`, "go\n");
		const record = await review.wait(started.jobId, 30_000);
		assert.equal(record?.status, "completed", record?.diagnostic ?? "the review did not finish");
		assert.equal(record?.stale, true, "the edit of the scope makes the review stale");

		const status = gateStatus(repo);
		assert.equal(status?.verdict, undefined, "a stale review does not reach the gate");
	} finally {
		clis.cleanup();
		home.cleanup();
		repo.cleanup();
	}
});

test("the agent has no tool that writes a verdict", () => {
	const names = [
		AGENT_CONSULT_TOOL,
		AGENT_JOB_STATUS_TOOL,
		AGENT_JOB_CANCEL_TOOL,
		AGENT_BRIDGE_SETUP_TOOL,
		AGENT_REVIEW_TOOL,
		AGENT_REVIEW_DISPOSITION_TOOL,
	];
	for (const name of names) {
		assert.ok(
			!name.includes("verdict") && !name.includes("blackboard") && !name.includes("gate"),
			`the tool ${name} writes a verdict`,
		);
	}
});

test("an attempted verdict write through the tools of the agent changes nothing", async () => {
	const repo = repository();
	const home = temporary("verdict-gate-home-");
	const fixture = makeReview(repo, home);
	try {
		writeFileSync(join(repo.root, "src/app.ts"), "export const value = 2;\n");
		const started = fixture.review.start({
			target: "codex",
			scope: "task-diff",
			requirements: "the change of the task",
			workspace: repo.root,
			sender: SENDER,
		});
		assert.equal(started.status, "running");
		const record = await fixture.review.wait(started.jobId, 30_000);
		assert.equal(
			record?.status,
			"completed",
			record?.diagnostic ?? "the review did not finish",
		);
		const before = gateStatus(repo);
		assert.equal(before?.verdict, "changes_requested");
		assert.equal(before?.verdictSource, "reviewer");

		// The agent tries to change the verdict through the tool that
		// answers about a finding of a review.
		const tool = agentReviewDispositionTool({
			runtime: fixture.review,
			sender: () => SENDER,
			workspace: () => repo.root,
		});
		await tool.execute(
			"call-1",
			{
				jobId: started.jobId,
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
		);

		// The verdict of the gate and its provenance are the ones of the
		// reviewer: an answer about a finding approves nothing.
		const after = gateStatus(repo);
		assert.equal(after?.verdict, before?.verdict, "the verdict did not change");
		assert.equal(
			after?.verdictSource,
			before?.verdictSource,
			"the source of the verdict did not change",
		);
		assert.equal(
			after?.verdictJobId,
			before?.verdictJobId,
			"the job of the verdict did not change",
		);
		assert.equal(
			after?.verdictDigest,
			before?.verdictDigest,
			"the digest of the verdict did not change",
		);
	} finally {
		fixture.cleanup();
		home.cleanup();
		repo.cleanup();
	}
});

test("an approval through the production path keeps its scope and its digest", async () => {
	// A chunk approval and an approval of the whole task: both go
	// through the production writer of the gate, so a scope that is
	// lost on the way is lost here too.
	for (const scope of ["chunk", "task-diff"]) {
		const repo = repository();
		const home = temporary("verdict-gate-home-");
		const fixture = makeReview(repo, home, {
			payload: { verdict: "approved", findings: [] },
		});
		try {
			writeFileSync(join(repo.root, "src/app.ts"), "export const value = 2;\n");
			const started = fixture.review.start({
				target: "codex",
				scope,
				...(scope === "chunk" ? { chunkId: "chunk-1" } : {}),
				requirements: "the change of the task",
				workspace: repo.root,
				sender: SENDER,
			});
			assert.equal(started.status, "running");
			const record = await fixture.review.wait(started.jobId, 30_000);
			assert.equal(
				record?.status,
				"completed",
				record?.diagnostic ?? "the review did not finish",
			);

			const status = gateStatus(repo);
			if (scope === "chunk") {
				// An approval of a part of the task is the verdict of
				// that part: it never approves the project.
				const part = status?.partVerdicts?.["chunk-1"];
				assert.equal(part?.verdict, "approved");
				assert.ok(part?.digest, "the gate names the code of the verdict");
				assert.equal(status?.verdict, undefined, "the project is not approved");
			} else {
				assert.equal(status?.verdict, "approved");
				assert.equal(
					status?.verdictScope,
					"task-diff",
					"the gate holds the scope of the review",
				);
				assert.ok(status?.verdictDigest, "the gate names the code of the verdict");
			}

			// The gate approves the code that the review read.
			const blackboard = new WriteReviewBlackboard(repo.root);
			const current = codeDigestOfPaths(repo.root, ["src/app.ts"]);
			const gate = checkBuildGate("npm run build", blackboard, current);
			assert.equal(
				gate.allowed,
				scope === "task-diff",
				`the build of the project follows the verdict of the scope: ${gate.reason}`,
			);

			// The gate does not approve code that changed after the review.
			writeFileSync(join(repo.root, "src/app.ts"), "export const value = 3;\n");
			const edited = codeDigestOfPaths(repo.root, ["src/app.ts"]);
			assert.notEqual(edited, current, "the code of the candidate changed");
			const afterEdit = checkBuildGate("npm run build", blackboard, edited);
			assert.equal(
				afterEdit.allowed,
				false,
				"the gate approves code that the review did not read",
			);
		} finally {
			fixture.cleanup();
			home.cleanup();
			repo.cleanup();
		}
	}
});

test("the gate holds the source of the verdict", () => {
	const repo = repository();
	try {
		writeVerdictToGate(repo.root, "approved", {
			jobId: "job-1",
			digest: "abc",
			message: "the change is good",
		});
		const status = gateStatus(repo);
		assert.equal(status?.verdict, "approved");
		assert.equal(status?.verdictSource, "reviewer");
		assert.equal(status?.verdictJobId, "job-1");
		assert.equal(status?.verdictDigest, "abc");
		assert.equal(status?.phase, "approved");
	} finally {
		repo.cleanup();
	}
});

test("the status of the gate is readable as a file of the project", () => {
	const repo = repository();
	try {
		writeVerdictToGate(repo.root, "blocked", { jobId: "job-2", digest: "def" });
		const raw = JSON.parse(
			readFileSync(join(repo.root, ".write-review", "status.json"), "utf8"),
		);
		assert.equal(raw.verdict, "blocked");
		assert.equal(raw.verdictSource, "reviewer");
	} finally {
		repo.cleanup();
	}
});

test("an approval without a candidate digest is refused", () => {
	const repo = repository();
	try {
		const blackboard = createBlackboard(repo.root);
		blackboard.setVerdict("approved", "the task is fine", {
			source: "reviewer",
			jobId: "job-1",
			digest: "digest-of-the-code",
			scope: "task-diff",
		});

		// The build that does not name the code it would build is not
		// covered by the approval.
		const withoutCandidate = checkBuildGate("npm run build", blackboard);
		assert.equal(withoutCandidate.allowed, false, "a build without a candidate waits");
		assert.equal(withoutCandidate.reason, "REVIEW_UNVERIFIED");

		// The approval that names no code approves no code.
		blackboard.setVerdict("approved", "the task is fine", {
			source: "reviewer",
			jobId: "job-2",
		});
		const withoutApproval = checkBuildGate(
			"npm run build",
			blackboard,
			"digest-of-the-code",
		);
		assert.equal(withoutApproval.allowed, false, "an approval without a digest approves nothing");
		assert.equal(withoutApproval.reason, "REVIEW_UNVERIFIED");
	} finally {
		repo.cleanup();
	}
});

test("a new verdict replaces the provenance of the earlier one", () => {
	const repo = repository();
	try {
		const blackboard = createBlackboard(repo.root);
		blackboard.setVerdict("approved", "the task is fine", {
			source: "reviewer",
			jobId: "job-1",
			digest: "digest-of-the-code",
			scope: "task-diff",
			files: ["src/app.ts"],
		});
		const first = gateStatus(repo);
		assert.equal(first?.verdictJobId, "job-1");
		assert.equal(first?.verdictDigest, "digest-of-the-code");
		assert.deepEqual(first?.verdictFiles, ["src/app.ts"]);

		// A verdict that names no job and no digest has no provenance,
		// and never the provenance of an earlier verdict.
		blackboard.setVerdict("changes_requested", "the task is not fine");
		const second = gateStatus(repo);
		assert.equal(second?.verdict, "changes_requested");
		assert.equal(second?.verdictJobId, undefined, "the job of the earlier verdict is gone");
		assert.equal(second?.verdictDigest, undefined, "the digest of the earlier verdict is gone");
		assert.equal(
			second?.verdictScope,
			"task-diff",
			"the scope of the new verdict is the whole task",
		);
		assert.equal(second?.verdictFiles, undefined, "the files of the earlier verdict are gone");
	} finally {
		repo.cleanup();
	}
});

test("the reset of the gate clears the decision and its provenance", () => {
	const repo = repository();
	try {
		const blackboard = createBlackboard(repo.root);
		blackboard.setVerdict("approved", "the task is fine", {
			source: "reviewer",
			jobId: "job-1",
			digest: "digest-of-the-code",
			scope: "task-diff",
			files: ["src/app.ts"],
		});
		blackboard.reset();
		const status = gateStatus(repo);
		assert.equal(status?.phase, "idle");
		assert.equal(status?.verdict, undefined, "the decision is gone");
		assert.equal(status?.verdictDigest, undefined, "the digest of the decision is gone");
		assert.equal(status?.verdictJobId, undefined, "the job of the decision is gone");
		assert.equal(status?.release, undefined, "the release of the owner is gone");
	} finally {
		repo.cleanup();
	}
});

test("the verdict is written in the project root of the gate reader", () => {
	const repo = repository();
	try {
		// A session that works in a directory of the project writes the
		// verdict where the reader of the gate looks for it: in the
		// root of the project.
		const inside = join(repo.root, "src");
		writeVerdictToGate(inside, "approved", {
			jobId: "job-1",
			digest: "digest-of-the-code",
		});
		const atRoot = JSON.parse(
			readFileSync(join(repo.root, ".write-review", "status.json"), "utf8"),
		);
		assert.equal(atRoot.verdict, "approved", "the gate of the project holds the verdict");
		assert.equal(
			existsSync(join(inside, ".write-review", "status.json")),
			false,
			"the gate is not written in a directory of the project",
		);
	} finally {
		repo.cleanup();
	}
});

test("the digest of the approval is the digest of the files the review read", () => {
	const repo = repository();
	try {
		writeFileSync(join(repo.root, "src/app.ts"), "export const value = 2;\n");
		writeVerdictToGate(repo.root, "approved", {
			jobId: "job-1",
			digest: "the-fingerprint-of-the-review-input",
			files: ["src/app.ts"],
		});
		const status = gateStatus(repo);
		const expected = codeDigestOfPaths(repo.root, ["src/app.ts"]);
		assert.equal(status?.verdictDigest, expected, "the gate names the digest of the code");
		assert.notEqual(status?.verdictDigest, "the-fingerprint-of-the-review-input");

		// The build of the same code is allowed, the build of another
		// code is not.
		const blackboard = new WriteReviewBlackboard(repo.root);
		blackboard.load();
		const allowed = checkBuildGate(
			"npm run build",
			blackboard,
			codeDigestOfPaths(repo.root, ["src/app.ts"]),
		);
		assert.equal(allowed.allowed, true, "the build of the approved code is allowed");

		writeFileSync(join(repo.root, "src/app.ts"), "export const value = 3;\n");
		const stale = checkBuildGate(
			"npm run build",
			blackboard,
			codeDigestOfPaths(repo.root, ["src/app.ts"]),
		);
		assert.equal(stale.allowed, false, "the build of another code waits");
		assert.equal(stale.reason, "REVIEW_STALE");
	} finally {
		repo.cleanup();
	}
});
