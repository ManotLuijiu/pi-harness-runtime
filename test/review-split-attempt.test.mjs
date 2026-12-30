/**
 * The attempt of a change that is read in parts.
 *
 * A change that is too large for one review is split into parts, and
 * every part is a review of its own. The caller of the review wants
 * the answer of the whole attempt:
 *
 * - the verdict of the attempt is the verdict of every part: a later
 *   clean part does not overwrite an earlier `changes_requested`;
 * - every file of the change is carried by a part, and every part
 *   reaches a terminal state;
 * - every finding keeps the job of the part that named it, so that a
 *   repair can be recorded against the review that named it;
 * - an attempt that is not read completely within the budget of the
 *   call is blocked: the attempt fails closed.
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
import { agentReviewTool } from "../harness/agent-communication/review/tools.ts";

const SENDER = { agentId: "minimax", sessionId: "s1", generation: 1 };

/**
 * A repository with one commit, so that a change can be written into it.
 */
function repository() {
	const root = mkdtempSync(join(tmpdir(), "split-attempt-repo-"));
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
 * part of a change its own answer, its own prompt and its own delay.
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
if (mcpAt !== -1 && process.argv[mcpAt + 1] === "list") {
	process.stdout.write("[]");
	process.exit(0);
}
let data = "";
process.stdin.on("data", (chunk) => { data += chunk; });
process.stdin.on("end", () => {
	let count = 0;
	try { count = Number(fs.readFileSync(self + ".count", "utf8").trim()) || 0; } catch (error) { count = 0; }
	count += 1;
	try { fs.writeFileSync(self + ".count", String(count)); } catch (error) { process.exit(0); }
	try { fs.writeFileSync(self + ".prompt." + count, data); } catch (error) { /* the test is over */ }
	const wait = self + ".sleep." + count;
	let delay = 0;
	try { delay = Number(fs.readFileSync(wait, "utf8").trim()) || 0; } catch (error) { delay = 0; }
	const answer = () => {
		const specific = self + ".answer." + count;
		let text = "";
		try {
			if (fs.existsSync(specific)) text = fs.readFileSync(specific, "utf8");
			else if (fs.existsSync(self + ".answer")) text = fs.readFileSync(self + ".answer", "utf8");
		} catch (error) { text = ""; }
		process.stdout.write(text);
	};
	if (delay > 0) setTimeout(answer, delay);
	else answer();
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
		verdict: "changes_requested",
		summary: "The part of the change has a defect.",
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
 * The runtime of a review, with the stand-in of the worker.
 */
function makeReview(options = {}) {
	const home = mkdtempSync(join(tmpdir(), "split-attempt-home-"));
	const clis = mkdtempSync(join(tmpdir(), "split-attempt-cli-"));
	const codex = standIn(clis, "codex");
	const env = {
		...process.env,
		PATH: `${clis}:${process.env.PATH ?? ""}`,
	};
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
		scope: options.scope,
		sessionFamily: () => "minimax",
		defaultTimeoutMs: 30_000,
		patchLimit: options.patchLimit ?? 2000,
		rounds,
	});
	return {
		review,
		store,
		rounds,
		codex,
		promptOf: (run) => readFileSync(`${codex}.prompt.${run}`, "utf8"),
		cleanup: () => {
			rmSync(home, { recursive: true, force: true });
			rmSync(clis, { recursive: true, force: true });
		},
	};
}

/**
 * The state of the task of the session.
 */
function taskScope(revision, files) {
	return {
		taskId: "task-under-test",
		startRevision: revision,
		baselineFiles: {},
		chunks: [{ id: "chunk-1", files }],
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
		sender: SENDER,
	};
}

/**
 * The change of the task: three files.
 *
 * Every file of the change fits in a part of its own, and the change as
 * a whole does not fit in one part: the change is read in two parts, and
 * every file of it is read.
 */
function writeChange(repo) {
	const body = (index) =>
		Array.from(
			{ length: 20 },
			(_, line) => `export const value${index}_${line} = ${index * 100 + line};`,
		).join("\n") + "\n";
	writeFileSync(join(repo.root, "src/app.ts"), body(1));
	writeFileSync(join(repo.root, "src/other.ts"), body(2));
	writeFileSync(join(repo.root, "src/third.ts"), body(3));
}

/**
 * The answers of the two parts: the first part asks for a change, and
 * the second part is clean.
 */
function writeAnswers(fixture) {
	writeFileSync(
		fixture.codex + ".answer.1",
		codexAnswer(
			reviewPayload({ coverage: ["src/app.ts", "src/other.ts"] }),
		),
		"utf8",
	);
	writeFileSync(
		fixture.codex + ".answer.2",
		codexAnswer(
			reviewPayload({
				verdict: "approved",
				summary: "The part of the change is sound.",
				coverage: ["src/third.ts"],
				findings: [],
			}),
		),
		"utf8",
	);
}

/**
 * Wait for a record of the store.
 */
async function waitForRecord(fixture, matches, timeoutMs = 30_000) {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const found = fixture.store.list().find(matches);
		if (found) return found;
		if (Date.now() > deadline) {
			throw new Error("the part of the change did not start in time");
		}
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
}

test("the attempt of a split change carries every file and every part", async () => {
	const repo = repository();
	const fixture = makeReview({
		scope: () =>
			taskScope(repo.revision, ["src/app.ts", "src/other.ts", "src/third.ts"]),
	});
	try {
		writeChange(repo);
		writeAnswers(fixture);
		const started = fixture.review.start(request(repo));
		assert.equal(started.status, "running");

		const attempt = await fixture.review.waitForAttempt(started.jobId, 30_000);
		assert.ok(attempt, "the attempt is read");
		assert.equal(attempt.parts.length, 2, "the change was read in two parts");
		for (const part of attempt.parts) {
			assert.equal(part.status, "completed", "every part is over");
			assert.ok(part.part, "every part knows its place");
		}
		assert.deepEqual(
			attempt.parts.map((part) => part.part?.index),
			[1, 2],
			"the parts keep the order of the change",
		);

		// Every file of the change is carried by a part.
		assert.deepEqual(
			attempt.coveredFiles,
			["src/app.ts", "src/other.ts", "src/third.ts"],
			"every file of the change was read",
		);
		assert.deepEqual(attempt.undeliveredFiles, [], "no file was left out");

		// The verdict of the attempt is the verdict of every part: the
		// clean part that follows does not overwrite the change that the
		// first part asked for.
		assert.equal(attempt.verdict, "changes_requested");
		assert.equal(attempt.status, "completed");

		// Every finding keeps the job of the part that named it.
		assert.equal(attempt.findings.length, 1);
		assert.equal(attempt.findings[0].finding.id, "F1");
		assert.equal(attempt.findings[0].jobId, attempt.parts[0].jobId);

		// The parts are one round of the task.
		assert.equal(fixture.rounds.read("task-under-test").rounds.length, 1);
	} finally {
		fixture.cleanup();
		rmSync(repo.root, { recursive: true, force: true });
	}
});

test("the tool of the outside review returns the whole attempt", async () => {
	const repo = repository();
	const fixture = makeReview({
		scope: () =>
			taskScope(repo.revision, ["src/app.ts", "src/other.ts", "src/third.ts"]),
	});
	try {
		writeChange(repo);
		writeAnswers(fixture);
		const tool = agentReviewTool({
			runtime: fixture.review,
			sender: () => SENDER,
			workspace: () => repo.root,
			waitMs: 30_000,
		});
		const result = await tool.execute("call-1", {
			target: "codex",
			scope: "chunk",
			chunkId: "chunk-1",
			requirements: "the task adds a value to the module",
		});
		const details = result.details;
		assert.equal(details.verdict, "changes_requested", "the verdict of the attempt");
		assert.equal(details.status, "completed");
		assert.equal(details.parts?.length, 2, "both parts are named");
		assert.equal(details.approved, undefined, "the tool never approves");
		const text = result.content[0].text;
		assert.match(text, /Part 1 of 2/, "the first part is named");
		assert.match(text, /Part 2 of 2/, "the second part is named");
		assert.match(text, /F1/, "the finding of the first part is named");
		assert.match(
			text,
			new RegExp(`job=${details.parts[0].jobId}`),
			"the finding keeps the job of its part",
		);
		assert.match(
			text,
			/never close a task and they never approve anything/,
			"the findings stay data",
		);
		// The detail of every part is named: the summary, the coverage
		// and the limitations of the part, and not only the union of
		// them.
		assert.match(
			text,
			/summary: The part of the change has a defect\./,
			"the summary of the part is named",
		);
		assert.match(
			text,
			/summary: The part of the change is sound\./,
			"the summary of the second part is named",
		);
		assert.match(
			text,
			/\s+- src\/app\.ts/,
			"the coverage of the part is named",
		);
		assert.match(
			text,
			/The reviewer did not run the tests\./,
			"the limitation of the part is named",
		);
		assert.match(
			text,
			/outstanding:\n\s+- src\/third\.ts/,
			"the files that the part did not carry are named",
		);
	} finally {
		fixture.cleanup();
		rmSync(repo.root, { recursive: true, force: true });
	}
});

test("a change whose slice was not read is not approved", async () => {
	const repo = repository();
	const fixture = makeReview({
		scope: () => taskScope(repo.revision, ["src/app.ts"]),
	});
	try {
		// The change of the file is bigger than the limit of a patch: the
		// change is read in slices, and only the first slice is answered.
		writeFileSync(
			join(repo.root, "src/app.ts"),
			`${Array.from(
				{ length: 200 },
				(_, line) => `export const value_${line} = ${line};`,
			).join("\n")}\n`,
		);
		// Only the first slice is answered: the other slices of the change
		// are never read.
		writeFileSync(
			fixture.codex + ".answer.1",
			codexAnswer(
				reviewPayload({
					verdict: "approved",
					coverage: ["src/app.ts"],
					findings: [],
				}),
			),
		);
		const tool = agentReviewTool({
			runtime: fixture.review,
			sender: () => SENDER,
			workspace: () => repo.root,
		});
		const result = await tool.execute("call-1", {
			target: "codex",
			scope: "chunk",
			chunkId: "chunk-1",
			requirements: "the task adds a value to the module",
		});
		assert.equal(
			result.details.verdict,
			"blocked",
			"a change whose slice was not read is not approved",
		);
		assert.match(
			result.content[0].text,
			/Part 2 of \d+ job=\S+ failed/,
			"the tool names the slice that did not finish",
		);
		// The worker of the slice that was read supplied a valid
		// approval: the attempt is blocked because a slice was not read
		// and not because the answer of the worker was refused.
		const attempt = await fixture.review.waitForAttempt(
			result.details.jobId,
			30_000,
		);
		assert.ok(attempt, "the attempt is read");
		const first = attempt.parts[0];
		assert.equal(first?.status, "completed", "the first slice was read");
		assert.equal(
			first?.payload?.verdict,
			"approved",
			"the worker supplied a valid approval",
		);
		assert.deepEqual(
			first?.payload?.findings,
			[],
			"the approval of the worker carries no finding",
		);
		// The file was read in the slice that was answered, and the
		// attempt is still blocked: a slice that was not read keeps the
		// change from being approved.
		assert.ok(
			attempt.coveredFiles.includes("src/app.ts"),
			"the file that was read is named",
		);
		assert.equal(attempt.verdict, "blocked", "the attempt is not approved");
		assert.notEqual(
			attempt.parts[1]?.status,
			"completed",
			"the slice that was not read did not finish",
		);
	} finally {
		fixture.cleanup();
		rmSync(repo.root, { recursive: true, force: true });
	}
});

test("the tool names the parts of a split change that is not over yet", async () => {
	const repo = repository();
	const fixture = makeReview({
		scope: () =>
			taskScope(repo.revision, ["src/app.ts", "src/other.ts", "src/third.ts"]),
	});
	try {
		writeChange(repo);
		writeAnswers(fixture);
		// The second part takes longer than the budget of the call.
		writeFileSync(fixture.codex + ".sleep.2", "1000", "utf8");
		const tool = agentReviewTool({
			runtime: fixture.review,
			sender: () => SENDER,
			workspace: () => repo.root,
			waitMs: 200,
		});
		const result = await tool.execute("call-1", {
			target: "codex",
			scope: "chunk",
			chunkId: "chunk-1",
			requirements: "the task adds a value to the module",
		});
		const details = result.details;
		assert.equal(details.status, "running", "the change is not read completely");
		assert.equal(
			details.verdict,
			"blocked",
			"a change that is not read completely is blocked",
		);
		assert.ok(
			(details.parts?.length ?? 0) >= 1,
			"the parts that ran are named",
		);
		const text = result.content[0].text;
		assert.match(text, /Part 1 of 2/, "the parts of the change are named");
		assert.match(
			text,
			/not read completely/,
			"the tool says that the change was not read completely",
		);
		// The review that is still running is over before the fixtures
		// are removed: a worker that runs on may lose its answer file.
		const over = await fixture.review.waitForAttempt(
			details.jobId,
			30_000,
		);
		assert.ok(over, "the attempt is over");
	} finally {
		fixture.cleanup();
		rmSync(repo.root, { recursive: true, force: true });
	}
});

test("an attempt that is not read completely is blocked", async () => {
	const repo = repository();
	const fixture = makeReview({
		scope: () =>
			taskScope(repo.revision, ["src/app.ts", "src/other.ts", "src/third.ts"]),
	});
	try {
		writeChange(repo);
		writeAnswers(fixture);
		// The second part takes longer than the budget of the call.
		writeFileSync(fixture.codex + ".sleep.2", "1000", "utf8");
		const started = fixture.review.start(request(repo));
		assert.equal(started.status, "running");
		// The second part has started, and it is still running.
		await waitForRecord(
			fixture,
			(record) => record.part?.index === 2 && record.status === "running",
		);

		const attempt = await fixture.review.waitForAttempt(started.jobId, 200);
		assert.ok(attempt, "the attempt is read");
		assert.equal(attempt.status, "running", "the attempt is not over");
		assert.equal(
			attempt.verdict,
			"blocked",
			"a change that is not read completely is blocked",
		);
		// The review that is still running is over before the fixtures
		// are removed: a worker that runs on may lose its answer file.
		const over = await fixture.review.waitForAttempt(started.jobId, 30_000);
		assert.ok(over, "the attempt is over");
		assert.notEqual(over.status, "running", "the attempt is over");
	} finally {
		fixture.cleanup();
		rmSync(repo.root, { recursive: true, force: true });
	}
});

test("the response of an attempt names the files that the review left out", async () => {
	const repo = repository();
	const fixture = makeReview({
		scope: () =>
			taskScope(repo.revision, [
				"src/app.ts",
				"src/other.ts",
				"src/third.ts",
				"dist/build.js",
			]),
	});
	try {
		writeChange(repo);
		writeAnswers(fixture);
		const tool = agentReviewTool({
			runtime: fixture.review,
			sender: () => SENDER,
			workspace: () => repo.root,
			waitMs: 30_000,
		});
		const result = await tool.execute("call-1", {
			target: "codex",
			scope: "chunk",
			chunkId: "chunk-1",
			requirements: "the task adds a value to the module",
		});
		const text = result.content[0].text;
		// The build output is not read, and the response says so: a
		// reader of the review knows what it did not cover.
		assert.match(text, /excluded:/, "the excluded files are named");
		assert.match(text, /dist\/build\.js/, "the excluded file is named");
	} finally {
		fixture.cleanup();
		rmSync(repo.root, { recursive: true, force: true });
	}
});

test("the response of an attempt names the reason of a blocked part", async () => {
	const repo = repository();
	const fixture = makeReview({
		scope: () =>
			taskScope(repo.revision, ["src/app.ts", "src/other.ts", "src/third.ts"]),
	});
	try {
		writeChange(repo);
		writeAnswers(fixture);
		// The second part is blocked: the reader of the response has to
		// know why the part did not answer.
		writeFileSync(
			fixture.codex + ".answer.2",
			codexAnswer(
				reviewPayload({
					verdict: "blocked",
					summary: "The part of the change could not be read.",
					coverage: ["src/third.ts"],
					findings: [],
					reason: "the reviewer could not read the file of the part",
				}),
			),
			"utf8",
		);
		const tool = agentReviewTool({
			runtime: fixture.review,
			sender: () => SENDER,
			workspace: () => repo.root,
			waitMs: 30_000,
		});
		const result = await tool.execute("call-1", {
			target: "codex",
			scope: "chunk",
			chunkId: "chunk-1",
			requirements: "the task adds a value to the module",
		});
		const text = result.content[0].text;
		assert.match(
			text,
			/reason: the reviewer could not read the file of the part/,
			"the blocked reason of the part is named",
		);
	} finally {
		fixture.cleanup();
		rmSync(repo.root, { recursive: true, force: true });
	}
});
