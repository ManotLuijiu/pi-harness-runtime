/**
 * The capture of a review input.
 *
 * The input of a review is frozen before the reviewer sees it: the scope
 * of the task, the state of every file of that scope, the patch of the
 * task and the manifest of the change. The capture is one moment, and
 * everything the reviewer gets comes from it, so the reviewer reads one
 * input and not a mixture of two.
 *
 * The capture is compared with the copy of the workspace that the worker
 * gets: a file that changed between the capture and the copy would make
 * the reviewer read a patch that does not match the source it may look
 * at. Such a capture is discarded and reported as stale.
 */

import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
	chmodSync,
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	openSync,
	readFileSync,
	readlinkSync,
	readSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ScopedFileState } from "./digest.ts";
import type { IndexEntry } from "../../../packages/multi-phase-review/dist/scope.js";
import { stagingPolicy, type StagingPolicy } from "../staging-policy.ts";

/**
 * The markers of the state of a file at the start of the task.
 *
 * The workflow of the task marks a file that was absent when the task
 * started with "absent" and a file whose state could not be read with
 * "unknown" (packages/multi-phase-review/src/scope.ts). A marker is not
 * a blob: it is a fact about the state of the task, and the capture
 * reads it as one.
 */
const ABSENT_STATE = "absent";
const UNKNOWN_STATE = "unknown";

/**
 * Run a git command and read its output.
 *
 * The output of a command that ends with a non-zero code is read too:
 * `git diff --no-index` reports the difference of two files with the code
 * 1, and that difference is exactly what the capture needs.
 */
function gitOut(
	root: string,
	args: string[],
	options: { allowExit?: number[] } = {},
): string {
	try {
		return execFileSync("git", args, {
			cwd: root,
			encoding: "utf8",
			maxBuffer: 64 * 1024 * 1024,
			stdio: ["ignore", "pipe", "pipe"],
		});
	} catch (error) {
		const failure = error as {
			status?: number;
			stdout?: unknown;
			stderr?: unknown;
		};
		// A failure without an exit code is a spawn error, a signal or a
		// buffer that overflowed: it is not a difference of files.
		const status = typeof failure.status === "number" ? failure.status : null;
		const allowed = options.allowExit ?? [0];
		const out =
			typeof failure.stdout === "string"
				? failure.stdout
				: failure.stdout && typeof failure.stdout === "object"
					? String((failure.stdout as Buffer).toString("utf8"))
					: "";
		// A difference of two files outside of the repository is the
		// documented exit code 1 of git diff. Every other failure is a
		// failure: a partial answer of git is not a patch, and a patch
		// that is partial may not be bound by a digest.
		if (status !== null && allowed.includes(status)) return out;
		const reason =
			typeof failure.stderr === "string" && failure.stderr.trim().length > 0
				? failure.stderr.trim().split("\n")[0]
				: status === null
					? "the command did not run to the end"
					: `exit code ${status}`;
		throw new Error(`git ${args.join(" ")} failed: ${reason}`);
	}
}

/**
 * Does the command succeed?
 */
function gitOk(root: string, args: string[]): boolean {
	try {
		execFileSync("git", args, {
			cwd: root,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		});
		return true;
	} catch {
		return false;
	}
}

/**
 * The hash of a content.
 */
/**
 * A path that git reads as a path and not as a pattern.
 *
 * The name of a file of the scope may hold a character that git reads as
 * a pattern: a star or a bracket in a name would match other files of
 * the repository, and their difference would reach the reviewer without
 * passing the policy of the consultation. The magic pathspec of git
 * reads the path as it is.
 */
function literal(path: string): string {
	return `:(literal)${path}`;
}

function hashOf(content: Buffer): string {
	return createHash("sha256").update(content).digest("hex");
}

/**
 * The patch of a file that is not text.
 *
 * The bytes of a file that is not text do not survive a difference, so
 * the change of such a file is not shown as text. The patch says so
 * instead of showing something that is not the change.
 */
const NOT_TEXT_PATCH =
	"the file is not text: the change of a file that is not text is not shown as text";

/**
 * Does the patch hold a change that was not shown as text?
 *
 * A difference of a file that is not text names the two files and
 * nothing else, and the working directory of a file that is not text is
 * told with the sentence that names it.
 *
 * The text of the difference is not the truth about the file: the source
 * of the harness holds the sentence that names a file that is not text,
 * and the difference of that source holds the sentence. The file that is
 * not text is told by the generation of the difference, and this test
 * only reads the header of a difference of two files, which no line of
 * the content of a file can be: the lines of a difference of lines carry
 * a sign.
 */
function isNotTextPatch(text: string): boolean {
	return text.split("\n").some((line) => line.startsWith("Binary files "));
}

/**
 * The blob of a file in the index.
 */
function indexEntry(
	root: string,
	path: string,
): { mode: string | null; blob: string | null } {
	const output = gitOut(root, ["ls-files", "-s", "--", literal(path)]);
	const line = output.split("\n").map((entry) => entry.trim()).find(Boolean);
	if (!line) return { mode: null, blob: null };
	const parts = line.split(/\s+/);
	const mode = parts[0] ?? null;
	const blob = parts[1] ?? null;
	return { mode: mode || null, blob: blob || null };
}

/**
 * The mode of a file in the revision the task started at.
 *
 * A change of the mode is a change of the file: the content may be the
 * same and the file is another file.
 */
function revisionMode(
	root: string,
	revision: string,
	path: string,
): string | null {
	try {
		const out = execFileSync("git", ["ls-tree", revision, "--", literal(path)], {
			cwd: root,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		});
		const line = out.split("\n").map((entry) => entry.trim()).find(Boolean);
		if (!line) return null;
		const mode = line.split(/\s+/)[0] ?? null;
		return mode || null;
	} catch {
		return null;
	}
}

/**
 * The blob of a file in the revision the task started at.
 *
 * The snapshot of the task holds the files that were already changed when
 * the task started. A file that was committed and that the task deleted
 * is not in the snapshot: the revision knows it, and the revision is the
 * state the task started from.
 */
function revisionBlob(
	root: string,
	revision: string,
	path: string,
): string | null {
	try {
		// The blob is read with ls-tree and a literal path: rev-parse
		// reads "<revision>:<path>" as a revision, and a path that holds
		// a pattern character is not a revision at all. It is echoed
		// back with the exit code of a success, and the capture would
		// hold a text that is not a blob.
		const out = execFileSync("git", ["ls-tree", revision, "--", literal(path)], {
			cwd: root,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		});
		const line = out.split("\n").map((entry) => entry.trim()).find(Boolean);
		if (!line) return null;
		const parts = line.split(/\s+/);
		// The line names the mode, the kind and the hash.
		const blob = parts[2] ?? null;
		return blob && blob.length > 0 ? blob : null;
	} catch {
		return null;
	}
}


