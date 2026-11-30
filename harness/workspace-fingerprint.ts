/**
 * The observation of the state of the workspace.
 *
 * The harness observes the calls of the agent to know whether a request
 * moves. The observation has to be cheap, bounded and truthful: it says
 * whether the state changed, never what the state is, and it never carries
 * the content of a file.
 *
 * An observation also says how much of the workspace it covered. An
 * observation that could not read a part of the workspace is not evidence
 * that the workspace did not change: the coverage and the reason belong to
 * the observation, so the caller can tell a verified no-change from a
 * change that nobody could see.
 *
 * The observation is bounded in two ways. A file is read completely only
 * while it is small enough, and the number of bytes that one observation
 * reads is limited. A file that was not read is measured by its size and
 * its time instead, and the observation says that it was limited. A read
 * that fails is not a measurement at all: the observation is unknown, and
 * an unknown observation never passes for an unchanged workspace.
 *
 * The observation keeps a manifest of the paths it has seen. A path whose
 * size and time are unchanged keeps its measure, so an observation reads
 * the content of the files that changed instead of the content of the
 * whole workspace. Every path of the workspace stays in the manifest, so
 * no file can become invisible by standing behind another one.
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, statSync, existsSync } from "node:fs";
import type { BigIntStats } from "node:fs";
import { isAbsolute, join } from "node:path";

/** The paths that belong to the harness and not to the work of the agent. */
const DEFAULT_OWNED_PATHS = [".beads/"];

/** The largest number of bytes that are read for one file. */
const DEFAULT_MAX_FILE_BYTES = 4 * 1024 * 1024;

/** The largest number of bytes that one observation reads. */
const DEFAULT_MAX_TOTAL_BYTES = 16 * 1024 * 1024;

/** The state of a file that does not exist. */
const ABSENT = "absent";

/** The state of a file whose content could not be read. */
const UNKNOWN = "unknown";

/** The state of a file whose content was not read completely. */
const LIMITED = "limited";

export interface FingerprintOptions {
	/** The largest number of bytes that are read for one file. */
	maxFileBytes?: number;
	/** The largest number of bytes that one observation reads. */
	maxTotalBytes?: number;
	/** The paths that belong to the harness and not to the agent. */
	ownedPaths?: string[];
}

/**
 * What an observation saw.
 */
export interface Observation {
	/** The digest of the observed state. */
	digest: string;
	/**
	 * How much of the workspace the observation covered.
	 *
	 * - `complete`: every path was measured by its content.
	 * - `limited`: some paths were measured by their size and their time,
	 *   because their content was not read.
	 * - `unknown`: a read failed, so the state is not known.
	 */
	coverage: "complete" | "limited" | "unknown";
	/** The reason of a limited or unknown observation. */
	reason?: string;
}

interface GitResult {
	ok: boolean;
	stdout: string;
	error?: string;
}

function runGit(root: string, args: string[]): GitResult {
	try {
		const result = spawnSync("git", ["-C", root, ...args], {
			encoding: "utf8",
			timeout: 20_000,
			shell: false,
			maxBuffer: 16 * 1024 * 1024,
		});
		if (result.error) return { ok: false, stdout: "", error: result.error.message };
		if (result.status !== 0) {
			const stderr = (result.stderr ?? "").trim().split("\n")[0] ?? "";
			return {
				ok: false,
				stdout: "",
				error: stderr || `git ${args[0]} failed with the status ${result.status}`,
			};
		}
		return { ok: true, stdout: result.stdout ?? "" };
	} catch (error) {
		return { ok: false, stdout: "", error: oneLine(error) };
	}
}

/** The message of an error, on one line. */
function oneLine(error: unknown): string {
	const message = error instanceof Error ? error.message : String(error);
	return message.split("\n")[0] ?? message;
}

/**
 * Is the file not there?
 *
 * A file that is not there and a file that could not be read are two
 * different facts: the first is a state of the workspace, the second is a
 * failure of the observation.
 */
function isMissing(error: unknown): boolean {
	return (
		typeof error === "object" &&
		error !== null &&
		(error as { code?: string }).code === "ENOENT"
	);
}

/** The digest of the content of a file. */
function hashOfFile(target: string): string | undefined {
	try {
		const hash = createHash("sha256");
		hash.update(readFileSync(target));
		return hash.digest("hex");
	} catch {
		return undefined;
	}
}

/**
 * The patch of the tracked files of a repository.
 *
 * A repository without a commit has no HEAD, so the patch of the staged
 * and of the unstaged changes is the state of the tracked files.
 */
function trackedDiff(top: string): GitResult {
	const head = runGit(top, ["diff", "HEAD"]);
	if (head.ok) return head;
	const staged = runGit(top, ["diff", "--cached"]);
	const unstaged = runGit(top, ["diff"]);
	if (!staged.ok || !unstaged.ok) return head;
	return { ok: true, stdout: `${staged.stdout}\n${unstaged.stdout}` };
}

