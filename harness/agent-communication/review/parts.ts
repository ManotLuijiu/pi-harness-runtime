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
	/**
	 * The entries of the part: the text that every file contributes.
	 *
	 * A file that is larger than the limit is read in slices, and the
	 * slice is the entry of the part. The delivery of the part is read
	 * from the entries, so a slice counts as the delivery of its file.
	 */
	entries: { path: string; text: string }[];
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
 * part alone is read in slices: the reviewer reads every slice, and the
 * change of the file is read whole.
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
	let entries: { path: string; text: string }[] = [];
	let used = 0;
	const close = () => {
		if (files.length === 0) return;
		parts.push({
			files,
			text: texts.join("\n"),
			index: parts.length + 1,
			entries,
		});
		files = [];
		texts = [];
		entries = [];
		used = 0;
	};
	for (const entry of patches) {
		const size = partSize(entry.path, entry.text, files.length === 0);
		if (files.length > 0 && used + size > limit) {
			close();
		}
		// A file that does not fit a part alone is read in slices: a
		// part that is cut is a change that the reviewer did not read,
		// and a file that is larger than the limit would never be read
		// at all.
		if (
			entry.text.length > 0 &&
			partSize(entry.path, entry.text, true) > limit
		) {
			close();
			for (const slice of slicePatch(entry.path, entry.text, limit)) {
				files.push(entry.path);
				texts.push(slice);
				entries.push({ path: entry.path, text: slice });
				used += partSize(entry.path, slice, files.length === 1);
				close();
			}
			continue;
		}
		files.push(entry.path);
		// The text of a file whose change is not text is empty: the file
		// belongs to the part, and it takes no room in the text.
		if (entry.text.length > 0) texts.push(entry.text);
		entries.push({ path: entry.path, text: entry.text });
		used += partSize(entry.path, entry.text, files.length === 1);
	}
	close();
	return parts;
}

/**
 * The pattern of the header of a hunk of a patch.
 */
const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;

/**
 * One hunk of a patch.
 */
interface Hunk {
	/** The header of the hunk, as it was written. */
	header: string;
	/** The lines of the body of the hunk. */
	body: string[];
	/** The first line of the old file that the hunk holds. */
	oldStart: number;
	/** The first line of the new file that the hunk holds. */
	newStart: number;
	/** The text that follows the header of the hunk. */
	trailing: string;
}

/**
 * The slices of a patch that is larger than the limit.
 *
 * The patch is cut at the border of its hunks: every slice keeps the
 * header of its difference, so the text of a slice is a patch of its
 * own. A hunk that is larger than the limit is cut at the border of its
 * lines, and every slice of it carries a header that names the lines it
 * holds, so the reviewer reads a valid difference.
 *
 * The slices together hold the whole patch: a file that is read in
 * slices is a file that was read.
 */
export function slicePatch(
	path: string,
	text: string,
	limit: number,
): string[] {
	// The room of a slice: the name of the file and the marker that
	// joins it to the next one are read too.
	const room = Math.max(1, limit - path.length - 6);
	const lines = text.split("\n");
	// The sections of the text: every difference is a section, and the
	// lines before it say where the difference comes from (the working
	// directory or the index).
	const sections: { prose: string[]; lines: string[] }[] = [];
	let prose: string[] = [];
	let current: { prose: string[]; lines: string[] } | undefined;
	for (const line of lines) {
		if (line.startsWith("diff --git ")) {
			current = { prose, lines: [line] };
			sections.push(current);
			prose = [];
			continue;
		}
		if (current) {
			current.lines.push(line);
			continue;
		}
		prose.push(line);
	}
	if (sections.length === 0) {
		// A patch without a difference header is cut at the border of
		// its lines: the reviewer reads the text, and the text is the
		// whole of it.
		return cutPlain(lines, room);
	}
	const slices: string[] = [];
	for (const section of sections) {
		const hunks = hunksOf(section.lines);
		// The header of the slice: the difference itself, and the label
		// of where the difference comes from when the label fits.
		const minimal = headerOf(section, []);
		const labelled = headerOf(section, labelsOf(section.prose));
		const head =
			labelled.length <= minimal.length ? minimal : labelled;
		const contentRoom = Math.max(1, room - head.length - 1);
		let group: string[] = [];
		let groupLength = 0;
		const flush = () => {
			if (group.length === 0) return;
			slices.push([head, ...group].join("\n"));
			group = [];
			groupLength = 0;
		};
		for (const hunk of hunks) {
			const body = renderHunk(hunk);
			if (body.length <= contentRoom) {
				const joined =
					groupLength + (group.length > 0 ? 1 : 0) + body.length;
				if (joined > contentRoom) flush();
				group.push(body);
				groupLength += (group.length > 1 ? 1 : 0) + body.length;
				continue;
			}
			flush();
			for (const chunk of chunkHunk(hunk, contentRoom)) {
				slices.push([head, chunk].join("\n"));
			}
		}
		flush();
	}
	return slices.length > 0 ? slices : [text];
}

