/**
 * The contract and the fingerprint of an outside review.
 *
 * A review of another vendor is only a review when the payload of the
 * reviewer passes the contract, and it is only about one input when the
 * fingerprint of that input names it. These tests prove both:
 *
 * - A payload that contradicts itself is refused, and a payload that is
 *   honest is accepted.
 * - The fingerprint of a scope changes when the scope changes, and it does
 *   not change when the workspace changes somewhere else.
 * - A capture that disagrees with the copy of the workspace is reported as
 *   stale instead of being reviewed.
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
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	duplicateFindingMatches,
	findingKey,
	reviewContractInstruction,
	validateReviewReply,
} from "../harness/agent-communication/review/contract.ts";
import {
	canonicalScopeJson,
	contentDigest,
	hashText,
	scopeDigest,
} from "../harness/agent-communication/review/digest.ts";
import { AuthorshipRegistry } from "../harness/agent-communication/review/authorship.ts";
import {
	captureScope,
	compareStagedCopy,
	stagedFiles,
} from "../harness/agent-communication/review/capture.ts";
import { stagedEntries } from "../packages/multi-phase-review/dist/scope.js";

/**
 * A temporary directory that goes away with the test.
 */
function temporary() {
	const dir = mkdtempSync(join(tmpdir(), "external-review-contract-"));
	return {
		dir,
		cleanup: () => rmSync(dir, { recursive: true, force: true }),
	};
}

/**
 * Run a git command in a repository.
 */
function git(root, args) {
	return execFileSync("git", args, {
		cwd: root,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	});
}

/**
 * Whether the file can be read.
 */
function readable(path) {
	try {
		readFileSync(path);
		return true;
	} catch {
		return false;
	}
}

/**
 * A repository with a commit and a file that was already dirty when the
 * task started.
 */
function repository() {
	const { dir, cleanup } = temporary();
	git(dir, ["init", "--quiet"]);
	git(dir, ["config", "user.email", "review@example.com"]);
	git(dir, ["config", "user.name", "Review"]);
	mkdirSync(join(dir, "src"), { recursive: true });
	writeFileSync(join(dir, "src", "a.ts"), "export const a = 1;\n");
	writeFileSync(join(dir, "src", "b.ts"), "export const b = 2;\n");
	writeFileSync(join(dir, "unrelated.txt"), "keep\n");
	git(dir, ["add", "."]);
	git(dir, ["commit", "--quiet", "-m", "first"]);
	// The file that was already changed when the task started.
	writeFileSync(join(dir, "src", "a.ts"), "export const a = 10;\n");
	const baselineFiles = { "src/a.ts": git(dir, ["hash-object", "src/a.ts"]).trim() };
	return { dir, cleanup, baselineFiles };
}

/**
 * The scope of the task: the file that was dirty, the file that is new and
 * the file that the task deleted.
 */
const SCOPE = ["src/a.ts", "src/c.ts", "src/b.ts"];

/**
 * The input of the digest.
 */
function input(capture, overrides = {}) {
	return {
		taskId: "task-1",
		scopeId: "chunk-1",
		baselineRevision: "HEAD",
		baselineFiles: {},
		requirements: "the change adds a value",
		scopeFiles: SCOPE,
		files: capture.files,
		...overrides,
	};
}

test("the capture names the added, the modified and the deleted file", () => {
	const repo = repository();
	try {
		writeFileSync(join(repo.dir, "src", "a.ts"), "export const a = 11;\n");
		writeFileSync(join(repo.dir, "src", "c.ts"), "export const c = 3;\n");
		rmSync(join(repo.dir, "src", "b.ts"));
		const capture = captureScope(repo.dir, SCOPE, {
			baselineFiles: repo.baselineFiles,
		});
		const kinds = Object.fromEntries(
			capture.files.map((file) => [file.path, file.kind]),
		);
		assert.equal(kinds["src/a.ts"], "modified");
		assert.equal(kinds["src/c.ts"], "added");
		assert.equal(kinds["src/b.ts"], "deleted");
		assert.ok(
			capture.manifest.some((line) => line.startsWith("src/c.ts added")),
			"the manifest names the new file",
		);
		assert.ok(
			capture.patch.includes("src/a.ts"),
			"the patch names the file of the task",
		);
	} finally {
		repo.cleanup();
	}
});

test("the patch of the capture describes the content that was hashed", () => {
	const repo = repository();
	const tools = temporary();
	const target = join(repo.dir, "src", "a.ts");
	// The state of the task start is stored in the repository, so the
	// capture can measure the change against it.
	const baseline = execFileSync("git", ["hash-object", "-w", "src/a.ts"], {
		cwd: repo.dir,
		encoding: "utf8",
	}).trim();
	// A difference that changes the file of the working directory before
	// it is rendered: the change lands between the read of the file and
	// the difference that the capture renders.
	const real = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
	writeFileSync(
		join(tools.dir, "git"),
		`#!/bin/sh
case "$*" in
  *diff*--no-index*)
    if [ ! -f "${join(tools.dir, "changed")}" ]; then
      : > "${join(tools.dir, "changed")}"
      printf 'export const a = 99;\\nexport const b = 98;\\n' > "${target}"
    fi
    ;;
esac
exec "${real}" "$@"
`,
		{ mode: 0o755 },
	);
	// The capture runs in a child process: the child starts with the
	// difference above in front of its path, so the change of the file
	// lands while the capture renders its difference.
	const child = join(tools.dir, "capture.mjs");
	writeFileSync(
		child,
		`import { captureScope } from "${new URL(
			"../harness/agent-communication/review/capture.ts",
			import.meta.url,
		).pathname}";
const root = process.argv[2];
const baseline = process.argv[3];
const capture = captureScope(root, ["src/a.ts"], {
	baselineFiles: { "src/a.ts": baseline },
});
console.log(JSON.stringify({ patch: capture.patch, manifest: capture.manifest }));
`,
	);
	try {
		writeFileSync(target, "export const a = 11;\n");
		const out = execFileSync(process.execPath, [child, repo.dir, baseline], {
			cwd: repo.dir,
			encoding: "utf8",
			env: {
				...process.env,
				PATH: `${tools.dir}:${process.env.PATH ?? ""}`,
			},
		});
		const capture = JSON.parse(out);
		// The race only happened when the wrapper of git ran: the
		// wrapper marks the file it replaced, and the file of the
		// working directory holds the content that arrived later. A
		// capture that never called git in the form of the wrapper
		// would leave both facts out, and every assertion below would
		// hold without the race.
		assert.ok(
			existsSync(join(tools.dir, "changed")),
			"the wrapper of git ran, so the race was exercised",
		);
		const replaced = readFileSync(target, "utf8");
		assert.ok(
			replaced.includes("export const a = 99;"),
			`the file of the working directory was replaced while the capture ran: ${replaced}`,
		);
		assert.ok(
			capture.patch.includes("export const a = 11;"),
			"the patch describes the content that was read",
		);
		assert.ok(
			!capture.patch.includes("export const a = 99;"),
			"the patch does not describe the content that arrived later",
		);
		assert.ok(
			capture.manifest.some((line) => line.includes("+1 -1")),
			"the counts describe the content that was read",
		);
		assert.ok(
			!capture.manifest.some((line) => line.includes("+2 -1")),
			"the counts do not describe the content that arrived later",
		);
	} finally {
		tools.cleanup();
		repo.cleanup();
	}
});

