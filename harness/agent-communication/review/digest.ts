/**
 * The fingerprint of a review input.
 *
 * A review is only about one input: the task it belongs to, the scope it
 * covers, the requirements it was given and the state of the files of that
 * scope. When one of these changes, the review of the old input is a
 * review of something that is not there any more, so it is stale.
 *
 * The fingerprint is a digest of all of them. It is deterministic: the
 * same input has the same digest on every machine, and a different input
 * has a different digest.
 *
 * The files of the scope carry both versions of a file that is changed in
 * the index and in the worktree at the same time: a review of the staged
 * version is not a review of the version on the disk, and a review that
 * does not name both cannot say which one it read. The files that are not
 * part of the scope are not in the digest: an unrelated edit in the
 * workspace must not make a review stale.
 */

import { createHash } from "node:crypto";

/**
 * The state of one file of the scope.
 */
export interface ScopedFileState {
	/** The path of the file, relative to the root of the workspace. */
	path: string;
	/** What the task did with the file. */
	kind: "added" | "modified" | "deleted";
	/** The mode of the file in the index, when the index knows it. */
	mode: string | null;
	/** The blob of the file in the index, when the index knows it. */
	index: string | null;
	/** The hash of the content of the file in the worktree. */
	worktree: string | null;
	/**
	 * The Git object of the content of the file in the worktree.
	 *
	 * The hash of the content names the content, and the object of the
	 * repository holds the bytes of it: the round after this one reads
	 * the change since this one, and it reads the bytes of this one from
	 * the object. The object is written into the repository when the
	 * file is captured, and a file whose object could not be written
	 * has no object.
	 *
	 * The object is not part of the digest of the scope: the digest
	 * names the content of the file, and the object is where the
	 * content of the file is stored.
	 */
	worktreeBlob?: string | null;
	/**
	 * The target of a link, when the file is a link.
	 *
	 * The copy of the workspace leaves the links out, so a link is
	 * compared with the source: its type and its target are the facts
	 * that a link is made of.
	 */
	link?: string;
	/** The lines the task added. */
	additions: number;
	/** The lines the task removed. */
	deletions: number;
	/** The mode of the file in the working directory. */
	worktreeMode?: string;
	/**
	 * The state the task started from.
	 *
	 * Two baselines that hold the same number of lines are two
	 * different inputs, and the fingerprint of the input has to tell them
	 * apart.
	 */
	baseline?: string;
	/**
	 * Could the state of the file at the task start not be read?
	 *
	 * A file whose state could not be read is a file the task may have
	 * changed, and the patch of it is the best the capture can show.
	 */
	baselineUnknown?: boolean;
}

/**
 * Everything the digest of a review is taken over.
 */
export interface ScopeDigestInput {
	/** The task the review belongs to. */
	taskId: string;
	/** The scope of the review: a chunk of the task or the whole diff. */
	scopeId: string;
	/** The revision the task started at. */
	baselineRevision: string | null;
	/** The files that were already changed when the task started. */
	baselineFiles: Record<string, string>;
	/** The requirements that were given to the reviewer. */
	requirements: string;
	/**
	 * The files of the scope.
	 *
	 * The list is part of the digest: a scope that grew since the capture
	 * is another input, and a review of the smaller scope is not a review
	 * of the bigger one.
	 */
	scopeFiles: string[];
	/** The files of the scope, as they were captured. */
	files: ScopedFileState[];
	/**
	 * The hash of the patch text that was sent to the reviewer.
	 *
	 * The patch is cut when it is too long, and a reviewer that saw a
	 * part of the patch saw another input than a reviewer that saw all
	 * of it. The digest therefore holds the hash of the exact text of
	 * the patch.
	 */
	patchHash: string;
	/**
	 * Was the patch cut before it was sent?
	 *
	 * A cut patch is a review of a part of the change, and the record
	 * has to say so.
	 */
	patchTruncated: boolean;
}

/**
 * The canonical text of an input.
 *
 * The text is built in a fixed order and the files are sorted, so the same
 * input always has the same text: the digest is a fact of the input and
 * not of the moment it was taken.
 */
export function canonicalScopeJson(input: ScopeDigestInput): string {
	const files = [...input.files].sort((a, b) => a.path.localeCompare(b.path));
	const baselineFiles = Object.keys(input.baselineFiles ?? {})
		.sort((a, b) => a.localeCompare(b))
		.map((path) => [path, input.baselineFiles[path]]);
	return JSON.stringify({
		taskId: input.taskId,
		scopeId: input.scopeId,
		baselineRevision: input.baselineRevision,
		baselineFiles,
		requirements: input.requirements,
		patchHash: input.patchHash,
		patchTruncated: input.patchTruncated,
		scopeFiles: [...input.scopeFiles].sort((a, b) => a.localeCompare(b)),
		files: files.map((file) => ({
			path: file.path,
			kind: file.kind,
			mode: file.mode,
			index: file.index,
			worktree: file.worktree,
			additions: file.additions,
			deletions: file.deletions,
			baselineUnknown: file.baselineUnknown === true,
			baseline: file.baseline ?? "",
			worktreeMode: file.worktreeMode ?? "",
		})),
	});
}

/**
 * The digest of an input.
 */
export function scopeDigest(input: ScopeDigestInput): string {
	return createHash("sha256").update(canonicalScopeJson(input)).digest("hex");
}

/**
 * The digest of the captured files alone.
 *
 * The digest of the whole input binds a review to the request that asked
 * for it. The digest of the files alone is what a later comparison needs:
 * it says whether the content the reviewer read is still the content of
 * the scope.
 */
export function contentDigest(files: readonly ScopedFileState[]): string {
	const sorted = [...files].sort((a, b) => a.path.localeCompare(b.path));
	return createHash("sha256")
		.update(
			JSON.stringify(
				sorted.map((file) => ({
					path: file.path,
					kind: file.kind,
					mode: file.mode,
					index: file.index,
					worktree: file.worktree,
					additions: file.additions,
					deletions: file.deletions,
					// The state the task started from: two baselines with
					// the same number of lines are two different inputs.
					baseline: file.baseline ?? "",
					baselineUnknown: file.baselineUnknown === true,
					worktreeMode: file.worktreeMode ?? "",
				})),
			),
		)
		.digest("hex");
}

/**
 * The digest of a text.
 *
 * The text itself never leaves this function: only its digest does, so
 * a record may bind itself to the requirements without holding them.
 */
export function hashText(text: string): string {
	return createHash("sha256").update(text).digest("hex");
}

/**
 * The short form of a digest, for a line of text.
 */
export function shortDigest(digest: string): string {
	return digest.slice(0, 12);
}