/** Is the path a path of the harness itself? */
function isOwned(path: string, ownedPaths: string[]): boolean {
	return ownedPaths.some((owned) => path === owned || path.startsWith(owned));
}

/**
 * The measure of one path of the workspace.
 *
 * The identity of the measure is the size, the modification time, the
 * change time and the inode of the file. The size and the modification
 * time alone are not a proof that the content did not change: a
 * replacement that keeps both (a copy that preserves the times, an atomic
 * replacement) leaves the content of the file different while the file
 * looks the same. The change time and the inode are the stronger
 * identity, and the change time cannot be set by a program.
 */
interface Measure {
	/** The size of the file. */
	size: bigint;
	/** The time of the last change of the content of the file. */
	mtimeNs: bigint;
	/** The time of the last change of the inode of the file. */
	ctimeNs: bigint;
	/** The inode of the file. */
	ino: bigint;
	/** Whether the measure is the content of the file or only its state. */
	kind: "content" | "metadata";
	/** The content hash of the file, or the state that stands for it. */
	value: string;
}

/**
 * The fingerprint of one file.
 *
 * The fingerprint is the hash of the content, so a file that is rewritten
 * with the same content keeps its fingerprint. A file that does not exist
 * and a file whose content could not be read have their own state, because
 * the difference decides whether a call changed something.
 */
export function fileFingerprint(
	root: string,
	file: string,
	maxBytes: number = DEFAULT_MAX_FILE_BYTES,
): string {
	const target = isAbsolute(file) ? file : join(root, file);
	try {
		const stat = statSync(target);
		if (!stat.isFile()) return ABSENT;
		if (stat.size > maxBytes) return LIMITED;
		return hashOfFile(target) ?? UNKNOWN;
	} catch (error) {
		return isMissing(error) ? ABSENT : UNKNOWN;
	}
}

/**
 * The observation of one file.
 *
 * The observation of a file is complete when the content was read. A file
 * that is too large is measured by its state, and the observation says
 * that it was limited; a file that could not be read leaves the
 * observation unknown.
 */
export function fileObservation(root: string, file: string): Observation {
	const fingerprint = fileFingerprint(root, file);
	if (fingerprint === UNKNOWN) {
		return {
			digest: "",
			coverage: "unknown",
			reason: `the file ${file} could not be read`,
		};
	}
	if (fingerprint === LIMITED) {
		let state = "";
		try {
			const stat = statSync(isAbsolute(file) ? file : join(root, file));
			state = `${stat.size}:${stat.mtimeMs}`;
		} catch {
			state = "unknown";
		}
		return {
			digest: `limited:${state}`,
			coverage: "limited",
			reason: `the file ${file} is too large to be read completely`,
		};
	}
	return { digest: fingerprint, coverage: "complete" };
}

/**
 * The observer of the state of the workspace.
 *
 * The observer keeps the manifest of the paths it has seen, so an
 * observation reads the content of the files that changed and not the
 * content of the whole workspace. Every path of the workspace stays in
 * the manifest: no file becomes invisible by standing behind another one.
 */
export class WorkspaceObserver {
	private readonly root: string;
	private readonly maxFileBytes: number;
	private readonly maxTotalBytes: number;
	private readonly ownedPaths: string[];
	private readonly manifest = new Map<string, Measure>();

	constructor(root: string, options: FingerprintOptions = {}) {
		this.root = root;
		this.maxFileBytes = Math.max(1, options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES);
		this.maxTotalBytes = Math.max(1, options.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES);
		this.ownedPaths = options.ownedPaths ?? DEFAULT_OWNED_PATHS;
	}

	/**
	 * Observe the state of the workspace.
	 *
	 * The observation says how much of the workspace it covered, so a
	 * change that nobody could see is never reported as a workspace that
	 * did not change.
	 */
	observe(): Observation {
		const top = this.top();
		if (!top) {
			return {
				digest: "",
				coverage: "unknown",
				reason: "the workspace is not inside a repository",
			};
		}
		const tracked = trackedDiff(top);
		if (!tracked.ok) {
			return {
				digest: "",
				coverage: "unknown",
				reason: `the patch of the tracked files could not be read: ${tracked.error}`,
			};
		}
		const untracked = runGit(top, ["ls-files", "--others", "--exclude-standard"]);
		if (!untracked.ok) {
			return {
				digest: "",
				coverage: "unknown",
				reason: `the untracked files could not be read: ${untracked.error}`,
			};
		}
		const paths = untracked.stdout
			.split("\n")
			.map((line) => line.trim())
			.filter(Boolean)
			.filter((path) => !isOwned(path, this.ownedPaths));

		const budget = { left: this.maxTotalBytes };
		const digest = createHash("sha256");
		digest.update(tracked.stdout);
		let limited = 0;
		for (const path of paths) {
			const measure = this.measureOf(top, path, budget);
			if (!measure) {
				return {
					digest: "",
					coverage: "unknown",
					reason: `the file ${path} could not be read`,
				};
			}
			if (measure.kind === "metadata") limited += 1;
			digest.update(`\n${path}:${measure.value}`);
		}
		if (limited === 0) {
			return { digest: digest.digest("hex"), coverage: "complete" };
		}
		return {
			digest: digest.digest("hex"),
			coverage: "limited",
			reason: `${limited} of ${paths.length} untracked files are measured by their size and their time, because their content was not read`,
		};
	}

