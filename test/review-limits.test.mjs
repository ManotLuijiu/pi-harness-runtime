/**
 * The limits of a review.
 *
 * The owner decided on 2026-12-28: a review does not read the build
 * output and the lock files, and the patch of a review is limited to
 * 120000 characters. A change that is larger is not cut: it is split
 * into parts, and the parts are one round of the task. The gate receives
 * the verdict of the whole round, so that a later clean part cannot
 * overwrite an earlier `changes_requested` and a part that did not
 * finish cannot approve the change.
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
import {
	DEFAULT_PATCH_LIMIT,
	ReviewRuntime,
} from "../harness/agent-communication/review/runtime.ts";
import { ReviewStore } from "../harness/agent-communication/review/store.ts";
import { RoundStore } from "../harness/agent-communication/review/rounds.ts";
import { splitPatchIntoParts } from "../harness/agent-communication/review/parts.ts";
import {
	excludeFromReview,
	isExcludedFromReview,
} from "../harness/agent-communication/review/scope-filter.ts";

/**
 * A repository with one commit, so that a change can be written into it.
 */
function repository() {
	const root = mkdtempSync(join(tmpdir(), "review-limits-repo-"));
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
 * part of a change its own answer and read its own prompt.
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
	fs.writeFileSync(self + ".count", String(count));
	fs.writeFileSync(self + ".prompt." + count, data);
	const specific = self + ".answer." + count;
	let answer = "";
	if (fs.existsSync(specific)) answer = fs.readFileSync(specific, "utf8");
	else if (fs.existsSync(self + ".answer")) answer = fs.readFileSync(self + ".answer", "utf8");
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
 * The lines of a file that is larger than the limit.
 *
 * The lines are the ones of the file, so a test can say which of them
 * the reviewer read.
 */
function addedLines(count) {
	return Array.from(
		{ length: count },
		(_, index) => `export const line${index} = ${index};`,
	);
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
	const home = mkdtempSync(join(tmpdir(), "review-limits-home-"));
	const clis = mkdtempSync(join(tmpdir(), "review-limits-cli-"));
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
		...(options.patchLimit ? { patchLimit: options.patchLimit } : {}),
		...(options.rounds ? { rounds } : {}),
		...(options.gate ? { gate: options.gate } : {}),
	});
	return {
		review,
		store,
		rounds,
		codex,
		promptOf: (run) =>
			readFileSync(`${codex}.prompt.${run}`, "utf8"),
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

test("the build output and the lock files are not part of a review", () => {
	assert.equal(isExcludedFromReview("dist/index.js"), true);
	assert.equal(isExcludedFromReview("packages/thing/dist/index.js"), true);
	assert.equal(isExcludedFromReview("src/dist/index.js"), true);
	assert.equal(isExcludedFromReview("bun.lock"), true);
	assert.equal(isExcludedFromReview("package-lock.json"), true);
	assert.equal(isExcludedFromReview("yarn.lock"), true);
	assert.equal(isExcludedFromReview("src/app.ts"), false);
	assert.equal(isExcludedFromReview("src/distribution.ts"), false);

	const filtered = excludeFromReview([
		"src/app.ts",
		"dist/index.js",
		"bun.lock",
	]);
	assert.deepEqual(filtered.kept, ["src/app.ts"]);
	assert.deepEqual(filtered.excluded, ["dist/index.js", "bun.lock"]);
});

test("a change that does not fit is split into parts that fit", () => {
	const parts = splitPatchIntoParts(
		[
			{ path: "src/app.ts", text: "a".repeat(100) },
			{ path: "src/other.ts", text: "b".repeat(100) },
			{ path: "src/third.ts", text: "c".repeat(100) },
		],
		150,
	);
	assert.equal(parts.length, 3, "every file has a part of its own");
	assert.deepEqual(
		parts.map((part) => part.files),
		[["src/app.ts"], ["src/other.ts"], ["src/third.ts"]],
	);
	assert.deepEqual(
		parts.map((part) => part.index),
		[1, 2, 3],
	);
	for (const part of parts) {
		assert.ok(part.text.length <= 150, "the part fits the limit");
	}
});

test("a file without a change of text takes no room in its part", () => {
	const parts = splitPatchIntoParts(
		[
			{ path: "src/app.ts", text: "a".repeat(100) },
			{ path: "assets/logo.png", text: "" },
		],
		150,
	);
	assert.equal(parts.length, 1, "the file without a patch fits the part");
	assert.deepEqual(parts[0].files, ["src/app.ts", "assets/logo.png"]);
	assert.equal(parts[0].text.length, 100);
});

test("the patch of a review is limited to 120000 characters", () => {
	assert.equal(DEFAULT_PATCH_LIMIT, 120_000);
});

test("a review leaves the build output and the lock files out", async () => {
	const repo = repository();
	const fixture = makeReview({
		scope: () =>
			taskScope(repo.revision, ["src/app.ts", "dist/build.js", "bun.lock"]),
	});
	try {
		mkdirSync(join(repo.root, "dist"), { recursive: true });
		writeFileSync(
			join(repo.root, "src/app.ts"),
			"export const value = 1;\nexport const extra = 2;\n",
		);
		writeFileSync(join(repo.root, "dist/build.js"), "export const built = 1;\n");
		writeFileSync(join(repo.root, "bun.lock"), "{}\n");
		writeFileSync(
			fixture.codex + ".answer",
			codexAnswer(reviewPayload()),
			"utf8",
		);
		const started = fixture.review.start({
			target: "codex",
			scope: "chunk",
			chunkId: "chunk-1",
			requirements: "the task adds a value to the module",
			workspace: repo.root,
			sender: { agentId: "minimax", sessionId: "s1", generation: 1 },
		});
		assert.equal(started.status, "running");
		const record = await fixture.review.wait(started.jobId, 30_000);
		assert.equal(record.status, "completed");
		// The review reads the source and nothing else.
		assert.deepEqual(record.scopeFiles, ["src/app.ts"]);
		assert.deepEqual(record.excludedFiles, ["dist/build.js", "bun.lock"]);
		// The reviewer is told that the change of those files was not
		// read: a reviewer that does not know it says that it covered
		// them.
		const prompt = fixture.promptOf(1);
		assert.match(prompt, /dist\/build\.js/);
		assert.match(prompt, /bun\.lock/);
		assert.match(prompt, /was not reviewed/);
		assert.doesNotMatch(prompt, /export const built/);
	} finally {
		fixture.cleanup();
		rmSync(repo.root, { recursive: true, force: true });
	}
});

test("a file that is larger than the limit is read in slices", async () => {
	const repo = repository();
	const gate = [];
	const fixture = makeReview({
		scope: () => taskScope(repo.revision, ["src/other.ts"]),
		patchLimit: 700,
		rounds: true,
		gate: (verdict, meta) => gate.push({ verdict, meta }),
	});
	try {
		// The change of one file is larger than the limit: the file is
		// read in slices, because a file that is cut is a file that the
		// reviewer never read.
		writeFileSync(
			join(repo.root, "src/other.ts"),
			`export const other = 1;\n${addedLines(40).join("\n")}\n`,
		);
		for (const run of [1, 2, 3, 4, 5, 6]) {
			writeFileSync(
				fixture.codex + `.answer.${run}`,
				codexAnswer(
					reviewPayload({
						verdict: "approved",
						coverage: ["src/other.ts"],
						findings: [],
					}),
				),
				"utf8",
			);
		}
		const started = fixture.review.start({
			target: "codex",
			scope: "chunk",
			chunkId: "chunk-1",
			requirements: "the task adds lines to the module",
			workspace: repo.root,
			sender: { agentId: "minimax", sessionId: "s1", generation: 1 },
		});
		const first = await fixture.review.wait(started.jobId, 30_000);
		assert.equal(first.status, "completed", first.diagnostic ?? "");
		const total = first.part?.total ?? 0;
		assert.ok(total >= 2, `the file is read in slices, not in one part: ${total}`);
		// Every slice is read, and every part is over.
		for (let index = 2; index <= total; index += 1) {
			const part = await waitForRecord(
				fixture,
				(record) => record.part?.index === index,
			);
			assert.equal(part.status, "completed", part.diagnostic ?? "");
			assert.ok(part.coveredFiles.includes("src/other.ts"));
		}
		assert.ok(first.coveredFiles.includes("src/other.ts"));
		const attempt = await fixture.review.waitForAttempt(started.jobId, 30_000);
		assert.equal(attempt.verdict, "approved");
		assert.deepEqual(attempt.undeliveredFiles, []);
		// Every line of the change reached a part: the tail of a file
		// that is larger than the limit is not cut off.
		const prompts = Array.from({ length: total }, (_, index) =>
			fixture.promptOf(index + 1),
		).join("\n");
		for (const line of addedLines(40)) {
			assert.equal(
				prompts.split(line).length - 1,
				1,
				`the line "${line}" reached exactly one part`,
			);
		}
	} finally {
		fixture.cleanup();
		rmSync(repo.root, { recursive: true, force: true });
	}
});

test("a change that is too large is read in parts that share one round", async () => {
	const repo = repository();
	const gate = [];
	const fixture = makeReview({
		scope: () => taskScope(repo.revision, ["src/app.ts", "src/other.ts"]),
		// The limit is above the patch of every file and below the patch
		// of the two files together: the change is split into parts.
		patchLimit: 1300,
		rounds: true,
		gate: (verdict, meta) => gate.push({ verdict, meta }),
	});
	try {
		writeFileSync(
			join(repo.root, "src/app.ts"),
			"export const value = 1;\nexport const extra = 2;\n",
		);
		// The patch of the file fits the limit of 1300, and the two
		// files together do not: the change is read in two parts and not
		// in slices of one file.
		writeFileSync(
			join(repo.root, "src/other.ts"),
			`export const other = 1;\n${addedLines(40).join("\n")}\n`,
		);
		writeFileSync(
			fixture.codex + ".answer.1",
			codexAnswer(reviewPayload()),
			"utf8",
		);
		writeFileSync(
			fixture.codex + ".answer.2",
			codexAnswer(
				reviewPayload({
					coverage: ["src/other.ts"],
					findings: [
						{
							id: "F2",
							severity: "high",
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
			target: "codex",
			scope: "chunk",
			chunkId: "chunk-1",
			requirements: "the task adds a value to the module",
			workspace: repo.root,
			sender: { agentId: "minimax", sessionId: "s1", generation: 1 },
		});
		assert.equal(started.status, "running");
		const first = await fixture.review.wait(started.jobId, 30_000);
		assert.equal(first.status, "completed");
		assert.deepEqual(first.part, { index: 1, total: 2 });

		// The part that follows starts when the first part is over: the
		// machine allows one worker of a vendor at a time.
		const second = await waitForRecord(fixture, (record) => record.part?.index === 2);
		assert.equal(second.status, "completed");
		assert.deepEqual(second.part, { index: 2, total: 2 });
		assert.ok(
			second.startedAt >= first.startedAt + first.durationMs,
			"the parts run one after the other",
		);

		// The parts are one round of the task: the round is counted once.
		assert.equal(first.round, 1);
		assert.equal(second.round, 1);
		assert.equal(fixture.rounds.read("task-under-test").rounds.length, 1);

		// Every part names the part it read.
		assert.match(fixture.promptOf(1), /part 1 of 2/);
		assert.match(fixture.promptOf(2), /part 2 of 2/);
		// Every part reads one whole file: the change was split, and no
		// file was cut into slices.
		assert.deepEqual(first.coveredFiles, ["src/app.ts"]);
		assert.deepEqual(second.coveredFiles, ["src/other.ts"]);
	} finally {
		fixture.cleanup();
		rmSync(repo.root, { recursive: true, force: true });
	}
});

test("the gate receives the verdict of the whole round", async () => {
	const repo = repository();
	const gate = [];
	const fixture = makeReview({
		scope: () => taskScope(repo.revision, ["src/app.ts", "src/other.ts"]),
		patchLimit: 700,
		rounds: true,
		gate: (verdict, meta) => gate.push({ verdict, meta }),
	});
	try {
		writeFileSync(
			join(repo.root, "src/app.ts"),
			"export const value = 1;\nexport const extra = 2;\n",
		);
		// The patch of every file fits the limit, and the two of them
		// together do not: the change is read in two parts and not in
		// slices of one file.
		writeFileSync(
			join(repo.root, "src/other.ts"),
			`export const other = 1;\n${addedLines(18).join("\n")}\n`,
		);
		// The first part asks for a change, the second one approves.
		writeFileSync(
			fixture.codex + ".answer.1",
			codexAnswer(reviewPayload()),
			"utf8",
		);
		writeFileSync(
			fixture.codex + ".answer.2",
			codexAnswer(
				reviewPayload({
					verdict: "approved",
					coverage: ["src/other.ts"],
					findings: [],
				}),
			),
			"utf8",
		);
		const started = fixture.review.start({
			target: "codex",
			scope: "chunk",
			chunkId: "chunk-1",
			requirements: "the task adds a value to the module",
			workspace: repo.root,
			sender: { agentId: "minimax", sessionId: "s1", generation: 1 },
		});
		assert.equal(started.status, "running");
		await waitForRecord(fixture, (record) => record.part?.index === 2);

		// The round is not over while a part is missing: the gate never
		// hears an approval before the change was read completely.
		assert.ok(gate.length >= 2, "the gate heard every part");
		assert.ok(
			gate.every((entry) => entry.verdict !== "approved"),
			"a change that is not read completely is never approved",
		);
		// The last verdict of the round is the worst one: a later clean
		// part does not overwrite the request for a change.
		const last = gate[gate.length - 1];
		assert.equal(last.verdict, "changes_requested");
		assert.ok(last.meta.jobId.length > 0, "the verdict names its review");
		assert.ok(last.meta.digest.length > 0, "the verdict names its input");
	} finally {
		fixture.cleanup();
		rmSync(repo.root, { recursive: true, force: true });
	}
});

test("a part that does not finish blocks the approval of the change", async () => {
	const repo = repository();
	const gate = [];
	const fixture = makeReview({
		scope: () => taskScope(repo.revision, ["src/app.ts", "src/other.ts"]),
		patchLimit: 700,
		rounds: true,
		gate: (verdict, meta) => gate.push({ verdict, meta }),
	});
	try {
		writeFileSync(
			join(repo.root, "src/app.ts"),
			"export const value = 1;\nexport const extra = 2;\n",
		);
		// The patch of every file fits the limit, and the two of them
		// together do not: the change is read in two parts and not in
		// slices of one file.
		writeFileSync(
			join(repo.root, "src/other.ts"),
			`export const other = 1;\n${addedLines(18).join("\n")}\n`,
		);
		// The first part approves, the second one answers in prose.
		writeFileSync(
			fixture.codex + ".answer.1",
			codexAnswer(
				reviewPayload({
					verdict: "approved",
					coverage: ["src/app.ts"],
					findings: [],
				}),
			),
			"utf8",
		);
		writeFileSync(
			fixture.codex + ".answer.2",
			"the change looks fine to me",
			"utf8",
		);
		const started = fixture.review.start({
			target: "codex",
			scope: "chunk",
			chunkId: "chunk-1",
			requirements: "the task adds a value to the module",
			workspace: repo.root,
			sender: { agentId: "minimax", sessionId: "s1", generation: 1 },
		});
		assert.equal(started.status, "running");
		const second = await waitForRecord(fixture, (record) => record.part?.index === 2);
		assert.notEqual(second.status, "completed");
		// The gate never approved: the change was not read completely.
		assert.equal(gate[gate.length - 1].verdict, "blocked");
		assert.ok(
			gate.every((entry) => entry.verdict !== "approved"),
			"an unfinished change is never approved",
		);
	} finally {
		fixture.cleanup();
		rmSync(repo.root, { recursive: true, force: true });
	}
});

/**
 * Wait for the record of a part of a change.
 *
 * A record is written when the review starts, so a record that is still
 * running is not the answer of the reviewer yet.
 */
async function waitForRecord(fixture, matches, timeoutMs = 30_000) {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const records = fixture.store.list();
		const found = records.find(
			(record) => matches(record) && record.status !== "running",
		);
		if (found) return found;
		if (Date.now() > deadline) {
			throw new Error("the part of the change did not finish in time");
		}
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
}