/**
 * The git blob of bytes.
 *
 * The identity of a file in the repository is the blob ID of git, and
 * the identity of the revision is a blob ID as well: the two can only
 * be compared when both live in that domain. A plain hash of the same
 * text is not that identity, and a link whose identity is a plain hash
 * never matches the revision, so a link that the task did not change
 * would be read as a change of the task.
 *
 * The bytes are hashed as git stores them: the target of a link without
 * a newline of its own, and the content of a file as it is on the disk.
 * The hash of the content a link points at is the hash of another file,
 * and git reads the target of a link when it is asked for the hash of
 * the path.
 *
 * The path of the file is part of the hash: the repository may name a
 * clean filter for that path, and the index holds the content after
 * that filter. A hash of the raw bytes of the working directory would
 * be the hash of another content, and a file that the task did not
 * change would be read as a change of the task. A link has no filter:
 * git stores the target of a link as it is.
 */
function blobOfBytes(
	root: string,
	bytes: Buffer,
	path?: string | null,
): string | null {
	const args = ["hash-object", "--stdin"];
	if (path) args.push(`--path=${path}`);
	try {
		const out = execFileSync("git", args, {
			cwd: root,
			input: bytes,
			encoding: "utf8",
			maxBuffer: 1024 * 1024,
			stdio: ["pipe", "pipe", "pipe"],
		}).trim();
		return out.length > 0 ? out : null;
	} catch {
		return null;
	}
}

/**
 * The Git object of the exact bytes of a file.
 *
 * The bytes of the working directory are stored as they are: a clean
 * filter of the repository would turn them into another content, and the
 * round after this one reads the change since this one from the bytes of
 * this one. The filter is therefore not applied, and the object is
 * written into the repository, so that it can be read again later: an
 * object that is only a hash names a content nobody can read.
 *
 * The object is null when the repository takes no new object: the round
 * after this one has no bytes of this one to read, and the change since
 * this one cannot be shown for the file.
 */
function storeBlobOfBytes(root: string, bytes: Buffer): string | null {
	try {
		const out = execFileSync(
			"git",
			["hash-object", "--stdin", "--no-filters", "-w"],
			{
				cwd: root,
				input: bytes,
				encoding: "utf8",
				maxBuffer: 1024 * 1024,
				stdio: ["pipe", "pipe", "pipe"],
			},
		).trim();
		return out.length > 0 ? out : null;
	} catch {
		return null;
	}
}

/**
 * The content of a blob of the repository.
 *
 * The snapshot of a task is stored as a blob of the repository, so the
 * content of the state the task started from is still readable.
 */
function blobContent(root: string, blob: string): string | null {
	const bytes = blobBytes(root, blob);
	if (bytes === null) return null;
	return bytes.toString("utf8");
}

/**
 * The bytes of a blob of the repository.
 *
 * The bytes are the content of the file: a content that is not text is
 * written back as it is, and a text that is not UTF-8 is not turned
 * into another text on the way.
 */
function blobBytes(root: string, blob: string): Buffer | null {
	try {
		return execFileSync("git", ["cat-file", "blob", blob], {
			cwd: root,
			maxBuffer: 64 * 1024 * 1024,
			stdio: ["ignore", "pipe", "pipe"],
		});
	} catch {
		return null;
	}
}

/**
 * A temporary file with the content of a snapshot.
 *
 * Git cannot show the difference between a blob and a file of the
 * working directory, so the content of the snapshot is written to a
 * temporary file and the difference is shown with `--no-index`. The file
 * is removed when the caller is done with it.
 *
 * The snapshot carries the mode of the file it stands for: Git reads the
 * mode of a file from the disk, so a snapshot of a file that was
 * executable without the executable bit would make the difference name
 * the mode of the snapshot instead of the mode of the file. A link is a
 * link in the snapshot too: a snapshot of a link that is a file would
 * make the difference name the mode of a file (100644) instead of the
 * mode of a link (120000).
 */
function snapshotOfBytes(content: Buffer, mode?: string | null): string | null {
	const path = join(tmpdir(), `review-snapshot-${randomUUID()}`);
	try {
		if (mode === "120000") {
			// The snapshot of a link is a link that points at the same
			// target: the target of a link is its content, and the
			// difference of a link and nothing is a link.
			symlinkSync(content.toString("utf8"), path);
			return path;
		}
		// The snapshot holds the content of a file of the workspace: it
		// belongs to its owner only, and it is created for this capture.
		writeFileSync(path, content, { mode: 0o600, flag: "wx" });
		// The mode of the file the snapshot stands for: a file that was
		// executable stays executable, and a file that was not stays
		// ordinary. The bit belongs to its owner only, like the content.
		if (mode === "100755") chmodSync(path, 0o700);
	} catch {
		return null;
	}
	return path;
}

/**
 * The snapshot of a blob of the repository.
 */
function snapshotFile(
	root: string,
	blob: string,
	mode?: string | null,
): string | null {
	const content = blobBytes(root, blob);
	if (content === null) return null;
	return snapshotOfBytes(content, mode);
}

/**
 * Name the file of the scope in the head of a difference.
 *
 * The difference between a temporary file and a file of the project
 * names the temporary file. The reviewer reads a patch of the project,
 * so the head names the file of the scope.
 */
function nameInHead(diff: string, path: string): string {
	// The content of a hunk is the change itself: a removed line that
	// begins with "-- " is a diff line that begins with "--- ", and it
	// is not a header. Only the lines before the first hunk are headers.
	let inHunk = false;
	return diff
		.split("\n")
		.map((line) => {
			if (inHunk) return line;
			if (line.startsWith("@@")) {
				inHunk = true;
				return line;
			}
			if (line.startsWith("diff --git ")) return `diff --git a/${path} b/${path}`;
			// The line of a binary difference names the file it compares
			// with: the snapshot of the baseline has a name that changes
			// with every capture, and the patch of the same change has to
			// be the same text every time.
			if (line.startsWith("Binary files ")) {
				return `Binary files a/${path} and b/${path} differ`;
			}
			if (line.startsWith("--- ")) {
				return line.includes("/dev/null") ? line : `--- a/${path}`;
			}
			// The header of a deletion names nothing on the other side.
			if (line.startsWith("+++ ")) {
				return line.includes("/dev/null") ? line : `+++ b/${path}`;
			}
			return line;
		})
		.join("\n");
}

/**
 * The content of a file in a directory.
 *
 * The hash of the content is the hash of the bytes of the file, and it
 * does not depend on the mode of the file: a mode change is a change of
 * the task, and it is named in the state of the file.
 */
function contentHash(directory: string, path: string): string | null {
	const full = join(directory, path);
	try {
		// The content of a link is the text of its target: the link
		// itself is what the task changed, and a link that points at
		// nothing is still a change.
		const stats = lstatSync(full);
		if (stats.isSymbolicLink()) {
			return hashOf(Buffer.from(readlinkSync(full)));
		}
		if (!stats.isFile()) return null;
		return hashOf(readFileSync(full));
	} catch {
		return null;
	}
}

/**
 * The state of a file of the working directory, read once.
 *
 * The capture is one moment: the hash of the content, the mode and the
 * bytes the difference is rendered from have to be the same file. The
 * descriptor that is inspected is the descriptor that is read, so a
 * file that changes between the check and the read cannot make the
 * capture describe another file than the one it names.
 */
