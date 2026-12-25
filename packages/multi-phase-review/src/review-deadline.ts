/**
 * The deadline of a background review.
 *
 * A reviewer runs in the background: it reads, searches, reads again and
 * reports - and nothing observes it while it works. Without a deadline such
 * a run has no end: the reference run of this repository lasted 4h44m with
 * 338 turns and no timeout. A deadline is therefore a property of the review,
 * not of the caller that happens to wait for it.
 *
 * The policy has two halves:
 *
 * 1. The profile carries the bound (`timeoutMs` in the frontmatter). The
 *    runtime of the subagent runner reads it and applies it to the run.
 * 2. The policy below guarantees a finite deadline even when a profile does
 *    not carry one: a shadowing profile without a bound never widens the
 *    review into an unbounded run, it falls back to the default.
 *
 * The module is dependency-free on purpose: it is the contract between the
 * profile, the dispatch boundary and the tests, and it must not add a
 * dependency to a package that ships inside the single published app.
 */

/** The default deadline of a review: 15 minutes. */
export const REVIEW_DEADLINE_MS = 900_000;

/**
 * The distance between the checkpoint and the deadline.
 *
 * The checkpoint asks the child for its findings while it still has time to
 * answer, so a run that is close to its deadline still reports what it
 * found instead of losing the work.
 */
export const REVIEW_CHECKPOINT_BEFORE_DEADLINE_MS = 120_000;

/** The scopes of an agent profile, in the order of the runtime. */
export const REVIEW_PROFILE_SCOPES = ["builtin", "package", "user", "project"] as const;

/** The scope of an agent profile. */
export type ReviewProfileScope = (typeof REVIEW_PROFILE_SCOPES)[number];

/**
 * The priority of a scope.
 *
 * A later scope replaces an earlier profile of the same name: the runtime
 * merges the definitions into one map keyed by the agent name, so the last
 * scope that names an agent wins.
 */
export function reviewProfileScopePriority(scope: ReviewProfileScope): number {
	return REVIEW_PROFILE_SCOPES.indexOf(scope);
}

/** A directory that holds agent profiles. */
export interface ReviewProfileDirectory {
	/** The absolute path of the directory. */
	path: string;
	/** The scope the directory belongs to. */
	scope: ReviewProfileScope;
	/**
	 * The discovery order inside the scope. A later directory replaces an
	 * earlier definition of the same name.
	 */
	discoveryPriority: number;
}

/** A parsed agent profile. */
export interface ReviewProfile {
	/** The absolute path of the profile. */
	path: string;
	/** The scope the profile was found in. */
	scope: ReviewProfileScope;
	/** The discovery order inside the scope. */
	discoveryPriority: number;
	/** The agent name of the frontmatter. */
	name?: string;
	/** The declared deadline in milliseconds. */
	timeoutMs?: number;
	/**
	 * True when the profile declares a deadline that the runtime rejects.
	 *
	 * The runtime throws for such a value and drops the profile, so such a
	 * profile never runs. The policy treats it like a missing deadline: the
	 * review falls back to the default instead of inheriting an unbounded
	 * run from the scope below.
	 */
	invalidTimeoutMs: boolean;
}

/** The parsed frontmatter of an agent profile. */
export interface ReviewProfileFrontmatter {
	name?: string;
	timeoutMs?: number;
	invalidTimeoutMs: boolean;
}

/**
 * The scalar value of a frontmatter key.
 *
 * The runtime parses the frontmatter as YAML. This parser reads the scalars
 * it needs for the deadline policy, and it reads them the way the runtime
 * reads them: the value of `timeoutMs` is a number when it is a positive
 * integer, and anything else is invalid.
 */
function readFrontmatterScalar(frontmatter: string, key: string): string | undefined {
	const pattern = new RegExp(`^${key}\\s*:\\s*(.*)$`, "m");
	const match = pattern.exec(frontmatter);
	if (!match) return undefined;
	let value = match[1].trim();
	if (!value) return undefined;
	// A trailing comment belongs to the line, not to the value.
	const comment = value.indexOf(" #");
	if (comment !== -1) value = value.slice(0, comment).trim();
	if (
		(value.startsWith('"') && value.endsWith('"') && value.length > 1) ||
		(value.startsWith("'") && value.endsWith("'") && value.length > 1)
	) {
		value = value.slice(1, -1);
	}
	return value;
}

/**
 * The frontmatter of an agent profile.
 *
 * The block between the first `---` and the next `---` is the frontmatter.
 * A profile without that block carries no frontmatter at all.
 */
export function readFrontmatter(content: string): string {
	const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content);
	return match ? match[1] : "";
}

/**
 * The deadline and the name of an agent profile.
 *
 * The rules mirror the runtime: `timeoutMs` is a positive integer, and a
 * value that is not one is invalid rather than absent.
 */
