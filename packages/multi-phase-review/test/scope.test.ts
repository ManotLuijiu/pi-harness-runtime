/**
 * The review scope.
 *
 * The scope is the diff of the task, never the whole repository. A workspace
 * without Git has no honest scope, so nothing is reviewed.
 */

import { describe, it, expect } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	ABSENT_STATE,
	captureBaseline,
	chunkScope,
	collectScope,
	countModules,
	currentRevision,
	isGitRepository,
	isReviewablePath,
	moduleKey,
	parseNumstat,
	shouldChunkScope,
} from "../src/scope.js";
import { withPlainTempDir, withTempDir } from "./helpers.js";

function git(root: string, ...args: string[]): void {
	// The ambient Git configuration must not decide whether the fixture works:
	// a global identity, a signing key or a hook would break the commit.
	try {
		execFileSync(
			"git",
			[
				"-c",
				"user.email=test@example.com",
				"-c",
				"user.name=Test",
				"-c",
				"commit.gpgsign=false",
				"-c",
				"core.hooksPath=/dev/null",
				...args,
			],
			{ cwd: root, stdio: "pipe" },
		);
	} catch (error) {
		const detail = error as { stderr?: Buffer; status?: number; signal?: string; message?: string };
		const stderr = detail.stderr?.toString() ?? "";
		throw new Error(
			`git ${args.join(" ")} failed in ${root}: status=${detail.status} signal=${detail.signal} message=${detail.message} stderr=${stderr}`,
		);
	}
}

/** A fresh Git repository with one commit. */
function withRepository(body: (root: string) => void): void {
	withTempDir("scope", (root) => {
		git(root, "init", "-q");
		body(root);
	});
}

describe("isReviewablePath", () => {
	it("keeps the source files", () => {
		expect(isReviewablePath("packages/notification/src/index.ts")).toBe(true);
		expect(isReviewablePath("index.ts")).toBe(true);
	});

	it("drops the build output", () => {
		expect(isReviewablePath("dist/index.js")).toBe(false);
		expect(isReviewablePath("node_modules/x/index.js")).toBe(false);
		expect(isReviewablePath("coverage/lcov.info")).toBe(false);
	});

	it("drops the build output of a nested module", () => {
		expect(isReviewablePath("packages/foo/dist/index.js")).toBe(false);
		expect(isReviewablePath("apps/x/coverage/lcov.info")).toBe(false);
		expect(isReviewablePath("services/x/vendor/lib.js")).toBe(false);
		expect(isReviewablePath("packages/foo/node_modules/x/index.js")).toBe(false);
	});
});

describe("moduleKey", () => {
	it("names the module of a file", () => {
		expect(moduleKey("packages/notification/src/index.ts")).toBe("packages/notification");
		expect(moduleKey("harness/wiki-integration.ts")).toBe("harness");
		expect(moduleKey("index.ts")).toBe("root");
	});
});

describe("collectScope", () => {
	it("reads the diff since the start revision", () => {
		withRepository((root) => {
			mkdirSync(join(root, "packages", "notification"), { recursive: true });
			writeFileSync(join(root, "packages", "notification", "index.ts"), "export const a = 1;\n");
			git(root, "add", "-A");
			git(root, "commit", "-qm", "base");
			const start = currentRevision(root);
			expect(start).toBeTruthy();

			writeFileSync(join(root, "packages", "notification", "index.ts"), "export const a = 2;\n");
			writeFileSync(join(root, "packages", "notification", "new.ts"), "export const b = 1;\n");

			const scope = collectScope(root, start);
			expect(scope.detected).toBe(true);
			expect(scope.files).toContain("packages/notification/index.ts");
			expect(scope.files).toContain("packages/notification/new.ts");
			expect(scope.metrics.files).toBe(2);
			expect(scope.metrics.modules).toBe(1);
		});
	});

	it("reads a name with a character outside the ASCII range", () => {
		withRepository((root) => {
			mkdirSync(join(root, "packages", "notification"), { recursive: true });
			writeFileSync(join(root, "packages", "notification", "index.ts"), "export const a = 1;\n");
			git(root, "add", "-A");
			git(root, "commit", "-qm", "base");
			const start = currentRevision(root);

			// Git quotes the name of a file that holds a character outside
			// the ASCII range, and a quoted name is not the name of the
			// file: the file would be missing from the scope.
			const name = "packages/notification/café.ts";
			writeFileSync(join(root, name), "export const c = 1;\n");
			writeFileSync(join(root, "packages", "notification", "naïve.ts"), "export const n = 1;\n");

			const scope = collectScope(root, start);
			expect(scope.files).toContain(name);
			expect(scope.files).toContain("packages/notification/naïve.ts");
		});
	});

	it("ignores the build output", () => {
		withRepository((root) => {
			mkdirSync(join(root, "dist"), { recursive: true });
			writeFileSync(join(root, "dist", "index.js"), "built\n");
			git(root, "add", "-A");
			git(root, "commit", "-qm", "base");
			const start = currentRevision(root);
			writeFileSync(join(root, "dist", "index.js"), "built again\n");

			const scope = collectScope(root, start);
			expect(scope.files).not.toContain("dist/index.js");
		});
	});

	it("reports no scope without Git", () => {
		withPlainTempDir("plain", (plain) => {
			expect(isGitRepository(plain)).toBe(false);
			const scope = collectScope(plain, null);
			expect(scope.detected).toBe(false);
			expect(scope.files).toEqual([]);
		});
	});

	it("reports no scope when the start revision is gone", () => {
		withRepository((root) => {
			// A missing baseline would silently reduce the scope to the last
			// commit, so the scope is empty instead of incomplete.
			const scope = collectScope(root, "0000000000000000000000000000000000000000");
			expect(scope.detected).toBe(false);
			expect(scope.files).toEqual([]);
			expect(scope.reason).toMatch(/does not exist/);
		});
	});
});

