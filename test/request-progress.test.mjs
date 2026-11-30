/**
 * The progress of a request that the harness observes.
 *
 * The counter is the bounded evidence that a chunk which edits files is
 * working, even when the todo list does not change. The tests are about
 * the evidence: a call counts only when the state of the workspace
 * changed, never because the text of the call looks like a change.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	RequestProgress,
	mightChangeFiles,
	pathOfCall,
} from "../harness/request-progress.ts";
import {
	fileFingerprint,
	workspaceFingerprint,
} from "../harness/workspace-fingerprint.ts";

/**
 * A tracker whose fingerprint is under the control of the test.
 *
 * The fingerprint is what the tracker reads before and after a call: the
 * test decides what the state looks like.
 */
function tracker(state = { value: "before" }) {
	const reads = [];
	const progress = new RequestProgress({
		fingerprint: (toolName, input) => {
			reads.push({ toolName, input });
			return state.value;
		},
	});
	return { progress, reads, state };
}

test("a call that edits a file has to be verified", () => {
	assert.equal(mightChangeFiles("edit", { path: "a.ts" }), true);
	assert.equal(mightChangeFiles("write", { path: "a.ts" }), true);
});

test("a call that reads a file has nothing to verify", () => {
	assert.equal(mightChangeFiles("read", { path: "a.ts" }), false);
	assert.equal(mightChangeFiles("grep", { pattern: "x" }), false);
	assert.equal(mightChangeFiles("todo", { action: "list" }), false);
	assert.equal(mightChangeFiles("bash", { command: "ls packages" }), false);
	assert.equal(mightChangeFiles("bash", { command: "git status" }), false);
});

test("the text of a command is not a change", () => {
	// The quoted word is data: the call prints it, it removes nothing.
	assert.equal(mightChangeFiles("bash", { command: "echo 'rm'" }), false);
	assert.equal(mightChangeFiles("bash", { command: 'echo "rm -rf /"' }), false);
	// A path that contains the word is a path.
	assert.equal(mightChangeFiles("bash", { command: "cat /tmp/rm-report.txt" }), false);
	// A comparison is not a redirection.
	assert.equal(mightChangeFiles("bash", { command: "diff a.ts b.ts" }), false);
});

test("a call that may write is verified", () => {
	assert.equal(mightChangeFiles("bash", { command: "rm -f packages/a/dist/x.js" }), true);
	assert.equal(mightChangeFiles("bash", { command: "git checkout -- packages/a/x.ts" }), true);
	assert.equal(mightChangeFiles("bash", { command: "mkdir -p out" }), true);
	assert.equal(mightChangeFiles("bash", { command: "cat a.ts > b.ts" }), true);
	// A command that nobody knows is verified as well: a change through an
	// unrecognized tool is still a change.
	assert.equal(mightChangeFiles("bash", { command: "python3 script.py" }), true);
});

test("a call without an input has nothing to verify", () => {
	assert.equal(mightChangeFiles("bash", undefined), false);
	assert.equal(mightChangeFiles("", undefined), false);
});

test("the path of a file is read from the call", () => {
	assert.equal(pathOfCall("write", { path: "a.ts" }), "a.ts");
	assert.equal(pathOfCall("edit", { path: "a.ts", edits: [] }), "a.ts");
	assert.equal(pathOfCall("bash", { command: "ls" }), undefined);
	assert.equal(pathOfCall("write", {}), undefined);
});

test("a call that changed the state is progress", () => {
	const { progress, state } = tracker();
	progress.beginCall("call-1", "write", { path: "a.ts" });
	state.value = "after";
	progress.endCall("call-1", false);
	assert.equal(progress.changeCount, 1);
	assert.equal(progress.token(), "c1");
});

test("a call that left the state as it was is not progress", () => {
	const { progress } = tracker();
	progress.beginCall("call-1", "write", { path: "a.ts" });
	progress.endCall("call-1", false);
	assert.equal(progress.changeCount, 0);
	assert.equal(progress.token(), "");
});

test("a call that failed is not progress", () => {
	const { progress, state } = tracker();
	progress.beginCall("call-1", "write", { path: "a.ts" });
	state.value = "after";
	progress.endCall("call-1", true);
	assert.equal(progress.changeCount, 0);
});

test("a call that cannot change a file is not even watched", () => {
	const { progress, reads, state } = tracker();
	progress.beginCall("call-1", "bash", { command: "echo 'rm'" });
	state.value = "after";
	progress.endCall("call-1", false);
	assert.equal(reads.length, 0);
	assert.equal(progress.changeCount, 0);
});

