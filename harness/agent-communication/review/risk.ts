/**
 * The classifier of the risk of a change.
 *
 * The owner decided on 2026-12-28: "Code decides, not MiniMax and not a
 * model." One hit is enough. A file that is on neither list is
 * dangerous, and the lists are read from `origin/develop`, never from
 * the change: a change must not be able to make itself low-risk.
 *
 * The classifier has no way to be talked out of a verdict: the agent may
 * not override the result. The owner can, by changing the lists of
 * `origin/develop`.
 *
 * The rules of the plan:
 *
 * - sign-in, passwords, keys, tokens, permissions
 * - payments and accounting
 * - database schema, migrations, deleting data
 * - deployment, CI, release scripts, package installation and dependencies
 * - the review gate, the safety rules, and this classification itself
 * - task handling, queues, locks, recovery, sessions
 * - a large change: more than 400 changed lines or 15 files, without
 *   `dist` and lock files
 * - anything that the rules cannot classify
 *
 * A test that is removed, skipped or weakened is dangerous too.
 */
import { execFileSync } from "node:child_process";

/**
 * The lists of the classifier.
 */
export interface RiskLists {
	/** The paths that are low risk: documentation, tests, texts, styles. */
	lowRiskPaths: string[];
	/** The paths that are dangerous: the rules, the gate, the deployment. */
	dangerousPaths: string[];
	/** The words of a path that make it dangerous. */
	dangerousWords: string[];
	/** The number of changed lines that makes a change large. */
	maxChangedLines: number;
	/** The number of changed files that makes a change large. */
	maxFiles: number;
}

/**
 * The state of a file in a change.
 */
export interface ChangedFile {
	/** The path of the file, relative to the root of the repository. */
	path: string;
	/** The state of the file in the change. */
	status?: "added" | "modified" | "deleted" | "renamed";
	/** The number of lines that were added. */
	added?: number;
	/** The number of lines that were removed. */
	removed?: number;
	/** The lines that were removed, when the file is a test. */
	removedLines?: string[];
	/** The lines that were added, when the file is a test. */
	addedLines?: string[];
}

/**
 * The verdict of the classifier.
 */
export interface RiskVerdict {
	/** Whether the change is dangerous. */
	dangerous: boolean;
	/** Why the change is dangerous. The first reason names the rule. */
	reasons: string[];
	/** The file that made the change dangerous, when one file did. */
	file?: string;
	/** The number of files the change touches, without `dist` and lock files. */
	files: number;
	/** The number of changed lines, without `dist` and lock files. */
	lines: number;
}

/**
 * The path of the lists of the classifier.
 */
export const RISK_LISTS_PATH = "harness/agent-communication/review/risk-lists.json";

/**
 * The files of the classifier itself: the code and the lists.
 */
export const RISK_CLASSIFIER_FILES = [
	RISK_LISTS_PATH,
	"harness/agent-communication/review/risk.ts",
] as const;

/**
 * The paths of the build output and of the lock files.
 *
 * They are not source: they do not count for the size of a change and
 * they are not classified.
 */
const BUILD_OUTPUT = ["dist/", "build/", "node_modules/"];
const LOCK_FILES = [
	"bun.lock",
	"bun.lockb",
	"package-lock.json",
	"yarn.lock",
	"pnpm-lock.yaml",
	"npm-shrinkwrap.json",
];

/**
 * Read the lists of the classifier from the text of the file.
 *
 * A file that cannot be read has no lists: the change is then unknown,
 * and an unknown change is dangerous.
 */
export function parseRiskLists(text: string): RiskLists {
	const parsed = JSON.parse(text) as Partial<RiskLists>;
	const list = (value: unknown): string[] =>
		Array.isArray(value)
			? value.filter((entry): entry is string => typeof entry === "string")
			: [];
	return {
		lowRiskPaths: list(parsed.lowRiskPaths),
		dangerousPaths: list(parsed.dangerousPaths),
		dangerousWords: list(parsed.dangerousWords),
		maxChangedLines:
			typeof parsed.maxChangedLines === "number" && parsed.maxChangedLines > 0
				? parsed.maxChangedLines
				: 400,
		maxFiles:
			typeof parsed.maxFiles === "number" && parsed.maxFiles > 0
				? parsed.maxFiles
				: 15,
	};
}

/**
 * The pattern of a path.
 *
 * The language is small: `*` is any text without a slash, `**` is any
 * text, `?` is one character.
 */