describe("collectScope against the snapshot of the task", () => {
	/** A repository with one committed file. */
	function withFeature(body: (root: string) => void): void {
		withRepository((root) => {
			mkdirSync(join(root, "packages", "app"), { recursive: true });
			writeFileSync(join(root, "packages", "app", "feature.ts"), "export const x = 1;\n");
			git(root, "add", "-A");
			git(root, "commit", "-qm", "base");
			body(root);
		});
	}

	it("keeps a file that the task restored to the committed content", () => {
		withFeature((root) => {
			// The work before the task leaves the file changed.
			writeFileSync(join(root, "packages", "app", "feature.ts"), "export const x = 2;\n");
			const baseline = captureBaseline(root);
			expect(baseline.dirty["packages/app/feature.ts"]).toBeTruthy();

			// The task restores the file to the committed content: the diff
			// against the revision shows nothing, but the task changed the
			// file.
			writeFileSync(join(root, "packages", "app", "feature.ts"), "export const x = 1;\n");

			const scope = collectScope(root, baseline.revision, baseline.dirty);
			expect(scope.files).toContain("packages/app/feature.ts");
			expect(scope.metrics.changedLines).toBeGreaterThan(0);
		});
	});

	it("keeps a file that the task deleted", () => {
		withFeature((root) => {
			// The work before the task leaves a new file behind.
			writeFileSync(join(root, "packages", "app", "new.ts"), "export const y = 1;\n");
			const baseline = captureBaseline(root);
			expect(baseline.dirty["packages/app/new.ts"]).toBeTruthy();

			// The task deletes the file: it is gone, so it is not untracked
			// any more, but the task changed it.
			rmSync(join(root, "packages", "app", "new.ts"));

			const scope = collectScope(root, baseline.revision, baseline.dirty);
			expect(scope.files).toContain("packages/app/new.ts");
			expect(scope.deletedFiles).toContain("packages/app/new.ts");
			expect(scope.metrics.changedLines).toBeGreaterThan(0);
		});
	});

	it("keeps a file that the task changed further", () => {
		withFeature((root) => {
			writeFileSync(join(root, "packages", "app", "feature.ts"), "export const x = 2;\n");
			const baseline = captureBaseline(root);

			writeFileSync(join(root, "packages", "app", "feature.ts"), "export const x = 3;\n");

			const scope = collectScope(root, baseline.revision, baseline.dirty);
			expect(scope.files).toContain("packages/app/feature.ts");
		});
	});

	it("drops a file that the task did not change", () => {
		withFeature((root) => {
			// The work before the task leaves the file changed, and the task
			// does not touch it: it is not the work of this task.
			writeFileSync(join(root, "packages", "app", "feature.ts"), "export const x = 2;\n");
			const baseline = captureBaseline(root);

			const scope = collectScope(root, baseline.revision, baseline.dirty);
			expect(scope.files).not.toContain("packages/app/feature.ts");
		});
	});

	it("drops the committed work of the previous task", () => {
		withFeature((root) => {
			// The previous task committed its work, so the baseline of this
			// task starts after it.
			writeFileSync(join(root, "packages", "app", "feature.ts"), "export const x = 2;\n");
			git(root, "add", "-A");
			git(root, "commit", "-qm", "the previous task");
			const baseline = captureBaseline(root);

			const scope = collectScope(root, baseline.revision, baseline.dirty);
			expect(scope.files).not.toContain("packages/app/feature.ts");
		});
	});

	it("shows the change of the task against the snapshot", () => {
		withFeature((root) => {
			writeFileSync(join(root, "packages", "app", "feature.ts"), "export const x = 2;\n");
			const baseline = captureBaseline(root);
			writeFileSync(join(root, "packages", "app", "feature.ts"), "export const x = 1;\n");

			const scope = collectScope(root, baseline.revision, baseline.dirty);
			const evidence = scope.evidence?.["packages/app/feature.ts"] ?? "";
			expect(evidence).toContain("git diff");
			expect(evidence).toContain(baseline.dirty["packages/app/feature.ts"] ?? "");
		});
	});
});

