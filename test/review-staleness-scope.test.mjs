/**
 * The staleness of a review of the whole task.
 *
 * A review of the whole task is bound to the files of the task. The build
 * output and the lock files are left out of a review, on both sides of the
 * comparison: the record of a review holds the files that were kept, and the
 * files of the task are read the same way. Without the same filter on both
 * sides, a task that holds a lock file next to its source looks changed
 * after every review, and every review of it is stale forever.
 *
 * The rules that must hold:
 *
 * - A review of the whole task is not stale when the only change since the
 *   review is a file that a review does not read.
 * - A review of the whole task is stale when a file that a review reads
 *   changed.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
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
 * A repository with a source file and a lock file, so that a task can
 * change the source and the lock file at the same time.
 */
function repository() {
	const home = temporary("staleness-repo-");
	const root = join(home.dir, "workspace");
	mkdirSync(join(root, "src"), { recursive: true });
	git(root, ["init", "-q"]);
	git(root, ["config", "user.email", "review@example.com"]);
	git(root, ["config", "user.name", "review test"]);
	writeFileSync(join(root, "src/app.ts"), "export const value = 1;\n");
	writeFileSync(join(root, "bun.lock"), '{"lockfileVersion":1}\n');
	git(root, ["add", "-A"]);
	git(root, ["commit", "-q", "-m", "the state before the task"]);
	const revision = git(root, ["rev-parse", "HEAD"]).trim();
	return { root, revision, cleanup: () => home.cleanup() };
}

/**
 * A stand-in of the CLI of a vendor.
 *
 * It writes `<cli>.waiting` when it reads the request, and it answers when
 * the file `<cli>.go` is there.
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
	fs.writeFileSync(self + ".waiting", "waiting\\n");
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
		verdict: "approved",
		summary: "The change of the task has no defect.",
		coverage: ["src/app.ts"],
		limitations: ["The reviewer did not run the tests."],
		findings: [],
		...overrides,
	};
}

async function waitForFile(path, timeoutMs = 10_000) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (existsFile(path)) return true;
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	return false;
}

function existsFile(path) {
	return existsSync(path);
}

/**
 * A runtime of a review of the whole task.
 *
 * The scope reader returns the task while the review runs, and nothing any
 * more when the session moves on: the review of the whole task is then read
 * from the record itself.
 */
function makeReview(repo, home, options = {}) {
	const clis = temporary("staleness-cli-");
	const path = standIn(clis.dir, "codex", codexAnswer(reviewPayload(options.payload ?? {})));
	const env = { ...process.env, PATH: `${clis.dir}:${process.env.PATH ?? ""}` };
	delete env.CODEX_BIN;
	delete env.CLAUDE_BIN;
	const consult = new AgentCommunicationRuntime({
		store: new JobStore(home.dir),
		env,
		stagingRoot: join(home.dir, "staging"),
		defaultTimeoutMs: 30_000,
		maxTimeoutMs: 120_000,
	});
	const state = { moved: false };
	const review = new ReviewRuntime({
		consult,
		store: new ReviewStore(home.dir),
		authors: new AuthorshipRegistry(home.dir),
		scope: () =>
			state.moved
				? undefined
				: {
						taskId: "task-under-test",
						startRevision: repo.revision,
						baselineFiles: {},
						chunks: [
						{ id: "chunk-1", files: ["src/app.ts", "bun.lock"] },
					],
					},
		sessionFamily: () => "minimax",
		defaultTimeoutMs: 30_000,
	});
	return { consult, review, state, cli: path, cleanup: () => clis.cleanup() };
}

test("a review of the whole task is not stale when only an excluded file changed", async () => {
	const repo = repository();
	const home = temporary("staleness-home-");
	const fixture = makeReview(repo, home);
	try {
		// The task changed its source and its lock file. The lock file is
		// not read by a review, so it is left out of the scope of the
		// review on both sides of the comparison.
		writeFileSync(join(repo.root, "src/app.ts"), "export const value = 2;\n");
		writeFileSync(join(repo.root, "bun.lock"), '{"lockfileVersion":1,"packages":{}}\n');

		const started = fixture.review.start({
			target: "codex",
			scope: "task-diff",
			requirements: "the change of the task",
			workspace: repo.root,
			sender: SENDER,
		});
		assert.equal(started.status, "running", started.reason ?? "the review did not start");

		assert.ok(
			await waitForFile(`${fixture.cli}.waiting`),
			"the reviewer did not read the request",
		);
		// The session moves on to another task while the reviewer reads.
		fixture.state.moved = true;
		// The lock file changes again while the reviewer reads it: the
		// file is not part of the review, so the change is not a change
		// of the input of the review.
		writeFileSync(
			join(repo.root, "bun.lock"),
			'{"lockfileVersion":1,"packages":{"a":{}}}\n',
		);
		writeFileSync(`${fixture.cli}.go`, "go\n");

		const record = await fixture.review.wait(started.jobId, 30_000);
		assert.equal(record?.status, "completed", record?.diagnostic ?? "the review did not finish");
		// The captured scope leaves the lock file out on both sides of
		// the comparison.
		assert.ok(
			record?.excludedFiles?.includes("bun.lock"),
			"the lock file is not read by the review",
		);
		assert.ok(
			!(record?.scopeFiles ?? []).includes("bun.lock"),
			"the lock file is not part of the scope of the review",
		);
		assert.notEqual(record?.stale, true, "the lock file made the review stale");
	} finally {
		fixture.cleanup();
		home.cleanup();
		repo.cleanup();
	}
});

test("a review of the whole task is stale when a file of the review changed", async () => {
	const repo = repository();
	const home = temporary("staleness-home-");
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
		assert.equal(started.status, "running", started.reason ?? "the review did not start");

		assert.ok(
			await waitForFile(`${fixture.cli}.waiting`),
			"the reviewer did not read the request",
		);
		fixture.state.moved = true;
		// The source of the task changes while the reviewer reads it.
		writeFileSync(join(repo.root, "src/app.ts"), "export const value = 3;\n");
		writeFileSync(`${fixture.cli}.go`, "go\n");

		const record = await fixture.review.wait(started.jobId, 30_000);
		assert.equal(record?.status, "completed", record?.diagnostic ?? "the review did not finish");
		assert.equal(record?.stale, true, "the change of the source did not make the review stale");
	} finally {
		fixture.cleanup();
		home.cleanup();
		repo.cleanup();
	}
});
