/**
 * The digest of the code of a scope.
 *
 * A validation run says that the tests were green, but not on which code.
 * The ledger is append-only and a run of an hour ago says nothing about
 * the files of the moment, so a todo could be completed on the strength
 * of a run of a code that was changed right after it.
 *
 * The digest closes that gap: it names the content of the files of the
 * scope, and the same function computes it again later. Two digests that
 * are equal mean that the code did not change between the two moments.
 *
 * The rules of the digest:
 *
 * - The scope is a list of paths, relative to the root of the workspace.
 * - The digest covers the content of the files of the scope, not their
 *   names only: a change of one byte changes the digest.
 * - The build output (`dist`, `build`) is not part of the scope: a
 *   rebuild changes it without changing the code, and a digest that
 *   changed on every build would say nothing.
 * - A file of the scope that is not there any more is part of the
 *   digest: its absence is a fact of the code.
 * - The order of the paths does not matter: the list is sorted, so the
 *   same set of files always has the same digest.
 *
 * The two sides of a comparison use the same representation:
 *
 * - The content is read as bytes on both sides, so a file that is not
 *   text has the same digest in the worktree and in a commit.
 * - The kind of the file is part of the digest: a file that became
 *   executable carries another code than the same file that is not.
 * - A path that is not there is the hash `missing` with the mode
 *   `000000` on both sides, so a deletion that was validated compares
 *   equal to the same deletion in a commit.
 * - A code that cannot be read is unknown: the digest is `undefined`,
 *   and an unknown digest is never the digest of an empty scope.
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync, type Stats } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";

/**
 * One file of a scope, with the hash of its content and its kind.
 */
export interface CodeScopeEntry {
	/** The path of the file, relative to the root, with POSIX separators. */
	path: string;
	/**
	 * The hash of the content of the file.
	 *
	 * `missing` is the hash of a path that is not there, and `unreadable`
	 * the hash of a path that is there and cannot be read.
	 */
	hash: string;
	/**
	 * The kind of the file: the mode of Git, or `000000` for a path that
	 * is not there.
	 */
	mode?: string;
}

/**
 * The directories that hold build output and not code.
 */
const BUILD_OUTPUT_DIRS = new Set(["dist", "build"]);

/**
 * The mode of a path that is not there.
 */
const MISSING_MODE = "000000";

/**
 * Is the path build output?
 *
 * A path is build output when one of its directories is named `dist` or
 * `build`. The check is on the segments of the path, so a file called
 * `dist.ts` at the root is code and a file called `index.js` under
 * `packages/x/dist` is not.
 */
export function isBuildOutputPath(path: string): boolean {
	return path
		.split(/[\\/]/)
		.some((segment) => BUILD_OUTPUT_DIRS.has(segment));
}

/**
 * The hash of the content of a file.
 *
 * A file that is not there has the hash `missing`, so that its absence
 * is a fact of the digest and not a silent gap in it. A file that is
 * there and cannot be read has the hash `unreadable`: the code of that
 * file is unknown, and an unknown code is not the code of the file.
 */
export function hashOfFileContent(path: string): string {
	try {
		if (!existsSync(path) || !statSync(path).isFile()) return "missing";
		return createHash("sha256").update(readFileSync(path)).digest("hex");
	} catch {
		return existsSync(path) ? "unreadable" : "missing";
	}
}

/**
 * The digest of a scope.
 *
 * The entries are sorted by their path, so the same set of files always
 * has the same digest, whatever order the caller collected them in.
 */