describe("the truth of the scope", () => {
	/** A repository with one committed file. */
	function withFeature(body: (root: string) => void): void {
		withRepository((root) => {
			mkdirSync(join(root, "packages", "app"), { recursive: true });
			writeFileSync(join(root, "packages", "app", "feature.ts"), "export const x = 1;\n");
			git(root, "add", "-A");
			git(root, "commit", "-qm", "base");
			body(root);
		});
	}

	/**
	 * Run the evidence of a file and return what the reviewer would see.
	 *
	 * The command is a Git invocation with an optional comment at its end,
	 * so the comment is cut and the arguments are run in the workspace.
	 */
	function runEvidence(root: string, command: string): string {
		const args = command
			.split("#")[0]
			.trim()
			.split(/\s+/)
			.filter(Boolean);
		if (args.length === 0) return "";
		const result = spawnSync(args[0] as string, args.slice(1), {
			cwd: root,
			encoding: "utf8",
		});
		return result.stdout ?? "";
	}

	it("does not declare an ordinary tracked modification as deleted", () => {
		withFeature((root) => {
			const baseline = captureBaseline(root);
			writeFileSync(join(root, "packages", "app", "feature.ts"), "export const x = 2;\n");

			const scope = collectScope(root, baseline.revision, baseline.dirty);
			expect(scope.files).toContain("packages/app/feature.ts");
			expect(scope.deletedFiles ?? []).not.toContain("packages/app/feature.ts");
		});
	});

	it("does not declare a new file as deleted", () => {
		withFeature((root) => {
			const baseline = captureBaseline(root);
			writeFileSync(join(root, "packages", "app", "new.ts"), "export const y = 1;\n");

			const scope = collectScope(root, baseline.revision, baseline.dirty);
			expect(scope.files).toContain("packages/app/new.ts");
			expect(scope.deletedFiles ?? []).not.toContain("packages/app/new.ts");
		});
	});

	it("shows the patch of an ordinary tracked modification", () => {
		withFeature((root) => {
			const baseline = captureBaseline(root);
			writeFileSync(join(root, "packages", "app", "feature.ts"), "export const x = 2;\n");

			const scope = collectScope(root, baseline.revision, baseline.dirty);
			const shown = runEvidence(root, scope.evidence?.["packages/app/feature.ts"] ?? "");
			expect(shown).toContain("export const x = 2;");
			expect(shown).toContain("export const x = 1;");
		});
	});

	it("shows the content of a new file", () => {
		withFeature((root) => {
			const baseline = captureBaseline(root);
			writeFileSync(join(root, "packages", "app", "new.ts"), "export const y = 1;\n");

			const scope = collectScope(root, baseline.revision, baseline.dirty);
			const shown = runEvidence(root, scope.evidence?.["packages/app/new.ts"] ?? "");
			expect(shown).toContain("export const y = 1;");
		});
	});

	it("shows the content of a file that the task deleted", () => {
		withFeature((root) => {
			const baseline = captureBaseline(root);
			rmSync(join(root, "packages", "app", "feature.ts"));

			const scope = collectScope(root, baseline.revision, baseline.dirty);
			expect(scope.files).toContain("packages/app/feature.ts");
			expect(scope.deletedFiles ?? []).toContain("packages/app/feature.ts");
			const shown = runEvidence(root, scope.evidence?.["packages/app/feature.ts"] ?? "");
			expect(shown).toContain("export const x = 1;");
		});
	});

	it("covers both paths of a rename", () => {
		withFeature((root) => {
			const baseline = captureBaseline(root);
			git(root, "mv", "packages/app/feature.ts", "packages/app/renamed.ts");

			const scope = collectScope(root, baseline.revision, baseline.dirty);
			expect(scope.files).toContain("packages/app/renamed.ts");
			expect(scope.files).toContain("packages/app/feature.ts");
			expect(scope.deletedFiles ?? []).toContain("packages/app/feature.ts");
			const shown = runEvidence(root, scope.evidence?.["packages/app/renamed.ts"] ?? "");
			expect(shown).toContain("export const x = 1;");
		});
	});

	it("shows only the change of the task for a file that was already changed", () => {
		withFeature((root) => {
			// The work before the task leaves the file changed.
			writeFileSync(join(root, "packages", "app", "feature.ts"), "export const x = 2;\n");
			const baseline = captureBaseline(root);

			// The task changes the file further: the patch shows the change
			// of the task, not the whole history of the file.
			writeFileSync(join(root, "packages", "app", "feature.ts"), "export const x = 3;\n");

			const scope = collectScope(root, baseline.revision, baseline.dirty);
			const shown = runEvidence(root, scope.evidence?.["packages/app/feature.ts"] ?? "");
			expect(shown).toContain("export const x = 3;");
			expect(shown).toContain("export const x = 2;");
			expect(shown).not.toContain("export const x = 1;");
		});
	});

	it("counts the lines of a new file", () => {
		withFeature((root) => {
			const baseline = captureBaseline(root);
			writeFileSync(join(root, "packages", "app", "new.ts"), "export const y = 1;\n");

			const scope = collectScope(root, baseline.revision, baseline.dirty);
			expect(scope.metrics.changedLines).toBeGreaterThan(0);
		});
	});

	it("keeps the file that was already gone when the task started", () => {
		withFeature((root) => {
			// The work before the task deletes the file.
			rmSync(join(root, "packages", "app", "feature.ts"));
			const baseline = captureBaseline(root);
			// The baseline keeps the path of the file that was already gone:
			// a file that cannot be hashed is not a file that is unknown.
			expect(baseline.dirty["packages/app/feature.ts"]).toBe(ABSENT_STATE);

			// The task restores the file to the committed content: there is
			// no diff, the file is not untracked and the baseline knows the
			// path, so the task added it.
			writeFileSync(join(root, "packages", "app", "feature.ts"), "export const x = 1;\n");

			const scope = collectScope(root, baseline.revision, baseline.dirty);
			expect(scope.files).toContain("packages/app/feature.ts");
			expect(scope.deletedFiles ?? []).not.toContain("packages/app/feature.ts");
			expect(scope.metrics.changedLines).toBeGreaterThan(0);
			const shown = runEvidence(root, scope.evidence?.["packages/app/feature.ts"] ?? "");
			expect(shown).toContain("export const x = 1;");
		});
	});

	it("drops a file that was already gone and stays gone", () => {
		withFeature((root) => {
			rmSync(join(root, "packages", "app", "feature.ts"));
			const baseline = captureBaseline(root);

			const scope = collectScope(root, baseline.revision, baseline.dirty);
			expect(scope.files).not.toContain("packages/app/feature.ts");
		});
	});
});