test("a file that was staged before the task leaves the review", () => {
	const repo = repository();
	try {
		// The work that was staged before the task began.
		writeFileSync(join(repo.dir, "unrelated.txt"), "keep\nstaged before the task\n");
		git(repo.dir, ["add", "unrelated.txt"]);
		const revision = git(repo.dir, ["rev-parse", "HEAD"]).trim();
		// The index of the task start: the snapshot of the work that was
		// already staged.
		const index = stagedEntries(repo.dir, revision);
		assert.ok(
			Object.hasOwn(index, "unrelated.txt"),
			"the snapshot names the file that was staged",
		);
		const baselineFiles = {
			...repo.baselineFiles,
			"unrelated.txt": git(repo.dir, ["hash-object", "unrelated.txt"]).trim(),
		};
		// The work of the task.
		writeFileSync(join(repo.dir, "src", "a.ts"), "export const a = 11;\n");
		git(repo.dir, ["add", "src/a.ts"]);

		const capture = captureScope(repo.dir, ["unrelated.txt", "src/a.ts"], {
			baselineFiles,
			baselineRevision: revision,
			baselineIndex: index,
		});
		assert.ok(
			!capture.patch.includes("unrelated.txt"),
			"the work that was staged before the task is not in the patch",
		);
		assert.ok(
			!capture.manifest.some((line) => line.startsWith("unrelated.txt")),
			"the file that was staged before the task is not in the manifest",
		);
		assert.ok(
			!capture.files.some((file) => file.path === "unrelated.txt"),
			"the file that was staged before the task is not a file of the review",
		);
		assert.ok(
			capture.patch.includes("src/a.ts"),
			"the work of the task is in the patch",
		);
		assert.equal(
			capture.stagedUncertain,
			undefined,
			"the staged part of the file is anchored to the task start",
		);
		assert.deepEqual(
			stagedFiles(repo.dir, revision, index),
			["src/a.ts"],
			"the staged files of the task are the files whose index moved",
		);
	} finally {
		repo.cleanup();
	}
});

test("a file that the index held at the task start and that the task unstaged is in the review", () => {
	const repo = repository();
	try {
		// Before the task begins the file is staged and the working
		// directory does not hold it: the state of the task starts here.
		writeFileSync(join(repo.dir, "src", "new.ts"), "export const added = 1;\n");
		git(repo.dir, ["add", "--", "src/new.ts"]);
		rmSync(join(repo.dir, "src", "new.ts"), { force: true });
		const revision = git(repo.dir, ["rev-parse", "HEAD"]).trim();
		const index = stagedEntries(repo.dir, revision);
		assert.ok(
			Object.hasOwn(index, "src/new.ts"),
			"the snapshot of the index names the file that was staged",
		);
		// The task unstages the file: the index does not hold it any more
		// and the working directory never held it.
		git(repo.dir, ["update-index", "--force-remove", "--", "src/new.ts"]);
		const capture = captureScope(repo.dir, ["src/new.ts"], {
			baselineFiles: {},
			baselineRevision: revision,
			baselineIndex: index,
		});
		assert.ok(
			capture.files.some((file) => file.path === "src/new.ts"),
			"the file that the task unstaged is a file of the review",
		);
		assert.ok(
			capture.manifest.some((line) => line.startsWith("src/new.ts")),
			"the manifest names the file that the task unstaged",
		);
		// The file is in the review because the task unstaged it: the
		// difference of the index is the deletion of the file, and the
		// patch carries that difference. A capture that names the file
		// in the files and in the manifest without showing the deletion
		// hides the work of the task.
		assert.ok(
			capture.patch.includes("src/new.ts"),
			`the patch names the file that the task unstaged: ${capture.patch}`,
		);
		assert.ok(
			capture.patch.includes("-export const added = 1;"),
			`the patch shows the deletion that the task staged: ${capture.patch}`,
		);
	} finally {
		repo.cleanup();
	}
});

test("a review without the snapshot of the index says that the staged part is uncertain", () => {
	const repo = repository();
	try {
		writeFileSync(join(repo.dir, "src", "a.ts"), "export const a = 11;\n");
		git(repo.dir, ["add", "src/a.ts"]);
		const revision = git(repo.dir, ["rev-parse", "HEAD"]).trim();
		const capture = captureScope(repo.dir, ["src/a.ts"], {
			baselineFiles: repo.baselineFiles,
			baselineRevision: revision,
		});
		assert.deepEqual(
			capture.stagedUncertain,
			["src/a.ts"],
			"the reader of the review knows that the staged part is not exact",
		);
		assert.ok(
			capture.manifest.some((line) => line.includes("the staged change is uncertain")),
			"the manifest names the uncertainty",
		);
	} finally {
		repo.cleanup();
	}
});

test("the names of the staged files are read as they are", () => {
	const repo = repository();
	try {
		const name = "src/caf\u00e9.ts";
		writeFileSync(join(repo.dir, name), "export const cafe = 1;\n");
		git(repo.dir, ["add", "--", name]);
		const files = stagedFiles(repo.dir, "HEAD");
		assert.deepEqual(
			files,
			[name],
			"the name of the file is the name of the file and not a quoted name",
		);
	} finally {
		repo.cleanup();
	}
});

test("a staged change of the mode is in the staged part of the patch", () => {
	const repo = repository();
	try {
		git(repo.dir, ["update-index", "--chmod=+x", "src/b.ts"]);
		const capture = captureScope(repo.dir, ["src/b.ts"], {
			baselineFiles: {},
		});
		assert.ok(
			capture.files.some((entry) => entry.path === "src/b.ts"),
			"the capture holds the file",
		);
		assert.match(
			capture.patch,
			/the mode of the file changed in the index/,
			"the staged part of the patch names the change of the mode",
		);
	} finally {
		repo.cleanup();
	}
});

test("the difference of a binary file has a stable name", () => {
	const repo = repository();
	try {
		writeFileSync(join(repo.dir, "src", "image.bin"), Buffer.from([0, 1, 2, 3]));
		const first = captureScope(repo.dir, ["src/image.bin"], {
			baselineFiles: {},
		});
		const second = captureScope(repo.dir, ["src/image.bin"], {
			baselineFiles: {},
		});
		assert.equal(
			hashText(first.patch),
			hashText(second.patch),
			"two captures of the same change are the same patch",
		);
	} finally {
		repo.cleanup();
	}
});

test("a file that was staged for deletion before the task is shown as an addition", () => {
	const repo = repository();
	try {
		// The file is removed from the index before the task begins: the
		// index of the task start holds no content for it, and that
		// absence is a fact and not an unknown.
		git(repo.dir, ["rm", "--cached", "--quiet", "--", "src/b.ts"]);
		const revision = git(repo.dir, ["rev-parse", "HEAD"]).trim();
		const index = stagedEntries(repo.dir, revision);
		assert.equal(
			index["src/b.ts"]?.blob,
			null,
			"the snapshot of the index holds no content for the file",
		);
		// The task stages the file with another content.
		writeFileSync(join(repo.dir, "src", "b.ts"), "export const b = 22;\n");
		git(repo.dir, ["add", "--", "src/b.ts"]);
		const capture = captureScope(repo.dir, ["src/b.ts"], {
			baselineFiles: repo.baselineFiles,
			baselineRevision: revision,
			baselineIndex: index,
		});
		const staged = capture.patch.split("change of the working directory:")[0];
		assert.match(
			staged,
			/--- \/dev\/null/,
			"the staged difference of the task is the addition of the file",
		);
		assert.doesNotMatch(
			staged,
			/--- a\/src\/b\.ts/,
			"the staged difference is not a change of the content of the revision",
		);
	} finally {
		repo.cleanup();
	}
});

