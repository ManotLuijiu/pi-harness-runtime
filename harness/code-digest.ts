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
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";

/**
 * One file of a scope, with the hash of its content.
 */
export interface CodeScopeEntry {
	/** The path of the file, relative to the root, with POSIX separators. */
	path: string;
	/** The hash of the content of the file, or `missing`. */
	hash: string;
}

/**
 * The directories that hold build output and not code.
 */
const BUILD_OUTPUT_DIRS = new Set(["dist", "build"]);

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
 * is a fact of the digest and not a silent gap in it.
 */
export function hashOfFileContent(path: string): string {
	try {
		if (!existsSync(path) || !statSync(path).isFile()) return "missing";
		return createHash("sha256").update(readFileSync(path)).digest("hex");
	} catch {
		return "missing";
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
	const canonical = sorted.map((entry) => [entry.path, entry.hash]);
	return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

/**
 * The digest of the files of a scope, read from the workspace.
 *
 * The paths may be absolute or relative to the root; both are taken
 * relative to the root. A path of build output is left out.
 */
export function codeDigestOfPaths(root: string, paths: readonly string[]): string {
	const entries: CodeScopeEntry[] = [];
	for (const path of paths) {
		const relativePath = toRelativePath(root, path);
		if (!relativePath || isBuildOutputPath(relativePath)) continue;
		entries.push({ path: relativePath, hash: hashOfFileContent(join(root, relativePath)) });
	}
	return digestOfScope(entries);
}

/**
 * The paths of the files that the repository has changed.
 *
 * The list holds the staged files, the changed files of the worktree and
 * the files that are not tracked yet. The build output and the files
 * that git ignores are not in it.
 *
 * A root that is not a repository has no changed files: the digest of an
 * empty scope is the digest of a scope without files.
 */
export function changedPathsOfRepository(root: string): string[] {
	let output: string;
	try {
		output = execFileSync(
			"git",
			["-C", root, "status", "--porcelain=v1", "-z", "--untracked-files=all"],
			{ encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
		);
	} catch {
		return [];
	}

	const paths: string[] = [];
	const fields = output.split("\0");
	for (let index = 0; index < fields.length; index++) {
		const field = fields[index];
		if (!field) continue;
		// The status of the record is the first two characters, the path
		// is the rest. A rename or a copy names the old path in the next
		// field, so that field is skipped.
		const path = field.slice(3).trim();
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
 */
export function codeDigestOfRepository(root: string): string {
	return codeDigestOfPaths(root, changedPathsOfRepository(root));
}

/**
 * The hash of the content of a file at a revision.
 *
 * The content comes from the tree of the revision and not from the
 * worktree: a commit names the code that it carries, and the worktree
 * may hold something else already.
 */
export function hashOfFileAtRevision(
	root: string,
	revision: string,
	path: string,
): string | undefined {
	try {
		const content = execFileSync("git", ["-C", root, "show", `${revision}:${path}`], {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
			maxBuffer: 64 * 1024 * 1024,
		});
		return createHash("sha256").update(content).digest("hex");
	} catch {
		return undefined;
	}
}

/**
 * The digest of the code that a commit carries, over the given paths.
 *
 * The paths are the scope of the run of the validation, so the digest
 * of the commit and the digest of the validation can be compared: the
 * same files, the same function, two moments. A commit that does not
 * exist, or a path that the commit does not carry, has no digest.
 */
export function codeDigestOfCommit(
	root: string,
	commit: string,
	paths: readonly string[],
): string {
	const entries: CodeScopeEntry[] = [];
	for (const path of paths) {
		const relativePath = toRelativePath(root, path);
		if (!relativePath || isBuildOutputPath(relativePath)) continue;
		const hash = hashOfFileAtRevision(root, commit, relativePath);
		if (hash === undefined) continue;
		entries.push({ path: relativePath, hash });
	}
	return digestOfScope(entries);
}

/**
 * The path of a file, relative to the root, with POSIX separators.
 *
 * A relative path is relative to the root, not to the working
 * directory: a scope of `harness/x.ts` names the same file whatever
 * directory the process runs in.
 */
function toRelativePath(root: string, path: string): string | null {
	if (!path) return null;
	const absolute = isAbsolute(path) ? path : join(root, path);
	const relativePath = relative(root, absolute);
	if (!relativePath || relativePath.startsWith("..")) return null;
	return relativePath.split(sep).join("/");
}