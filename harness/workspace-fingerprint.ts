/**
 * The fingerprint of the state of the workspace.
 *
 * The harness observes the calls of the agent to know whether a request
 * moves. The observation has to be cheap, bounded and blind: it says
 * whether the state changed, never what the state is, and it never carries
 * the content of a file.
 *
 * A fingerprint of a file is the hash of its content, so a rewrite with the
 * same content leaves the fingerprint as it was. A fingerprint of the
 * workspace is a digest of the state that the work of the agent changes:
 * the patch of the tracked files and the paths and the content hashes of
 * the untracked files. The paths of the harness itself are left out, so a
 * write of the tracker does not look like the work of the agent.
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { isAbsolute, join } from "node:path";

/** The paths that belong to the harness and not to the work of the agent. */
const DEFAULT_OWNED_PATHS = [".beads/"];

/** The largest number of files whose content a fingerprint reads. */
const DEFAULT_MAX_FILES = 200;

/** The state of a file that does not exist. */
const ABSENT = "absent";

/** The state of a file whose content could not be read. */
const UNKNOWN = "unknown";

export interface FingerprintOptions {
	/** The largest number of files whose content is read. */
	maxFiles?: number;
	/** The paths that belong to the harness and not to the agent. */
	ownedPaths?: string[];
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
 * The fingerprint of one file.
 *
 * The fingerprint is the hash of the content, so a file that is rewritten
 * with the same content keeps its fingerprint. A file that does not exist
 * and a file whose content cannot be read have their own state, because
 * the difference decides whether a call changed something.
 */
export function fileFingerprint(root: string, file: string): string {
	const target = isAbsolute(file) ? file : join(root, file);
	if (!existsSync(target)) return ABSENT;
	const result = runGit(root, ["hash-object", "--", file]);
	if (!result.ok) return UNKNOWN;
	const hash = result.stdout.trim();
	return hash ? hash : UNKNOWN;
}

/**
 * The fingerprint of the state of the workspace.
 *
 * The fingerprint is a digest: it says whether the state changed, never
 * what the state is. The patch of the tracked files and the content of the
 * untracked files are the state that the work of the agent changes, and
 * the number of files that are read is bounded.
 */
export function workspaceFingerprint(
	root: string,
	options: FingerprintOptions = {},
): string {
	const maxFiles = Math.max(1, options.maxFiles ?? DEFAULT_MAX_FILES);
	const ownedPaths = options.ownedPaths ?? DEFAULT_OWNED_PATHS;

	const tracked = runGit(root, ["diff", "HEAD"]);
	const untracked = runGit(root, ["ls-files", "--others", "--exclude-standard"]);
	// The paths of Git are relative to the root of the repository, which is
	// not the workspace itself when the workspace is a part of it.
	const top = runGit(root, ["rev-parse", "--show-toplevel"]).stdout.trim() || root;
	const paths = untracked.stdout
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean)
		.filter((path) => !isOwned(path, ownedPaths))
		.slice(0, maxFiles);

	const digest = createHash("sha256");
	digest.update(tracked.stdout);
	for (const path of paths) {
		digest.update(`\n${path}:${fileFingerprint(top, path)}`);
	}
	return digest.digest("hex");
}

/** Is the path a path of the harness itself? */
function isOwned(path: string, ownedPaths: string[]): boolean {
	return ownedPaths.some((owned) => path === owned || path.startsWith(owned));
}