interface WorktreeState {
	/** The hash of the content of the file. */
	hash: string | null;
	/** The mode of the file in the working directory. */
	mode: string | null;
	/** The bytes that stand for the content of the file. */
	bytes: Buffer | null;
	/** The target of the link, when the path is a link. */
	link: string | null;
}

/**
 * Whether the path is there in the working directory.
 *
 * A file that is gone and a file that is there but cannot be read are
 * two different facts, and only the first of them is a deletion.
 */
function pathExists(root: string, path: string): boolean {
	try {
		lstatSync(join(root, path));
		return true;
	} catch {
		return false;
	}
}

/**
 * The problem of a file that is there but cannot be read.
 *
 * A file that is not there is a deletion. A file that is there but
 * whose content cannot be read is a file the capture cannot show: the
 * difference of such a file would be the difference of another content,
 * and a partial patch may not be bound by a digest.
 */
function unreadableProblem(
	root: string,
	path: string,
	state: WorktreeState,
): string | null {
	if (state.hash !== null || !pathExists(root, path)) return null;
	return `${path}: the change of the file could not be read: the path is there but its content could not be read`;
}

/**
 * The problem of a file whose snapshot could not be written.
 *
 * The bytes of the file were read, but the difference of the file
 * cannot be shown without them. A file that is there is not a deletion.
 */
function snapshotProblemOf(
	path: string,
	state: WorktreeState,
	snapshot: string | null,
): string | null {
	if (state.bytes === null || snapshot !== null) return null;
	return `${path}: the change of the file could not be read: the snapshot of the file could not be written`;
}

/**
 * The state of a file of the working directory.
 */
function worktreeState(root: string, path: string): WorktreeState {
	const full = join(root, path);
	try {
		const stats = lstatSync(full);
		if (stats.isSymbolicLink()) {
			// A link is a link: the content of a link is the text of its
			// target, and the target is the change the task made.
			const target = readlinkSync(full);
			const bytes = Buffer.from(target);
			return { hash: hashOf(bytes), mode: "120000", bytes, link: target };
		}
		if (!stats.isFile()) {
			return { hash: null, mode: null, bytes: null, link: null };
		}
		let handle: number | null = null;
		try {
			handle = openSync(full, constants.O_RDONLY);
			const opened = fstatSync(handle);
			if (!opened.isFile()) {
				return { hash: null, mode: null, bytes: null, link: null };
			}
			const bytes = readBytes(handle, opened.size);
			return {
				hash: hashOf(bytes),
				mode: opened.mode & 0o100 ? "100755" : "100644",
				bytes,
				link: null,
			};
		} catch {
			return { hash: null, mode: null, bytes: null, link: null };
		} finally {
			if (handle !== null) {
				try {
					closeSync(handle);
				} catch {
					// The descriptor is gone: there is nothing to close.
				}
			}
		}
	} catch {
		return { hash: null, mode: null, bytes: null, link: null };
	}
}

/**
 * The bytes of a file, read through its descriptor.
 *
 * The size of the file is the size of the descriptor, and the bytes are
 * read until the file ends: the content that is read is the content the
 * capture names.
 */
function readBytes(handle: number, size: number): Buffer {
	const bytes = Buffer.alloc(Math.max(size, 0));
	let read = 0;
	while (read < bytes.length) {
		const count = readSync(handle, bytes, read, bytes.length - read, null);
		if (count <= 0) break;
		read += count;
	}
	return bytes.subarray(0, read);
}

/**
 * The state of one file of the scope.
 */
export interface CaptureOptions {
	/**
	 * The policy of the copy of the workspace.
	 *
	 * The policy of the staging is the rule that decides which files may
	 * leave the machine. The review of a change reads the content of the
	 * files of the scope, so the review uses the same rule.
	 */
	policy?: StagingPolicy;
	/** The files that were already changed when the task started. */
	baselineFiles?: Record<string, string>;
	/** The revision the task started at. */
	baselineRevision?: string | null;
	/**
	 * The index of the task start.
	 *
	 * The index holds the work that was staged when the task started. The
	 * staged part of a file is measured against that state, so the work
	 * that was staged before the task began is not the work of the task
	 * and stays out of the review.
	 */
	baselineIndex?: Record<string, IndexEntry>;
}

/**
 * The captured scope.
 */
export interface ScopeCapture {
	/** The state of every file of the scope. */
	files: ScopedFileState[];
	/** The patch of the task, file by file. */
	patch: string;
	/**
	 * The patch of every file of the scope.
	 *
	 * The patch of the scope is the text of these parts. The parts tell
	 * which file of the scope is in the text that was sent, and which
	 * file was cut away.
	 */
	patches?: { path: string; text: string }[];
	/** The manifest of the change: one line per file. */
	manifest: string[];
	/**
	 * The paths whose staged part is not anchored to the task start.
	 *
	 * A review that has no snapshot of the index of the task start cannot
	 * tell whether the staged part of a file holds work that was staged
	 * before the task began. The paths are named so that the reader of
	 * the review knows that the staged part of them is not exactly the
	 * change of the task. A review with the snapshot has no such path.
	 */
	stagedUncertain?: string[];
	/**
	 * The paths whose change was not shown as text.
	 *
	 * A file that is not text cannot be shown as a difference of lines:
	 * the bytes of such a file do not survive a difference. The patch
	 * says so, and the paths are named, so that the reader of the review
	 * knows that the change of these files was never shown.
	 */
	notTextFiles?: string[];
	/** The files that could not be read. */
	problems: string[];
	/**
	 * The paths that the policy of the consultation holds back.
	 *
	 * A file of the copy of the workspace is a file that another program
	 * may read. The review of a change reads the content of the files of
	 * the scope, so the same rules hold for it: a path that the policy
	 * holds back is not read, and it is named so that the reader of the
	 * review knows that the change of that path was not reviewed.
	 */
	withheld?: string[];
}

/**
 * The captured state of one file.
 */
interface CapturedFile {
	/** The state of the file, when the task changed it. */
	state?: ScopedFileState;
	/** The patch of the file. */
	patch?: string;
	/** The line of the manifest of the file. */
	manifest?: string;
	/**
	 * Is the staged part of the file anchored to the task start?
	 *
	 * A review without the snapshot of the index of the task start cannot
	 * tell whether the staged part of the file holds a change that was
	 * staged before the task started.
	 */
	stagedUncertain?: boolean;
	/**
	 * Was the change of the file shown as text?
	 *
	 * A file that is not text cannot be shown as a difference of lines:
	 * the bytes of such a file do not survive a difference. The patch
	 * says so, and the path is named, so that a reader of the review
	 * knows that the change of that file was never shown.
	 */
	notText?: boolean;
	/** Why the file could not be read. */
	problem?: string;
}

/**
 * Capture the state of one file of the scope.
 *
 * A file the task did not change has no state: it is not part of the
 * review, and a scope that names it does not make it a change.
 */