/**
 * The header of a difference: the line that names the file and the
 * lines that name its two sides.
 *
 * The other lines of the header (the index of the blob, the mode of the
 * file) say nothing about the difference, and they take room that the
 * difference needs.
 */
function headerOf(
	section: { prose: string[]; lines: string[] },
	labels: string[],
): string {
	const head: string[] = [...labels, section.lines[0] ?? ""];
	for (const line of section.lines.slice(1)) {
		if (HUNK_HEADER.test(line)) break;
		if (line.startsWith("--- ") || line.startsWith("+++ ")) head.push(line);
	}
	return head.join("\n");
}

/**
 * The labels of a section: the lines that say where the difference
 * comes from, without the explanation that follows them.
 *
 * The explanation is long and it says the same thing in every slice, so
 * the slice keeps the name of the source and leaves the rest.
 */
function labelsOf(prose: readonly string[]): string[] {
	return prose
		.map((line) => {
			const at = line.indexOf("(");
			const label = (at === -1 ? line : line.slice(0, at)).trim();
			return label.length > 0 ? label : "";
		})
		.filter((label) => label.length > 0);
}

/**
 * The hunks of a difference.
 */
function hunksOf(section: readonly string[]): Hunk[] {
	const hunks: Hunk[] = [];
	let current: Hunk | undefined;
	for (const line of section) {
		const match = HUNK_HEADER.exec(line);
		if (match) {
			current = {
				header: line,
				body: [],
				oldStart: Number(match[1] ?? 1),
				newStart: Number(match[3] ?? 1),
				trailing: match[5] ?? "",
			};
			hunks.push(current);
			continue;
		}
		if (current) current.body.push(line);
	}
	return hunks;
}

/**
 * The text of a hunk, as it was written.
 */
function renderHunk(hunk: Hunk): string {
	return [hunk.header, ...hunk.body].join("\n");
}

/**
 * The slices of the body of a hunk that is larger than the room.
 *
 * Every slice carries a header that names the lines it holds, so the
 * difference of the slice is a valid difference.
 */
function chunkHunk(hunk: Hunk, room: number): string[] {
	const chunks: string[] = [];
	let chunk: string[] = [];
	let oldCount = 0;
	let newCount = 0;
	let oldBefore = 0;
	let newBefore = 0;
	const flush = () => {
		if (chunk.length === 0) return;
		chunks.push(
			[
				`@@ -${hunk.oldStart + oldBefore},${oldCount} +${hunk.newStart + newBefore},${newCount} @@${hunk.trailing}`,
				...chunk,
			].join("\n"),
		);
		oldBefore += oldCount;
		newBefore += newCount;
		chunk = [];
		oldCount = 0;
		newCount = 0;
	};
	for (const line of hunk.body) {
		// The marker of a file without a last line belongs to the line
		// before it, and it counts for neither side.
		if (line.startsWith("\\")) {
			chunk.push(line);
			continue;
		}
		const addsOld = !line.startsWith("+");
		const addsNew = !line.startsWith("-");
		const header = `@@ -${hunk.oldStart + oldBefore},${oldCount + (addsOld ? 1 : 0)} +${hunk.newStart + newBefore},${newCount + (addsNew ? 1 : 0)} @@${hunk.trailing}`;
		const size =
			header.length + 1 + chunk.join("\n").length + 1 + line.length;
		if (size > room && chunk.length > 0) flush();
		chunk.push(line);
		if (addsOld) oldCount += 1;
		if (addsNew) newCount += 1;
	}
	flush();
	return chunks;
}

/**
 * The slices of a text without a difference header.
 */
function cutPlain(lines: readonly string[], room: number): string[] {
	const slices: string[] = [];
	let chunk: string[] = [];
	let length = 0;
	for (const line of lines) {
		if (length + line.length + 1 > room && chunk.length > 0) {
			slices.push(chunk.join("\n"));
			chunk = [];
			length = 0;
		}
		chunk.push(line);
		length += line.length + 1;
	}
	if (chunk.length > 0) slices.push(chunk.join("\n"));
	return slices.length > 0 ? slices : [""];
}
