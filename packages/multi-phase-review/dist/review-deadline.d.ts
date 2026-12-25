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
export declare const REVIEW_DEADLINE_MS = 900000;
/**
 * The distance between the checkpoint and the deadline.
 *
 * The checkpoint asks the child for its findings while it still has time to
 * answer, so a run that is close to its deadline still reports what it
 * found instead of losing the work.
 */
export declare const REVIEW_CHECKPOINT_BEFORE_DEADLINE_MS = 120000;
/** The scopes of an agent profile, in the order of the runtime. */
export declare const REVIEW_PROFILE_SCOPES: readonly ["builtin", "package", "user", "project"];
/** The scope of an agent profile. */
export type ReviewProfileScope = (typeof REVIEW_PROFILE_SCOPES)[number];
/**
 * The priority of a scope.
 *
 * A later scope replaces an earlier profile of the same name: the runtime
 * merges the definitions into one map keyed by the agent name, so the last
 * scope that names an agent wins.
 */
export declare function reviewProfileScopePriority(scope: ReviewProfileScope): number;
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
 * The frontmatter of an agent profile.
 *
 * The block between the first `---` and the next `---` is the frontmatter.
 * A profile without that block carries no frontmatter at all.
 */
export declare function readFrontmatter(content: string): string;
/**
 * The deadline and the name of an agent profile.
 *
 * The rules mirror the runtime: `timeoutMs` is a positive integer, and a
 * value that is not one is invalid rather than absent.
 */
export declare function parseReviewProfile(content: string): ReviewProfileFrontmatter;
/**
 * Whether a path is a legacy agent skill path.
 *
 * The runtime excludes the skill directories of an agent directory from the
 * definition files, so a skill never becomes a profile. The rule is the one
 * of the runtime: the parts of the path below the walked directory must
 * contain `.agents` directly followed by `skills`, and a walked directory
 * named `.agents` counts as that part itself.
 */
export declare function isLegacyAgentSkillPath(rootDir: string, filePath: string): boolean;
/**
 * Whether a file is an accepted agent definition.
 *
 * The runtime accepts every `.md` file below an agent directory, except the
 * chain files and the legacy skill paths.
 */
export declare function isAcceptedDefinitionFile(rootDir: string, filePath: string): boolean;
/**
 * The definitions of a directory, in the discovery order of the runtime.
 *
 * The runtime visits the directory recursively and reads the accepted
 * definition files as UTF-8. A file that cannot be read is skipped.
 */
export declare function readDefinitionFiles(rootDir: string, readFile: (path: string) => string | undefined): string[];
/**
 * The host bindings of the module.
 *
 * The module has no dependency on the file system library of the host, so
 * the host binds the two operations it needs.
 */
export declare function bindReviewProfileFileSystem(readDirectory: (dir: string) => {
    name: string;
    isDirectory: boolean;
    isFile: boolean;
}[], join: (dir: string, name: string) => string): void;
/**
 * The profiles of the given directories.
 *
 * The result carries the scope and the discovery order, so the caller can
 * select the effective profile with the rules of the runtime.
 */
export declare function collectReviewProfiles(directories: ReviewProfileDirectory[], readFile: (path: string) => string | undefined): ReviewProfile[];
/**
 * The effective profile of an agent.
 *
 * The runtime merges the definitions of every scope into one map keyed by
 * the agent name, and the scopes replace each other in the order builtin,
 * package, user, project. Inside a scope the later directory wins.
 */
export declare function selectEffectiveProfile(profiles: ReviewProfile[], agentName: string): ReviewProfile | undefined;
/**
 * The review-capable profiles of a set of profiles.
 *
 * A profile is review-capable when it names a reviewer. The runtime merges
 * the definitions by name, so a shadowing profile without a deadline is the
 * one that decides whether the review is bounded.
 */
export declare function isReviewCapableProfile(profile: ReviewProfile): boolean;
/**
 * The profiles that decide whether a review is bounded.
 *
 * Every review-capable profile counts: a profile that is never selected
 * still shadows one that is, so a missing deadline in any of them is a
 * defect that a later scope can activate.
 */
export declare function reviewCapableProfiles(profiles: ReviewProfile[]): ReviewProfile[];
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
export declare function resolveReviewDeadline(profileTimeoutMs: number | undefined, options?: {
    now?: number;
    defaultTimeoutMs?: number;
    checkpointBeforeDeadlineMs?: number;
}): ReviewDeadline;
/**
 * The deadline of the review that the given profiles select.
 *
 * The effective profile decides the deadline, and a profile without a
 * deadline falls back to the default.
 */
export declare function resolveEffectiveReviewDeadline(profiles: ReviewProfile[], agentName: string, options?: {
    now?: number;
    defaultTimeoutMs?: number;
    checkpointBeforeDeadlineMs?: number;
}): ReviewDeadline;
/**
 * The profiles that would leave a review without a declared deadline.
 *
 * The result is the defect report of the policy: every review-capable
 * profile that carries no usable deadline is named, with the path that
 * carries it.
 */
export declare function unboundedReviewProfiles(profiles: ReviewProfile[]): ReviewProfile[];
//# sourceMappingURL=review-deadline.d.ts.map