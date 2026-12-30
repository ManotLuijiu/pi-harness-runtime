/**
 * The classifier of the risk of a change.
 *
 * The owner decided on 2026-12-28: "Code decides, not MiniMax and not a
 * model." One hit is enough, a file that is on neither list is
 * dangerous, and the lists are read from `origin/develop`, never from the
 * change.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
	classifyChange,
	classifyRisk,
	isBuildOutputDir,
	isLockFile,
	linesOfPatch,
	numstatOf,
	parseRiskLists,
	reasonOfFile,
	riskListsAtRevision,
	TRUSTED_REF,
} from "../harness/agent-communication/review/risk.ts";

/**
 * The lists of the classifier of the repository.
 */
const LISTS = {
	maxChangedLines: 400,
	maxFiles: 15,
	lowRiskPaths: ["**/*.md", "test/**", "docs/**"],
	dangerousPaths: [
		"harness/agent-communication/review/**",
		"scripts/**",
		"AGENTS.md",
	],
	dangerousWords: ["auth", "token", "payment", "migration", "session"],
};

/**
 * A repository with a branch `origin/develop` that holds the lists.
 */
function repository() {
	const root = mkdtempSync(join(tmpdir(), "review-risk-repo-"));
	const git = (args) =>
		execFileSync("git", args, { cwd: root, encoding: "utf8" });
	git(["init", "-q"]);
	git(["config", "user.email", "review@example.com"]);
	git(["config", "user.name", "review test"]);
	const write = (path, content) => {
		const full = join(root, path);
		mkdirSync(dirname(full), { recursive: true });
		writeFileSync(full, content, "utf8");
	};
	write("harness/agent-communication/review/risk-lists.json", JSON.stringify(LISTS, null, 2));
	write("harness/agent-communication/review/risk.ts", "// the classifier\n");
	write("README.md", "# the project\n");
	git(["add", "-A"]);
	git(["commit", "-q", "-m", "base"]);
	// The branch of the trusted lists: the remote-tracking branch is the
	// trusted one, and a local branch of the same name may not supply
	// the rules.
	const base = git(["rev-parse", "HEAD"]).trim();
	git(["update-ref", "refs/remotes/origin/develop", base]);
	return { root, git, write, base };
}

test("a documentation change is low risk", () => {
	const verdict = classifyRisk(
		[{ path: "README.md", status: "modified", added: 2, removed: 1 }],
		LISTS,
	);
	assert.equal(verdict.dangerous, false);
	assert.deepEqual(verdict.reasons, []);
});

test("a file that is on neither list is dangerous", () => {
	const verdict = classifyRisk(
		[{ path: "src/app.ts", status: "modified", added: 2, removed: 1 }],
		LISTS,
	);
	assert.equal(verdict.dangerous, true);
	assert.equal(verdict.file, "src/app.ts");
	assert.match(verdict.reasons[0], /cannot classify/);
});

test("the rules of the review and the words of a path are dangerous", () => {
	const gate = classifyRisk(
		[{ path: "harness/agent-communication/review/gate.ts", added: 1, removed: 0 }],
		LISTS,
	);
	assert.equal(gate.dangerous, true);
	assert.match(gate.reasons[0], /rules of the review/);
	const auth = classifyRisk([{ path: "src/auth/login.ts", added: 1, removed: 0 }], LISTS);
	assert.equal(auth.dangerous, true);
	assert.match(auth.reasons[0], /"auth"/);
	const payment = classifyRisk([{ path: "src/payment.ts", added: 1, removed: 0 }], LISTS);
	assert.equal(payment.dangerous, true);
});

test("a large change is dangerous, without the build output and the lock files", () => {
	const files = [];
	for (let index = 0; index < 16; index += 1) {
		files.push({ path: `docs/page-${index}.md`, added: 1, removed: 0 });
	}
	const many = classifyRisk(files, LISTS);
	assert.equal(many.dangerous, true);
	assert.match(many.reasons.join(" "), /large/);
	const lines = classifyRisk(
		[{ path: "docs/page.md", added: 401, removed: 0 }],
		LISTS,
	);
	assert.equal(lines.dangerous, true);
	assert.match(lines.reasons.join(" "), /large/);
	// The build output and the lock files do not count for the size.
	const withBuild = classifyRisk(
		[
			...files,
			{ path: "dist/app.js", added: 5000, removed: 0 },
			{ path: "bun.lock", added: 5000, removed: 0 },
		],
		LISTS,
	);
	assert.equal(withBuild.dangerous, true, "the 16 files are still many");
	assert.equal(withBuild.files, 16, "the build output does not count");
	assert.equal(withBuild.lines, 16, "the build output does not count");
});

