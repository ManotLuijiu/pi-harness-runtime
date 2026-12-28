/**
 * The files that a review does not read.
 *
 * The owner decided on 2026-12-28: the patch of a review leaves out
 * `dist`, and the lock files are not part of a review either. The
 * build output is not a source: it is the copy of the source, and a
 * reviewer that reads it reads the same code twice. A lock file is a
 * list of the versions of other people: a change of it is a fact about
 * the dependencies and not a fact about the code of the task.
 *
 * The exclusion happens before the capture, so that the digest of the
 * review, its patch and its record name the same files. The files that
 * were left out are named in the record and in the prompt of the
 * reviewer: the reader of a review has to know that the change of
 * those files was not reviewed.
 */

/**
 * The directories whose content is never reviewed.
 *
 * The name of a directory is a segment of the path, so `src/dist/file.ts`
 * is left out as well: the output of a build is an output of a build,
 * wherever it is written.
 */
export const REVIEW_EXCLUDED_SEGMENTS: readonly string[] = ["dist"];

/**
 * The files that are never reviewed.
 *
 * They are the lock files of the package managers and of the languages
 * of the repository. A change of them says nothing about the code of
 * the task.
 */
export const REVIEW_EXCLUDED_FILES: readonly string[] = [
	"bun.lock",
	"bun.lockb",
	"cargo.lock",
	"composer.lock",
	"gemfile.lock",
	"go.sum",
	"package-lock.json",
	"pnpm-lock.yaml",
	"poetry.lock",
	"yarn.lock",
];

/**
 * Is the path left out of a review?
 */
export function isExcludedFromReview(path: string): boolean {
	const normalized = path.replace(/\\/g, "/").replace(/^\.\//, "");
	const segments = normalized.split("/");
	if (segments.some((segment) => REVIEW_EXCLUDED_SEGMENTS.includes(segment))) {
		return true;
	}
	const name = segments[segments.length - 1] ?? "";
	return REVIEW_EXCLUDED_FILES.includes(name.toLowerCase());
}

/**
 * The files of a scope that a review reads, and the files it does not.
 */
export function excludeFromReview(paths: readonly string[]): {
	kept: string[];
	excluded: string[];
} {
	const kept: string[] = [];
	const excluded: string[] = [];
	for (const path of paths) {
		if (isExcludedFromReview(path)) excluded.push(path);
		else kept.push(path);
	}
	return { kept, excluded };
}
