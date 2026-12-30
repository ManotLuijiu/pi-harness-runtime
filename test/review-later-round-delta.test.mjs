/**
 * The later rounds of a review read only the change since the round before them.
 *
 * The first round of a task asks the whole question: the diff of the task and
 * the requirements. Every round after it asks about the change since the round
 * before it and about the findings of that round, with the answer of the agent
 * to each of them. A new full review in every round finds new things every
 * time and never ends.
 *
 * The rules that must hold:
 *
 * - The request of round 2 carries the change since round 1 and not the whole
 *   change of the task: the file that did not change is not in it.
 * - The request of round 3 carries the change since round 2 and not the change
 *   since round 1.
 * - The findings of the last round and the answers of the agent stay in the
 *   request of the later round.
 * - The prompt of a round carries one patch, and that patch obeys the limit of
 *   a patch (120000 characters).
 * - A change that is too large is split into parts, and the parts are one
 *   round of the task.
 * - A finding about a file the reviewer did not read is refused: a later round
 *   reads the change since the round before it, and the files outside of that
 *   change were read in the round before it.
 * - A round whose change since the round before it is empty still runs: the
 *   rounds of the task have to end, or the rule of the owner never decides.
 *
 * The reviewer of these tests is a stand-in: a small program that behaves
 * like the vendored CLI without a network and without a key. It writes the
 * prompt it received into a file, so that the test can read the question the
 * reviewer was asked.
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

const TASK = "task-under-test";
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
	const home = temporary("later-round-repo-");
	const root = join(home.dir, "workspace");
	mkdirSync(join(root, "src"), { recursive: true });
	git(root, ["init", "-q"]);
	git(root, ["config", "user.email", "review@example.com"]);
	git(root, ["config", "user.name", "review test"]);
	writeFileSync(join(root, "src/app.ts"), "export const value = 1;\n");
	writeFileSync(join(root, "src/other.ts"), "export const other = 0;\n");
	git(root, ["add", "-A"]);
	git(root, ["commit", "-q", "-m", "the state before the task"]);
	const revision = git(root, ["rev-parse", "HEAD"]).trim();
	return { root, revision, cleanup: () => home.cleanup() };
}

/**
 * A file whose change is larger than the limit of a patch.
 *
 * The lines carry a name of their own, so that a test can tell the change of
 * one file from the change of the other.
 */
function writeBigFile(root, path, name, lines) {
	const body = [];
	for (let line = 0; line < lines; line += 1) {
		body.push(`export const ${name}${line} = ${line};`);
	}
	writeFileSync(join(root, path), `${body.join("\n")}\n`);
}

/**
 * The stand-in of the CLI of a vendor.
 *
 * It writes the prompt it received into `<cli>.prompt<n>`, so that the test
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
	const clis = temporary("later-round-cli-");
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
	// The scope of the round: a test can change the files the round
	// reads between the rounds.
	const scopeState = {
		chunks: [{ id: "chunk-1", files: ["src/app.ts", "src/other.ts"] }],
	};
	const review = new ReviewRuntime({
		consult,
		store: new ReviewStore(home.dir),
		authors: new AuthorshipRegistry(home.dir),
		rounds: new RoundStore(home.dir),
		scope: () => ({
			taskId: TASK,
			startRevision: repo.revision,
			baselineFiles: {},
			chunks: scopeState.chunks,
		}),
		sessionFamily: () => "minimax",
		defaultTimeoutMs: 30_000,
	});
	return {
		consult,
		review,
		cli,
		scopeState,
		prompt: (index) => readFileSync(`${cli}.prompt${index}`, "utf8"),
		answer: (next) => writeFileSync(`${cli}.answer`, codexAnswer(next), "utf8"),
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

/**
 * The patch of a prompt.
 *
 * The patch is the text between the header of the patch and the end of the
 * section, and the note about a cut patch may follow it.
 */