test("a change that was staged before the task began is not the work of the task", () => {
	const repo = repository();
	try {
		// Before the task begins the file holds another content and the
		// change is staged: the state of the task starts here.
		writeFileSync(join(repo.dir, "src", "b.ts"), "export const b = 22;\n");
		git(repo.dir, ["add", "--", "src/b.ts"]);
		const revision = git(repo.dir, ["rev-parse", "HEAD"]).trim();
		const index = stagedEntries(repo.dir, revision);
		const baselineFiles = {
			"src/b.ts": git(repo.dir, ["hash-object", "src/b.ts"]).trim(),
		};
		// The task stages another content and puts the working directory
		// back to the state the task started from.
		writeFileSync(join(repo.dir, "src", "b.ts"), "export const b = 23;\n");
		git(repo.dir, ["add", "--", "src/b.ts"]);
		writeFileSync(join(repo.dir, "src", "b.ts"), "export const b = 22;\n");
		const capture = captureScope(repo.dir, ["src/b.ts"], {
			baselineFiles,
			baselineRevision: revision,
			baselineIndex: index,
		});
		// The patch has to carry the change of the task. An assertion
		// that only reads the part of the working directory passes when
		// the patch is empty, so the staged part is read first.
		const staged =
			capture.patch.split("change of the working directory:")[0] ?? "";
		assert.match(
			staged,
			/-export const b = 22;/,
			"the staged part shows the state the task started at",
		);
		assert.match(
			staged,
			/\+export const b = 23;/,
			"the staged part shows the edit of the task",
		);
		assert.ok(
			!capture.patch.includes("change of the working directory:"),
			"the working directory holds the state the task started from, so it has no change of its own",
		);
		const worktree =
			capture.patch.split("change of the working directory:")[1] ?? "";
		assert.doesNotMatch(
			worktree,
			/export const b = 2;\n/,
			"the change of the revision is the history of the file and not the work of the task",
		);
		assert.doesNotMatch(
			worktree,
			/export const b = 22;/,
			"the working directory holds the state the task started from",
		);
	} finally {
		repo.cleanup();
	}
});

test("the staged change of a file that is not text is not shown as text", () => {
	const repo = repository();
	try {
		// The bytes of the file are not text and hold no NUL byte: git
		// renders them as a difference of lines, and the reading of a
		// difference loses the bytes that are not text.
		writeFileSync(
			join(repo.dir, "src", "bin.ts"),
			Buffer.from([0x63, 0x6f, 0x6e, 0x73, 0x74, 0x20, 0xff, 0xfe, 0x0a]),
		);
		const revision = git(repo.dir, ["rev-parse", "HEAD"]).trim();
		const index = stagedEntries(repo.dir, revision);
		git(repo.dir, ["add", "--", "src/bin.ts"]);
		// The working directory copy is removed after the staging, so
		// the working directory holds no bytes of the file. The
		// classification of the file then comes from the staged part
		// alone, and a patch that omits it cannot pass the test.
		rmSync(join(repo.dir, "src", "bin.ts"));
		const capture = captureScope(repo.dir, ["src/bin.ts"], {
			baselineFiles: repo.baselineFiles,
			baselineRevision: revision,
			baselineIndex: index,
		});
		const staged =
			capture.patch.split("change of the working directory:")[0] ?? "";
		assert.match(
			staged,
			/--- src\/bin\.ts/,
			"the staged part names the file whose change was not shown as text",
		);
		assert.match(
			staged,
			/the file is not text: the change of a file that is not text is not shown as text/,
			"the staged part says that the change of the file was not shown as text",
		);
		assert.deepEqual(
			capture.notTextFiles,
			["src/bin.ts"],
			"the file is named as a file whose change was not shown as text",
		);
		assert.doesNotMatch(
			capture.patch,
			/\uFFFD/,
			"the bytes of the file are not delivered as a lossy text",
		);
	} finally {
		repo.cleanup();
	}
});

test("the counts of the manifest hold the change that is only in the index", () => {
	const repo = repository();
	try {
		const revision = git(repo.dir, ["rev-parse", "HEAD"]).trim();
		const index = stagedEntries(repo.dir, revision);
		// The task stages a change and takes it out of the working
		// directory again: the change of the task is in the index.
		writeFileSync(join(repo.dir, "src", "b.ts"), "export const b = 22;\n");
		git(repo.dir, ["add", "--", "src/b.ts"]);
		writeFileSync(join(repo.dir, "src", "b.ts"), "export const b = 2;\n");
		const capture = captureScope(repo.dir, ["src/b.ts"], {
			baselineFiles: repo.baselineFiles,
			baselineRevision: revision,
			baselineIndex: index,
		});
		const line =
			capture.manifest.find((entry) => entry.includes("src/b.ts")) ?? "";
		assert.match(
			line,
			/the index holds \+1 -1/,
			"the counts of the index are reported beside the counts of the working directory",
		);
	} finally {
		repo.cleanup();
	}
});

test("the file whose index the task moved is a staged file of the task", () => {
	const repo = repository();
	try {
		// The work that was staged before the task began.
		writeFileSync(
			join(repo.dir, "src", "b.ts"),
			"export const b = 2;\nexport const staged = 1;\n",
		);
		git(repo.dir, ["add", "--", "src/b.ts"]);
		const revision = git(repo.dir, ["rev-parse", "HEAD"]).trim();
		const index = stagedEntries(repo.dir, revision);
		// The task puts the file back into the index as the revision
		// holds it: the index moved since the task started, so the change
		// of the index is a change of the task.
		writeFileSync(join(repo.dir, "src", "b.ts"), "export const b = 2;\n");
		git(repo.dir, ["add", "--", "src/b.ts"]);
		assert.deepEqual(
			stagedFiles(repo.dir, revision, index),
			["src/b.ts"],
			"the file whose index moved is a staged file of the task",
		);
	} finally {
		repo.cleanup();
	}
});

test("a file whose text holds the sentence of a file that is not text is a text file", () => {
	const repo = repository();
	try {
		// The source of the harness holds the sentence that names a file
		// that is not text, and the difference of that source holds the
		// sentence: the classification of a file may not be read out of
		// the text of its difference.
		const sentence =
			"the file is not text: the change of a file that is not text is not shown as text";
		writeFileSync(
			join(repo.dir, "src", "a.ts"),
			`// ${sentence}\nexport const a = 11;\n`,
		);
		const capture = captureScope(repo.dir, ["src/a.ts"], {
			baselineFiles: repo.baselineFiles,
		});
		// The patch has to carry the added line before its classification
		// is read: a patch that omits the line passes a test that only
		// looks at the absence of a classification.
		assert.ok(
			capture.patch.includes(`+// ${sentence}`),
			"the patch shows the added line that holds the sentence",
		);
		assert.deepEqual(
			capture.notTextFiles,
			undefined,
			"a file that holds the sentence is a file that is text",
		);
		assert.ok(
			!capture.manifest.some((line) => line.includes("not shown as text")),
			"the manifest does not name a change that is not shown as text",
		);
	} finally {
		repo.cleanup();
	}
});

test("the change of a file that is not text is named as not shown", () => {
	const repo = repository();
	try {
		// The file is not text: the bytes of it do not survive a
		// difference, so the change of it cannot be shown as text.
		writeFileSync(join(repo.dir, "src", "image.bin"), Buffer.from([0, 1, 2, 3, 0, 255]));
		git(repo.dir, ["add", "--", "src/image.bin"]);
		git(repo.dir, ["commit", "--quiet", "-m", "the file"]);
		writeFileSync(join(repo.dir, "src", "image.bin"), Buffer.from([9, 9, 9, 0, 255]));
		const capture = captureScope(repo.dir, ["src/image.bin"], {
			baselineFiles: {},
		});
		assert.equal(capture.files.length, 1, "the file is part of the change");
		assert.deepEqual(capture.notTextFiles, ["src/image.bin"]);
		assert.match(
			capture.patch,
			/the change of a file that is not text is not shown as text/,
			"the patch says that the change is not shown as text",
		);
		assert.match(
			capture.manifest.join("\n"),
			/\(the change is not shown as text: the file is not text\)/,
			"the manifest says that the change is not shown as text",
		);
	} finally {
		repo.cleanup();
	}
});

