/**
 * The parts of a change that is too large for one review.
 *
 * The owner decided on 2026-12-28: the patch of a review is limited to
 * 120000 characters. A change that is larger is not cut: a cut patch is
 * a patch that the reviewer did not read, and a review that reads half
 * of a change says nothing about the change.
 *
 * The change is therefore split into parts, and every part is reviewed
 * on its own. The parts belong to one round of the task: a split is one
 * round, not three.
 */

/**
 * One part of a change.
 */
export interface PatchPart {
	/** The files of the part. */
	files: string[];
	/** The patch of the part. */
	text: string;
	/** The number of the part, starting at 1. */
	index: number;
}

/**
 * The size of a part of a patch.
 *
 * The part of a file is its name, its text and the marker that joins it
 * to the next one. The size is the size of the text that the reviewer
 * reads.
 */
function partSize(path: string, text: string, first: boolean): number {
	return path.length + text.length + 5 + (first ? 0 : 1);
}

/**
 * Split the patch of a change into parts that fit the limit.
 *
 * The files are taken in the order of the change, and a part is closed
 * when the next file does not fit any more. A file that does not fit a
 * part alone is a part of its own: the reviewer reads it, and the part
 * is cut by the caller when even that file is too large.
 *
 * Every file of the change is in a part, also the file whose change is
 * not text: a file without a patch takes no room in the text of its
 * part, but it belongs to the change and to the part that reads it.
 *
 * A patch that fits is one part, and the caller keeps its old behavior.
 */
export function splitPatchIntoParts(
	patches: readonly { path: string; text: string }[],
	limit: number,
): PatchPart[] {
	const parts: PatchPart[] = [];
	let files: string[] = [];
	let texts: string[] = [];
	let used = 0;
	const close = () => {
		if (files.length === 0) return;
		parts.push({ files, text: texts.join("\n"), index: parts.length + 1 });
		files = [];
		texts = [];
		used = 0;
	};
	for (const entry of patches) {
		const size = partSize(entry.path, entry.text, files.length === 0);
		if (files.length > 0 && used + size > limit) {
			close();
		}
		files.push(entry.path);
		// The text of a file whose change is not text is empty: the file
		// belongs to the part, and it takes no room in the text.
		if (entry.text.length > 0) texts.push(entry.text);
		used += partSize(entry.path, entry.text, files.length === 1);
	}
	close();
	return parts;
}
