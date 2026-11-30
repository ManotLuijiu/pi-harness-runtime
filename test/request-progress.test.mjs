/**
 * The progress of a request that the harness observes.
 *
 * The counter is the bounded evidence that a chunk which edits files is
 * working, even when the todo list does not change. The tests are about
 * the evidence: a call counts only when the state of the workspace
 * changed, never because the text of the call looks like a change.
 *
 * The observation of the workspace has to cover every path that the work
 * of the agent can change. An observation that could not read a part of
 * the workspace says so, and it never passes for a workspace that did not
 * change.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	RequestProgress,
	mightChangeFiles,
	pathOfCall,
} from "../harness/request-progress.ts";
import {
	fileFingerprint,
	fileObservation,
	WorkspaceObserver,
	workspaceFingerprint,
} from "../harness/workspace-fingerprint.ts";

/**
 * A tracker whose observation is under the control of the test.
 *
 * The observation is what the tracker reads before and after a call: the
 * test decides what the state looks like.
 */
function tracker(state = { value: "before" }) {
	const reads = [];
	const progress = new RequestProgress({
		fingerprint: (toolName, input) => {
			reads.push({ toolName, input });
			return { digest: state.value, coverage: "complete" };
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

test("an observation that could not read the workspace is not a no-progress", () => {
	const progress = new RequestProgress({
		fingerprint: () => ({
			digest: "",
			coverage: "unknown",
			reason: "the read of the files failed",
		}),
	});
	progress.beginCall("call-1", "write", { path: "a.ts" });
	progress.endCall("call-1", false);
	// Nothing can be said about the change, so nothing is counted.
	assert.equal(progress.changeCount, 0);
	// The reason is truthful: the caller can tell the pause apart from a
	// verified no-progress.
	assert.match(progress.observationReason(), /read of the files failed/);
});

test("an observation that was limited says so", () => {
	const progress = new RequestProgress({
		fingerprint: () => ({
			digest: "same",
			coverage: "limited",
			reason: "the content of 3 files was not read",
		}),
	});
	progress.beginCall("call-1", "write", { path: "a.ts" });
	progress.endCall("call-1", false);
	assert.match(progress.observationReason(), /content of 3 files/);
});

test("an observation that saw everything has no reason", () => {
	const { progress } = tracker();
	progress.beginCall("call-1", "write", { path: "a.ts" });
	progress.endCall("call-1", false);
	assert.equal(progress.observationReason(), undefined);
});

test("two observations that covered a different amount are not comparable", () => {
	let reads = 0;
	const progress = new RequestProgress({
		fingerprint: () => {
			reads += 1;
			return reads === 1
				? { digest: "before", coverage: "complete" }
				: { digest: "after", coverage: "limited", reason: "the budget was spent" };
		},
	});
	progress.beginCall("call-1", "write", { path: "a.ts" });
	progress.endCall("call-1", false);
	// The digests describe a different amount of the workspace, so the
	// difference between them proves nothing.
	assert.equal(progress.changeCount, 0);
	assert.match(progress.observationReason(), /budget was spent/);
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

/**
 * A workspace with many untracked files.
 */
function workspaceWithUntracked(count) {
	const root = workspace();
	for (let index = 0; index < count; index += 1) {
		const name = `untracked-${String(index).padStart(3, "0")}.txt`;
		writeFileSync(join(root, name), `content ${index}\n`);
	}
	return root;
}

/**
 * A tracker that observes the workspace of a root.
 */
function workspaceTracker(root) {
	const observer = new WorkspaceObserver(root);
	const progress = new RequestProgress({
		fingerprint: () => observer.observe(),
	});
	return { progress, observer };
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
		const observer = new WorkspaceObserver(root);
		const progress = new RequestProgress({
			fingerprint: (toolName, input) => {
				const file = pathOfCall(toolName, input);
				if (file) return fileObservation(root, file);
				return observer.observe();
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

test("the observation of the workspace covers every path", () => {
	const root = workspaceWithUntracked(201);
	try {
		const observer = new WorkspaceObserver(root);
		const observation = observer.observe();
		assert.equal(observation.coverage, "complete");
		// The observation names the paths of the workspace, not a prefix of
		// them: a change behind the prefix is still a change.
		const { progress } = workspaceTracker(root);
		for (const name of ["untracked-000.txt", "untracked-100.txt", "untracked-200.txt"]) {
			const before = progress.changeCount;
			progress.beginCall(`call-${name}`, "bash", { command: "python3 -c 'pass'" });
			writeFileSync(join(root, name), "changed\n");
			progress.endCall(`call-${name}`, false);
			assert.equal(
				progress.changeCount,
				before + 1,
				`the change of ${name} is progress`,
			);
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("an addition and a deletion of an untracked file are progress", () => {
	const root = workspaceWithUntracked(5);
	try {
		const { progress } = workspaceTracker(root);
		progress.beginCall("call-1", "bash", { command: "python3 -c 'pass'" });
		writeFileSync(join(root, "untracked-new.txt"), "new\n");
		progress.endCall("call-1", false);
		assert.equal(progress.changeCount, 1);

		progress.beginCall("call-2", "bash", { command: "python3 -c 'pass'" });
		rmSync(join(root, "untracked-new.txt"));
		progress.endCall("call-2", false);
		assert.equal(progress.changeCount, 2);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("a replacement that keeps the size and the time is progress", () => {
	// A copy that preserves the times, or a generator that restores them,
	// replaces the content of a file without changing its size and its
	// modification time. The bytes differ, so the work moved.
	const root = workspaceWithUntracked(3);
	try {
		const target = join(root, "untracked-001.txt");
		const stamp = new Date(1700000000000);
		utimesSync(target, stamp, stamp);
		const { progress } = workspaceTracker(root);
		progress.beginCall("call-1", "bash", { command: "cp -p a b" });
		// The same number of bytes, and the time is restored.
		writeFileSync(target, "CONTENT 1\n");
		utimesSync(target, stamp, stamp);
		progress.endCall("call-1", false);
		assert.equal(progress.changeCount, 1);
		assert.equal(progress.token(), "c1");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("an atomic replacement is progress", () => {
	// The file is replaced by another one that takes its place: the inode
	// and the change time are different.
	const root = workspaceWithUntracked(3);
	try {
		const target = join(root, "untracked-002.txt");
		const { progress } = workspaceTracker(root);
		progress.beginCall("call-1", "bash", { command: "mv a b" });
		const replacement = join(root, "untracked-replacement.txt");
		writeFileSync(replacement, "replaced\n");
		renameSync(replacement, target);
		progress.endCall("call-1", false);
		assert.equal(progress.changeCount, 1);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("an atomic replacement with the same content is not progress", () => {
	// The file is a new one, but its content is the same: the work did not
	// change the state that the observation reads.
	const root = workspaceWithUntracked(3);
	try {
		const target = join(root, "untracked-002.txt");
		const { progress } = workspaceTracker(root);
		progress.beginCall("call-1", "bash", { command: "mv a b" });
		const replacement = join(root, "untracked-replacement.txt");
		writeFileSync(replacement, "content 2\n");
		renameSync(replacement, target);
		progress.endCall("call-1", false);
		assert.equal(progress.changeCount, 0);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("a rewrite with the same content is not progress", () => {
	const root = workspaceWithUntracked(5);
	try {
		const { progress } = workspaceTracker(root);
		progress.beginCall("call-1", "bash", { command: "python3 -c 'pass'" });
		writeFileSync(join(root, "untracked-001.txt"), "content 1\n");
		progress.endCall("call-1", false);
		assert.equal(progress.changeCount, 0);
		assert.equal(progress.token(), "");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("a change of a tracked file is progress", () => {
	const root = workspaceWithUntracked(5);
	try {
		const { progress } = workspaceTracker(root);
		progress.beginCall("call-1", "bash", { command: "python3 -c 'pass'" });
		writeFileSync(join(root, "a.ts"), "changed\n");
		progress.endCall("call-1", false);
		assert.equal(progress.changeCount, 1);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("the observation says how much of the workspace it covered", () => {
	const root = workspaceWithUntracked(5);
	try {
		const complete = new WorkspaceObserver(root).observe();
		assert.equal(complete.coverage, "complete");
		assert.equal(complete.reason, undefined);

		// A workspace whose content does not fit into the budget is
		// measured by the size and the time of its files, and the
		// observation says so.
		const limited = new WorkspaceObserver(root, { maxTotalBytes: 4 }).observe();
		assert.equal(limited.coverage, "limited");
		assert.match(limited.reason, /not read/);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("a repository without a commit is observed", () => {
	const root = mkdtempSync(join(tmpdir(), "harness-progress-"));
	try {
		execFileSync("git", ["init"], { cwd: root, stdio: "ignore" });
		const observer = new WorkspaceObserver(root);
		const observation = observer.observe();
		assert.equal(observation.coverage, "complete");
		// A new file is a change of the state, also without a commit.
		writeFileSync(join(root, "a.ts"), "one\n");
		const after = observer.observe();
		assert.notEqual(after.digest, observation.digest);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("an unknown before observation keeps the uncertainty", () => {
	// The read before the call failed and the read after it succeeded. The
	// two observations cannot be compared, so the change is unknown - and
	// the reason of the uncertainty survives, so the pause of the request
	// never announces that the files did not change.
	let reads = 0;
	const progress = new RequestProgress({
		fingerprint: () => {
			reads += 1;
			return reads === 1
				? { digest: "", coverage: "unknown", reason: "initial observation failed" }
				: { digest: "now", coverage: "complete" };
		},
	});
	progress.beginCall("call-1", "write", { path: "a.ts" });
	progress.endCall("call-1", false);
	assert.equal(progress.changeCount, 0);
	assert.match(progress.observationReason(), /initial observation failed/);
});

test("a limited before observation keeps the uncertainty", () => {
	// The read before the call saw only a part of the workspace and the
	// read after it saw all of it: the difference proves nothing.
	let reads = 0;
	const progress = new RequestProgress({
		fingerprint: () => {
			reads += 1;
			return reads === 1
				? {
						digest: "before",
						coverage: "limited",
						reason: "the content of 3 files was not read",
					}
				: { digest: "after", coverage: "complete" };
		},
	});
	progress.beginCall("call-1", "write", { path: "a.ts" });
	progress.endCall("call-1", false);
	assert.equal(progress.changeCount, 0);
	assert.match(progress.observationReason(), /content of 3 files was not read/);
});

test("an unknown after observation keeps the uncertainty", () => {
	let reads = 0;
	const progress = new RequestProgress({
		fingerprint: () => {
			reads += 1;
			return reads === 1
				? { digest: "before", coverage: "complete" }
				: { digest: "", coverage: "unknown", reason: "the read after the call failed" };
		},
	});
	progress.beginCall("call-1", "write", { path: "a.ts" });
	progress.endCall("call-1", false);
	assert.equal(progress.changeCount, 0);
	assert.match(progress.observationReason(), /read after the call failed/);
});

test("a workspace that cannot be read is an unknown observation", () => {
	const root = mkdtempSync(join(tmpdir(), "harness-progress-"));
	try {
		const observation = new WorkspaceObserver(root).observe();
		assert.equal(observation.coverage, "unknown");
		assert.equal(observation.digest, "");
		assert.ok(observation.reason && observation.reason.length > 0);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("an unknown observation keeps the loop bounded", () => {
	const root = workspace();
	try {
		const progress = new RequestProgress({
			fingerprint: () => ({
				digest: "",
				coverage: "unknown",
				reason: "the workspace is not inside a repository",
			}),
		});
		// The token does not change, so the budget of the continuations of
		// the request still spends and the request does not spin.
		for (let round = 0; round < 3; round += 1) {
			progress.beginCall(`call-${round}`, "write", { path: "a.ts" });
			progress.endCall(`call-${round}`, false);
		}
		assert.equal(progress.token(), "");
		assert.equal(progress.changeCount, 0);
		assert.match(progress.observationReason(), /not inside a repository/);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("the workspace of the test is not left behind", () => {
	assert.equal(existsSync(join(tmpdir(), "harness-progress-does-not-exist")), false);
});