test("a test that is removed, skipped or weakened is dangerous", () => {
	const removed = classifyRisk(
		[{ path: "test/app.test.ts", status: "deleted", removed: 20, added: 0 }],
		LISTS,
	);
	assert.equal(removed.dangerous, true);
	assert.match(removed.reasons[0], /weakens a test/);
	const skipped = classifyRisk(
		[
			{
				path: "test/app.test.ts",
				added: 2,
				removed: 0,
				linesKnown: true,
				addedLines: ["test.skip('the value', () => {});"],
			},
		],
		LISTS,
	);
	assert.equal(skipped.dangerous, true);
	const weakened = classifyRisk(
		[
			{
				path: "test/app.test.ts",
				removed: 1,
				added: 0,
				linesKnown: true,
				removedLines: ["\texpect(value).toBe(1);"],
			},
		],
		LISTS,
	);
	assert.equal(weakened.dangerous, true);
	const untouched = classifyRisk(
		[
			{
				path: "test/app.test.ts",
				added: 3,
				removed: 0,
				linesKnown: true,
				addedLines: ["test('the value', () => {});"],
			},
		],
		LISTS,
	);
	assert.equal(untouched.dangerous, false, "a test that is added is not a weakening");
});

test("the lists are read from origin/develop and not from the change", () => {
	const repo = repository();
	try {
		// The change writes the lists so that its own file looks low risk.
		repo.write(
			"harness/agent-communication/review/risk-lists.json",
			JSON.stringify({ ...LISTS, lowRiskPaths: ["**/*"] }, null, 2),
		);
		repo.write("src/app.ts", "export const value = 1;\n");
		// The lists of origin/develop are the trusted ones.
		const lists = riskListsAtRevision(repo.root, TRUSTED_REF);
		assert.ok(lists);
		assert.deepEqual(lists.lowRiskPaths, LISTS.lowRiskPaths);
		// The change is classified with the trusted lists: its own file
		// is dangerous.
		const withTrustedLists = classifyRisk(
			[{ path: "src/app.ts", added: 1 }],
			lists,
		);
		assert.equal(withTrustedLists.dangerous, true);
		assert.match(withTrustedLists.reasons.join(" "), /cannot classify/);
		// The machine reads the lists of origin/develop and not the ones
		// of the change: the change of the lists makes the rules unknown,
		// and an unknown change is dangerous.
		const verdict = classifyChange(
			repo.root,
			[{ path: "src/app.ts", added: 1, removed: 0 }],
			TRUSTED_REF,
			{ runningClassifier: join(repo.root, "harness/agent-communication/review/risk.ts") },
		);
		assert.equal(verdict.dangerous, true);
		assert.match(verdict.reasons.join(" "), /differs from/);
		// The change of the lists itself is dangerous: the rules of the
		// review are a dangerous path.
		const listsChange = classifyRisk(
			[
				{
					path: "harness/agent-communication/review/risk-lists.json",
					added: 3,
				},
			],
			lists,
		);
		assert.equal(listsChange.dangerous, true);
		assert.match(listsChange.reasons.join(" "), /rules of the review/);
	} finally {
		rmSync(repo.root, { recursive: true, force: true });
	}
});

test("a classifier that differs from origin/develop makes the change unknown", () => {
	const repo = repository();
	try {
		repo.write(
			"harness/agent-communication/review/risk.ts",
			"// a classifier that was changed by the change\n",
		);
		const verdict = classifyChange(
			repo.root,
			[{ path: "README.md", added: 1, removed: 0 }],
			TRUSTED_REF,
			{ runningClassifier: join(repo.root, "harness/agent-communication/review/risk.ts") },
		);
		assert.equal(verdict.dangerous, true);
		assert.match(verdict.reasons.join(" "), /differs from/);
	} finally {
		rmSync(repo.root, { recursive: true, force: true });
	}
});

test("lists that cannot be read make the change unknown and dangerous", () => {
	const repo = repository();
	try {
		repo.git(["update-ref", "-d", "refs/remotes/origin/develop"]);
		const verdict = classifyChange(
			repo.root,
			[{ path: "README.md", added: 1, removed: 0 }],
			TRUSTED_REF,
			{ runningClassifier: join(repo.root, "harness/agent-communication/review/risk.ts") },
		);
		assert.equal(verdict.dangerous, true);
		assert.match(verdict.reasons.join(" "), /cannot be read/);
	} finally {
		rmSync(repo.root, { recursive: true, force: true });
	}
});