test("a link that the task did not change is not a change of the task", () => {
	const repo = repository();
	try {
		// The link is a link of the revision, and the task did not touch
		// it.
		symlinkSync("./target.ts", join(repo.dir, "src", "link.ts"));
		git(repo.dir, ["add", "--", "src/link.ts"]);
		git(repo.dir, ["commit", "--quiet", "-m", "the link"]);
		const capture = captureScope(repo.dir, ["src/link.ts"], {
			baselineFiles: {},
		});
		assert.equal(
			capture.files.length,
			0,
			"the link that the task did not change is not a change of the task",
		);
		assert.equal(capture.patch, "", "the patch of the task holds no link");
	} finally {
		repo.cleanup();
	}
});

test("a link that points at nothing is a change of the link and not a deletion", () => {
	const repo = repository();
	try {
		// The file was a link and it points at nothing now: the link is
		// what the task changed.
		symlinkSync("./target.ts", join(repo.dir, "src", "link.ts"));
		git(repo.dir, ["add", "--", "src/link.ts"]);
		git(repo.dir, ["commit", "--quiet", "-m", "the link"]);
		rmSync(join(repo.dir, "src", "link.ts"));
		symlinkSync("./nowhere.ts", join(repo.dir, "src", "link.ts"));
		const capture = captureScope(repo.dir, ["src/link.ts"], {
			baselineFiles: {},
		});
		assert.equal(capture.files.length, 1, "the link is part of the change");
		assert.equal(capture.files[0].kind, "modified");
		assert.match(
			capture.patch,
			/the target of the link changed: \.\/target\.ts -> \.\/nowhere\.ts/,
			"the patch names the change of the link",
		);
		assert.ok(
			!/deleted file mode/m.test(capture.patch),
			"the patch does not show the deletion of the file",
		);
	} finally {
		repo.cleanup();
	}
});

test("a file that is not text keeps its bytes in the patch", () => {
	const { dir, cleanup } = temporary();
	try {
		git(dir, ["init", "--quiet"]);
		git(dir, ["config", "user.email", "review@example.com"]);
		git(dir, ["config", "user.name", "Review"]);
		mkdirSync(join(dir, "src"), { recursive: true });
		// The file holds a byte that is not UTF-8.
		writeFileSync(
			join(dir, "src", "a.ts"),
			Buffer.from([0x65, 0x78, 0x70, 0x6f, 0x72, 0x74, 0x20, 0xe9, 0x3b, 0x0a]),
		);
		git(dir, ["add", "."]);
		git(dir, ["commit", "--quiet", "-m", "first"]);
		const baseline = git(dir, ["hash-object", "src/a.ts"]).trim();
		writeFileSync(
			join(dir, "src", "a.ts"),
			Buffer.from([0x65, 0x78, 0x70, 0x6f, 0x72, 0x74, 0x20, 0xf0, 0x3b, 0x0a]),
		);
		const capture = captureScope(dir, ["src/a.ts"], {
			baselineFiles: { "src/a.ts": baseline },
		});
		assert.equal(capture.files.length, 1, "the file is part of the change");
		assert.ok(
			!capture.patch.includes("\ufffd"),
			"the patch does not hold a character that replaced the bytes of the file",
		);
	} finally {
		cleanup();
	}
});

test("a file whose name holds a pattern character brings no other file into the patch", () => {
	const { dir, cleanup } = temporary();
	try {
		git(dir, ["init", "--quiet"]);
		git(dir, ["config", "user.email", "review@example.com"]);
		git(dir, ["config", "user.name", "Review"]);
		mkdirSync(join(dir, "src"), { recursive: true });
		// The name of the file of the scope holds a question mark, and git
		// reads a question mark as a pattern: the name matches the file
		// "src/ax.ts" as well.
		writeFileSync(join(dir, "src", "ax.ts"), "export const ax = 1;\n");
		git(dir, ["add", "-A"]);
		git(dir, ["commit", "--quiet", "-m", "first"]);
		// The task adds the file of the scope and stages it, and changes
		// another file that the pattern of the name matches.
		writeFileSync(join(dir, "src", "a?.ts"), "export const a = 2;\n");
		writeFileSync(join(dir, "src", "ax.ts"), "export const ax = 2;\n");
		git(dir, ["add", "src/a?.ts"]);
		const capture = captureScope(dir, ["src/a?.ts"], {});
		assert.equal(capture.problems.length, 0, "the capture reads the file");
		assert.equal(capture.files.length, 1, "the file of the scope is the change");
		assert.equal(capture.files[0].path, "src/a?.ts");
		assert.ok(
			!capture.patch.includes("ax = 2"),
			"the name of the file is a path and not a pattern of git",
		);
	} finally {
		cleanup();
	}
});

test("a file that was absent when the task started and is restored is shown as an addition", () => {
	const { dir, cleanup } = temporary();
	try {
		git(dir, ["init", "--quiet"]);
		git(dir, ["config", "user.email", "review@example.com"]);
		git(dir, ["config", "user.name", "Review"]);
		mkdirSync(join(dir, "src"), { recursive: true });
		writeFileSync(join(dir, "src", "a.ts"), "export const a = 1;\n");
		git(dir, ["add", "."]);
		git(dir, ["commit", "--quiet", "-m", "first"]);
		// The file is absent when the task starts.
		rmSync(join(dir, "src", "a.ts"));
		// The task restores the file byte for byte from the revision.
		git(dir, ["checkout", "HEAD", "--", "src/a.ts"]);
		const capture = captureScope(dir, ["src/a.ts"], {
			baselineFiles: { "src/a.ts": "absent" },
		});
		assert.equal(capture.problems.length, 0, "the capture reads the file");
		assert.equal(capture.files.length, 1, "the file of the scope is the change");
		assert.equal(capture.files[0].kind, "added");
		assert.equal(capture.files[0].additions, 1, "the file is an addition of the task");
		assert.ok(
			capture.patch.includes("export const a = 1;"),
			"the reviewer receives the content of the file that the task added back",
		);
	} finally {
		cleanup();
	}
});

test("the digest of a scope is the same every time", () => {
	const repo = repository();
	try {
		const capture = captureScope(repo.dir, SCOPE, {
			baselineFiles: repo.baselineFiles,
		});
		const first = scopeDigest(input(capture));
		const second = scopeDigest(input(capture));
		assert.equal(first, second);
		assert.equal(canonicalScopeJson(input(capture)), canonicalScopeJson(input(capture)));
	} finally {
		repo.cleanup();
	}
});

test("a change of the worktree of the scope makes the digest different", () => {
	const repo = repository();
	try {
		const before = scopeDigest(
			input(captureScope(repo.dir, SCOPE, { baselineFiles: repo.baselineFiles })),
		);
		writeFileSync(join(repo.dir, "src", "a.ts"), "export const a = 99;\n");
		const after = scopeDigest(
			input(captureScope(repo.dir, SCOPE, { baselineFiles: repo.baselineFiles })),
		);
		assert.notEqual(before, after);
	} finally {
		repo.cleanup();
	}
});

test("a change of the index of the scope makes the digest different", () => {
	const repo = repository();
	try {
		const before = scopeDigest(
			input(captureScope(repo.dir, SCOPE, { baselineFiles: repo.baselineFiles })),
		);
		writeFileSync(join(repo.dir, "src", "c.ts"), "export const c = 3;\n");
		git(repo.dir, ["add", "src/c.ts"]);
		const after = scopeDigest(
			input(captureScope(repo.dir, SCOPE, { baselineFiles: repo.baselineFiles })),
		);
		assert.notEqual(before, after);
	} finally {
		repo.cleanup();
	}
});