export function parseReviewProfile(content: string): ReviewProfileFrontmatter {
	const frontmatter = readFrontmatter(content);
	const name = readFrontmatterScalar(frontmatter, "name");
	const raw = readFrontmatterScalar(frontmatter, "timeoutMs");
	if (raw === undefined) {
		return { name, timeoutMs: undefined, invalidTimeoutMs: false };
	}
	const parsed = Number(raw);
	if (!Number.isInteger(parsed) || parsed <= 0) {
		return { name, timeoutMs: undefined, invalidTimeoutMs: true };
	}
	return { name, timeoutMs: parsed, invalidTimeoutMs: false };
}

/**
 * The path of a file below a directory.
 *
 * The runtime compares the paths relative to the directory it walks, so the
 * comparison does not depend on the separator of the host.
 */
function relativePath(rootDir: string, filePath: string): string {
	if (!filePath.startsWith(rootDir)) return filePath;
	return filePath.slice(rootDir.length).replace(/^[\\/]+/, "");
}

/**
 * The last segment of a path.
 */
function baseName(filePath: string): string {
	const parts = filePath.split(/[\\/]/).filter((part) => part.length > 0);
	return parts.length > 0 ? parts[parts.length - 1] : "";
}

/**
 * Whether a path is a legacy agent skill path.
 *
 * The runtime excludes the skill directories of an agent directory from the
 * definition files, so a skill never becomes a profile. The rule is the one
 * of the runtime: the parts of the path below the walked directory must
 * contain `.agents` directly followed by `skills`, and a walked directory
 * named `.agents` counts as that part itself.
 */
export function isLegacyAgentSkillPath(rootDir: string, filePath: string): boolean {
	const parts = relativePath(rootDir, filePath).split(/[\\/]/).map((part) => part.toLowerCase());
	if (baseName(rootDir).toLowerCase() === ".agents") {
		parts.unshift(".agents");
	}
	return parts.some((part, index) => part === ".agents" && parts[index + 1] === "skills");
}

/**
 * Whether a file is an accepted agent definition.
 *
 * The runtime accepts every `.md` file below an agent directory, except the
 * chain files and the legacy skill paths.
 */
export function isAcceptedDefinitionFile(rootDir: string, filePath: string): boolean {
	if (!filePath.endsWith(".md")) return false;
	if (filePath.endsWith(".chain.md")) return false;
	return !isLegacyAgentSkillPath(rootDir, filePath);
}

/**
 * The definitions of a directory, in the discovery order of the runtime.
 *
 * The runtime visits the directory recursively and reads the accepted
 * definition files as UTF-8. A file that cannot be read is skipped.
 */
export function readDefinitionFiles(rootDir: string, readFile: (path: string) => string | undefined): string[] {
	const found: string[] = [];
	const visit = (dir: string): void => {
		let entries: { name: string; isDirectory: boolean; isFile: boolean }[];
		try {
			entries = listDirectory(dir);
		} catch {
			return;
		}
		for (const entry of entries) {
			const full = joinPath(dir, entry.name);
			if (entry.isDirectory) {
				visit(full);
				continue;
			}
			if (!entry.isFile) continue;
			if (!isAcceptedDefinitionFile(rootDir, full)) continue;
			const content = readFile(full);
			if (content === undefined) continue;
			found.push(full);
		}
	};
	visit(rootDir);
	return found;
}

/** The entries of a directory. Overridden by the host so the module stays testable. */
let listDirectory: (dir: string) => { name: string; isDirectory: boolean; isFile: boolean }[] = () => [];
let joinPath: (dir: string, name: string) => string = (dir, name) => `${dir}/${name}`;

/**
 * The host bindings of the module.
 *
 * The module has no dependency on the file system library of the host, so
 * the host binds the two operations it needs.
 */
export function bindReviewProfileFileSystem(
	readDirectory: (dir: string) => { name: string; isDirectory: boolean; isFile: boolean }[],
	join: (dir: string, name: string) => string,
): void {
	listDirectory = readDirectory;
	joinPath = join;
}

/**
 * The profiles of the given directories.
 *
 * The result carries the scope and the discovery order, so the caller can
 * select the effective profile with the rules of the runtime.
 */
export function collectReviewProfiles(
	directories: ReviewProfileDirectory[],
	readFile: (path: string) => string | undefined,
): ReviewProfile[] {
	const cache = new Map<string, string | undefined>();
	const readOnce = (path: string): string | undefined => {
		if (!cache.has(path)) cache.set(path, readFile(path));
		return cache.get(path);
	};
	const profiles: ReviewProfile[] = [];
	for (const directory of directories) {
		for (const path of readDefinitionFiles(directory.path, readOnce)) {
			const content = readOnce(path);
			if (content === undefined) continue;
			const parsed = parseReviewProfile(content);
			profiles.push({
				path,
				scope: directory.scope,
				discoveryPriority: directory.discoveryPriority,
				name: parsed.name,
				timeoutMs: parsed.timeoutMs,
				invalidTimeoutMs: parsed.invalidTimeoutMs,
			});
		}
	}
	return profiles;
}