	/**
	 * The root of the repository of the workspace.
	 */
	private top(): string | undefined {
		const result = runGit(this.root, ["rev-parse", "--show-toplevel"]);
		if (!result.ok) return undefined;
		const top = result.stdout.trim();
		return top || undefined;
	}

	/**
	 * The measure of one path of the workspace.
	 *
	 * A path whose size and time are unchanged keeps the measure it has,
	 * so the content is read only when it changed. A path that was
	 * measured by its state stays measured by its state, so the digests
	 * of two observations always describe the same things.
	 */
	private measureOf(
		top: string,
		path: string,
		budget: { left: number },
	): Measure | undefined {
		const target = join(top, path);
		let stat: BigIntStats;
		try {
			stat = statSync(target, { bigint: true });
		} catch (error) {
			if (!isMissing(error)) return undefined;
			// The path is not there any more: the absence is a state of the
			// workspace, not a failure of the observation.
			return this.measureAbsent(path);
		}
		const known = this.manifest.get(path);
		if (known && this.sameFile(known, stat)) {
			// The file was not touched since the last read, so the measure
			// of the last read still holds.
			return known;
		}
		if (known && known.kind === "metadata") {
			return this.measureByState(path, stat);
		}
		if (stat.isFile() && stat.size <= BigInt(this.maxFileBytes) && budget.left >= Number(stat.size)) {
			const hash = hashOfFile(target);
			if (!hash) {
				// The file was not there any more: the absence is a state of
				// the workspace, not a failure of the observation.
				if (!existsSync(target)) return this.measureAbsent(path);
				return undefined;
			}
			budget.left -= Number(stat.size);
			const measure: Measure = {
				size: stat.size,
				mtimeNs: stat.mtimeNs,
				ctimeNs: stat.ctimeNs,
				ino: stat.ino,
				kind: "content",
				value: `c:${hash}`,
			};
			this.manifest.set(path, measure);
			return measure;
		}
		return this.measureByState(path, stat);
	}

	/**
	 * Is the file the same file as the one of the measure?
	 *
	 * The size and the modification time are not enough: a replacement
	 * that keeps both still changes the content. The change time and the
	 * inode tell a replacement from a file that was not touched.
	 */
	private sameFile(known: Measure, stat: BigIntStats): boolean {
		return (
			known.size === stat.size &&
			known.mtimeNs === stat.mtimeNs &&
			known.ctimeNs === stat.ctimeNs &&
			known.ino === stat.ino
		);
	}

	/**
	 * The measure of a path that is not there any more.
	 */
	private measureAbsent(path: string): Measure {
		const measure: Measure = {
			size: 0n,
			mtimeNs: 0n,
			ctimeNs: 0n,
			ino: 0n,
			kind: "metadata",
			value: "x:absent",
		};
		this.manifest.set(path, measure);
		return measure;
	}

	/**
	 * The measure of a path whose content was not read.
	 *
	 * The measure carries the change time of the file, so a file that was
	 * touched is never reported as a file that did not change. The
	 * coverage of the observation says that the content was not read, so
	 * nobody can read the change as a verified one.
	 */
	private measureByState(path: string, stat: BigIntStats): Measure {
		const measure: Measure = {
			size: stat.size,
			mtimeNs: stat.mtimeNs,
			ctimeNs: stat.ctimeNs,
			ino: stat.ino,
			kind: "metadata",
			value: `m:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`,
		};
		this.manifest.set(path, measure);
		return measure;
	}
}

/**
 * The observation of the workspace, read once.
 *
 * The observer of the session keeps its manifest, so the harness reads the
 * state of the workspace through the observer. This function is for the
 * one-shot reads: it has no manifest and reads the content of every path.
 */
export function workspaceObservation(
	root: string,
	options: FingerprintOptions = {},
): Observation {
	return new WorkspaceObserver(root, options).observe();
}

/**
 * The digest of the state of the workspace.
 *
 * The digest says whether the state changed, never what the state is.
 */
export function workspaceFingerprint(
	root: string,
	options: FingerprintOptions = {},
): string {
	return workspaceObservation(root, options).digest;
}