test("a change of the requirements makes the digest different", () => {
	const repo = repository();
	try {
		const capture = captureScope(repo.dir, SCOPE, {
			baselineFiles: repo.baselineFiles,
		});
		const before = scopeDigest(input(capture));
		const after = scopeDigest(input(capture, { requirements: "another requirement" }));
		assert.notEqual(before, after);
	} finally {
		repo.cleanup();
	}
});

test("a change outside the scope keeps the digest the same", () => {
	const repo = repository();
	try {
		const before = scopeDigest(
			input(captureScope(repo.dir, SCOPE, { baselineFiles: repo.baselineFiles })),
		);
		writeFileSync(join(repo.dir, "unrelated.txt"), "changed elsewhere\n");
		writeFileSync(join(repo.dir, "src", "other.ts"), "export const other = 1;\n");
		const after = scopeDigest(
			input(captureScope(repo.dir, SCOPE, { baselineFiles: repo.baselineFiles })),
		);
		assert.equal(before, after);
	} finally {
		repo.cleanup();
	}
});

test("the capture and the copy of the workspace have to agree", () => {
	const repo = repository();
	try {
		writeFileSync(join(repo.dir, "src", "c.ts"), "export const c = 3;\n");
		const capture = captureScope(repo.dir, SCOPE, {
			baselineFiles: repo.baselineFiles,
		});
		const copy = temporary();
		try {
			mkdirSync(join(copy.dir, "src"), { recursive: true });
			writeFileSync(join(copy.dir, "src", "a.ts"), "export const a = 11;\n");
			writeFileSync(join(copy.dir, "src", "c.ts"), "export const c = 3;\n");
			const same = compareStagedCopy(copy.dir, capture);
			assert.equal(same.agrees, true);
			writeFileSync(join(copy.dir, "src", "c.ts"), "export const c = 4;\n");
			const other = compareStagedCopy(copy.dir, capture);
			assert.equal(other.agrees, false);
			assert.ok(other.mismatches.some((line) => line.includes("src/c.ts")));
		} finally {
			copy.cleanup();
		}
	} finally {
		repo.cleanup();
	}
});

/**
 * A payload that passes the contract.
 */
function goodPayload() {
	return {
		verdict: "changes_requested",
		summary: "the change drops the error path",
		coverage: ["src/a.ts"],
		limitations: ["none"],
		findings: [
			{
				id: "F1",
				severity: "high",
				path: "src/a.ts",
				line: 1,
				evidence: "the catch block is empty",
				fix: "report the error",
			},
		],
	};
}

test("a payload that keeps the contract is accepted", () => {
	const result = validateReviewReply(JSON.stringify(goodPayload()), {
		patchFiles: ["src/a.ts"],
	});
	assert.equal(result.ok, true);
	assert.equal(result.payload?.verdict, "changes_requested");
	assert.equal(result.payload?.findings.length, 1);
	assert.equal(result.payload?.findings[0].id, "F1");
});

test("a payload in a fence of code is accepted", () => {
	const text = "Here is my review:\n```json\n" + JSON.stringify(goodPayload()) + "\n```\n";
	const result = validateReviewReply(text, { patchFiles: ["src/a.ts"] });
	assert.equal(result.ok, true);
});

test("a reply that is not JSON is refused", () => {
	const result = validateReviewReply("the code looks fine to me", {
		patchFiles: ["src/a.ts"],
	});
	assert.equal(result.ok, false);
	assert.ok(result.problems.some((problem) => problem.includes("not a JSON payload")));
});

test("an approval that carries a material finding is refused", () => {
	const payload = { ...goodPayload(), verdict: "approved" };
	const result = validateReviewReply(JSON.stringify(payload), {
		patchFiles: ["src/a.ts"],
	});
	assert.equal(result.ok, false);
	assert.ok(result.problems.some((problem) => problem.includes("material finding")));
});

test("a verdict that asks for changes without a finding is refused", () => {
	const payload = { ...goodPayload(), findings: [] };
	const result = validateReviewReply(JSON.stringify(payload), {
		patchFiles: ["src/a.ts"],
	});
	assert.equal(result.ok, false);
	assert.ok(result.problems.some((problem) => problem.includes("no finding")));
});

test("a review without a summary, coverage or limitations is refused", () => {
	const payload = goodPayload();
	delete payload.summary;
	delete payload.coverage;
	delete payload.limitations;
	const result = validateReviewReply(JSON.stringify(payload), {
		patchFiles: ["src/a.ts"],
	});
	assert.equal(result.ok, false);
	assert.equal(result.problems.length, 3);
});

test("a blocked review without a reason is refused", () => {
	const payload = { ...goodPayload(), verdict: "blocked", findings: [] };
	delete payload.summary;
	const result = validateReviewReply(JSON.stringify(payload), {
		patchFiles: ["src/a.ts"],
	});
	assert.equal(result.ok, false);
	assert.ok(result.problems.some((problem) => problem.includes("blocked")));
});

test("a blocked review with a summary but without a reason is refused", () => {
	// The summary does not replace the reason: a blocked review without a
	// reason says nothing about what blocks the change.
	const payload = { ...goodPayload(), verdict: "blocked", findings: [] };
	const result = validateReviewReply(JSON.stringify(payload), {
		patchFiles: ["src/a.ts"],
	});
	assert.equal(result.ok, false);
	assert.ok(result.problems.some((problem) => problem.includes("reason")));
});

test("a finding about a file outside the scope is refused", () => {
	const payload = goodPayload();
	payload.findings[0].path = "src/other.ts";
	const result = validateReviewReply(JSON.stringify(payload), {
		patchFiles: ["src/a.ts"],
	});
	// The finding is kept out of the review and named: the reader knows
	// that the reviewer made a finding about a file it did not read.
	assert.equal(result.ok, true);
	assert.equal(result.payload?.findings.length, 0);
	assert.deepEqual(result.refused, [{ id: "F1", path: "src/other.ts" }]);
});

test("a malformed finding about a file outside the scope is refused", () => {
	const payload = goodPayload();
	payload.findings[0].path = "src/other.ts";
	// The finding names a file the reviewer did not read, and it is not
	// a finding: it has no evidence and no proposed fix. It may not be
	// used to satisfy the verdict of the review.
	delete payload.findings[0].evidence;
	delete payload.findings[0].fix;
	const result = validateReviewReply(JSON.stringify(payload), {
		patchFiles: ["src/a.ts"],
	});
	// The reply is not a review: the problems name what is missing.
	assert.equal(result.ok, false);
	assert.ok(
		result.problems.some((problem) => problem.includes("no evidence")),
		`the problems name the missing evidence: ${result.problems.join("; ")}`,
	);
	// It is not kept as a refused finding either: a refused finding is
	// a finding the reviewer made.
	assert.deepEqual(result.refused, []);
});

test("two findings with the same id are refused", () => {
	const payload = goodPayload();
	payload.findings = [payload.findings[0], { ...payload.findings[0] }];
	const result = validateReviewReply(JSON.stringify(payload), {
		patchFiles: ["src/a.ts"],
	});
	assert.equal(result.ok, false);
	assert.ok(result.problems.some((problem) => problem.includes("two findings")));
});

test("a finding without evidence or without a fix is refused", () => {
	const payload = goodPayload();
	delete payload.findings[0].evidence;
	const result = validateReviewReply(JSON.stringify(payload), {
		patchFiles: ["src/a.ts"],
	});
	assert.equal(result.ok, false);
	assert.ok(result.problems.some((problem) => problem.includes("no evidence")));
});