describe("parseNumstat", () => {
	it("adds the changed lines", () => {
		expect(parseNumstat("3\t1\tindex.ts\n0\t0\tother.ts\n")).toBe(4);
	});
});
describe("chunkScope", () => {
	it("splits the scope by module", () => {
		const chunks = chunkScope([
			"packages/notification/src/a.ts",
			"packages/notification/src/b.ts",
			"packages/jev-judge/src/c.ts",
		]);
		expect(chunks).toHaveLength(2);
		expect(chunks[0]?.id).toBe("chunk-1");
		expect(chunks.map((chunk) => chunk.files.length)).toEqual([2, 1]);
	});

	it("splits a big module into several chunks", () => {
		const files = Array.from({ length: 7 }, (_, index) => `packages/x/src/file-${index}.ts`);
		const chunks = chunkScope(files, { maxFilesPerChunk: 3 });
		expect(chunks).toHaveLength(3);
		expect(chunks[2]?.files).toHaveLength(1);
	});

	it("returns nothing for an empty scope", () => {
		expect(chunkScope([])).toEqual([]);
	});
});

describe("countModules and shouldChunkScope", () => {
	it("counts the modules", () => {
		expect(countModules(["packages/a/x.ts", "packages/b/y.ts", "packages/a/z.ts"])).toBe(2);
	});

	it("measures the scope instead of assuming it", () => {
		expect(shouldChunkScope({ files: 3, modules: 1, changedLines: 100 })).toBe(false);
		expect(shouldChunkScope({ files: 20, modules: 1, changedLines: 100 })).toBe(true);
		expect(shouldChunkScope({ files: 3, modules: 5, changedLines: 100 })).toBe(true);
	});
});