function captureFile(
	root: string,
	path: string,
	options: {
		baselineFiles: Record<string, string>;
		baselineIndex?: Record<string, IndexEntry>;
		revision: string;
	},
): CapturedFile {
	const index = indexEntry(root, path);
	// The file of the working directory is read once: the hash of its
	// content, its mode and the bytes the difference is rendered from
	// have to be the same file, or the patch of the review describes
	// another content than the scope names.
	const worktreeFile = worktreeState(root, path);
	const worktree = worktreeFile.hash;
	// The blob of the bytes that were read: the hash of the content of
	// the file as the index stores it. The path matters, because the
	// repository may name a clean filter for it. A link has no filter:
	// git stores the target of a link as it is.
	const blob = worktreeFile.bytes
		? blobOfBytes(
				root,
				worktreeFile.bytes,
				worktreeFile.link === null ? path : null,
			)
		: null;
	// A file that is not there and a file that is there but cannot be
	// read are two different facts. The first is a deletion, the second
	// is a file the capture cannot show: the difference of the file
	// would be the difference of another content, and a partial patch
	// may not be bound by a digest. The problem names the file, and the
	// scope is refused instead of showing a change that did not happen.
	const unreadable = unreadableProblem(root, path, worktreeFile);
	if (unreadable) return { problem: unreadable };
	// The state the task started from: the snapshot of the task when it
	// knows the file, and the revision of the task otherwise.
	const baseline =
		options.baselineFiles[path] ?? revisionBlob(root, options.revision, path);
	// The workflow marks a file that was absent when the task started
	// with 'absent' and a file whose state could not be read with
	// 'unknown'. A marker is not a blob: it is a fact about the state of
	// the task.
	const absent = baseline === ABSENT_STATE;
	const unknown = baseline === UNKNOWN_STATE;
	const hasBaseline =
		!absent && !unknown && typeof baseline === "string" && baseline.length > 0;
	// The index and the worktree both have to hold what they held when
	// the task started: a file whose index holds a staged change is a
	// change of the task, even when the working directory was restored.
	// The snapshot of the task holds the working directory, so the index
	// is compared with the index the task started at. The snapshot of the
	// index names the files that were staged, and the index agrees with
	// the revision for every other file.
	//
	// The state of the index of the task start is resolved before the
	// file is let go: a path that the index held when the task started
	// and that the task unstaged afterwards is a change of the task, and
	// the early return below must not drop it.
	const head = revisionBlob(root, options.revision, path);
	const headMode = revisionMode(root, options.revision, path);
	const start = options.baselineIndex?.[path];
	const startIndex = start ? start.blob : head;
	const startMode = start ? start.mode : headMode;
	const indexSame =
		index.blob === null
			? startIndex === null
			: index.blob === startIndex && index.mode === startMode;
	if (worktree === null && !hasBaseline && indexSame) {
		// The file is gone, it was not there when the task started and
		// the index does not hold it: the task did not touch it.
		return {};
	}
	// The mode of the working directory is part of the file as well: a
	// file that became executable is another file.
	const modeNow = worktreeFile.mode;
	const modeSame = modeNow === null || headMode === null || modeNow === headMode;
	if (
		worktree !== null &&
		hasBaseline &&
		blob === baseline &&
		indexSame &&
		modeSame
	) {
		// The content is the content the task started from: nothing changed.
		return {};
	}
	let kind: ScopedFileState["kind"] = "added";
	// The file is not in the working directory any more: the task
	// deleted it. A file that the revision does not have and that the
	// index holds is the addition the task staged and took back.
	if (worktree === null) {
		kind = index.blob !== null && head === null ? "added" : "deleted";
	}
	// A file that was absent when the task started is an addition of the
	// task, and a file whose state could not be read is a file the task
	// may have changed.
	else if (hasBaseline || unknown) kind = "modified";
	// The bytes that were read are written to a temporary file: the
	// difference of the working directory is rendered against that file
	// and not against the file of the working directory, so the patch
	// and the hash of the content describe the same file.
	const snapshot = worktreeFile.bytes
		? snapshotOfBytes(worktreeFile.bytes, modeNow)
		: null;
	// The bytes were read but the snapshot could not be written: the
	// difference of the file cannot be shown. A file that is there is
	// not a deletion, and the change of a file that cannot be shown is
	// not a change that did not happen.
	const snapshotProblem = snapshotProblemOf(path, worktreeFile, snapshot);
	if (snapshotProblem) return { problem: snapshotProblem };
	// The exact bytes of the working directory are stored as a Git object
	// of the repository: the round after this one reads the change since
	// this one from the bytes of this one. A hash alone names a content
	// that nobody can read again, and the object is stored without a
	// clean filter, so that the bytes are the bytes that were read.
	const worktreeBlob = worktreeFile.bytes
		? storeBlobOfBytes(root, worktreeFile.bytes)
		: null;
	try {
		const counts = lineCounts(root, path, {
			baseline: hasBaseline ? baseline : undefined,
			baselineMode: headMode,
			revision: options.revision,
			tracked: index.blob !== null,
			// A file that was absent when the task started is added by the
			// task: every line of it is an addition.
			absentAtStart: absent && worktree !== null,
			// The snapshot of the bytes that were read: the counts and the
			// hash of the content describe the same file.
			worktreeSnapshot: snapshot,
		});
		// The counts of the staged part are measured against the index of
		// the task start: a change that the task staged and then took out of
		// the working directory is a change of the task, and the counts of
		// the working directory do not show it.
		const stagedCounts = indexSame
			? null
			: stagedCountsOf(root, startIndex, index.blob);
		const link = worktreeFile.link;
		const state: ScopedFileState = {
			path,
			kind,
			mode: index.mode,
			// A link is a link: the target is the content of it.
			...(link !== null ? { link } : {}),
			// The mode of the working directory: a file that became
			// executable is another file, and the index may not know it.
			...(modeNow !== null ? { worktreeMode: modeNow } : {}),
			index: index.blob,
			worktree,
			// The Git object of the exact bytes of the working directory:
			// the round after this one reads the change since this one
			// from those bytes. The hash above names the content, this
			// names the content that can be read.
			...(worktreeBlob ? { worktreeBlob } : {}),
			// The state the task started from: two baselines that hold the
			// same number of lines are two different inputs.
			...(hasBaseline ? { baseline } : {}),
			additions: counts.additions,
			deletions: counts.deletions,
			// The state of the file at the task start could not be read: the
			// patch of the file is the best that the capture can show.
			...(unknown ? { baselineUnknown: true } : {}),
		};
		const differs =
			index.blob !== null && worktree !== null && index.blob !== blob;
		const modeChanged =
			(index.mode !== null && headMode !== null && index.mode !== headMode) ||
			(modeNow !== null && headMode !== null && modeNow !== headMode);
		const patch = patchOf(root, path, {
			baseline: hasBaseline ? baseline : undefined,
			revision: options.revision,
			index: index.blob,
			indexMode: index.mode,
			worktree,
			head,
			headMode,
			// The state of the file in the index when the task started: the
			// staged part of the file is measured against it.
			startIndex,
			startIndexMode: startMode,
			// Is the index of the task start known? A review without the
			// snapshot cannot tell whether the staged part of the file holds
			// work that was staged before the task began.
			indexKnown: options.baselineIndex !== undefined,
			// The file was absent when the task started: the task added it,
			// even when the index tracks it and the content of the file is
			// the content of the revision.
			absentAtStart: absent && worktree !== null,
			// The snapshot of the bytes that were read and the target of the
			// link: the patch and the hash of the content describe the same
			// file.
			worktreeSnapshot: snapshot,
			link,
		});
		return {
			state,
			patch: patch.text,
			// The staged part of the file is compared with the revision the
			// task started at and not with the index the task started at, so
			// it may also hold a change that was staged before the task.
			...(patch.stagedUncertain ? { stagedUncertain: true } : {}),
			...(patch.notText ? { notText: true } : {}),
			manifest: `${path} ${kind} +${counts.additions} -${counts.deletions}${
				differs ? " (index and worktree differ)" : ""
			}${
				stagedCounts &&
				(stagedCounts.additions !== counts.additions ||
					stagedCounts.deletions !== counts.deletions)
					? ` (the index holds +${stagedCounts.additions} -${stagedCounts.deletions})`
					: ""
			}${modeChanged ? " (the mode changed)" : ""}${
				patch.stagedUncertain
					? " (the staged change is uncertain: the index of the task start is not known)"
					: ""
			}${patch.notText ? " (the change is not shown as text: the file is not text)" : ""}`,
		};
	} finally {
		if (snapshot) rmSync(snapshot, { force: true });
	}

}