export function globToRegExp(pattern: string): RegExp {
	let out = "";
	for (let index = 0; index < pattern.length; index += 1) {
		const char = pattern[index];
		if (char === "*") {
			if (pattern[index + 1] === "*") {
				out += ".*";
				index += 1;
				if (pattern[index + 1] === "/") index += 1;
			} else {
				out += "[^/]*";
			}
			continue;
		}
		if (char === "?") {
			out += "[^/]";
			continue;
		}
		out += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
	}
	return new RegExp(`^${out}$`);
}

/**
 * Does a path match a list of patterns?
 */
export function matchesAny(path: string, patterns: readonly string[]): boolean {
	return patterns.some((pattern) => globToRegExp(pattern).test(path));
}

/**
 * The words of a path: the parts of the path, split at the separators.
 */
export function wordsOf(path: string): string[] {
	return path
		.toLowerCase()
		.split(/[/\-_.]+/)
		.filter((word) => word.length > 0);
}

/**
 * Is the file the build output or a lock file?
 *
 * The exclusion holds for the size of a change only: the plan counts a
 * change without the build output and the lock files. The rules of the
 * risk see every file.
 */
export function isBuildOutput(path: string): boolean {
	if (isLockFile(path)) return true;
	return isBuildOutputDir(path);
}

/**
 * Is the file a lock file?
 *
 * A lock file is a dependency of the machine: its name tells it, at
 * every depth of the repository.
 */
export function isLockFile(path: string): boolean {
	const name = path.slice(path.lastIndexOf("/") + 1);
	return LOCK_FILES.includes(name);
}

/**
 * Is the file the build output?
 *
 * The name of a directory tells it: a file called `dist.ts` is code,
 * and a file under `packages/x/dist` is not. The name differs from the
 * helper of the code digest on purpose: this one knows the
 * `node_modules` of the machine as well.
 */
export function isBuildOutputDir(path: string): boolean {
	return BUILD_OUTPUT.some((prefix) => path.startsWith(prefix) || path.includes(`/${prefix}`));
}

/**
 * Is the file a test?
 */
export function isTestFile(path: string): boolean {
	return (
		/(^|\/)(tests?|__tests__)\//i.test(path) ||
		/\.(test|spec)\.[cm]?[jt]sx?$/i.test(path)
	);
}

/**
 * The lines that weaken a test.
 *
 * A test that is removed, skipped or weakened is dangerous: a change
 * that takes the teeth out of the tests is not a low-risk change.
 */