export function digestOfScope(entries: readonly CodeScopeEntry[]): string {
	const sorted = [...entries].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
	const canonical = sorted.map((entry) => [
		entry.path,
		entry.hash,
		entry.mode ?? MISSING_MODE,
	]);
	return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

/**
 * A path of a scope that the digest does not cover.
 *
 * The reason names why the path is left out, so a caller that named the
 * path by hand can be told that its scope is smaller than it asked for.
 */
export interface DroppedCodePath {
	/** The path as the caller named it. */
	path: string;
	/** Why the path is not part of the digest. */
	reason: "outside-root" | "build-output";
}

/**
 * The digest of a scope, with the paths it does not cover.
 *
 * A scope that loses a path without saying so looks like a complete scope,
 * so the paths that are left out are part of the result: the caller can
 * refuse a scope that is smaller than it asked for.
 */
export interface CodeScope {
	/** The digest of the files of the scope. */
	digest: string;
	/** The files of the scope, relative to the root, with POSIX separators. */
	files: string[];
	/** The paths the digest does not cover. */
	dropped: DroppedCodePath[];
}

/**
 * The digest of the files of a scope, read from the workspace, with the
 * paths that the digest does not cover.
 *
 * The paths may be absolute or relative to the root; both are taken
 * relative to the root. A path of build output and a path outside of the
 * root are left out, and both are reported.
 */
export function codeScopeOfPaths(root: string, paths: readonly string[]): CodeScope {
	const entries: CodeScopeEntry[] = [];
	const files: string[] = [];
	const dropped: DroppedCodePath[] = [];
	for (const path of paths) {
		const relativePath = toRelativePath(root, path);
		if (!relativePath) {
			dropped.push({ path, reason: "outside-root" });
			continue;
		}
		if (isBuildOutputPath(relativePath)) {
			dropped.push({ path, reason: "build-output" });
			continue;
		}
		files.push(relativePath);
		entries.push(entryOfWorktreeFile(root, relativePath));
	}
	return { digest: digestOfScope(entries), files, dropped };
}

/**
 * The digest of the files of a scope, read from the workspace.
 *
 * The paths may be absolute or relative to the root; both are taken
 * relative to the root. A path of build output is left out.
 */
export function codeDigestOfPaths(root: string, paths: readonly string[]): string {
	return codeScopeOfPaths(root, paths).digest;
}

/**
 * The kind of a file, as Git names it.
 *
 * The mode carries the kind of the file and the bit that says whether it
 * is executable: the two sides of a comparison name it the same way. The
 * mode of a file is the mode of Git (`100644`, `100755`, `120000`), so a
 * file of the worktree and the same file in a commit carry the same mode.
 */
function modeOf(stats: Stats): string {
	const type = stats.isDirectory()
		? "040000"
		: stats.isSymbolicLink()
			? "120000"
			: "100";
	const executable = (stats.mode & 0o111) !== 0 ? "755" : "644";
	return `${type}${executable}`;
}

/**
 * The entry of a file of the worktree.
 *
 * The bytes are read as they are, so a file that is not text has the
 * same hash as the same file in a commit.
 */
function entryOfWorktreeFile(root: string, relativePath: string): CodeScopeEntry {
	const absolute = join(root, relativePath);
	try {
		const stats = statSync(absolute);
		if (!stats.isFile()) {
			return { path: relativePath, hash: "missing", mode: modeOf(stats) };
		}
		const content = readFileSync(absolute);
		return {
			path: relativePath,
			hash: createHash("sha256").update(content).digest("hex"),
			mode: modeOf(stats),
		};
	} catch {
		if (!existsSync(absolute)) {
			return { path: relativePath, hash: "missing", mode: MISSING_MODE };
		}
		return { path: relativePath, hash: "unreadable", mode: MISSING_MODE };
	}
}

/**
 * The paths of the files that the repository has changed.
 *
 * The list holds the staged files, the changed files of the worktree and
 * the files that are not tracked yet. The build output and the files
 * that git ignores are not in it.
 *
 * The paths are the paths that Git names, without a trim: a file whose
 * name ends with a space is a file of the repository.
 *
 * A root that is not a repository has no changed files, and a root whose
 * status cannot be read is an error: the scope of the change is unknown,
 * and an unknown scope is not an empty scope.
 */
export function changedPathsOfRepository(root: string): string[] {
	let output: string;
	try {
		output = execFileSync(
			"git",
			["-C", root, "status", "--porcelain=v1", "-z", "--untracked-files=all"],
			{ encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
		);
	} catch (error) {
		throw new Error(
			`the changed paths of ${root} cannot be read: ${error instanceof Error ? error.message : String(error)}`,
		);
	}

	const paths: string[] = [];
	const fields = output.split("\0");
	for (let index = 0; index < fields.length; index++) {
		const field = fields[index];
		if (!field) continue;
		// The status of the record is the first two characters, the path
		// is the rest. A rename or a copy names the old path in the next
		// field, so that field is skipped.
		const path = field.slice(3);
		if (!path) continue;
		const status = field.slice(0, 2);
		if (status.includes("R") || status.includes("C")) index++;
		paths.push(path);
	}
	return paths;
}

/**
 * The digest of the code that the repository has changed.
 *
 * This is the digest of a moment: it names the content of the files
 * that the worktree holds now. It is the same function that computes the
 * digest of a recorded scope, so the two can be compared.
 *
 * The digest is unknown when the status of the repository cannot be
 * read: an unknown digest never equals the digest of a scope.
 */
export function codeDigestOfRepository(root: string): string | undefined {
	let paths: string[];
	try {
		paths = changedPathsOfRepository(root);
	} catch {
		return undefined;
	}
	return codeDigestOfPaths(root, paths);
}

/**
 * The commit that a name names.
 *
 * A name that is not a commit of the repository has no commit: the
 * digest of such a name is unknown, and an unknown digest is not the
 * digest of an empty scope.
 */
function resolveRevision(root: string, revision: string): string | undefined {
	try {
		const resolved = execFileSync(
			"git",
			["-C", root, "rev-parse", "--verify", `${revision}^{commit}`],
			{ encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
		).trim();
		return resolved === "" ? undefined : resolved;
	} catch {
		return undefined;
	}
}

/**
 * The entries of the tree of a commit for the given paths.
 *
 * The paths that the tree does not carry are not in the result: their
 * absence is a fact of the code.
 */
function treeEntriesOf(
	root: string,
	commit: string,
	paths: readonly string[],
): Map<string, { mode: string; type: string }> | undefined {
	const entries = new Map<string, { mode: string; type: string }>();
	if (paths.length === 0) return entries;
	try {
		const text = execFileSync(
			"git",
			["-C", root, "ls-tree", "-z", "--full-tree", commit, "--", ...paths],
			{
				encoding: "utf8",
				stdio: ["ignore", "pipe", "ignore"],
				maxBuffer: 64 * 1024 * 1024,
			},
		);
		for (const record of text.split("\0")) {
			if (!record) continue;
			const tab = record.indexOf("\t");
			if (tab === -1) continue;
			const meta = record.slice(0, tab).split(/\s+/);
			const path = record.slice(tab + 1);
			if (!path) continue;
			entries.set(path, { mode: meta[0] ?? MISSING_MODE, type: meta[1] ?? "" });
		}
		return entries;
	} catch {
		return undefined;
	}
}

/**
 * The bytes of a file at a revision.
 *
 * The bytes are read as they are: a file that is not text has the same
 * hash in the worktree and in the commit.
 */
function blobOf(
	root: string,
	commit: string,
	path: string,
): Buffer | undefined {
	try {
		return execFileSync("git", ["-C", root, "show", `${commit}:${path}`], {
			encoding: "buffer",
			stdio: ["ignore", "pipe", "ignore"],
			maxBuffer: 64 * 1024 * 1024,
		});
	} catch {
		return undefined;
	}
}

/**
 * The digest of the code that a commit carries, over the given paths.
 *
 * The paths are the scope of the run of the validation, so the digest
 * of the commit and the digest of the validation can be compared: the
 * same files, the same function, two moments.
 *
 * The digest is unknown when the commit cannot be resolved or when a
 * file of it cannot be read: an unknown digest never equals the digest
 * of a scope.
 */
export function codeDigestOfCommit(
	root: string,
	commit: string,
	paths: readonly string[],
): string | undefined {
	const resolved = resolveRevision(root, commit);
	if (!resolved) return undefined;
	const scope: string[] = [];
	for (const path of paths) {
		const relativePath = toRelativePath(root, path);
		if (!relativePath || isBuildOutputPath(relativePath)) continue;
		scope.push(relativePath);
	}
	const tree = treeEntriesOf(root, resolved, scope);
	if (!tree) return undefined;
	const entries: CodeScopeEntry[] = [];
	for (const path of scope) {
		const node = tree.get(path);
		if (!node || node.type !== "blob") {
			// The path is not in the commit: its absence is a fact of the
			// code, and it is encoded the same way as the absence of a
			// file in the worktree.
			entries.push({ path, hash: "missing", mode: MISSING_MODE });
			continue;
		}
		const content = blobOf(root, resolved, path);
		if (content === undefined) return undefined;
		entries.push({
			path,
			hash: createHash("sha256").update(content).digest("hex"),
			mode: node.mode,
		});
	}
	return digestOfScope(entries);
}

/**
 * The path of a file, relative to the root, with POSIX separators.
 *
 * A relative path is relative to the root, not to the working
 * directory: a scope of `harness/x.ts` names the same file whatever
 * directory the process runs in.
 *
 * Only a real parent traversal is refused: a file whose name begins
 * with two dots is a file of the repository.
 */
function toRelativePath(root: string, path: string): string | null {
	if (!path) return null;
	const absolute = isAbsolute(path) ? path : join(root, path);
	const relativePath = relative(root, absolute);
	if (!relativePath) return null;
	if (relativePath === ".." || relativePath.startsWith(`..${sep}`)) return null;
	return relativePath.split(sep).join("/");
}