/**
 * Capture the state of the files of a scope.
 *
 * The state of a file is what the task did with it: added, modified or
 * deleted. The index and the worktree are both captured, so a file that is
 * staged and edited again is reviewable in both versions.
 */
/**
 * The files whose staged change the task holds.
 *
 * The scope of a task comes from the difference of the working directory
 * and the revision the task started at. A change that is staged and not
 * in the working directory is in neither of them, and a review of the
 * whole task reads it as well.
 */
export function stagedFiles(
	root: string,
	revision: string | null,
	baselineIndex?: Record<string, IndexEntry>,
): string[] {
	if (!revision) return [];
	try {
		// The names are read with the NUL delimiter: Git quotes the name
		// of a file that holds a character outside the ASCII range, and a
		// quoted name is not the name of the file.
		const out = execFileSync(
			"git",
			["diff", "--cached", "--name-only", "-z", revision, "--"],
			{
				cwd: root,
				encoding: "utf8",
				stdio: ["ignore", "pipe", "pipe"],
			},
		);
		const names = out.split("\0").filter((name) => name.length > 0);
		if (!baselineIndex) return names;
		// The names of the staged files are the difference of the index
		// against the revision and the paths of the snapshot of the task
		// start: a path whose index the task restored to the revision is
		// not in that difference, and the change of the index that the
		// task made is a change of the task.
		const paths = [...new Set([...names, ...Object.keys(baselineIndex)])];
		// A file whose index did not move since the task started holds no
		// staged change of the task: the work that was staged before the
		// task began is not the work of the task.
		return paths.filter((name) => {
			const start = baselineIndex[name];
			if (!start) return true;
			const now = indexEntry(root, name);
			return now.blob !== start.blob || now.mode !== start.mode;
		});
	} catch {
		return [];
	}
}

export function captureScope(
	root: string,
	files: readonly string[],
	options: CaptureOptions = {},
): ScopeCapture {
	const baselineFiles = options.baselineFiles ?? {};
	const revision = options.baselineRevision ?? "HEAD";
	const states: ScopedFileState[] = [];
	const patchParts: string[] = [];
	const manifest: string[] = [];
	const problems: string[] = [];
	const withheld: string[] = [];
	const stagedUncertain: string[] = [];
	const notTextFiles: string[] = [];
	const patches: { path: string; text: string }[] = [];
	// The policy of the copy of the workspace: the review sends the
	// content of a file to a program of another vendor, and the rules
	// that keep a secret out of the copy hold for the review too.
	const policy = options.policy ?? stagingPolicy(root, process.env);
	const baselineIndex = options.baselineIndex;
	for (const path of [...files].sort()) {
		if (!policy.allows(path)) {
			withheld.push(path);
			continue;
		}
		let captured: CapturedFile;
		try {
			captured = captureFile(root, path, {
				baselineFiles,
				...(baselineIndex ? { baselineIndex } : {}),
				revision,
			});
		} catch (error) {
			// A failure of git is not a difference of files: the capture
			// cannot say what the change of the file is, and a partial
			// patch may not be bound by a digest.
			problems.push(
				`${path}: ${error instanceof Error ? error.message : String(error)}`,
			);
			continue;
		}
		if (captured.problem) {
			problems.push(captured.problem);
			continue;
		}
		if (!captured.state) continue;
		states.push(captured.state);
		if (captured.patch && captured.patch.length > 0) {
			patchParts.push(`--- ${path}\n${captured.patch}`);
			patches.push({ path, text: captured.patch });
		}
		if (captured.manifest) manifest.push(captured.manifest);
		if (captured.stagedUncertain) stagedUncertain.push(path);
		if (captured.notText) notTextFiles.push(path);
	}
	return {
		files: states,
		patch: patchParts.join("\n"),
		patches,
		manifest,
		problems,
		withheld,
		...(stagedUncertain.length > 0 ? { stagedUncertain } : {}),
		...(notTextFiles.length > 0 ? { notTextFiles } : {}),
	};
}

/**
 * The counts of the staged part of a file.
 *
 * The staged part is measured against the index of the task start, so
 * the counts are the work of the task and not the history of the file.
 */
function stagedCountsOf(
	root: string,
	base: string | null,
	index: string | null,
): { additions: number; deletions: number } | null {
	if (base === index) return null;
	const from = base ? snapshotFile(root, base) : null;
	const to = index ? snapshotFile(root, index) : null;
	if (base && !from) return null;
	if (index && !to) return null;
	try {
		const output = gitOut(
			root,
			[
				"diff",
				"--numstat",
				"--no-index",
				"--",
				from ?? "/dev/null",
				to ?? "/dev/null",
			],
			{ allowExit: [0, 1] },
		);
		const line = output.trim().split("\n")[0] ?? "";
		const parts = line.split("\t");
		if (parts.length < 3) return null;
		const additions = Number.parseInt(parts[0] ?? "", 10);
		const deletions = Number.parseInt(parts[1] ?? "", 10);
		if (!Number.isFinite(additions) || !Number.isFinite(deletions)) return null;
		return { additions, deletions };
	} finally {
		// The snapshots go away on every path.
		if (from) rmSync(from, { force: true });
		if (to) rmSync(to, { force: true });
	}
}

/**
 * The lines the task added and removed in a file.
 */