export function weakeningOf(file: ChangedFile): string[] {
	const reasons: string[] = [];
	if (file.status === "deleted") {
		reasons.push("the test was removed");
	}
	const removed = file.removedLines ?? [];
	for (const line of removed) {
		if (/^\s*(?:test|it|describe)\s*\(/.test(line) || /^\s*(?:x?it|x?describe)\s*\(/.test(line)) {
			reasons.push("a test case was removed");
			break;
		}
	}
	for (const line of removed) {
		if (/\b(?:expect|assert)\b/.test(line)) {
			reasons.push("an assertion was removed");
			break;
		}
	}
	const added = file.addedLines ?? [];
	for (const line of added) {
		if (/\b(?:it|test|describe)\s*\.\s*(?:skip|only)\b/.test(line)) {
			reasons.push("a test was skipped or focused");
			break;
		}
		if (/^\s*(?:xit|xdescribe)\s*\(/.test(line)) {
			reasons.push("a test was disabled");
			break;
		}
	}
	return reasons;
}

/**
 * The reason why one file is dangerous, if it is.
 *
 * The rules see every file of the change: the exclusion of the build
 * output and the lock files holds for the size of the change only.
 */
export function reasonOfFile(
	entry: ChangedFile,
	lists: RiskLists,
): string | undefined {
	if (isLockFile(entry.path)) {
		// A lock file is a dependency of the machine: the plan counts a
		// change without it, and it is dangerous anyway.
		return `the change touches a lock file: ${entry.path}`;
	}
	if (isBuildOutputDir(entry.path)) {
		// The build output is not source: it runs in production, and the
		// rules of the low risk do not cover it.
		return `the change touches the build output: ${entry.path}`;
	}
	if (matchesAny(entry.path, lists.dangerousPaths)) {
		return `the change touches the rules of the review: ${entry.path}`;
	}
	const words = new Set(wordsOf(entry.path));
	const dangerous = lists.dangerousWords.find((word) => words.has(word));
	if (dangerous) {
		return `the change touches "${dangerous}": ${entry.path}`;
	}
	if (isTestFile(entry.path)) {
		const weakening = weakeningOf(entry);
		if (weakening.length > 0) {
			return `the change weakens a test (${weakening[0]}): ${entry.path}`;
		}
	}
	if (!matchesAny(entry.path, lists.lowRiskPaths)) {
		return `the change touches a file the rules cannot classify: ${entry.path}`;
	}
	return undefined;
}

/**
 * Classify a change.
 *
 * The verdict is the verdict of the rules: one hit is enough, and a file
 * that is on neither list is dangerous.
 */
export function classifyRisk(
	files: readonly ChangedFile[],
	lists: RiskLists,
): RiskVerdict {
	const reasons: string[] = [];
	let file: string | undefined;
	// The size of the change is counted without the build output and the
	// lock files. The exclusion is for the count only: the rules see
	// every file of the change.
	const counted = files.filter((entry) => !isBuildOutput(entry.path));
	const lines = counted.reduce(
		(total, entry) => total + (entry.added ?? 0) + (entry.removed ?? 0),
		0,
	);

	const hit = (reason: string, path: string): void => {
		reasons.push(reason);
		if (file === undefined) file = path;
	};

	if (files.length === 0) {
		// A change without a file is a change the rules cannot read:
		// it is unknown, and an unknown change is dangerous.
		reasons.push("the change has no file: the change is unknown");
	}

	for (const entry of files) {
		const reason = reasonOfFile(entry, lists);
		if (reason !== undefined) hit(reason, entry.path);
	}

	if (counted.length > lists.maxFiles) {
		reasons.push(
			`the change is large: ${counted.length} files are more than ${lists.maxFiles}`,
		);
	}
	if (lines > lists.maxChangedLines) {
		reasons.push(
			`the change is large: ${lines} changed lines are more than ${lists.maxChangedLines}`,
		);
	}

	return {
		dangerous: reasons.length > 0,
		reasons,
		...(file ? { file } : {}),
		files: counted.length,
		lines,
	};
}

/**
 * The text of a file of the repository at a revision.
 */
export function fileAtRevision(
	repoRoot: string,
	ref: string,
	path: string,
): string | undefined {
	try {
		return execFileSync("git", ["show", `${ref}:${path}`], {
			cwd: repoRoot,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
		});
	} catch {
		return undefined;
	}
}

/**
 * The lists of the classifier, read from a revision.
 *
 * The revision is `origin/develop`: the change may not write the rules
 * that judge it.
 */
export function riskListsAtRevision(
	repoRoot: string,
	ref = "origin/develop",
): RiskLists | undefined {
	const text = fileAtRevision(repoRoot, ref, RISK_LISTS_PATH);
	if (text === undefined) return undefined;
	try {
		return parseRiskLists(text);
	} catch {
		return undefined;
	}
}

/**
 * Is the classifier of the machine the one of the revision?
 *
 * When the code of the classifier differs from `origin/develop`, the
 * rules that judge the change may have been changed by the change
 * itself: the classification is then unknown, and an unknown change is
 * dangerous.
 */
export function classifierIsTrusted(
	repoRoot: string,
	ref = "origin/develop",
): boolean {
	try {
		execFileSync(
			"git",
			["diff", "--quiet", ref, "--", ...RISK_CLASSIFIER_FILES],
			{ cwd: repoRoot, stdio: "ignore" },
		);
		return true;
	} catch {
		return false;
	}
}

/**
 * The verdict of the machine about a change.
 *
 * The lists come from `origin/develop` and the classifier has to be the
 * one of `origin/develop` as well. Anything that cannot be read is
 * dangerous: the change waits for the owner.
 */
export function classifyChange(
	repoRoot: string,
	files: readonly ChangedFile[],
	ref = "origin/develop",
): RiskVerdict {
	const lists = riskListsAtRevision(repoRoot, ref);
	if (!lists) {
		return {
			dangerous: true,
			reasons: [
				`the lists of the classifier cannot be read from ${ref}: the change is unknown`,
			],
			files: 0,
			lines: 0,
		};
	}
	if (!classifierIsTrusted(repoRoot, ref)) {
		return {
			dangerous: true,
			reasons: [
				`the classifier of the machine differs from ${ref}: the change is unknown`,
			],
			files: 0,
			lines: 0,
		};
	}
	return classifyRisk(files, lists);
}