test("the instruction of the contract names the fields and the files", () => {
	const instruction = reviewContractInstruction(["src/a.ts", "src/b.ts"]);
	assert.ok(instruction.includes('"verdict"'));
	assert.ok(instruction.includes('"coverage"'));
	assert.ok(instruction.includes('"limitations"'));
	assert.ok(instruction.includes("src/a.ts"));
	assert.ok(instruction.includes("src/b.ts"));
});


test("a file that the task deleted is not in the copy of the workspace", () => {
	const repo = repository();
	try {
		writeFileSync(join(repo.dir, "src", "a.ts"), "export const a = 11;\n");
		writeFileSync(join(repo.dir, "src", "c.ts"), "export const c = 3;\n");
		rmSync(join(repo.dir, "src", "b.ts"));
		const capture = captureScope(repo.dir, SCOPE, {
			baselineFiles: repo.baselineFiles,
		});
		const copy = temporary();
		try {
			mkdirSync(join(copy.dir, "src"), { recursive: true });
			writeFileSync(join(copy.dir, "src", "a.ts"), "export const a = 11;\n");
			writeFileSync(join(copy.dir, "src", "c.ts"), "export const c = 3;\n");
			// The copy still holds the file that the task deleted.
			writeFileSync(join(copy.dir, "src", "b.ts"), "export const b = 2;\n");
			const comparison = compareStagedCopy(copy.dir, capture);
			assert.equal(comparison.agrees, false);
			assert.ok(
				comparison.mismatches.some((line) => line.includes("src/b.ts")),
				"the deletion is reported",
			);
		} finally {
			copy.cleanup();
		}
	} finally {
		repo.cleanup();
	}
});

test("a removed line that begins with dashes stays a line of the change", () => {
	const repo = repository();
	try {
		writeFileSync(join(repo.dir, "src", "d.ts"), "export const d = 4;\n-- a note\n");
		git(repo.dir, ["add", "-A"]);
		git(repo.dir, ["commit", "--quiet", "-m", "the note"]);
		// The task removes the line that begins with dashes.
		writeFileSync(join(repo.dir, "src", "d.ts"), "export const d = 4;\n");
		const capture = captureScope(repo.dir, ["src/d.ts"], {
			baselineFiles: {},
		});
		// The removed line is the change itself and not a header.
		assert.ok(
			capture.patch.includes("--- a note"),
			"the removed line is in the patch",
		);
		assert.ok(
			!capture.patch.includes("--- a/src/d.ts\n+++ b/src/d.ts\n--- a/src/d.ts"),
			"the line was not read as a header",
		);
	} finally {
		repo.cleanup();
	}
});

test("a verdict that is not a string does not throw", () => {
	const result = validateReviewReply(
		JSON.stringify({ ...goodPayload(), verdict: { toString: 1 } }),
		{ patchFiles: ["src/a.ts"] },
	);
	assert.equal(result.ok, false);
	assert.match(result.problems.join(" "), /verdict/);
});

test("a severity that is not a string does not throw", () => {
	const finding = { ...goodPayload().findings[0], severity: { toString: 1 } };
	const result = validateReviewReply(
		JSON.stringify({ ...goodPayload(), findings: [finding] }),
		{ patchFiles: ["src/a.ts"] },
	);
	assert.equal(result.ok, false);
	assert.match(result.problems.join(" "), /severity/);
});


test("the fingerprint of the files holds the baseline", () => {
	const repo = repository();
	try {
		writeFileSync(join(repo.dir, "src", "a.ts"), "export const a = 11;\n");
		const capture = captureScope(repo.dir, ["src/a.ts"], {
			baselineFiles: repo.baselineFiles,
		});
		const first = contentDigest(capture.files);
		// Another baseline of the same file with the same number of lines
		// is another input.
		const other = captureScope(repo.dir, ["src/a.ts"], {
			baselineFiles: {
				"src/a.ts": git(repo.dir, ["hash-object", "src/a.ts"]).trim(),
			},
		});
		assert.notEqual(contentDigest(other.files), first);
	} finally {
		repo.cleanup();
	}
});

test("the authorship of another session is read from the disk", () => {
	const home = temporary("external-review-authors-");
	try {
		const first = new AuthorshipRegistry(home.dir);
		// The first session reads the registry before anybody wrote it.
		assert.deepEqual(first.authorsOf(["src/app.ts"], { workspace: "/tmp/w" }), []);
		// Another session records a write of a worker of a vendor.
		const second = new AuthorshipRegistry(home.dir);
		second.note("openai", ["src/app.ts"], { workspace: "/tmp/w" });
		// The first session sees it: a review does not send a file to the
		// family that wrote it.
		assert.deepEqual(
			first.authorsOf(["src/app.ts"], { workspace: "/tmp/w" }),
			["openai"],
		);
	} finally {
		home.cleanup();
	}
});


test("the family of a worker is an author of the task it wrote for", () => {
	const home = temporary("external-review-authors-task-");
	try {
		const registry = new AuthorshipRegistry(home.dir);
		// The write lane: a worker of another family wrote a file of the
		// task.
		registry.note("openai", ["src/old.ts"], { workspace: "/tmp/w", taskId: "T" });
		// The family of the worker is an author of the task, so a file
		// that was renamed before it was staged does not lose it.
		assert.deepEqual(registry.taskFamilies("T"), ["openai"]);
		// The file it wrote still names it.
		assert.deepEqual(
			registry.authorsOf(["src/old.ts"], { workspace: "/tmp/w", taskId: "T" }),
			["openai"],
		);
	} finally {
		home.cleanup();
	}
});

test("a registry that cannot be written keeps the authorship and says that it is incomplete", () => {
	const home = temporary("external-review-authors-broken-");
	try {
		// The path of the registry is a directory: the write of the
		// registry cannot succeed.
		mkdirSync(join(home.dir, "agent-authors.json"));
		const registry = new AuthorshipRegistry(home.dir);
		assert.equal(registry.isComplete(), true);
		registry.note("openai", ["src/app.ts"], { workspace: "/tmp/w" });
		// The write failed: the registry is not complete, and the
		// authorship is not lost: the session knows it.
		assert.equal(registry.isComplete(), false);
		assert.deepEqual(
			registry.authorsOf(["src/app.ts"], { workspace: "/tmp/w" }),
			["openai"],
		);
		registry.noteTask("task-under-test", "anthropic");
		assert.deepEqual(registry.taskFamilies("task-under-test"), ["anthropic"]);
	} finally {
		home.cleanup();
	}
});

test("a registry that is locked by a living session is not written", () => {
	const home = temporary("external-review-authors-locked-");
	try {
		// The lock is held by a process that exists: it is not abandoned.
		writeFileSync(join(home.dir, "agent-authors.json.lock"), `${process.pid}\n`, "utf8");
		const registry = new AuthorshipRegistry(home.dir);
		registry.note("openai", ["src/app.ts"], { workspace: "/tmp/w" });
		// The write did not happen: the disk holds no registry, and the
		// registry says that it is not complete, because the authorship
		// that the write carried is known to this session alone.
		assert.equal(
			existsSync(join(home.dir, "agent-authors.json")),
			false,
			"the registry is not written without the lock",
		);
		assert.equal(registry.isComplete(), false);
		assert.deepEqual(
			registry.authorsOf(["src/app.ts"], { workspace: "/tmp/w" }),
			["openai"],
			"the authorship stays in the memory of the session",
		);
	} finally {
		home.cleanup();
	}
});