function lineCounts(
	root: string,
	path: string,
	options: {
		baseline?: string;
		baselineMode?: string | null;
		revision: string;
		tracked: boolean;
		absentAtStart?: boolean;
		worktreeSnapshot?: string | null;
	},
): { additions: number; deletions: number } {
	// The current side of the difference is the snapshot of the bytes
	// that were read: the counts and the hash of the content describe the
	// same file.
	const current = options.worktreeSnapshot ?? "/dev/null";
	let output = "";
	if (options.absentAtStart) {
		// The file was absent when the task started: the task added the
		// whole file, so every line of it is an addition. The index may
		// track the file and the content of the file may be the content
		// of the revision: the task still added it.
		output = gitOut(
			root,
			["diff", "--numstat", "--no-index", "--", "/dev/null", current],
			{ allowExit: [0, 1] },
		);
	} else if (options.baseline) {
		// The snapshot of the task is a blob: the difference against the
		// working directory is shown with a temporary file. The snapshot
		// carries the mode of the file: a link that was a link stays a
		// link, and the counts describe the same file.
		const snapshot = snapshotFile(root, options.baseline, options.baselineMode);
		if (snapshot) {
			try {
				output = gitOut(
					root,
					["diff", "--numstat", "--no-index", "--", snapshot, current],
					{ allowExit: [0, 1] },
				);
			} finally {
				rmSync(snapshot, { force: true });
			}
		}
		if (output.trim().length === 0 && !options.tracked) {
			output = gitOut(
				root,
				["diff", "--numstat", "--no-index", "--", "/dev/null", current],
				{ allowExit: [0, 1] },
			);
		}
	} else if (options.tracked) {
		// The revision and the snapshot of the bytes that were read: the
		// counts describe the same file as the hash of the content.
		const base = revisionBlob(root, options.revision, path);
		const snapshot = base
			? snapshotFile(root, base, revisionMode(root, options.revision, path))
			: null;
		try {
			output = gitOut(
				root,
				[
					"diff",
					"--numstat",
					"--no-index",
					"--",
					snapshot ?? "/dev/null",
					current,
				],
				{ allowExit: [0, 1] },
			);
		} finally {
			if (snapshot) rmSync(snapshot, { force: true });
		}
	} else {
		output = gitOut(
			root,
			["diff", "--numstat", "--no-index", "--", "/dev/null", current],
			{ allowExit: [0, 1] },
		);
	}
	const line = output.split("\n").map((entry) => entry.trim()).find(Boolean);
	if (!line) return { additions: 0, deletions: 0 };
	const parts = line.split("\t");
	const additions = Number.parseInt(parts[0] ?? "", 10);
	const deletions = Number.parseInt(parts[1] ?? "", 10);
	return {
		additions: Number.isFinite(additions) ? additions : 0,
		deletions: Number.isFinite(deletions) ? deletions : 0,
	};
}

/**
 * The patch of a file, as the task made it.
 *
 * A file that was already changed when the task started is shown against
 * the snapshot it started from: the reviewer sees the change of the task
 * and not the history of the file.
 *
 * The staged part of the file is compared with the index of the task
 * start, when the snapshot of it is known. The staged part of a file
 * without that snapshot is compared with the revision the task started
 * at, and says that it is uncertain.
 */
function patchOf(
	root: string,
	path: string,
	options: {
		baseline?: string;
		revision: string;
		index?: string | null;
		indexMode?: string | null;
		worktree?: string | null;
		head?: string | null;
		headMode?: string | null;
		startIndex?: string | null;
		startIndexMode?: string | null;
		indexKnown?: boolean;
		absentAtStart?: boolean;
		worktreeSnapshot?: string | null;
		link?: string | null;
	},
): { text: string; stagedUncertain: boolean; notText: boolean } {
	const parts: string[] = [];
	// The staged change: the index against the state the task started
	// from. A file whose index holds a change that the working directory
	// does not have any more is a change of the task all the same.
	const staged = stagedPatchOf(root, path, {
		baseline: options.baseline,
		index: options.index,
		indexMode: options.indexMode,
		startIndex: options.startIndex,
		startIndexMode: options.startIndexMode,
		head: options.head,
		headMode: options.headMode,
	});
	if (staged.text) {
		// The snapshot of the index of the task start measures the staged
		// part of the file against the index of the task start, so the
		// work that was staged before the task began is not part of it.
		// Without the snapshot the index of the task start is not known,
		// and the part may hold work that was staged before the task.
		parts.push(
			options.indexKnown
				? `staged change (the index against the index the task started at):\n${staged.text}`
				: `staged change (the index against the revision the task started at; the index of the task start is not known, so this part may also hold a change that was staged before the task):\n${staged.text}`,
		);
	}
	const worktree = worktreePatchOf(root, path, options);
	if (worktree.text) {
		parts.push(`change of the working directory:\n${worktree.text}`);
	}
	const text = parts.join("\n");
	return {
		text,
		stagedUncertain: staged.text.length > 0 && options.indexKnown !== true,
		// A file that is not text is not shown as text: the change of it
		// is named, so that the review does not claim that it delivered
		// a difference it cannot show. The file that is not text is told
		// by the generation of the difference and not by the text of it.
		notText: staged.notText || worktree.notText || isNotTextPatch(text),
	};
}

/**
 * The change of a file since a state of it that is known.
 *
 * The base and the current side of the difference are blobs of the
 * repository, and the difference is the change since the base. The
 * change of the task would carry the repair of the round before it
 * again, and a reviewer that reads it twice reads nothing new.
 *
 * The difference is null when it cannot be built: a file whose content
 * nobody can read is not a file without a change.
 */
export function deltaPatchOf(
	root: string,
	path: string,
	base: string | null,
	current: string | null,
	mode?: string | null,
): string | null {
	// A side that is not there is the empty file: a file that was not
	// there yet and a file that is not there any more are differences of
	// the empty file. A side that is there and whose object cannot be
	// read has no difference that can be shown.
	const before = base === null ? null : snapshotFile(root, base, mode ?? null);
	const after = current === null ? null : snapshotFile(root, current, mode ?? null);
	if ((base !== null && !before) || (current !== null && !after)) return null;
	try {
		const diff = gitOut(
			root,
			["diff", "--no-index", "--", before ?? "/dev/null", after ?? "/dev/null"],
			{ allowExit: [0, 1] },
		);
		if (diff.trim().length === 0) return "";
		return nameInHead(diff, path).replace(/\n+$/, "");
	} catch {
		return null;
	} finally {
		// The snapshots are the property of this call: they are removed
		// when the difference is rendered.
		for (const snapshot of [before, after]) {
			if (!snapshot) continue;
			try {
				rmSync(snapshot, { force: true });
			} catch {
				// A snapshot that cannot be removed is a file in the
				// temporary directory: it does not change the difference.
			}
		}
	}
}

/**
 * The change of the mode of a file in the index.
 *
 * The mode is part of the file: a file that became executable in the
 * index is another file. A difference of two blobs cannot show the mode,
 * so the mode is named beside the difference of the content.
 *
 * An empty text means that the mode did not change.
 */
function indexModeChange(options: {
	indexMode?: string | null;
	headMode?: string | null;
}): string {
	if (
		options.indexMode === undefined ||
		options.headMode === undefined ||
		options.indexMode === options.headMode
	) {
		return "";
	}
	return `the mode of the file changed in the index: ${options.headMode ?? "unknown"} -> ${options.indexMode ?? "unknown"}`;
}