test("the lists of a file that cannot be read have no rules", () => {
	assert.throws(() => parseRiskLists("not json"));
	const lists = parseRiskLists("{}");
	assert.equal(lists.maxChangedLines, 400);
	assert.equal(lists.maxFiles, 15);
	assert.deepEqual(lists.lowRiskPaths, []);
});

test("a lock file and the build output are dangerous, and they do not count for the size", () => {
	// The lock file is a dependency of the machine: the plan counts a
	// change without it, and it is dangerous anyway.
	const lock = classifyRisk([{ path: "bun.lock", added: 400 }], LISTS);
	assert.equal(lock.dangerous, true);
	assert.match(lock.reasons.join(" "), /lock file/);
	assert.equal(lock.files, 0, "the lock file does not count for the size");
	assert.equal(lock.lines, 0, "the lock file does not count for the size");
	// The same for a lock file in a package.
	const nested = classifyRisk([{ path: "packages/x/bun.lock", added: 5 }], LISTS);
	assert.equal(nested.dangerous, true);
	assert.match(nested.reasons.join(" "), /lock file/);
	// The build output runs in production: it is dangerous as well.
	const dist = classifyRisk(
		[{ path: "packages/write-review/dist/index.js", added: 3 }],
		LISTS,
	);
	assert.equal(dist.dangerous, true);
	assert.match(dist.reasons.join(" "), /build output/);
	assert.equal(dist.files, 0, "the build output does not count for the size");
	assert.equal(dist.lines, 0, "the build output does not count for the size");
});

test("the rules see every file, and not only the counted ones", () => {
	// The file is on the list of the dangerous paths, and it is build
	// output as well: the rule of the path is not skipped because the
	// file does not count for the size.
	const reason = reasonOfFile(
		{ path: "packages/write-review/dist/index.js", added: 1 },
		LISTS,
	);
	assert.ok(reason, "the rule of the path runs");
	// The build output of a package that is not on the list is still
	// dangerous: the rules of the low risk do not cover it.
	const other = reasonOfFile({ path: "packages/other/dist/index.js", added: 1 }, LISTS);
	assert.ok(other, "the build output is dangerous");
	assert.match(other, /build output/);
	// A file that is neither low risk nor dangerous is unknown.
	const unknown = reasonOfFile({ path: "src/app.ts", added: 1 }, LISTS);
	assert.match(unknown ?? "", /cannot classify/);
	// A documentation file is low risk.
	assert.equal(reasonOfFile({ path: "docs/page.md", added: 1 }, LISTS), undefined);
	assert.equal(isLockFile("bun.lock"), true);
	assert.equal(isLockFile("packages/x/bun.lock"), true);
	assert.equal(isLockFile("src/app.ts"), false);
	assert.equal(isBuildOutputDir("packages/x/dist/index.js"), true);
	assert.equal(isBuildOutputDir("src/dist.ts"), false);
});

test("a change without a file is unknown, and an unknown change is dangerous", () => {
	const verdict = classifyRisk([], LISTS);
	assert.equal(verdict.dangerous, true);
	assert.match(verdict.reasons.join(" "), /no file/);
});

test("the lists of the repository name the dependency manifests and the nested rules files", () => {
	// The lists of the machine: a dependency manifest and a nested rules
	// file are dangerous, even though the low risk patterns of the texts
	// and of the documents would cover them.
	const text = readFileSync(
		new URL("../harness/agent-communication/review/risk-lists.json", import.meta.url),
		"utf8",
	);
	const lists = parseRiskLists(text);
	const requirements = classifyRisk([{ path: "requirements.txt", added: 1 }], lists);
	assert.equal(requirements.dangerous, true);
	assert.match(requirements.reasons.join(" "), /rules of the review/);
	const nested = classifyRisk([{ path: "packages/x/AGENTS.md", added: 1 }], lists);
	assert.equal(nested.dangerous, true);
	assert.match(nested.reasons.join(" "), /rules of the review/);
	const rules = classifyRisk([{ path: "packages/x/RULES.md", added: 1 }], lists);
	assert.equal(rules.dangerous, true);
	const textFile = classifyRisk([{ path: "docs/notes.txt", added: 1, removed: 0 }], lists);
	assert.equal(textFile.dangerous, false, "a text of the documentation is low risk");
});

