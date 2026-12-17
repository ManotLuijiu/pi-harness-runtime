/**
 * The review scope.
 *
 * The scope of the review is the diff of the task: the changes since the
 * revision the task started at, including the uncommitted ones. It is never
 * the whole repository. A large scope is split into logical chunks so the
 * review can run per module.
 */

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { ReviewChunk } from "./types.js";

/** Directories that never belong to a review scope. */
export const EXCLUDED_SCOPE_PREFIXES: string[] = [
	"node_modules",
	"dist",
	"build",
	"out",
	"coverage",
	".next",
	".turbo",
	".cache",
	"vendor",
	"__pycache__",
];

/** Is the path part of a review scope? */
export function isReviewablePath(file: string): boolean {
	const path = file.trim().replace(/^\.\//, "");
	if (!path) return false;
	// An excluded directory is excluded everywhere in the path, not only at
	// its root: "packages/foo/dist/index.js" is generated as well.
	const segments = path.split("/").filter(Boolean);
	return !segments.some((segment) => EXCLUDED_SCOPE_PREFIXES.includes(segment));
}

interface GitResult {
	ok: boolean;
	stdout: string;
}

function runGit(root: string, args: string[]): GitResult {
	try {
		const result = spawnSync("git", ["-C", root, ...args], {
			encoding: "utf8",
			timeout: 20_000,
			shell: false,
			maxBuffer: 16 * 1024 * 1024,
		});
		if (result.error || result.status !== 0) return { ok: false, stdout: "" };
		return { ok: true, stdout: result.stdout ?? "" };
	} catch {
		return { ok: false, stdout: "" };
	}
}

/**
 * Run a diff of Git.
 *
 * A diff that compares two files outside the repository (`--no-index`)
 * exits with 1 when the files differ. That is the difference the reviewer
 * wants to see, not a failure, so the output of such a diff is kept.
 */
function runGitDiff(root: string, args: string[]): GitResult {
	// A diff that compares two files outside the repository resolves its
	// paths against the working directory, so the comparison runs in the
	// workspace itself.
	const outside = args.includes("--no-index");
	try {
		const result = spawnSync("git", outside ? args : ["-C", root, ...args], {
			cwd: outside ? root : undefined,
			encoding: "utf8",
			timeout: 20_000,
			shell: false,
			maxBuffer: 16 * 1024 * 1024,
		});
		if (result.error) return { ok: false, stdout: "" };
		const status = result.status ?? 0;
		if (status !== 0 && status !== 1) return { ok: false, stdout: "" };
		return { ok: true, stdout: result.stdout ?? "" };
	} catch {
		return { ok: false, stdout: "" };
	}
}

/** Is the workspace a Git repository? */
export function isGitRepository(root: string): boolean {
	const result = runGit(root, ["rev-parse", "--is-inside-work-tree"]);
	return result.ok && result.stdout.trim() === "true";
}

/** The current revision of the workspace. */
export function currentRevision(root: string): string | null {
	const result = runGit(root, ["rev-parse", "HEAD"]);
	const revision = result.stdout.trim();
	return result.ok && revision ? revision : null;
}

/** Does the revision exist in the repository? */
export function revisionExists(root: string, revision: string): boolean {
	return runGit(root, ["cat-file", "-e", `${revision}^{commit}`]).ok;
}

/** The measured size of a scope. */
export interface ScopeMetrics {
	files: number;
	modules: number;
	changedLines: number;
}

/**
 * The baseline of a task.
 *
 * The baseline answers "what was already there when this task started".
 * The revision names the commits that came before, and the content hash of
 * the files that were already changed names the work that was not committed
 * yet. A task that comes after another one therefore reviews its own
 * changes and not the changes of the task before it.
 */
export interface TaskBaseline {
	/** The revision the task started at. */
	revision: string | null;
	/** The content hash of the files that were already changed. */
	dirty: Record<string, string>;
	/**
	 * The index of the task start.
	 *
	 * The index holds the work that was staged when the task started. A
	 * review that measures the index of now against the revision of the
	 * task start sends that work to the reviewer, and the task did not
	 * make it. The snapshot names the files that were staged, with their
	 * content and their mode, so that the staged part of a review is the
	 * work of the task and not the work that came before it.
	 *
	 * The index agrees with the revision for every file that was not
	 * staged, so only the staged files are named here.
	 */
	index: Record<string, IndexEntry>;
}

/**
 * The state of a file in the index.
 *
 * A file that was staged for deletion has no entry in the index: the
 * state of such a file is the absence.
 */
export interface IndexEntry {
	/** The content of the file in the index. */
	blob: string | null;
	/** The mode of the file in the index. */
	mode: string | null;
}

/**
 * The state of a file that was absent when the task started.
 *
 * A file that does not exist is not a file with an unknown content: the
 * difference decides whether a path is a change of the task (it was added)
 * or the state that came before it (it was already gone).
 */
export const ABSENT_STATE = "absent";

/**
 * The state of a file whose content could not be read.
 *
 * An unknown state is never a clean state: the scope keeps the file and
 * says that the state could not be read.
 */
export const UNKNOWN_STATE = "unknown";

/** Is the state the marker of a file that is absent? */
export function isAbsentState(state: string | undefined): boolean {
	return state === ABSENT_STATE;
}

/** Is the state the marker of a file whose content could not be read? */
export function isUnknownState(state: string | undefined): boolean {
	return state === UNKNOWN_STATE;
}

/**
 * Is the state the content of a file?
 *
 * A content state is the hash of the content. The markers of an absent and
 * of an unknown file are not content, and they never collide with a hash.
 */
function isContentState(state: string | undefined): state is string {
	return (
		typeof state === "string" &&
		state.length > 0 &&
		state !== ABSENT_STATE &&
		state !== UNKNOWN_STATE
	);
}

/**
 * The state of the files of the workspace.
 *
 * Every file gets a state: the hash of its content, the marker of a file
 * that is absent, or the marker of a file whose content could not be read.
 * The state of a file that cannot be read is not the state of a file that
 * is gone: the first is unknown, the second is absent.
 *
 * With `write` the blobs are stored in the object database of the
 * repository (the way `git stash` stores its content). The content of the
 * task that starts then stays readable, so the diff of the task can be shown
 * against the state it started from.
 */
export function stateOfFiles(
	root: string,
	files: string[],
	options: { write?: boolean } = {},
): Map<string, string> {
	const states = new Map<string, string>();
	const args = options.write ? ["hash-object", "-w", "--"] : ["hash-object", "--"];
	const chunkSize = 100;
	for (let start = 0; start < files.length; start += chunkSize) {
		const chunk = files.slice(start, start + chunkSize);
		if (chunk.length === 0) continue;
		const result = runGit(root, [...args, ...chunk]);
		const lines = result.ok
			? result.stdout.split("\n").map((line) => line.trim()).filter(Boolean)
			: [];
		if (lines.length === chunk.length) {
			chunk.forEach((file, index) => {
				const hash = lines[index] ?? "";
				if (hash) states.set(file, hash);
			});
			continue;
		}
		// A file that cannot be read takes a line of the output with it, so
		// the hashes of the batch no longer belong to the files of the
		// batch. The files are hashed one by one then: the state of
		// another file would describe the wrong file.
		for (const file of chunk) {
			states.set(file, stateOfFile(root, file, options));
		}
	}
	return states;
}

/**
 * The state of one file.
 *
 * A file that does not exist is absent. A file that exists but cannot be
 * hashed is unknown: the difference matters, because a file that is gone
 * is a change that the task can explain, and a file whose content cannot
 * be read is a state that nobody can explain.
 */
function stateOfFile(root: string, file: string, options: { write?: boolean }): string {
	if (!existsSync(join(root, file))) return ABSENT_STATE;
	const args = options.write ? ["hash-object", "-w", "--"] : ["hash-object", "--"];
	const result = runGit(root, [...args, file]);
	if (!result.ok) return UNKNOWN_STATE;
	const hash = result.stdout.trim();
	return hash ? hash : UNKNOWN_STATE;
}

/**
 * The names that Git printed, with the NUL delimiter.
 *
 * Git quotes the name of a file that holds a character outside the ASCII
 * range, and a quoted name is not the name of the file: the file is then
 * missing from the scope of a review without a word. The names are
 * therefore read with the NUL delimiter, which keeps every name as it is.
 */
function namesOf(stdout: string): string[] {
	return stdout.split("\0").filter((name) => name.length > 0);
}

/**
 * The files that are changed in the workspace.
 *
 * The changes against the revision cover the committed and the uncommitted
 * ones; the untracked files are the new ones.
 */
function changedFiles(root: string, revision: string | null): string[] {
	const files = new Set<string>();
	// The rename detection of Git reports a rename as one path, so the
	// path that is gone would not be part of the scope. The paths are
	// reported without the detection: a rename is a deletion and an
	// addition, and both have to be reviewed. The names are read with the
	// NUL delimiter, so that a name with a character outside the ASCII
	// range is the name of the file and not a quoted name.
	const diff = runGit(root, [
		"diff",
		"--no-renames",
		"--name-only",
		"-z",
		revision ?? "HEAD",
	]);
	if (diff.ok) {
		for (const file of namesOf(diff.stdout)) files.add(file);
	}
	const untracked = runGit(root, [
		"ls-files",
		"--others",
		"--exclude-standard",
		"-z",
	]);
	if (untracked.ok) {
		for (const file of namesOf(untracked.stdout)) files.add(file);
	}
	return [...files];
}

/**
 * The baseline of a task in the workspace.
 *
 * The baseline is captured once, when the task starts: it names the revision
 * the task started at and the changes that were already there.
 *
 * The content of the files that were already changed is stored in the object
 * database of the repository, so the baseline stays a real snapshot of the
 * workspace: a task that restores a file to the committed content or
 * deletes it can still be compared with the state it started from.
 */
export function captureBaseline(root: string): TaskBaseline {
	if (!isGitRepository(root)) return { revision: null, dirty: {}, index: {} };
	const revision = currentRevision(root);
	const dirty: Record<string, string> = {};
	// The state of every file that was already changed is kept, also the
	// state of a file that was already gone: a task that restores such a
	// file has to be able to tell that it added it.
	const states = stateOfFiles(root, changedFiles(root, revision), { write: true });
	for (const [file, state] of states) dirty[file] = state;
	return { revision, dirty, index: stagedEntries(root, revision) };
}

/**
 * The files that were staged when the task started.
 *
 * The index of the task start agrees with the revision for every file
 * that was not staged, so only the staged files have to be named. The
 * names come from the difference between the index and the revision, and
 * the entries come from the index itself. A file that was staged for
 * deletion is not in the index at all: the state of it is the absence.
 *
 * The names are read with the NUL delimiter, so a name that holds a
 * character outside the ASCII range stays as it is.
 */
export function stagedEntries(
	root: string,
	revision: string | null,
): Record<string, IndexEntry> {
	const entries: Record<string, IndexEntry> = {};
	if (!revision) return entries;
	const names = namesOf(
		runGit(root, ["diff", "--cached", "--name-only", "-z", revision]).stdout,
	);
	if (names.length === 0) return entries;
	const chunkSize = 100;
	for (let start = 0; start < names.length; start += chunkSize) {
		const chunk = names.slice(start, start + chunkSize);
		const listing = runGit(root, ["ls-files", "-s", "-z", "--", ...chunk]).stdout;
		// The entry of a file is "<mode> <content> <stage>", and the name
		// of the file follows it after a tab.
		for (const record of listing.split("\0")) {
			if (!record) continue;
			const tab = record.indexOf("\t");
			if (tab === -1) continue;
			const fields = record.slice(0, tab).split(" ");
			const path = record.slice(tab + 1);
			if (fields.length < 3 || !path) continue;
			entries[path] = { blob: fields[1] || null, mode: fields[0] || null };
		}
	}
	// A file that was staged for deletion is not in the index: the state
	// of it is the absence.
	for (const name of names) {
		if (!(name in entries)) entries[name] = { blob: null, mode: null };
	}
	return entries;
}

/** The scope of the review. */
export interface ScopeResult {
	files: string[];
	detected: boolean;
	reason: string;
	metrics: ScopeMetrics;
	/** The command that shows the change of a file of the scope. */
	evidence?: Record<string, string>;
	/** The files the task deleted. */
	deletedFiles?: string[];
}

/** The module a file belongs to (the review chunk it is grouped in). */
export function moduleKey(file: string): string {
	const parts = file.split("/").filter(Boolean);
	if (parts.length >= 2) {
		const root = parts[0];
		if (root === "packages" || root === "apps" || root === "services") {
			return `${root}/${parts[1]}`;
		}
		if (root === "harness") {
			return parts.length >= 3 ? `harness/${parts[1]}` : "harness";
		}
		return root;
	}
	return "root";
}

/** Count the modules a scope crosses. */
export function countModules(files: string[]): number {
	return new Set(files.map((file) => moduleKey(file))).size;
}

/** Parse `git diff --numstat` into the changed line count. */
export function parseNumstat(output: string): number {
	let lines = 0;
	for (const row of output.split("\n")) {
		const parts = row.split("\t");
		if (parts.length < 3) continue;
		const added = Number.parseInt(parts[0] ?? "", 10);
		const removed = Number.parseInt(parts[1] ?? "", 10);
		if (Number.isFinite(added)) lines += added;
		if (Number.isFinite(removed)) lines += removed;
	}
	return lines;
}

/**
 * Collect the files the review has to cover.
 *
 * The scope is the change of the task: the diff since the start revision
 * (committed and uncommitted) plus the untracked files. A workspace that is
 * not a Git repository has no honest scope, so nothing is reviewed.
 *
 * The files that were already changed when the task started are not the work
 * of this task: they leave the scope unless the work of the task changed them
 * further. The change of the task is therefore the scope, not the history of
 * the session.
 *
 * The files of the baseline are candidates as well. A task that restores a
 * file to the committed content, or that deletes it, changed the file - even
 * though the diff against the revision shows no patch for it. The scope is
 * compared with the snapshot the task started from, so such a change stays in
 * the scope and the reviewer sees its patch.
 */
export function collectScope(
	root: string,
	startRevision: string | null,
	baselineFiles?: Record<string, string>,
): ScopeResult {
	const empty: ScopeResult = {
		files: [],
		detected: false,
		reason: "the workspace is not a Git repository",
		metrics: { files: 0, modules: 0, changedLines: 0 },
	};

	if (!isGitRepository(root)) return empty;

	let base = startRevision;
	if (base && !revisionExists(root, base)) {
		// A missing baseline would silently reduce the scope to the last
		// commit, so the scope is empty instead of incomplete.
		return {
			...empty,
			reason: `the revision the task started at (${base.slice(0, 7)}) does not exist`,
		};
	}
	const revision = base ?? "HEAD";

	const candidates = candidateFiles(root, revision, baselineFiles);
	if (candidates.reason) return { ...empty, reason: candidates.reason };

	// The current state of every candidate: the content, the absence or
	// the state that could not be read. The state is measured over all the
	// candidates and not only over the files of the baseline: a file that
	// the baseline did not know is a file that the task may have changed.
	const currentStates = stateOfFiles(root, candidates.files);

	const scopeFiles = candidates.files
		.filter((file) => isReviewablePath(file))
		.filter((file) => changedSinceSnapshot(file, baselineFiles, currentStates))
		.sort((a, b) => a.localeCompare(b));
	// A file that the task deleted is a file that was there and is gone
	// now. A file that was never there is not deleted, and a file whose
	// state could not be read is not a file that the task deleted.
	const deletedFiles = scopeFiles.filter(
		(file) =>
			isAbsentState(currentStates.get(file)) &&
			existedBefore(root, file, revision, baselineFiles),
	);
	const evidence: Record<string, string> = {};
	for (const file of scopeFiles) {
		evidence[file] = evidenceOf(root, file, revision, baselineFiles, currentStates);
	}

	return {
		files: scopeFiles,
		detected: true,
		reason: base
			? `the change of the task since ${base.slice(0, 7)}`
			: "the change of the task since HEAD",
		metrics: {
			files: scopeFiles.length,
			modules: countModules(scopeFiles),
			changedLines: changedLinesOfTask(
				root,
				scopeFiles,
				revision,
				baselineFiles,
				currentStates,
			),
		},
		evidence,
		deletedFiles,
	};
}

/**
 * The files that can be part of the scope of the task.
 *
 * They are the files of the diff against the revision, the untracked files
 * and the files of the baseline. A file of the baseline is a candidate even
 * when the diff does not show it: a task that restores a file to the
 * committed content or that deletes it changed the file.
 */
function candidateFiles(
	root: string,
	revision: string,
	baselineFiles: Record<string, string> | undefined,
): { files: string[]; reason?: string } {
	const files = new Set<string>();
	// The names are read with the NUL delimiter, so that a name with a
	// character outside the ASCII range is the name of the file and not a
	// quoted name.
	const diff = runGit(root, ["diff", "--no-renames", "--name-only", "-z", revision]);
	if (!diff.ok) {
		return { files: [], reason: `the diff against ${revision} could not be read` };
	}
	for (const file of namesOf(diff.stdout)) files.add(file);

	const untracked = runGit(root, [
		"ls-files",
		"--others",
		"--exclude-standard",
		"-z",
	]);
	if (!untracked.ok) {
		// Without the untracked files the scope would miss new work.
		return { files: [], reason: "the untracked files of the workspace could not be read" };
	}
	for (const file of namesOf(untracked.stdout)) files.add(file);

	for (const file of Object.keys(baselineFiles ?? {})) files.add(file);
	return { files: [...files] };
}

/**
 * Was the file there when the task started?
 *
 * The snapshot knows the files that were already changed, and the revision
 * knows the files that were committed. A file that neither of them knows
 * was not there, so it cannot be a file that the task deleted.
 */
function existedBefore(
	root: string,
	file: string,
	revision: string,
	baselineFiles: Record<string, string> | undefined,
): boolean {
	if (isContentState(baselineFiles?.[file])) return true;
	return runGit(root, ["cat-file", "-e", `${revision}:${file}`]).ok;
}

/**
 * Did the task change the file since the baseline of the task?
 *
 * A file that was already changed when the task started is the work of the
 * task only when its content differs from the snapshot now: the task
 * restored it to the committed content, changed it further or deleted it.
 * A file the baseline did not know is a change of the task, because it came
 * from the diff or from the untracked files.
 */
function changedSinceSnapshot(
	file: string,
	baselineFiles: Record<string, string> | undefined,
	currentStates: Map<string, string>,
): boolean {
	const baselineState = baselineFiles?.[file];
	// The baseline did not know the file: the diff against the revision or
	// the untracked files prove that the task changed it.
	if (baselineState === undefined) return true;
	// The state at the start of the task could not be read: it is not
	// known to be clean, so the file stays in the scope.
	if (isUnknownState(baselineState)) return true;
	const currentState = currentStates.get(file);
	// The file was absent when the task started: it is a change of the
	// task when it is there now.
	if (isAbsentState(baselineState)) return !isAbsentState(currentState);
	// The file had content: the task changed it when the content differs
	// or when the file is gone.
	return currentState !== baselineState;
}

/**
 * The command that shows the change of a file of the task.
 *
 * The reviewer needs the patch of the task, not the patch of the session: a
 * file that was already changed is shown against the snapshot it started
 * from, and a file that the task deleted is shown with its deleted content.
 */
function evidenceOf(
	root: string,
	file: string,
	revision: string,
	baselineFiles: Record<string, string> | undefined,
	currentStates: Map<string, string>,
): string {
	const baselineState = baselineFiles?.[file];
	const currentState = currentStates.get(file);
	// The task deleted the file: the content it had is the evidence of
	// what is gone.
	if (isAbsentState(currentState)) {
		if (isContentState(baselineState)) {
			return `git show ${baselineState}  # the file was deleted by the task`;
		}
		if (runGit(root, ["cat-file", "-e", `${revision}:${file}`]).ok) {
			return `git show ${revision}:${file}  # the file was deleted by the task`;
		}
		return `git log --oneline -- ${file}  # the file is gone and was not there when the task started`;
	}
	// The file had content when the task started: the patch against the
	// snapshot is the change of the task.
	if (isContentState(baselineState)) {
		if (showsContent(root, ["diff", baselineState, "--", file])) {
			return `git diff ${baselineState} -- ${file}`;
		}
		return addedFileEvidence(root, file, revision);
	}
	// The file was absent when the task started, or the state of the task
	// before it could not be read: the file is new for the task.
	return addedFileEvidence(root, file, revision);
}

/**
 * The evidence of a file that the task added.
 *
 * A file that the revision of the task knows shows its addition in the
 * diff against the revision. Git does not show the content of a file that
 * it does not track, so such a file is shown against an empty baseline: the
 * reviewer sees the content of the new file instead of an empty output.
 */
function addedFileEvidence(root: string, file: string, revision: string): string {
	if (showsContent(root, ["diff", revision, "--", file])) {
		return `git diff ${revision} -- ${file}`;
	}
	return `git diff --no-index -- /dev/null ${file}`;
}

/** Does the diff show something? */
function showsContent(root: string, args: string[]): boolean {
	return runGitDiff(root, args).stdout.trim().length > 0;
}

/**
 * The changed lines of the task, measured against the snapshot.
 *
 * The files the baseline did not know are measured against the revision the
 * task started at. The files that were already changed are measured against
 * the snapshot: the change of the task is the difference between the content
 * of the snapshot and the content now, not the whole history of the file.
 */
function changedLinesOfTask(
	root: string,
	files: string[],
	revision: string,
	baselineFiles: Record<string, string> | undefined,
	currentStates: Map<string, string>,
): number {
	let lines = 0;
	for (const file of files) {
		const baselineState = baselineFiles?.[file];
		if (isContentState(baselineState)) {
			// The file is gone: the task deleted it, so every line of the
			// snapshot is gone with it.
			if (isAbsentState(currentStates.get(file))) {
				lines += blobLineCount(root, baselineState);
				continue;
			}
			const numstat = runGit(root, ["diff", "--numstat", baselineState, "--", file]);
			if (numstat.ok && numstat.stdout.trim()) {
				lines += parseNumstat(numstat.stdout);
				continue;
			}
			// The content is the same: the task changed nothing.
			continue;
		}
		// The file is new for the task. The revision of the task knows it:
		// the changed lines are the lines of the diff against the revision.
		const plain = runGit(root, ["diff", "--numstat", revision, "--", file]);
		if (plain.ok && plain.stdout.trim()) {
			lines += parseNumstat(plain.stdout);
			continue;
		}
		// Git does not count a file that it does not track: the lines of
		// the file are the lines of the task.
		const noIndex = runGitDiff(root, [
			"diff",
			"--numstat",
			"--no-index",
			"--",
			"/dev/null",
			file,
		]);
		if (noIndex.ok && noIndex.stdout.trim()) lines += parseNumstat(noIndex.stdout);
	}
	return lines;
}

/** The number of lines of a stored blob. */
function blobLineCount(root: string, blob: string): number {
	const content = runGit(root, ["cat-file", "blob", blob]);
	if (!content.ok || !content.stdout) return 0;
	const lines = content.stdout.split("\n").length;
	return content.stdout.endsWith("\n") ? Math.max(0, lines - 1) : lines;
}

/** The default number of files one review chunk covers. */
export const DEFAULT_CHUNK_SIZE = 12;

/**
 * Split a scope into independent review chunks.
 *
 * The chunks follow the modules of the change, so a reviewer of one chunk
 * does not read the same files as a reviewer of another one.
 *
 * The evidence of the scope (the command that shows the change of a file)
 * and the files that the task deleted ride on the chunk, so the reviewer
 * sees the patch of the task and not only the names of the files.
 */
export function chunkScope(
	files: string[],
	options: {
		maxFilesPerChunk?: number;
		evidence?: Record<string, string>;
		deletedFiles?: string[];
	} = {},
): ReviewChunk[] {
	const maxFiles = Math.max(1, options.maxFilesPerChunk ?? DEFAULT_CHUNK_SIZE);
	const groups = new Map<string, string[]>();
	for (const file of files) {
		const key = moduleKey(file);
		const group = groups.get(key) ?? [];
		group.push(file);
		groups.set(key, group);
	}

	const ordered = [...groups.entries()].sort(
		(a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]),
	);

	const chunks: ReviewChunk[] = [];
	let index = 0;
	for (const [key, group] of ordered) {
		for (let start = 0; start < group.length; start += maxFiles) {
			const slice = group.slice(start, start + maxFiles);
			index += 1;
			const chunk: ReviewChunk = {
				id: `chunk-${index}`,
				label: `${key} (${slice.length} file${slice.length === 1 ? "" : "s"})`,
				files: slice,
				status: "pending",
			};
			const evidence = evidenceOfChunk(slice, options.evidence);
			if (evidence) chunk.evidence = evidence;
			const deleted = slice.filter((file) => options.deletedFiles?.includes(file));
			if (deleted.length > 0) chunk.deletedFiles = deleted;
			chunks.push(chunk);
		}
	}
	return chunks;
}

/** The evidence of the files of a chunk. */
function evidenceOfChunk(
	files: string[],
	evidence: Record<string, string> | undefined,
): Record<string, string> | undefined {
	if (!evidence) return undefined;
	const own: Record<string, string> = {};
	for (const file of files) {
		const command = evidence[file];
		if (command) own[file] = command;
	}
	return Object.keys(own).length > 0 ? own : undefined;
}

/**
 * Is the scope large enough to be split?
 *
 * The threshold is measured, not assumed: a scope counts as large when it
 * crosses many modules or many files.
 */
export function shouldChunkScope(
	metrics: ScopeMetrics,
	thresholds: { maxFiles?: number; maxModules?: number } = {},
): boolean {
	const maxFiles = thresholds.maxFiles ?? 12;
	const maxModules = thresholds.maxModules ?? 3;
	return metrics.files > maxFiles || metrics.modules > maxModules;
}