/**
 * Is the content of a blob text?
 *
 * The content of a blob is the content of the file: a content that is
 * not text is not shown as a difference of lines, because the difference
 * of lines loses the bytes that are not text.
 */
function blobIsText(root: string, blob: string): boolean {
	const bytes = blobBytes(root, blob);
	if (!bytes) return false;
	if (bytes.includes(0)) return false;
	try {
		new TextDecoder("utf-8", { fatal: true }).decode(bytes);
		return true;
	} catch {
		return false;
	}
}

/**
 * The difference of two blobs of the index.
 *
 * A difference of two blobs cannot show the mode of the file: the mode
 * is named beside it by the caller.
 */
function stagedBlobDiff(root: string, path: string, base: string, index: string): string {
	const diff = gitOut(root, ["diff", base, index]);
	if (diff.trim().length === 0) return "";
	return nameInHead(diff, path).replace(/\n+$/, "");
}

/**
 * The state of the file in the index when the task started.
 *
 * The snapshot of the index names it, and the index agrees with the
 * revision for every file that was not staged, so a review without the
 * snapshot falls back to the revision.
 *
 * A file that was staged for deletion before the task was not in the
 * index at all: the snapshot holds no content and no mode for it, and
 * that absence is a fact and not an unknown. The difference of the task
 * is then the addition of the file and not a change of the content of
 * the revision.
 */
interface TaskStartIndex {
	/** Is the snapshot of the index of the task start known? */
	known: boolean;
	/** The content the file had in the index when the task started. */
	base: string | null;
	/** The mode the file had in the index when the task started. */
	baseMode: string | null;
	/** The mode of the index entry of the task start. */
	startMode: string | null;
}

function taskStartIndex(options: {
	startIndex?: string | null;
	startIndexMode?: string | null;
	head?: string | null;
	headMode?: string | null;
}): TaskStartIndex {
	const known = options.startIndex !== undefined;
	if (known) {
		return {
			known: true,
			base: options.startIndex ?? null,
			baseMode:
				options.startIndex === null ? null : (options.startIndexMode ?? null),
			startMode: options.startIndexMode ?? null,
		};
	}
	return {
		known: false,
		base: options.head ?? null,
		baseMode: options.headMode ?? null,
		startMode: options.headMode ?? null,
	};
}

/**
 * The difference of the addition of a file to the index.
 *
 * The snapshot stands for the file of the index, so it carries the mode
 * of the index.
 */
function stagedAddition(
	root: string,
	path: string,
	index: string,
	indexMode: string | null,
): string {
	const snapshot = snapshotFile(root, index, indexMode);
	if (!snapshot) return "";
	try {
		const diff = gitOut(
			root,
			["diff", "--no-index", "--", "/dev/null", snapshot],
			{ allowExit: [0, 1] },
		);
		if (diff.trim().length === 0) return "";
		return nameInHead(diff, path).replace(/\n+$/, "");
	} finally {
		rmSync(snapshot, { force: true });
	}
}

/**
 * The difference of the removal of a file from the index.
 *
 * The snapshot stands for the file of the base, so it carries the mode
 * of the base.
 */
function stagedDeletion(
	root: string,
	path: string,
	base: string,
	baseMode: string | null,
): string {
	const snapshot = snapshotFile(root, base, baseMode);
	if (!snapshot) return "";
	try {
		const diff = gitOut(
			root,
			["diff", "--no-index", "--", snapshot, "/dev/null"],
			{ allowExit: [0, 1] },
		);
		if (diff.trim().length === 0) return "";
		return nameInHead(diff, path).replace(/\n+$/, "");
	} finally {
		rmSync(snapshot, { force: true });
	}
}

/**
 * The change the index holds against the state the task started from.
 *
 * The result carries the fact that the file is a file that is not text:
 * the bytes of the compared blobs are classified before the difference
 * is rendered, because a difference of lines loses the bytes that are not
 * text.
 */
function stagedPatchOf(
	root: string,
	path: string,
	options: {
		baseline?: string;
		index?: string | null;
		indexMode?: string | null;
		startIndex?: string | null;
		startIndexMode?: string | null;
		head?: string | null;
		headMode?: string | null;
	},
): { text: string; notText: boolean } {
	const start = taskStartIndex(options);
	// The content the staged difference is measured against: the content
	// the file had in the index when the task started. A file that was
	// staged for deletion before the task had none, and the revision
	// holds the content it had before that staging.
	const { base, baseMode } = start;
	// The mode is part of the file: a file that became executable in the
	// index is another file. A difference of two blobs cannot show the
	// mode, so the mode is named beside the difference of the content.
	const modeChange = indexModeChange({
		indexMode: options.indexMode,
		headMode: baseMode,
	});
	// The index of the task start against the index of now: a file whose
	// index did not move since the task started holds no staged change of
	// the task. The work that was staged before the task began is not the
	// work of the task.
	if (options.index === start.base && options.indexMode === start.startMode) {
		return { text: "", notText: false };
	}
	// The bytes of the compared blobs are classified before the
	// difference is rendered: a difference of lines loses the bytes that
	// are not text, and a file that is not text is named and not shown.
	const blobs = [options.index, base].filter(
		(blob): blob is string => typeof blob === "string" && blob.length > 0,
	);
	if (blobs.some((blob) => !blobIsText(root, blob))) {
		return {
			text: modeChange ? `${NOT_TEXT_PATCH}\n${modeChange}` : NOT_TEXT_PATCH,
			notText: true,
		};
	}
	if (options.index) {
		if (!base) {
			// The file was not there when the task started and the index
			// holds it: the task staged the addition of the file.
			return {
				text: stagedAddition(
					root,
					path,
					options.index,
					options.indexMode ?? null,
				),
				notText: false,
			};
		}
		const text = stagedBlobDiff(root, path, base, options.index);
		// The content and the mode changed together: the difference
		// of the content does not show the mode, so the mode is
		// named beside it.
		if (text === "") return { text: modeChange, notText: false };
		return {
			text: modeChange ? `${text}\n${modeChange}` : text,
			notText: false,
		};
	}
	// The file is not in the index any more but it was in the index of
	// the task start: the task deleted it from the index. The staged
	// change is the deletion of the file.
	if (!base) return { text: "", notText: false };
	return {
		text: stagedDeletion(root, path, base, baseMode),
		notText: false,
	};
}

/**
 * The change of the working directory against the state the task started
 * from.
 *
 * The change carries the fact that the file is a file that is not text:
 * the classification is a fact of the generation and not a fact that is
 * read out of the text of the difference.
 */