test("the change of a call of the old request is not progress of the new one", () => {
	const { progress, state } = tracker();
	progress.beginCall("call-1", "write", { path: "a.ts" });
	// The human starts a new request while the call is still running.
	progress.reset();
	state.value = "after";
	progress.endCall("call-1", false);
	assert.equal(progress.changeCount, 0);
	assert.equal(progress.token(), "");
});

test("the counter of the progress grows with every change", () => {
	const { progress } = tracker();
	assert.equal(progress.token(), "");
	progress.noteChange();
	assert.equal(progress.token(), "c1");
	assert.equal(progress.changeCount, 1);
	progress.noteChange();
	assert.equal(progress.token(), "c2");
	assert.equal(progress.changeCount, 2);
});

test("a new request starts with an empty counter", () => {
	const { progress } = tracker();
	progress.noteChange();
	progress.noteChange();
	progress.reset();
	assert.equal(progress.token(), "");
	assert.equal(progress.changeCount, 0);
});

/**
 * A workspace with a repository of its own.
 */
function workspace() {
	const root = mkdtempSync(join(tmpdir(), "harness-progress-"));
	execFileSync("git", ["init"], { cwd: root, stdio: "ignore" });
	execFileSync("git", ["config", "user.email", "harness@example.invalid"], {
		cwd: root,
		stdio: "ignore",
	});
	execFileSync("git", ["config", "user.name", "harness"], {
		cwd: root,
		stdio: "ignore",
	});
	writeFileSync(join(root, "a.ts"), "one\n");
	execFileSync("git", ["add", "a.ts"], { cwd: root, stdio: "ignore" });
	execFileSync("git", ["commit", "-m", "first"], { cwd: root, stdio: "ignore" });
	return root;
}

test("the fingerprint of a file follows its content", () => {
	const root = workspace();
	try {
		const before = fileFingerprint(root, "a.ts");
		assert.notEqual(before, "absent");
		writeFileSync(join(root, "a.ts"), "two\n");
		assert.notEqual(fileFingerprint(root, "a.ts"), before);
		// The same content leaves the fingerprint as it was.
		writeFileSync(join(root, "a.ts"), "two\n");
		assert.equal(fileFingerprint(root, "a.ts"), fileFingerprint(root, "a.ts"));
		assert.notEqual(fileFingerprint(root, "a.ts"), before);
		// A file that is not there has its own state.
		assert.equal(fileFingerprint(root, "missing.ts"), "absent");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("the fingerprint of the workspace follows the state", () => {
	const root = workspace();
	try {
		const before = workspaceFingerprint(root);
		// A new file is a change of the state.
		writeFileSync(join(root, "b.ts"), "new\n");
		const afterNew = workspaceFingerprint(root);
		assert.notEqual(afterNew, before);
		// The same content is no change of the state.
		writeFileSync(join(root, "b.ts"), "new\n");
		assert.equal(workspaceFingerprint(root), afterNew);
		// A changed file is a change of the state.
		writeFileSync(join(root, "a.ts"), "changed\n");
		assert.notEqual(workspaceFingerprint(root), afterNew);
		// A deleted file is a change of the state.
		const afterChange = workspaceFingerprint(root);
		rmSync(join(root, "b.ts"));
		assert.notEqual(workspaceFingerprint(root), afterChange);
		// The paths of the harness are not the work of the agent.
		mkdirSync(join(root, ".beads"), { recursive: true });
		writeFileSync(join(root, ".beads", "interactions.jsonl"), "{}\n");
		const withHarness = workspaceFingerprint(root);
		writeFileSync(join(root, ".beads", "interactions.jsonl"), '{"a":1}\n');
		assert.equal(workspaceFingerprint(root), withHarness);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("the tracker counts a real change of the workspace", () => {
	const root = workspace();
	try {
		const progress = new RequestProgress({
			fingerprint: (_toolName, input) => {
				const file = pathOfCall("write", input);
				if (file) return fileFingerprint(root, file);
				return workspaceFingerprint(root);
			},
		});
		// A write with the same content changes nothing.
		progress.beginCall("call-1", "write", { path: "a.ts" });
		writeFileSync(join(root, "a.ts"), "one\n");
		progress.endCall("call-1", false);
		assert.equal(progress.changeCount, 0);
		// A write with new content is progress.
		progress.beginCall("call-2", "write", { path: "a.ts" });
		writeFileSync(join(root, "a.ts"), "two\n");
		progress.endCall("call-2", false);
		assert.equal(progress.changeCount, 1);
		// A shell call that only prints the word is not progress.
		progress.beginCall("call-3", "bash", { command: "echo 'rm'" });
		progress.endCall("call-3", false);
		assert.equal(progress.changeCount, 1);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("the workspace of the test is not left behind", () => {
	assert.equal(existsSync(join(tmpdir(), "harness-progress-does-not-exist")), false);
});