/**
 * The effective profile of an agent.
 *
 * The runtime merges the definitions of every scope into one map keyed by
 * the agent name, and the scopes replace each other in the order builtin,
 * package, user, project. Inside a scope the later directory wins.
 */
export function selectEffectiveProfile(
	profiles: ReviewProfile[],
	agentName: string,
): ReviewProfile | undefined {
	let effective: ReviewProfile | undefined;
	for (const profile of profiles) {
		if (profile.name !== agentName) continue;
		if (!effective) {
			effective = profile;
			continue;
		}
		const scopeDelta = reviewProfileScopePriority(profile.scope) - reviewProfileScopePriority(effective.scope);
		if (scopeDelta > 0) {
			effective = profile;
			continue;
		}
		if (scopeDelta === 0 && profile.discoveryPriority >= effective.discoveryPriority) {
			effective = profile;
		}
	}
	return effective;
}

/**
 * The review-capable profiles of a set of profiles.
 *
 * A profile is review-capable when it names a reviewer. The runtime merges
 * the definitions by name, so a shadowing profile without a deadline is the
 * one that decides whether the review is bounded.
 */
export function isReviewCapableProfile(profile: ReviewProfile): boolean {
	const name = profile.name;
	if (!name) return false;
	return name === "reviewer" || name.startsWith("review-") || name.endsWith("-reviewer");
}

/**
 * The profiles that decide whether a review is bounded.
 *
 * Every review-capable profile counts: a profile that is never selected
 * still shadows one that is, so a missing deadline in any of them is a
 * defect that a later scope can activate.
 */
export function reviewCapableProfiles(profiles: ReviewProfile[]): ReviewProfile[] {
	return profiles.filter((profile) => isReviewCapableProfile(profile));
}

/** The source of a deadline. */
export type ReviewDeadlineSource = "profile" | "default";

/** A resolved deadline of a review. */
export interface ReviewDeadline {
	/** The deadline of the review in milliseconds. */
	timeoutMs: number;
	/** Where the deadline comes from. */
	source: ReviewDeadlineSource;
	/** The absolute time of the deadline, in milliseconds since the epoch. */
	deadlineAt: number;
	/** The absolute time of the checkpoint, in milliseconds since the epoch. */
	checkpointAt: number;
}

/**
 * The effective deadline of a review.
 *
 * A profile that declares a deadline decides it. A profile that does not
 * falls back to the default, so a shadowing profile without a bound never
 * turns the review into an unbounded run.
 */
export function resolveReviewDeadline(
	profileTimeoutMs: number | undefined,
	options: { now?: number; defaultTimeoutMs?: number; checkpointBeforeDeadlineMs?: number } = {},
): ReviewDeadline {
	const now = options.now ?? Date.now();
	const fallback = options.defaultTimeoutMs ?? REVIEW_DEADLINE_MS;
	const checkpointBefore = options.checkpointBeforeDeadlineMs ?? REVIEW_CHECKPOINT_BEFORE_DEADLINE_MS;
	const usable =
		typeof profileTimeoutMs === "number" && Number.isInteger(profileTimeoutMs) && profileTimeoutMs > 0;
	const timeoutMs = usable ? (profileTimeoutMs as number) : fallback;
	return {
		timeoutMs,
		source: usable ? "profile" : "default",
		deadlineAt: now + timeoutMs,
		checkpointAt: now + Math.max(0, timeoutMs - checkpointBefore),
	};
}

/**
 * The deadline of the review that the given profiles select.
 *
 * The effective profile decides the deadline, and a profile without a
 * deadline falls back to the default.
 */
export function resolveEffectiveReviewDeadline(
	profiles: ReviewProfile[],
	agentName: string,
	options: { now?: number; defaultTimeoutMs?: number; checkpointBeforeDeadlineMs?: number } = {},
): ReviewDeadline {
	const effective = selectEffectiveProfile(profiles, agentName);
	return resolveReviewDeadline(effective?.timeoutMs, options);
}

/**
 * The profiles that would leave a review without a declared deadline.
 *
 * The result is the defect report of the policy: every review-capable
 * profile that carries no usable deadline is named, with the path that
 * carries it.
 */
export function unboundedReviewProfiles(profiles: ReviewProfile[]): ReviewProfile[] {
	return reviewCapableProfiles(profiles).filter(
		(profile) => profile.timeoutMs === undefined,
	);
}