test("a lock that its owner left behind is recovered", () => {
	const home = temporary("external-review-authors-abandoned-");
	try {
		// The lock holds the pid of a process that does not exist: the
		// session that held it died with the lock in its hand.
		writeFileSync(join(home.dir, "agent-authors.json.lock"), "2147483646\n", "utf8");
		const registry = new AuthorshipRegistry(home.dir);
		registry.note("openai", ["src/app.ts"], { workspace: "/tmp/w" });
		// The abandoned lock was taken over, and the registry was written.
		assert.equal(registry.isComplete(), true);
		assert.equal(
			existsSync(join(home.dir, "agent-authors.json")),
			true,
			"the registry is written after the abandoned lock is recovered",
		);
		assert.equal(
			existsSync(join(home.dir, "agent-authors.json.lock")),
			false,
			"the lock is released after the write",
		);
	} finally {
		home.cleanup();
	}
});

test("a staged change of the content and of the mode names the mode", () => {
	const repo = repository();
	try {
		// The file was executable when the task started, and the task
		// staged a change of the content that also removes the
		// executable bit.
		chmodSync(join(repo.dir, "src", "b.ts"), 0o755);
		git(repo.dir, ["add", "src/b.ts"]);
		git(repo.dir, ["commit", "--quiet", "-m", "an executable file"]);
		writeFileSync(join(repo.dir, "src", "b.ts"), "export const b = 20;\n");
		chmodSync(join(repo.dir, "src", "b.ts"), 0o644);
		git(repo.dir, ["add", "src/b.ts"]);
		const capture = captureScope(repo.dir, ["src/b.ts"], {
			baselineFiles: {},
		});
		const patch = capture.patches[0].text;
		// The difference of two blobs cannot show the mode: the staged
		// part names it beside the difference of the content.
		assert.ok(
			patch.includes("the mode of the file changed in the index"),
			`the staged part names the mode: ${patch}`,
		);
		assert.ok(
			patch.includes("100755 -> 100644"),
			`the staged part names the modes: ${patch}`,
		);
	} finally {
		repo.cleanup();
	}
});

test("the state of a file holds the mode of the working directory", () => {
	const repo = repository();
	try {
		chmodSync(join(repo.dir, "src", "a.ts"), 0o755);
		const capture = captureScope(repo.dir, ["src/a.ts"], {
			baselineFiles: repo.baselineFiles,
		});
		assert.equal(capture.files[0].worktreeMode, "100755");
	} finally {
		repo.cleanup();
	}
});


test("the key of a finding does not hold the line", () => {
	const finding = {
		id: "F1",
		severity: "high",
		path: "src/a.ts",
		line: 10,
		evidence: "the value of the module is never read",
		fix: "read the value",
	};
	// Two reviewers that name the same problem with a neighbouring line
	// anchor name one issue.
	assert.equal(
		findingKey(finding),
		findingKey({ ...finding, id: "F2", line: 12 }),
	);
	// Another problem in the same file is another issue.
	assert.notEqual(
		findingKey(finding),
		findingKey({ ...finding, id: "F3", evidence: "the loop never ends" }),
	);
});

test("the same words about two places of a file are two defects", () => {
	const finding = {
		id: "F1",
		severity: "high",
		path: "src/a.ts",
		line: 10,
		evidence: "the response is not checked",
		fix: "check the response",
	};
	// The same defect at a neighbouring anchor is one issue.
	assert.deepEqual(
		duplicateFindingMatches([{ ...finding, id: "F2", line: 12 }], [finding]),
		[{ id: "F2", index: 0 }],
		"two anchors that are near each other name one issue",
	);
	// The same words about a distant place are two defects: the repair
	// of one of them does not repair the other.
	assert.deepEqual(
		duplicateFindingMatches([{ ...finding, id: "F2", line: 99 }], [finding]),
		[],
		"the same words about a distant place are two defects",
	);
});

test("a finding without a line names every place", () => {
	const finding = {
		id: "F1",
		severity: "high",
		path: "src/a.ts",
		evidence: "the response is not checked",
		fix: "check the response",
	};
	// Without the line of both findings there is nothing that tells the
	// two places apart, so the finding names every place.
	assert.deepEqual(
		duplicateFindingMatches([finding], [{ ...finding, id: "F2", line: 99 }]),
		[{ id: "F1", index: 0 }],
		"a finding without a line names every place",
	);
});


test("the staged change of a file is uncertain when the index of the task start is not known", () => {
	const repo = repository();
	try {
		// The file was already staged when the task started: the index
		// holds a change that the task did not make.
		writeFileSync(join(repo.dir, "src", "a.ts"), "export const a = 100;\n");
		git(repo.dir, ["add", "--", "src/a.ts"]);
		// The task changed the working directory of the file and left the
		// index alone.
		writeFileSync(join(repo.dir, "src", "a.ts"), "export const a = 200;\n");
		// A file that the task changed in the working directory only: its
		// index still holds the revision, so it has no staged change.
		writeFileSync(join(repo.dir, "src", "b.ts"), "export const b = 20;\n");
		const capture = captureScope(repo.dir, ["src/a.ts", "src/b.ts"], {
			baselineFiles: repo.baselineFiles,
		});
		assert.deepEqual(
			capture.stagedUncertain,
			["src/a.ts"],
			"only the file with a staged change is uncertain",
		);
		assert.match(
			capture.patch,
			/the index of the task start is not known/,
			"the staged part of the patch says that it is uncertain",
		);
		assert.match(
			capture.patch,
			/the index against the revision the task started at/,
			"the staged part of the patch still says what it compares",
		);
		assert.ok(
			capture.manifest.some(
				(line) =>
					line.startsWith("src/a.ts") &&
					line.includes("the staged change is uncertain"),
			),
			"the manifest names the uncertain staged change",
		);
	} finally {
		repo.cleanup();
	}
});

test("the capture holds a symbolic link as a link", () => {
	const repo = repository();
	try {
		// The link points at nothing: the link itself is the change.
		symlinkSync("./nowhere.ts", join(repo.dir, "src", "link.ts"));
		const capture = captureScope(repo.dir, ["src/link.ts"], {
			baselineFiles: repo.baselineFiles,
		});
		assert.equal(capture.files.length, 1);
		assert.equal(capture.files[0].worktreeMode, "120000");
	} finally {
		repo.cleanup();
	}
});

test("the patch of an added link names the mode of a link", () => {
	const repo = repository();
	try {
		// The task adds a link: the link is the change, and the mode of
		// the link is part of the change.
		symlinkSync("./target.ts", join(repo.dir, "src", "link.ts"));
		const capture = captureScope(repo.dir, ["src/link.ts"], {
			baselineFiles: {},
		});
		assert.equal(capture.files.length, 1, "the link is part of the change");
		assert.match(
			capture.patch,
			/new file mode 120000/,
			`the patch names the mode of the link: ${capture.patch}`,
		);
		assert.doesNotMatch(
			capture.patch,
			/new file mode 100644/,
			"the patch does not name the mode of a file",
		);
	} finally {
		repo.cleanup();
	}
});

test("a file with a clean filter of the repository is not a change of the task", () => {
	const repo = repository();
	try {
		// The repository names a clean filter for the files of the source:
		// the index holds the content after that filter, and the working
		// directory holds the content before it. The task did not change
		// the file.
		writeFileSync(join(repo.dir, ".gitattributes"), "*.ts text eol=crlf\n");
		git(repo.dir, ["add", "--", ".gitattributes"]);
		git(repo.dir, ["commit", "--quiet", "-m", "the attributes"]);
		rmSync(join(repo.dir, "src", "b.ts"));
		git(repo.dir, ["checkout", "--", "src/b.ts"]);
		const capture = captureScope(repo.dir, ["src/b.ts"], {
			baselineFiles: {},
		});
		assert.equal(
			capture.files.length,
			0,
			"the file the task did not change is not a change of the task",
		);
		assert.equal(capture.patch, "", "the patch of the task holds no file");
	} finally {
		repo.cleanup();
	}
});

