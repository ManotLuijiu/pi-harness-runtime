/**
 * The digest of the code of a scope.
 *
 * A validation run says that the tests were green, but not on which code.
 * The digest of the code closes that gap: the same function computes it
 * again later, and two digests that are equal mean that the code did not
 * change between the two moments.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	changedPathsOfRepository,
	codeDigestOfCommit,
	codeDigestOfPaths,
	codeDigestOfRepository,
	digestOfScope,
	hashOfFileContent,
	isBuildOutputPath,
} from "../harness/code-digest.ts";

const repoRoot = join(import.meta.dirname, "..");

function tempDir(prefix) {
	return mkdtempSync(join(tmpdir(), prefix));
}

function gitRepo() {
	const root = tempDir("code-digest-repo-");
	execFileSync("git", ["init", "-q"], { cwd: root });
	execFileSync("git", ["config", "user.email", "t@example.com"], { cwd: root });
	execFileSync("git", ["config", "user.name", "test"], { cwd: root });
	return root;
}

test("the digest of a scope changes when the content changes", () => {
	const root = tempDir("code-digest-scope-");
	writeFileSync(join(root, "a.ts"), "export const a = 1;\n");
	const before = codeDigestOfPaths(root, ["a.ts"]);
	writeFileSync(join(root, "a.ts"), "export const a = 2;\n");
	const after = codeDigestOfPaths(root, ["a.ts"]);
	assert.notEqual(before, after);
	rmSync(root, { recursive: true, force: true });
});

test("a relative path of the scope is relative to the root and not to the working directory", () => {
	const root = tempDir("code-digest-relative-");
	mkdirSync(join(root, "harness"), { recursive: true });
	writeFileSync(join(root, "harness", "x.ts"), "export const x = 1;\n");
	const outside = tempDir("code-digest-outside-");
	const previous = process.cwd();
	try {
		// The working directory is outside the root: the path of the
		// scope is resolved against the root, so the file is part of the
		// digest and not dropped.
		process.chdir(outside);
		const before = codeDigestOfPaths(root, ["harness/x.ts"]);
		const absolute = codeDigestOfPaths(root, [join(root, "harness", "x.ts")]);
		assert.equal(before, absolute, "the relative path names the same file");
		writeFileSync(join(root, "harness", "x.ts"), "export const x = 2;\n");
		const after = codeDigestOfPaths(root, ["harness/x.ts"]);
		assert.notEqual(before, after, "the edit of a nested file is seen");

		// The working directory is a subdirectory of the root: the path
		// of the scope is still resolved against the root.
		process.chdir(join(root, "harness"));
		const nested = codeDigestOfPaths(root, ["harness/x.ts"]);
		assert.equal(nested, after, "the nested working directory changes nothing");
	} finally {
		process.chdir(previous);
		rmSync(outside, { recursive: true, force: true });
		rmSync(root, { recursive: true, force: true });
	}
});

test("the digest of a scope does not depend on the order of the paths", () => {
	const root = tempDir("code-digest-order-");
	writeFileSync(join(root, "a.ts"), "a\n");
	writeFileSync(join(root, "b.ts"), "b\n");
	assert.equal(
		codeDigestOfPaths(root, ["a.ts", "b.ts"]),
		codeDigestOfPaths(root, ["b.ts", "a.ts"]),
	);
	rmSync(root, { recursive: true, force: true });
});

test("the build output is not part of the digest", () => {
	const root = tempDir("code-digest-dist-");
	writeFileSync(join(root, "a.ts"), "a\n");
	const before = codeDigestOfPaths(root, ["a.ts"]);
	mkdirSync(join(root, "dist"), { recursive: true });
	writeFileSync(join(root, "dist", "a.js"), "built\n");
	assert.equal(before, codeDigestOfPaths(root, ["a.ts", "dist/a.js"]));
	assert.equal(isBuildOutputPath("packages/x/dist/index.js"), true);
	assert.equal(isBuildOutputPath("packages/x/src/dist.ts"), false);
	rmSync(root, { recursive: true, force: true });
});

test("a file that is not there any more is part of the digest", () => {
	const root = tempDir("code-digest-missing-");
	const empty = codeDigestOfPaths(root, []);
	const missing = codeDigestOfPaths(root, ["gone.ts"]);
	assert.notEqual(empty, missing);
	assert.equal(hashOfFileContent(join(root, "gone.ts")), "missing");
	rmSync(root, { recursive: true, force: true });
});

test("the digest of the same entries is the digest of the scope", () => {
	assert.equal(
		digestOfScope([{ path: "b.ts", hash: "2" }, { path: "a.ts", hash: "1" }]),
		digestOfScope([{ path: "a.ts", hash: "1" }, { path: "b.ts", hash: "2" }]),
	);
});

test("the changed paths of a repository name the staged, the changed and the new files", () => {
	const root = gitRepo();
	writeFileSync(join(root, "tracked.ts"), "one\n");
	execFileSync("git", ["add", "tracked.ts"], { cwd: root });
	execFileSync("git", ["commit", "-qm", "first"], { cwd: root });
	writeFileSync(join(root, "tracked.ts"), "two\n");
	writeFileSync(join(root, "new.ts"), "new\n");
	mkdirSync(join(root, "ignored"), { recursive: true });
	writeFileSync(join(root, "ignored", "x.js"), "ignored\n");
	writeFileSync(join(root, ".gitignore"), "ignored/\n");
	execFileSync("git", ["add", ".gitignore"], { cwd: root });
	execFileSync("git", ["commit", "-qm", "ignore"], { cwd: root });
	const paths = changedPathsOfRepository(root);
	assert.ok(paths.includes("tracked.ts"), `the changed file is missing: ${paths.join(", ")}`);
	assert.ok(paths.includes("new.ts"), `the new file is missing: ${paths.join(", ")}`);
	assert.ok(
		!paths.some((path) => path.startsWith("ignored/")),
		`an ignored file is in the scope: ${paths.join(", ")}`,
	);
	rmSync(root, { recursive: true, force: true });
});

test("the ledger keeps the digest of the code and the files it was taken over", async () => {
	const { ValidationLedger, parseRunRecord } = await import(
		"../packages/jev-judge/dist/index.js"
	);
	const root = tempDir("code-digest-ledger-");
	const ledger = new ValidationLedger({ path: join(root, "runs.jsonl") });
	ledger.record({
		tier: "full",
		status: "passed",
		itemId: 7,
		codeDigest: "abc123",
		codeFiles: ["a.ts", "b.ts"],
	});
	const raw = readFileSync(join(root, "runs.jsonl"), "utf-8").trim();
	const record = parseRunRecord(raw);
	assert.equal(record?.codeDigest, "abc123");
	assert.deepEqual(record?.codeFiles, ["a.ts", "b.ts"]);
	assert.equal(ledger.latestFor(7, "full")?.codeDigest, "abc123");
	rmSync(root, { recursive: true, force: true });
});

test("the script records the digest of the code of the run", () => {
	const root = tempDir("code-digest-script-");
	const scope = join(root, "scope.ts");
	writeFileSync(scope, "export const x = 1;\n");
	const ledgerPath = join(root, "runs.jsonl");
	const candidatePath = join(root, "candidate.json");
	execFileSync(
		"bun",
		[
			join(repoRoot, "scripts", "validation-run.ts"),
			"--capture",
			"--workspace",
			root,
			"--code-path",
			scope,
			"--out",
			candidatePath,
		],
		{
			cwd: repoRoot,
			encoding: "utf8",
			env: { ...process.env, PI_VALIDATION_LEDGER: ledgerPath },
		},
	);
	execFileSync(
		"bun",
		[
			join(repoRoot, "scripts", "validation-run.ts"),
			"--item",
			"9",
			"--tier",
			"fast",
			"--status",
			"passed",
			"--workspace",
			root,
			"--candidate",
			candidatePath,
			"--session",
			"session-1",
			"--workflow",
			"workflow-1",
		],
		{
			cwd: repoRoot,
			encoding: "utf8",
			env: { ...process.env, PI_VALIDATION_LEDGER: ledgerPath },
		},
	);
	const raw = readFileSync(ledgerPath, "utf-8").trim();
	const record = JSON.parse(raw);
	assert.equal(record.itemId, 9);
	assert.equal(typeof record.codeDigest, "string");
	assert.ok(record.codeDigest.length === 64, "the digest is a sha256 of the scope");
	assert.deepEqual(record.codeFiles, ["scope.ts"], "the scope is named against the workspace");
	rmSync(root, { recursive: true, force: true });
});

test("the digest of a commit is the digest of the code that the commit carries", () => {
	const root = gitRepo();
	try {
		writeFileSync(join(root, "a.ts"), "export const a = 1;\n");
		execFileSync("git", ["add", "-A"], { cwd: root });
		execFileSync("git", ["commit", "-q", "-m", "first"], { cwd: root });
		const commit = execFileSync("git", ["rev-parse", "HEAD"], {
			cwd: root,
			encoding: "utf8",
		}).trim();
		const committed = codeDigestOfCommit(root, commit, ["a.ts"]);
		// The worktree holds another code than the commit: the digest of
		// the commit stays the digest of the committed code.
		writeFileSync(join(root, "a.ts"), "export const a = 2;\n");
		assert.equal(
			codeDigestOfCommit(root, commit, ["a.ts"]),
			committed,
			"the commit carries the code it was committed with",
		);
		assert.notEqual(
			codeDigestOfPaths(root, ["a.ts"]),
			committed,
			"the worktree holds another code",
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("a deletion compares equal on both sides of the comparison", () => {
	const root = gitRepo();
	try {
		writeFileSync(join(root, "a.ts"), "export const a = 1;\n");
		execFileSync("git", ["add", "-A"], { cwd: root });
		execFileSync("git", ["commit", "-q", "-m", "first"], { cwd: root });
		// The file is deleted and the deletion is committed: the code that
		// the validation measured is the code without the file.
		rmSync(join(root, "a.ts"));
		execFileSync("git", ["add", "-A"], { cwd: root });
		execFileSync("git", ["commit", "-q", "-m", "delete"], { cwd: root });
		const commit = execFileSync("git", ["rev-parse", "HEAD"], {
			cwd: root,
			encoding: "utf8",
		}).trim();
		assert.equal(
			codeDigestOfPaths(root, ["a.ts"]),
			codeDigestOfCommit(root, commit, ["a.ts"]),
			"the absence of a file is the same fact on both sides",
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("a revision that is not a commit has no digest", () => {
	const root = gitRepo();
	try {
		writeFileSync(join(root, "a.ts"), "export const a = 1;\n");
		execFileSync("git", ["add", "-A"], { cwd: root });
		execFileSync("git", ["commit", "-q", "-m", "first"], { cwd: root });
		const unknown = codeDigestOfCommit(root, "no-such-revision", ["a.ts"]);
		assert.equal(unknown, undefined, "the digest of a revision that is not there is unknown");
		assert.notEqual(
			unknown,
			codeDigestOfPaths(root, []),
			"an unknown digest is not the digest of an empty scope",
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("a file that is not text has the same digest in the worktree and in the commit", () => {
	const root = gitRepo();
	try {
		writeFileSync(join(root, "bin.dat"), Buffer.from([0xff, 0xfe, 0x00, 0x80, 0x41]));
		execFileSync("git", ["add", "-A"], { cwd: root });
		execFileSync("git", ["commit", "-q", "-m", "binary"], { cwd: root });
		const commit = execFileSync("git", ["rev-parse", "HEAD"], {
			cwd: root,
			encoding: "utf8",
		}).trim();
		assert.equal(
			codeDigestOfPaths(root, ["bin.dat"]),
			codeDigestOfCommit(root, commit, ["bin.dat"]),
			"the bytes of a file are read the same way on both sides",
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("the kind of the file is part of the digest", () => {
	const root = gitRepo();
	try {
		writeFileSync(join(root, "a.ts"), "export const a = 1;\n");
		execFileSync("git", ["add", "-A"], { cwd: root });
		execFileSync("git", ["commit", "-q", "-m", "first"], { cwd: root });
		const commit = execFileSync("git", ["rev-parse", "HEAD"], {
			cwd: root,
			encoding: "utf8",
		}).trim();
		chmodSync(join(root, "a.ts"), 0o755);
		assert.notEqual(
			codeDigestOfPaths(root, ["a.ts"]),
			codeDigestOfCommit(root, commit, ["a.ts"]),
			"a file that became executable carries another code",
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("the changed paths keep the name of the file as git names it", () => {
	const root = gitRepo();
	try {
		writeFileSync(join(root, " a file with a space.ts"), "x\n");
		writeFileSync(join(root, "a file with a trailing space.ts "), "x\n");
		writeFileSync(join(root, "..weird.ts"), "x\n");
		const paths = changedPathsOfRepository(root);
		assert.ok(
			paths.includes(" a file with a space.ts"),
			`the name of the file is not the name of git: ${paths.join(", ")}`,
		);
		assert.ok(
			paths.includes("a file with a trailing space.ts "),
			`the name of the file is not the name of git: ${paths.join(", ")}`,
		);
		assert.ok(
			paths.includes("..weird.ts"),
			`a file whose name begins with two dots is missing: ${paths.join(", ")}`,
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("a file whose name begins with two dots is part of the scope", () => {
	const root = tempDir("code-digest-dots-");
	try {
		writeFileSync(join(root, "..weird.ts"), "x\n");
		assert.notEqual(
			codeDigestOfPaths(root, ["..weird.ts"]),
			codeDigestOfPaths(root, []),
			"the file is part of the scope",
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("a root that is not a repository has no changed paths", () => {
	const root = tempDir("code-digest-norepo-");
	try {
		assert.throws(
			() => changedPathsOfRepository(root),
			"the scope of a change that cannot be read is not an empty scope",
		);
		assert.equal(
			codeDigestOfRepository(root),
			undefined,
			"the digest of a change that cannot be read is unknown",
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
