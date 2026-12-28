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
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
	classifyChange,
	classifyRisk,
	parseRiskLists,
	riskListsAtRevision,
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
	// The branch of the trusted lists.
	git(["branch", "origin/develop"]);
	return { root, git, write };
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
		[{ path: "harness/agent-communication/review/gate.ts", added: 1 }],
		LISTS,
	);
	assert.equal(gate.dangerous, true);
	assert.match(gate.reasons[0], /rules of the review/);
	const auth = classifyRisk([{ path: "src/auth/login.ts", added: 1 }], LISTS);
	assert.equal(auth.dangerous, true);
	assert.match(auth.reasons[0], /"auth"/);
	const payment = classifyRisk([{ path: "src/payment.ts", added: 1 }], LISTS);
	assert.equal(payment.dangerous, true);
});

test("a large change is dangerous, without the build output and the lock files", () => {
	const files = [];
	for (let index = 0; index < 16; index += 1) {
		files.push({ path: `docs/page-${index}.md`, added: 1 });
	}
	const many = classifyRisk(files, LISTS);
	assert.equal(many.dangerous, true);
	assert.match(many.reasons.join(" "), /large/);
	const lines = classifyRisk(
		[{ path: "docs/page.md", added: 401 }],
		LISTS,
	);
	assert.equal(lines.dangerous, true);
	assert.match(lines.reasons.join(" "), /large/);
	// The build output and the lock files do not count for the size.
	const withBuild = classifyRisk(
		[
			...files,
			{ path: "dist/app.js", added: 5000 },
			{ path: "bun.lock", added: 5000 },
		],
		LISTS,
	);
	assert.equal(withBuild.dangerous, true, "the 16 files are still many");
	assert.equal(withBuild.files, 16, "the build output does not count");
	assert.equal(withBuild.lines, 16, "the build output does not count");
});

test("a test that is removed, skipped or weakened is dangerous", () => {
	const removed = classifyRisk(
		[{ path: "test/app.test.ts", status: "deleted", removed: 20 }],
		LISTS,
	);
	assert.equal(removed.dangerous, true);
	assert.match(removed.reasons[0], /weakens a test/);
	const skipped = classifyRisk(
		[
			{
				path: "test/app.test.ts",
				added: 2,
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
				removedLines: ["\texpect(value).toBe(1);"],
			},
		],
		LISTS,
	);
	assert.equal(weakened.dangerous, true);
	const untouched = classifyRisk(
		[{ path: "test/app.test.ts", added: 3, addedLines: ["test('the value', () => {});"] }],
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
		const lists = riskListsAtRevision(repo.root, "origin/develop");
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
			[{ path: "src/app.ts", added: 1 }],
			"origin/develop",
		);
		assert.equal(verdict.dangerous, true);
		assert.match(verdict.reasons.join(" "), /differs from origin\/develop/);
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
			[{ path: "README.md", added: 1 }],
			"origin/develop",
		);
		assert.equal(verdict.dangerous, true);
		assert.match(verdict.reasons.join(" "), /differs from origin\/develop/);
	} finally {
		rmSync(repo.root, { recursive: true, force: true });
	}
});

test("lists that cannot be read make the change unknown and dangerous", () => {
	const repo = repository();
	try {
		repo.git(["branch", "-D", "origin/develop"]);
		const verdict = classifyChange(
			repo.root,
			[{ path: "README.md", added: 1 }],
			"origin/develop",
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