test("a file that is there but cannot be read is not a deletion", (t) => {
	const repo = repository();
	try {
		// The task changed the file and the file cannot be read any more:
		// the capture cannot say what the change of the file is, and a
		// file that is there is not a deletion.
		writeFileSync(join(repo.dir, "src", "b.ts"), "export const b = 22;\n");
		chmodSync(join(repo.dir, "src", "b.ts"), 0o000);
		if (readable(join(repo.dir, "src", "b.ts"))) {
			t.skip("the file is still readable: the test cannot prove anything");
			return;
		}
		const capture = captureScope(repo.dir, ["src/b.ts"], {
			baselineFiles: {},
		});
		assert.equal(capture.files.length, 0, "the file is not part of the change");
		assert.equal(
			capture.problems.length,
			1,
			"the capture names the file it could not read",
		);
		assert.match(
			capture.problems[0] ?? "",
			/src\/b\.ts: the change of the file could not be read/,
			"the problem names the file",
		);
		assert.doesNotMatch(
			capture.patch,
			/deleted file mode/,
			"the patch does not show the deletion of the file",
		);
	} finally {
		repo.cleanup();
	}
});

test("a file whose snapshot cannot be written is not a deletion", () => {
	const repo = repository();
	try {
		// The bytes of the file are read, but the snapshot of them cannot
		// be written: the difference of the file cannot be shown.
		writeFileSync(join(repo.dir, "src", "b.ts"), "export const b = 22;\n");
		const before = process.env.TMPDIR;
		process.env.TMPDIR = join(repo.dir, "no-such-directory");
		try {
			const capture = captureScope(repo.dir, ["src/b.ts"], {
				baselineFiles: {},
			});
			assert.equal(capture.files.length, 0, "the file is not part of the change");
			assert.match(
				capture.problems[0] ?? "",
				/src\/b\.ts: the change of the file could not be read/,
				"the problem names the file",
			);
			assert.doesNotMatch(
				capture.patch,
				/deleted file mode/,
				"the patch does not show the deletion of the file",
			);
		} finally {
			if (before === undefined) delete process.env.TMPDIR;
			else process.env.TMPDIR = before;
		}
	} finally {
		repo.cleanup();
	}
});

test("the patch names the mode of the file and not the mode of the snapshot", () => {
	const repo = repository();
	try {
		// The task staged the addition of a file that is executable: the
		// file of the index is a script, and the patch has to say so.
		writeFileSync(join(repo.dir, "src", "new.sh"), "echo new\n");
		chmodSync(join(repo.dir, "src", "new.sh"), 0o755);
		git(repo.dir, ["add", "--", "src/new.sh"]);
		const capture = captureScope(repo.dir, ["src/new.sh"], {
			baselineFiles: {},
		});
		assert.match(
			capture.patch,
			/new file mode 100755/,
			`the staged part names the mode of the file: ${capture.patch}`,
		);
		assert.doesNotMatch(
			capture.patch,
			/new file mode 100644/,
			`the staged part does not name the mode of the snapshot: ${capture.patch}`,
		);
	} finally {
		repo.cleanup();
	}
});

test("the patch names the mode of a file that the task deleted from the index", () => {
	const repo = repository();
	try {
		// The file was executable when the task started, and the task
		// deleted it from the index: the patch has to say that the file
		// it deleted was a script.
		chmodSync(join(repo.dir, "src", "b.ts"), 0o755);
		git(repo.dir, ["add", "--", "src/b.ts"]);
		git(repo.dir, ["commit", "--quiet", "-m", "an executable file"]);
		git(repo.dir, ["rm", "--quiet", "--", "src/b.ts"]);
		const capture = captureScope(repo.dir, ["src/b.ts"], {
			baselineFiles: {},
		});
		assert.match(
			capture.patch,
			/deleted file mode 100755/,
			`the patch names the mode of the deleted file: ${capture.patch}`,
		);
		assert.doesNotMatch(
			capture.patch,
			/deleted file mode 100644/,
			`the patch does not name the mode of the snapshot: ${capture.patch}`,
		);
	} finally {
		repo.cleanup();
	}
});

test("the patch names the mode of a file that the task deleted from the working directory", () => {
	const repo = repository();
	try {
		// The file was executable when the task started, and the task
		// deleted it from the working directory.
		chmodSync(join(repo.dir, "src", "b.ts"), 0o755);
		git(repo.dir, ["add", "--", "src/b.ts"]);
		git(repo.dir, ["commit", "--quiet", "-m", "an executable file"]);
		rmSync(join(repo.dir, "src", "b.ts"));
		const capture = captureScope(repo.dir, ["src/b.ts"], {
			baselineFiles: {},
		});
		assert.match(
			capture.patch,
			/deleted file mode 100755/,
			`the patch names the mode of the deleted file: ${capture.patch}`,
		);
		assert.doesNotMatch(
			capture.patch,
			/deleted file mode 100644/,
			`the patch does not name the mode of the snapshot: ${capture.patch}`,
		);
	} finally {
		repo.cleanup();
	}
});

test("the patch does not name a change of the mode that the task never made", () => {
	const repo = repository();
	try {
		// The file was executable when the task started and it is
		// executable now: the task changed the content and nothing else.
		// The patch must not say that the task changed the mode.
		chmodSync(join(repo.dir, "src", "b.ts"), 0o755);
		git(repo.dir, ["add", "--", "src/b.ts"]);
		git(repo.dir, ["commit", "--quiet", "-m", "an executable file"]);
		writeFileSync(join(repo.dir, "src", "b.ts"), "export const b = 20;\n");
		const capture = captureScope(repo.dir, ["src/b.ts"], {
			baselineFiles: {},
		});
		assert.match(
			capture.patch,
			/-export const b = 2;/,
			`the patch names the change of the content: ${capture.patch}`,
		);
		assert.doesNotMatch(
			capture.patch,
			/old mode 100644/,
			`the patch does not name a change of the mode: ${capture.patch}`,
		);
		assert.doesNotMatch(
			capture.patch,
			/new mode 100755/,
			`the patch does not name a change of the mode: ${capture.patch}`,
		);
	} finally {
		repo.cleanup();
	}
});

test("the patch of a file that was dirty when the task started does not name a change of the mode", () => {
	const repo = repository();
	try {
		// The file was executable and already changed when the task
		// started. The task changed the content of the file and nothing
		// else, so the patch must not name a change of the mode. The
		// blob of the dirty file is written to the object database the
		// way the workflow writes it.
		chmodSync(join(repo.dir, "src", "b.ts"), 0o755);
		git(repo.dir, ["add", "--", "src/b.ts"]);
		git(repo.dir, ["commit", "--quiet", "-m", "an executable file"]);
		writeFileSync(join(repo.dir, "src", "b.ts"), "export const b = 20;\n");
		const baseline = {
			"src/b.ts": git(repo.dir, ["hash-object", "-w", "--", "src/b.ts"]).trim(),
		};
		writeFileSync(join(repo.dir, "src", "b.ts"), "export const b = 30;\n");
		const capture = captureScope(repo.dir, ["src/b.ts"], {
			baselineFiles: baseline,
		});
		assert.match(
			capture.patch,
			/-export const b = 20;/,
			`the patch names the change against the state of the task start: ${capture.patch}`,
		);
		assert.doesNotMatch(
			capture.patch,
			/old mode 100644/,
			`the patch does not name a change of the mode: ${capture.patch}`,
		);
	} finally {
		repo.cleanup();
	}
});