test("a test whose lines nobody read is dangerous", () => {
	// The change touches a test and the evidence of the change is not
	// known: the change may weaken the test without a word of it.
	const verdict = classifyRisk(
		[{ path: "test/app.test.ts", added: 1, removed: 0 }],
		LISTS,
	);
	assert.equal(verdict.dangerous, true);
	assert.match(verdict.reasons.join(" "), /lines of the change are not known/);
});

test("the ways of skipping a test of the repository are dangerous", () => {
	// The runner of the repository knows several ways of skipping a
	// test: the alias `t`, the option of node:test, and the disabled
	// name of the test.
	for (const line of [
		"t.skip('the value', () => {});",
		"test('the value', { skip: true }, () => {});",
		"xit('the value', () => {});",
		"describe.only('the value', () => {});",
	]) {
		const verdict = classifyRisk(
			[
				{
					path: "test/app.test.ts",
					added: 1,
					removed: 0,
					linesKnown: true,
					addedLines: [line],
				},
			],
			LISTS,
		);
		assert.equal(verdict.dangerous, true, `${line} is a weakening`);
		assert.match(verdict.reasons.join(" "), /weakens a test/);
	}
});

test("the size of a change that nobody read is unknown", () => {
	// The counts of the lines are the facts of the change: a file
	// without them is a file whose size nobody read.
	const verdict = classifyRisk([{ path: "README.md", added: 1 }], LISTS);
	assert.equal(verdict.dangerous, true);
	assert.match(verdict.reasons.join(" "), /size of the change is not known/);
});

test("a local branch named origin/develop does not supply the lists", () => {
	const repo = repository();
	try {
		// The machine writes a local branch whose lists cover every
		// file: a branch of the machine may not supply the rules.
		repo.write(
			"harness/agent-communication/review/risk-lists.json",
			JSON.stringify({ ...LISTS, lowRiskPaths: ["**/*"] }, null, 2),
		);
		repo.git(["add", "-A"]);
		repo.git(["commit", "-q", "-m", "the lists of the machine"]);
		repo.git(["branch", "origin/develop"]);
		// The trusted lists are the ones of the remote-tracking branch.
		const trusted = riskListsAtRevision(repo.root, TRUSTED_REF);
		assert.ok(trusted);
		assert.deepEqual(trusted.lowRiskPaths, LISTS.lowRiskPaths);
		// The local branch does supply other lists: the name alone is
		// not enough, and the trusted ref names the remote-tracking
		// branch.
		const local = riskListsAtRevision(repo.root, "origin/develop");
		assert.ok(local);
		assert.deepEqual(local.lowRiskPaths, ["**/*"]);
	} finally {
		rmSync(repo.root, { recursive: true, force: true });
	}
});

test("a classifier that runs from another copy makes the change unknown", () => {
	const repo = repository();
	try {
		// The classifier that runs is not the file of the workspace: a
		// harness that runs another copy executes rules that nobody
		// checked.
		const verdict = classifyChange(
			repo.root,
			[{ path: "README.md", added: 1, removed: 0 }],
			TRUSTED_REF,
			{ runningClassifier: "/somewhere/else/harness/risk.ts" },
		);
		assert.equal(verdict.dangerous, true);
		assert.match(verdict.reasons.join(" "), /differs from/);
	} finally {
		rmSync(repo.root, { recursive: true, force: true });
	}
});

test("the lines of a patch are the lines of the change", () => {
	const patch = [
		"diff --git a/test/app.test.ts b/test/app.test.ts",
		"--- a/test/app.test.ts",
		"+++ b/test/app.test.ts",
		"@@ -1,2 +1,2 @@",
		"-\ttest('the old value', () => {});",
		"+\ttest('the new value', () => {});",
		"+\t// a line that starts with a plus",
		"",
	].join("\n");
	const lines = linesOfPatch(patch);
	assert.deepEqual(lines.removed, ["\ttest('the old value', () => {});"]);
	assert.deepEqual(lines.added, [
		"\ttest('the new value', () => {});",
		"\t// a line that starts with a plus",
	]);
});

test("the counts of a change are read from the candidate diff", () => {
	const repo = repository();
	try {
		repo.write("README.md", "# the project\n\nA second line.\n");
		repo.git(["add", "-A"]);
		repo.git(["commit", "-q", "-m", "the change"]);
		const counts = numstatOf(repo.root, repo.base, ["README.md"]);
		assert.equal(counts.get("README.md")?.added, 2);
		assert.equal(counts.get("README.md")?.removed, 0);
		// A file that is not in the diff has no counts.
		assert.equal(counts.get("docs/page.md"), undefined);
	} finally {
		rmSync(repo.root, { recursive: true, force: true });
	}
});