function patchOf(prompt) {
	const at = prompt.indexOf("The patch of the change:\n");
	assert.notEqual(at, -1, "the prompt carries a patch");
	const rest = prompt.slice(at + "The patch of the change:\n".length);
	const end = rest.indexOf("\n\nThe files of the scope are in the working directory");
	assert.notEqual(end, -1, "the patch of the prompt ends");
	return rest.slice(0, end);
}

function countOf(text, needle) {
	return text.split(needle).length - 1;
}

/**
 * Wait until the given number of reviews of the task are over.
 */
async function waitForReviews(store, count, timeoutMs = 20_000) {
	const started = Date.now();
	for (;;) {
		const done = store.list().filter((record) => record.status === "completed");
		if (done.length >= count) return done;
		if (Date.now() - started > timeoutMs) {
			throw new Error(`only ${done.length} of ${count} reviews of the task are over`);
		}
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
}

test("the round 2 reads the change since round 1 and not the whole change of the task", async () => {
	const repo = repository();
	const home = temporary("later-round-home-");
	const fixture = makeReview(repo, home, reviewPayload());
	try {
		// The change of the task: the review of round 1 is about it.
		writeFileSync(join(repo.root, "src/app.ts"), "export const value = 2;\n");
		writeFileSync(join(repo.root, "src/other.ts"), "export const other = 1;\n");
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

		// The repair: only one file of the scope changes, and the repair
		// removes a line and adds one.
		writeFileSync(
			join(repo.root, "src/app.ts"),
			"export const value = 3;\nexport const fixed = true;\n",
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
		// The file that did not change since round 1 is not in the round.
		assert.doesNotMatch(prompt, /src\/other\.ts/);
		// The change of that file is not in the prompt either.
		assert.doesNotMatch(prompt, /export const other = 1;/);
		// The repair is in the patch that was delivered: the line that it
		// added and the line that it put in place of the old one are both
		// named, and the line that it took away is named as well.
		assert.match(prompt, /export const fixed = true;/);
		const delta = patchOf(prompt);
		assert.match(delta, /^\+export const fixed = true;$/m);
		assert.match(delta, /^\+export const value = 3;$/m);
		// The difference is measured against the content of the file at
		// the end of round 1: the line of round 1 is the line that is
		// taken away.
		assert.match(delta, /^-export const value = 2;$/m);
		// The change of the task is not carried again: the line that the
		// task added in round 1 is not in the delta, and the line that
		// the task removed is not in it either.
		assert.doesNotMatch(delta, /^\+export const value = 2;$/m);
		assert.doesNotMatch(delta, /^-export const value = 1;$/m);
		// One patch only: the instruction of the round carries none.
		assert.doesNotMatch(prompt, /The patch of the change since the last round:/);
		assert.equal(countOf(prompt, "The patch of the change:"), 1);
		// The patch obeys the limit of a patch.
		assert.ok(
			patchOf(prompt).length <= DEFAULT_PATCH_LIMIT + 2000,
			"the patch of the prompt obeys the limit of a patch",
		);
		// The findings of the last round and the answer of the agent stay.
		assert.match(prompt, /The findings of round 1 and the answer of the agent/);
		assert.match(prompt, /the agent: confirmed: the finding is a defect/);
	} finally {
		fixture.cleanup();
		home.cleanup();
		repo.cleanup();
	}
});

test("the round 3 reads the change since round 2", async () => {
	const repo = repository();
	const home = temporary("later-round-home-");
	const fixture = makeReview(repo, home, reviewPayload());
	try {
		for (let round = 1; round <= 3; round += 1) {
			if (round === 1) {
				writeFileSync(join(repo.root, "src/app.ts"), "export const value = 2;\n");
				writeFileSync(join(repo.root, "src/other.ts"), "export const other = 1;\n");
			}
			if (round === 2) {
				writeFileSync(
					join(repo.root, "src/app.ts"),
					"export const value = 2;\nexport const fixed = true;\n",
				);
			}
			if (round === 3) {
				writeFileSync(
					join(repo.root, "src/other.ts"),
					"export const other = 1;\nexport const repaired = true;\n",
				);
			}
			const started = startReview(fixture, repo);
			assert.equal(started.status, "running");
			const record = await fixture.review.wait(started.jobId, 30_000);
			assert.equal(record?.status, "completed", record?.diagnostic ?? "");
			assert.equal(record?.round, round);
		}

		const prompt = fixture.prompt(2);
		assert.match(prompt, /round 3 of the review of this task/);
		// The change since round 2 is the change of the other file.
		assert.match(prompt, /src\/other\.ts/);
		assert.match(prompt, /export const repaired = true;/);
		// The change since round 1 is not in the round 3: the patch of the
		// round reads the other file only. The finding of round 2 is named,
		// because the reviewer judges whether it is fixed.
		assert.doesNotMatch(patchOf(prompt), /src\/app\.ts/);
		assert.doesNotMatch(prompt, /export const fixed = true;/);
		// The repair of round 3 is in the patch that was delivered.
		const delta = patchOf(prompt);
		assert.match(delta, /^\+export const repaired = true;$/m);
		// The content of the file at the end of round 2 is the state the
		// difference is measured against, so the line of round 2 is not
		// carried again as an addition.
		assert.doesNotMatch(delta, /^\+export const other = 1;$/m);
		assert.doesNotMatch(delta, /^-export const other = 0;$/m);
		assert.match(prompt, /F1 \(high, src\/app\.ts\)/);
		assert.equal(countOf(prompt, "The patch of the change:"), 1);
		assert.ok(patchOf(prompt).length <= DEFAULT_PATCH_LIMIT + 2000);
	} finally {
		fixture.cleanup();
		home.cleanup();
		repo.cleanup();
	}
});

test("a change that is too large is split into parts of one round, and every part reads the same change", async () => {
	const repo = repository();
	const home = temporary("later-round-home-");
	const fixture = makeReview(repo, home, reviewPayload());
	try {
		// The first round is small: one file of the scope changes.
		writeFileSync(join(repo.root, "src/app.ts"), "export const value = 2;\n");
		const first = startReview(fixture, repo);
		const firstRecord = await fixture.review.wait(first.jobId, 30_000);
		assert.equal(firstRecord?.status, "completed", firstRecord?.diagnostic ?? "");
		assert.equal(firstRecord?.round, 1);

		// The change since round 1 does not fit in one patch.
		writeBigFile(repo.root, "src/app.ts", "alpha", 3000);
		writeBigFile(repo.root, "src/other.ts", "beta", 3000);
		const second = startReview(fixture, repo);
		assert.equal(second.status, "running");

		const records = await waitForReviews(new ReviewStore(home.dir), 3);
		const parts = records.filter((record) => record.round === 2);
		assert.equal(parts.length, 2, "the change of the round is read in two parts");
		for (const part of parts) {
			assert.equal(part.status, "completed", part.diagnostic ?? "");
		}

		// The parts are one round of the task.
		const rounds = new RoundStore(home.dir).read(TASK).rounds;
		assert.equal(rounds.length, 2, "the task has two rounds");
		assert.equal(rounds[1].round, 2);

		const firstPart = fixture.prompt(1);
		const secondPart = fixture.prompt(2);
		// Every part reads its own file, and the change of the other file is
		// in the part that reads it.
		assert.match(patchOf(firstPart), /export const alpha0 = 0;/);
		assert.doesNotMatch(patchOf(firstPart), /export const beta0 = 0;/);
		assert.match(patchOf(secondPart), /export const beta0 = 0;/);
		assert.doesNotMatch(patchOf(secondPart), /export const alpha0 = 0;/);
		// The part of the first file reads the change since round 1: the
		// content of the file at the end of round 1 is the state the
		// difference is measured against, and the change of the task is
		// not carried again.
		assert.match(patchOf(firstPart), /^-export const value = 2;$/m);
		assert.doesNotMatch(patchOf(firstPart), /^-export const value = 1;$/m);
		assert.doesNotMatch(patchOf(firstPart), /^\+export const value = 2;$/m);
		// Every patch obeys the limit of a patch.
		for (const prompt of [firstPart, secondPart]) {
			assert.equal(countOf(prompt, "The patch of the change:"), 1);
			assert.ok(
				patchOf(prompt).length <= DEFAULT_PATCH_LIMIT + 2000,
				"the patch of the part obeys the limit of a patch",
			);
		}
	} finally {
		fixture.cleanup();
		home.cleanup();
		repo.cleanup();
	}
});

test("the answers of two parts of a round stay with their own finding", async () => {
	const repo = repository();
	const home = temporary("later-round-home-");
	const fixture = makeReview(repo, home, reviewPayload());
	try {
		// The first round is small: one file of the scope changes.
		writeFileSync(join(repo.root, "src/app.ts"), "export const value = 2;\n");
		const first = startReview(fixture, repo);
		const firstRecord = await fixture.review.wait(first.jobId, 30_000);
		assert.equal(firstRecord?.status, "completed", firstRecord?.diagnostic ?? "");
		assert.equal(firstRecord?.round, 1);

		// The change since round 1 does not fit in one patch: the file is
		// read in two slices, and both slices name their finding F1.
		writeBigFile(repo.root, "src/app.ts", "alpha", 6000);
		const second = startReview(fixture, repo);
		assert.equal(second.status, "running");
		const records = await waitForReviews(new ReviewStore(home.dir), 3);
		const parts = records
			.filter((record) => record.round === 2)
			.sort((left, right) => left.startedAt - right.startedAt);
		assert.equal(parts.length, 2, "the file of the round is read in two slices");
		for (const part of parts) {
			assert.equal(part.status, "completed", part.diagnostic ?? "");
			assert.equal(part.payload?.findings[0]?.id, "F1", "both parts name F1");
		}

		// The agent answers the finding of every part, and the two
		// answers are not the same.
		for (const [index, part] of parts.entries()) {
			const outcome = await fixture.review.disposeFinding(
				{
					jobId: part.jobId,
					findingId: "F1",
					disposition: index === 0 ? "confirmed" : "rejected",
					note:
						index === 0
							? "the answer of the first part"
							: "the answer of the second part",
					check: {
						path: "src/app.ts",
						line: 1,
						result: "defect",
						note: "the check of the part",
					},
					subject: "Repair the file of the part",
				},
				async () => ({ ok: true, todoId: 1 }),
			);
			assert.equal(outcome.ok, true, JSON.stringify(outcome));
		}

		// The third round names the findings of round 2, and every finding
		// carries the answer of the job that delivered it.
		const third = startReview(fixture, repo);
		assert.equal(third.status, "running");
		const thirdRecord = await fixture.review.wait(third.jobId, 30_000);
		assert.equal(thirdRecord?.status, "completed", thirdRecord?.diagnostic ?? "");
		assert.equal(thirdRecord?.round, 3);
		const prompt = fixture.prompt(3);
		assert.match(prompt, /the answer of the first part/);
		assert.match(prompt, /the answer of the second part/);
		// The answer of one part is not under the finding of the other one.
		const firstAnswer = prompt.indexOf("the answer of the first part");
		const secondAnswer = prompt.indexOf("the answer of the second part");
		assert.ok(firstAnswer !== -1 && secondAnswer !== -1, "both answers are in the prompt");
		const between = prompt.slice(firstAnswer, secondAnswer);
		assert.doesNotMatch(
			between,
			/the agent: rejected/,
			"the answer of the second part is not under the finding of the first one",
		);
	} finally {
		fixture.cleanup();
		home.cleanup();
		repo.cleanup();
	}
});

test("a finding about a file outside the change of the round is refused", async () => {
	const repo = repository();
	const home = temporary("later-round-home-");
	const fixture = makeReview(repo, home, reviewPayload());
	try {
		writeFileSync(join(repo.root, "src/app.ts"), "export const value = 2;\n");
		writeFileSync(join(repo.root, "src/other.ts"), "export const other = 1;\n");
		const first = startReview(fixture, repo);
		const firstRecord = await fixture.review.wait(first.jobId, 30_000);
		assert.equal(firstRecord?.status, "completed", firstRecord?.diagnostic ?? "");

		// The repair of the agent changes one file, and the reviewer of the
		// round names the other file: it did not read it.
		writeFileSync(
			join(repo.root, "src/app.ts"),
			"export const value = 2;\nexport const fixed = true;\n",
		);
		fixture.answer(
			reviewPayload({
				findings: [
					{
						id: "F2",
						severity: "high",
						path: "src/other.ts",
						line: 1,
						evidence: "export const other = 1;",
						fix: "Repair the other file.",
					},
				],
			}),
		);

		const second = startReview(fixture, repo);
		const secondRecord = await fixture.review.wait(second.jobId, 30_000);
		assert.equal(secondRecord?.status, "completed", secondRecord?.diagnostic ?? "");
		assert.equal(secondRecord?.round, 2);
		// The finding about the file the reviewer did not read is refused
		// and named.
		assert.deepEqual(secondRecord?.refusedFindings, [
			{ id: "F2", path: "src/other.ts" },
		]);
		assert.equal(secondRecord?.payload?.findings.length, 0);
		assert.equal(secondRecord?.payload?.verdict, "changes_requested");
	} finally {
		fixture.cleanup();
		home.cleanup();
		repo.cleanup();
	}
});

test("a finding of an earlier round that the reviewer judges again is kept", async () => {
	const repo = repository();
	const home = temporary("later-round-home-");
	const fixture = makeReview(repo, home, reviewPayload());
	try {
		writeFileSync(join(repo.root, "src/app.ts"), "export const value = 2;\n");
		writeFileSync(join(repo.root, "src/other.ts"), "export const other = 1;\n");
		// The first round finds something in a file.
		fixture.answer(
			reviewPayload({
				findings: [
					{
						id: "F1",
						severity: "high",
						path: "src/other.ts",
						line: 1,
						evidence: "export const other = 1;",
						fix: "Repair the other file.",
					},
				],
			}),
		);
		const first = startReview(fixture, repo);
		const firstRecord = await fixture.review.wait(first.jobId, 30_000);
		assert.equal(firstRecord?.status, "completed", firstRecord?.diagnostic ?? "");
		assert.equal(firstRecord?.round, 1);

		// The agent repairs another file, so the change of the second round
		// does not hold the file of the finding.
		writeFileSync(
			join(repo.root, "src/app.ts"),
			"export const value = 2;\nexport const fixed = true;\n",
		);
		// The reviewer of the second round judges the finding of the first
		// round again: the finding is carried forward, and it keeps its
		// impact and its comparison.
		fixture.answer(
			reviewPayload({
				findings: [
					{
						id: "F1",
						severity: "high",
						path: "src/other.ts",
						line: 1,
						evidence: "export const other = 1;",
						fix: "Repair the other file.",
						impact: "the module crashes",
						comparedWithDevelop: "develop does not have the crash",
					},
				],
			}),
		);
		const second = startReview(fixture, repo);
		const secondRecord = await fixture.review.wait(second.jobId, 30_000);
		assert.equal(secondRecord?.status, "completed", secondRecord?.diagnostic ?? "");
		assert.equal(secondRecord?.round, 2);
		assert.deepEqual(secondRecord?.refusedFindings ?? [], []);
		assert.equal(secondRecord?.payload?.findings.length, 1);
		assert.equal(secondRecord?.payload?.findings[0].id, "F1");
		assert.equal(secondRecord?.payload?.findings[0].impact, "the module crashes");
		assert.equal(
			secondRecord?.payload?.findings[0].comparedWithDevelop,
			"develop does not have the crash",
		);
	} finally {
		fixture.cleanup();
		home.cleanup();
		repo.cleanup();
	}
});

test("a finding of an earlier round that borrows its id and names another file is refused", async () => {
	const repo = repository();
	const home = temporary("later-round-home-");
	const fixture = makeReview(repo, home, reviewPayload());
	try {
		writeFileSync(join(repo.root, "src/app.ts"), "export const value = 2;\n");
		writeFileSync(join(repo.root, "src/other.ts"), "export const other = 1;\n");
		// The first round finds something in a file.
		fixture.answer(
			reviewPayload({
				findings: [
					{
						id: "F1",
						severity: "high",
						path: "src/other.ts",
						line: 1,
						evidence: "export const other = 1;",
						fix: "Repair the other file.",
					},
				],
			}),
		);
		const first = startReview(fixture, repo);
		const firstRecord = await fixture.review.wait(first.jobId, 30_000);
		assert.equal(firstRecord?.status, "completed", firstRecord?.diagnostic ?? "");
		assert.equal(firstRecord?.round, 1);

		// The agent repairs another file, so the change of the second round
		// does not hold the file of the finding.
		writeFileSync(
			join(repo.root, "src/app.ts"),
			"export const value = 2;\nexport const fixed = true;\n",
		);
		// The reviewer of the second round borrows the id of the finding
		// of the first round and names a file that neither round read:
		// the id alone does not carry the finding.
		fixture.answer(
			reviewPayload({
				findings: [
					{
						id: "F1",
						severity: "high",
						path: "src/third.ts",
						line: 1,
						evidence: "export const third = 3;",
						fix: "Repair the third file.",
					},
				],
			}),
		);
		const second = startReview(fixture, repo);
		const secondRecord = await fixture.review.wait(second.jobId, 30_000);
		assert.equal(secondRecord?.status, "completed", secondRecord?.diagnostic ?? "");
		assert.equal(secondRecord?.round, 2);
		// The finding is refused: the file it names was never read.
		assert.deepEqual(secondRecord?.refusedFindings ?? [], [
			{ id: "F1", path: "src/third.ts" },
		]);
		assert.equal(secondRecord?.payload?.findings.length, 0);
	} finally {
		fixture.cleanup();
		home.cleanup();
		repo.cleanup();
	}
});

test("a round whose change since the round before it is empty still runs, and it refuses every finding", async () => {
	const repo = repository();
	const home = temporary("later-round-home-");
	const fixture = makeReview(repo, home, reviewPayload());
	try {
		writeFileSync(join(repo.root, "src/app.ts"), "export const value = 2;\n");
		const first = startReview(fixture, repo);
		const firstRecord = await fixture.review.wait(first.jobId, 30_000);
		assert.equal(firstRecord?.status, "completed", firstRecord?.diagnostic ?? "");
		assert.equal(firstRecord?.round, 1);

		// The agent changes nothing: the change since round 1 is empty, and
		// the round has to happen all the same.
		fixture.answer(
			reviewPayload({
				findings: [
					{
						id: "F3",
						severity: "high",
						path: "src/app.ts",
						line: 1,
						evidence: "export const value = 2;",
						fix: "Repair the file.",
					},
				],
			}),
		);
		const second = startReview(fixture, repo);
		assert.equal(second.status, "running", "the round is not refused");
		const secondRecord = await fixture.review.wait(second.jobId, 30_000);
		assert.equal(secondRecord?.status, "completed", secondRecord?.diagnostic ?? "");
		assert.equal(secondRecord?.round, 2, "the round is counted");

		const prompt = fixture.prompt(1);
		assert.match(prompt, /round 2 of the review of this task/);
		assert.match(prompt, /\(no file of the scope changed\)/);
		assert.match(prompt, /\(the change is empty\)/);
		// A review about no file names no file: every finding is refused.
		assert.deepEqual(secondRecord?.refusedFindings, [
			{ id: "F3", path: "src/app.ts" },
		]);
		assert.equal(secondRecord?.payload?.findings.length, 0);
	} finally {
		fixture.cleanup();
		home.cleanup();
		repo.cleanup();
	}
});

test("a later round that finds nothing approves the round", async () => {
	const repo = repository();
	const home = temporary("later-round-home-");
	const fixture = makeReview(repo, home, reviewPayload());
	try {
		// The change of the task is read in round 1.
		writeFileSync(join(repo.root, "src/app.ts"), "export const value = 2;\n");
		writeFileSync(join(repo.root, "src/other.ts"), "export const other = 1;\n");
		const first = startReview(fixture, repo);
		const firstRecord = await fixture.review.wait(first.jobId, 30_000);
		assert.equal(firstRecord?.status, "completed", firstRecord?.diagnostic ?? "");
		assert.equal(firstRecord?.round, 1);

		// The reviewer of round 2 finds nothing.
		fixture.answer(
			reviewPayload({
				verdict: "approved",
				summary: "The change since round 1 is fine.",
				findings: [],
			}),
		);

		// The repair: one file of the scope changes.
		writeFileSync(
			join(repo.root, "src/app.ts"),
			"export const value = 3;\nexport const fixed = true;\n",
		);
		const second = startReview(fixture, repo);
		const secondRecord = await fixture.review.wait(second.jobId, 30_000);
		assert.equal(secondRecord?.status, "completed", secondRecord?.diagnostic ?? "");
		assert.equal(secondRecord?.round, 2);

		// The round is approved: the file that did not change since round
		// 1 was read in round 1, and a file the round did not read is not
		// a file the change was not read of.
		const attempt = await fixture.review.waitForAttempt(second.jobId, 5_000);
		assert.equal(attempt?.verdict, "approved");
		assert.deepEqual(attempt?.undeliveredFiles, []);
		assert.deepEqual(attempt?.coveredFiles, ["src/app.ts"]);
	} finally {
		fixture.cleanup();
		home.cleanup();
		repo.cleanup();
	}
});

test("a change whose base cannot be read is not delivered, and the round is blocked", async () => {
	const repo = repository();
	const home = temporary("later-round-home-");
	const fixture = makeReview(repo, home, reviewPayload());
	try {
		// The first round reads one file of the scope: the content of the
		// other file at the end of that round is not known.
		fixture.scopeState.chunks = [{ id: "chunk-1", files: ["src/app.ts"] }];
		writeFileSync(join(repo.root, "src/app.ts"), "export const value = 2;\n");
		const first = startReview(fixture, repo);
		const firstRecord = await fixture.review.wait(first.jobId, 30_000);
		assert.equal(firstRecord?.status, "completed", firstRecord?.diagnostic ?? "");
		assert.equal(firstRecord?.round, 1);

		// The reviewer of round 2 finds nothing.
		fixture.answer(
			reviewPayload({
				verdict: "approved",
				summary: "The change since round 1 is fine.",
				findings: [],
			}),
		);

		// The second round reads the other file as well, and that file
		// changed: the content of the file at the end of round 1 is not
		// known, because the round before it did not read it, and the
		// change since that round cannot be shown for it.
		fixture.scopeState.chunks = [
			{ id: "chunk-1", files: ["src/app.ts", "src/other.ts"] },
		];
		writeFileSync(join(repo.root, "src/other.ts"), "export const other = 1;\n");
		const second = startReview(fixture, repo);
		const secondRecord = await fixture.review.wait(second.jobId, 30_000);
		assert.equal(secondRecord?.status, "completed", secondRecord?.diagnostic ?? "");
		assert.equal(secondRecord?.round, 2);

		// The file is named as undelivered: the round did not read it.
		assert.deepEqual(secondRecord?.undeliveredFiles, ["src/other.ts"]);
		// The reviewer is told that the file was not delivered.
		const prompt = fixture.prompt(1);
		assert.match(prompt, /src\/other\.ts/);
		assert.doesNotMatch(patchOf(prompt), /export const other = 1;/);

		// A round that did not read the whole change of the round is
		// blocked: it may not approve a change it did not read.
		const attempt = await fixture.review.waitForAttempt(second.jobId, 5_000);
		assert.equal(attempt?.verdict, "blocked");
		assert.deepEqual(attempt?.undeliveredFiles, ["src/other.ts"]);
	} finally {
		fixture.cleanup();
		home.cleanup();
		repo.cleanup();
	}
});