function worktreePatchOf(
	root: string,
	path: string,
	options: {
		baseline?: string;
		revision: string;
		headMode?: string | null;
		absentAtStart?: boolean;
		worktreeSnapshot?: string | null;
		link?: string | null;
	},
): { text: string; notText: boolean } {
	// The current side of the difference is the snapshot of the bytes
	// that were read: the patch and the hash of the content describe the
	// same file.
	const current = options.worktreeSnapshot ?? null;
	if (options.baseline) {
		// The snapshot of the task is a blob: the difference against the
		// working directory is shown with a temporary file. A file that
		// the task deleted is compared with nothing, so the patch shows
		// the deletion of the state the task started from. The snapshot
		// stands for the file of the revision, so it carries the mode of
		// the revision: the mode of a file that the task started with is
		// the mode of the revision, and a snapshot without that mode
		// would name a change of the mode that the task never made.
		const snapshot = snapshotFile(root, options.baseline, options.headMode);
		try {
			// A link is the text of its target: a link whose target
			// changed is a change of the link, and a difference of two
			// files cannot show it.
			const linkChange = linkChangeOf(
				root,
				path,
				options.baseline,
				options.link,
			);
			if (linkChange) return { text: linkChange, notText: false };
			// A file that is not text is not shown as text: the bytes of
			// such a file do not survive a difference, and a digest may
			// not bind another text than the content of the file.
			const present = current !== null;
			if (
				present &&
				((snapshot && !isTextFile(snapshot)) || !isTextFile(current))
			) {
				return { text: NOT_TEXT_PATCH, notText: true };
			}
			if (snapshot) {
				const other = present ? current : "/dev/null";
				const diff = gitOut(
					root,
					["diff", "--no-index", "--", snapshot, other],
					{ allowExit: [0, 1] },
				);
				if (diff.trim().length > 0) {
					return {
						text: nameInHead(diff, path).replace(/\n+$/, ""),
						notText: false,
					};
				}
				// The working directory holds the state the task started
				// from: the task changed nothing in it. The change of the
				// revision is the history of the file and not the work of
				// the task, so it is not shown here. A file that was
				// staged before the task began is in the staged part.
				return { text: "", notText: false };
			}
		} finally {
			// The snapshot goes away on every path, also when the
			// capture returns before the difference is made.
			if (snapshot) rmSync(snapshot, { force: true });
		}
	}
	// The file has no baseline of its own: the task added it. A file
	// that is not text is not shown as text either, and the bytes of it
	// do not survive a difference of lines.
	if (!options.baseline) {
		if (current !== null && options.link === null && !isTextFile(current)) {
			return { text: NOT_TEXT_PATCH, notText: true };
		}
	}
	const tracked = gitOk(root, ["ls-files", "--error-unmatch", "--", literal(path)]);
	if (tracked && !options.absentAtStart) {
		// The revision and the snapshot of the bytes that were read: the
		// difference describes the same file as the hash of the content.
		const base = revisionBlob(root, options.revision, path);
		const snapshot = base
			? snapshotFile(root, base, revisionMode(root, options.revision, path))
			: null;
		try {
			const diff = gitOut(
				root,
				[
					"diff",
					"--no-index",
					"--",
					snapshot ?? "/dev/null",
					current ?? "/dev/null",
				],
				{ allowExit: [0, 1] },
			);
			if (diff.trim().length > 0) {
				return { text: nameInHead(diff, path).replace(/\n+$/, ""), notText: false };
			}
			// The file is in the index and the working directory holds the
			// revision: the file is not an addition of the whole file.
			return { text: "", notText: false };
		} finally {
			if (snapshot) rmSync(snapshot, { force: true });
		}
	}
	const untracked = gitOut(
		root,
		["diff", "--no-index", "--", "/dev/null", current ?? "/dev/null"],
		{ allowExit: [0, 1] },
	);
	if (untracked.trim().length > 0) {
		return { text: nameInHead(untracked, path).replace(/\n+$/, ""), notText: false };
	}
	return { text: "", notText: false };
}

/**
 * The target of a link, when the path is a link.
 */
function linkTarget(root: string, path: string): string | null {
	const full = join(root, path);
	try {
		if (!lstatSync(full).isSymbolicLink()) return null;
		return readlinkSync(full);
	} catch {
		return null;
	}
}

/**
 * Is the file a file of text?
 *
 * A file that is not text is not shown as a difference of lines: the
 * bytes of such a file do not survive the reading of a difference, and
 * the patch would name another content than the file holds.
 */
function isTextFile(path: string): boolean {
	try {
		// A link holds the text of its target: the target of a link is a
		// path, and a path is text.
		if (lstatSync(path).isSymbolicLink()) return true;
		const bytes = readFileSync(path);
		if (bytes.includes(0)) return false;
		new TextDecoder("utf-8", { fatal: true }).decode(bytes);
		return true;
	} catch {
		return false;
	}
}

/**
 * The change of the target of a link.
 *
 * The link itself is what the task changed: a link that points at
 * another file is another link, and a difference of two files cannot
 * show it.
 */
function linkChangeOf(
	root: string,
	path: string,
	baseline: string,
	target?: string | null,
): string | null {
	const full = join(root, path);
	let after: string | null;
	if (target === undefined) {
		// The link is not part of the state of the file: it is read from
		// the working directory.
		try {
			if (!lstatSync(full).isSymbolicLink()) return null;
			after = readlinkSync(full);
		} catch {
			return null;
		}
	} else {
		// The target is part of the state of the file: the change of the
		// link is the change of the target that was read. A path that is
		// not a link has no target.
		if (target === null) return null;
		after = target;
	}
	const before = blobContent(root, baseline);
	if (before === null) return null;
	if (before === after) return null;
	return `the target of the link changed: ${before.trim()} -> ${after}`;
}

/**
 * The result of the comparison of a capture with a copy of the workspace.
 */
export interface StagedComparison {
	/** Do the copy and the capture hold the same content? */
	agrees: boolean;
	/** The files that differ. */
	mismatches: string[];
}

/**
 * Compare a capture with the copy of the workspace the worker reads.
 *
 * The copy has no `.git`, so the comparison is made on the content of the
 * files. A file of the scope that is missing in the copy, or that holds
 * another content, makes the capture stale: the reviewer would read a
 * patch that does not match the source next to it.
 */
export function compareStagedCopy(
	stagedPath: string,
	capture: ScopeCapture,
	root?: string,
): StagedComparison {
	const mismatches: string[] = [];
	for (const file of capture.files) {
		if (file.link !== undefined) {
			// The copy of the workspace leaves the links out: a link is
			// not missing from the copy, it is a part of the change that
			// the copy does not carry. The source is what decides: the
			// link is still a link and it still points at the same
			// target.
			const target = root ? linkTarget(root, file.path) : null;
			if (target === null) {
				mismatches.push(
					`${file.path} is a link in the change but it is not a link in the working directory`,
				);
			} else if (target !== file.link) {
				mismatches.push(
					`${file.path} points at another target between the capture and the copy`,
				);
			}
			continue;
		}
		const staged = contentHash(stagedPath, file.path);
		if (file.worktree === null) {
			// The file is not in the working directory: the copy of the
			// workspace does not hold it either. A copy that holds it is a
			// copy of another moment.
			if (staged !== null) {
				mismatches.push(
					`${file.path} is in the copy of the workspace but it is not in the working directory`,
				);
			}
			continue;
		}
		if (staged === null) {
			mismatches.push(`${file.path} is missing in the copy of the workspace`);
			continue;
		}
		if (staged !== file.worktree) {
			mismatches.push(`${file.path} changed between the capture and the copy`);
		}
	}
	return { agrees: mismatches.length === 0, mismatches };
}
