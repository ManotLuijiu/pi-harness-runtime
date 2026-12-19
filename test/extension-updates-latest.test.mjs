/**
 * The notes of the runtime: only the latest installed release is shown.
 *
 * The host of Pi shows the notes of an installed package under its native
 * Extension Updates section, and it reads the changelog of the package
 * itself. The runtime therefore names the file the host reads with
 * `pi.changelogPath`, and that file carries the section of the installed
 * release only. The canonical changelog keeps the whole history.
 *
 * The cases use synthetic multi-release fixtures, so they hold whatever the
 * history of the repository is. The repository of this file is the release
 * machinery: harness/release-notes.ts selects the section,
 * scripts/release-all.ts writes the file and the manifest, and
 * scripts/changelog-preset.cjs pins the range of the entry of a release.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";

import {
	LATEST_RELEASE_NOTES_FILE,
	latestReleaseSection,
	parseReleaseNotes,
	withLatestReleaseNotes,
} from "../harness/release-notes.ts";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);

/**
 * A changelog with three releases, so the selection of a section has more
 * than one candidate and the version of the installed release is not the
 * first heading.
 */
const THREE_RELEASES = [
	"# Changelog",
	"",
	"## [1.1.533](https://example.com/compare/v1.1.532...v1.1.533) (2026-12-04)",
	"",
	"### Bug Fixes",
	"",
	"* **harness:** show the latest release only ([abc1234](https://example.com/commit/abc1234))",
	"",
	"## [1.1.532](https://example.com/compare/v1.1.531...v1.1.532) (2026-11-30)",
	"",
	"* **harness:** an older release ([def5678](https://example.com/commit/def5678))",
	"",
	"## [1.1.531](https://example.com/compare/v1.1.530...v1.1.531) (2026-11-29)",
	"",
	"* **harness:** the oldest release ([aaa1111](https://example.com/commit/aaa1111))",
	"",
].join("\n");

/**
 * The number of headings of a release section: a section of a release has
 * exactly one version heading.
 *
 * @param {string} markdown The section.
 * @returns {number} the number of version headings.
 */
function versionHeadings(markdown) {
	return (markdown.match(/^##\s+\[/gm) || []).length;
}

test("the section of the installed release is the one of that version", () => {
	const section = latestReleaseSection(THREE_RELEASES, "1.1.532");
	assert.ok(section, "the release has a section");
	assert.ok(section.startsWith("## [1.1.532]"), "the heading names the version");
	assert.ok(section.includes("an older release"));
	assert.ok(!section.includes("show the latest release only"));
	assert.ok(!section.includes("the oldest release"));
});

test("the section of the installed release is not the first heading", () => {
	const section = latestReleaseSection(THREE_RELEASES, "1.1.531");
	assert.ok(section.startsWith("## [1.1.531]"));
	assert.ok(!section.includes("an older release"));
});

test("a section holds exactly one heading", () => {
	for (const version of ["1.1.533", "1.1.532", "1.1.531"]) {
		const section = latestReleaseSection(THREE_RELEASES, version);
		assert.equal(versionHeadings(section), 1, `${version} holds one heading`);
	}
});

test("a version that the changelog does not name has no section", () => {
	assert.equal(latestReleaseSection(THREE_RELEASES, "9.9.9"), undefined);
	assert.equal(latestReleaseSection("", "1.1.532"), undefined);
});

test("a heading that does not name a version has no section", () => {
	// The native parser reads the version of a heading, so a heading without
	// one names no release and the notes of that release stay omitted.
	const malformed = [
		"# Changelog",
		"",
		"## Release of the day",
		"",
		"* a release without a version",
		"",
	].join("\n");
	assert.equal(latestReleaseSection(malformed, "1.1.533"), undefined);
	assert.deepEqual(parseReleaseNotes(malformed), []);
});

test("a heading without a link is a section of its release", () => {
	// The native parser reads the version of a heading with or without a
	// link, so the section of such a release is found.
	const withoutLink = [
		"# Changelog",
		"",
		"## 1.1.533 (2026-12-04)",
		"",
		"* a release without a link",
		"",
	].join("\n");
	const section = latestReleaseSection(withoutLink, "1.1.533");
	assert.ok(section, "the release has a section");
	assert.ok(section.includes("a release without a link"));
});

test("the older releases stay in the canonical changelog", () => {
	const entries = parseReleaseNotes(THREE_RELEASES);
	assert.deepEqual(
		entries.map((entry) => entry.version),
		["1.1.533", "1.1.532", "1.1.531"],
		"the canonical changelog keeps every release",
	);
});

test("the manifest names the file the host reads", () => {
	const manifest = withLatestReleaseNotes({
		name: "pi-harness-runtime",
		pi: { extensions: ["./index.ts"] },
		files: ["/CHANGELOG.md"],
	});
	assert.equal(manifest.pi.changelogPath, LATEST_RELEASE_NOTES_FILE);
	assert.deepEqual(manifest.pi.extensions, ["./index.ts"], "the resources stay");
});

test("the manifest ships the file the host reads", () => {
	const manifest = withLatestReleaseNotes({
		name: "pi-harness-runtime",
		files: ["/CHANGELOG.md"],
	});
	assert.ok(manifest.files.includes(`/${LATEST_RELEASE_NOTES_FILE}`));
	assert.ok(
		manifest.files.includes("/CHANGELOG.md"),
		"the whole history stays in the package",
	);
});

test("the manifest is not changed twice", () => {
	const once = withLatestReleaseNotes({ name: "x", files: [] });
	const twice = withLatestReleaseNotes(once);
	assert.deepEqual(twice.files, once.files);
	assert.equal(twice.pi.changelogPath, once.pi.changelogPath);
});

test("the release writes the file of the notes and the manifest together", async () => {
	const { writeLatestReleaseNotes } = await import(
		"../scripts/release-all.ts"
	);
	const root = mkdtempSync(join(tmpdir(), "release-notes-"));
	writeFileSync(join(root, "CHANGELOG.md"), THREE_RELEASES);
	writeFileSync(
		join(root, "package.json"),
		JSON.stringify(
			{
				name: "pi-harness-runtime",
				version: "1.1.533",
				pi: { extensions: ["./index.ts"] },
				files: ["/CHANGELOG.md"],
			},
			null,
			2,
		),
	);

	writeLatestReleaseNotes("1.1.533", root);

	const notes = readFileSync(join(root, LATEST_RELEASE_NOTES_FILE), "utf-8");
	assert.equal(versionHeadings(notes), 1, "the file holds one heading");
	assert.ok(notes.includes("show the latest release only"));
	assert.ok(!notes.includes("an older release"));
	assert.ok(!notes.includes("the oldest release"));

	const manifest = JSON.parse(
		readFileSync(join(root, "package.json"), "utf-8"),
	);
	assert.equal(manifest.pi.changelogPath, LATEST_RELEASE_NOTES_FILE);
	assert.ok(manifest.files.includes(`/${LATEST_RELEASE_NOTES_FILE}`));
	assert.ok(
		manifest.files.includes("/CHANGELOG.md"),
		"the whole history stays in the package",
	);
	assert.deepEqual(manifest.pi.extensions, ["./index.ts"]);
});

test("a version without a section omits the notes instead of the history", async () => {
	const { writeLatestReleaseNotes } = await import(
		"../scripts/release-all.ts"
	);
	const root = mkdtempSync(join(tmpdir(), "release-notes-"));
	writeFileSync(join(root, "CHANGELOG.md"), THREE_RELEASES);
	writeFileSync(
		join(root, "package.json"),
		JSON.stringify({ name: "pi-harness-runtime", version: "9.9.9" }, null, 2),
	);

	const warnings = [];
	const warn = console.warn;
	console.warn = (message) => warnings.push(String(message));
	try {
		writeLatestReleaseNotes("9.9.9", root);
	} finally {
		console.warn = warn;
	}

	const notes = readFileSync(join(root, LATEST_RELEASE_NOTES_FILE), "utf-8");
	assert.equal(
		notes.trim(),
		"",
		"the file stays empty instead of holding the whole history",
	);
	assert.ok(
		warnings.some((message) => message.includes("9.9.9")),
		"the omission has a diagnostic",
	);
});

/**
 * The entries of the fixes that the task adds to the release.
 *
 * The release of the task publishes the browser fallback and the confirmed
 * repairs of the outside review. The entry of the fixes names what was wrong
 * and what the release corrects, so a reader of the notes learns what the
 * release changed and not only that a pilot exists.
 */
const TASK_FIX_ENTRY_MARKERS = [
	"* **browser:** the browser work stopped when the browser of Playwright",
	"* **review:** the findings of the outside review named no corrected",
];

/**
 * The release that published the corrections of the task.
 *
 * The corrections of the task belong to the release that shipped them. The
 * canonical changelog keeps every release, so the release of the task stays
 * in the history and its entry stays in the section of that release. The
 * version of the manifest moves on with every release, so it never decides
 * which release has to name the corrections of the task.
 */
const TASK_RELEASE_VERSION = "1.1.563";

/**
 * The version of a release that comes after the release of the task.
 *
 * A patch release after the release of the task publishes its own section.
 * The corrections of the task stay in the release that shipped them, so a
 * later release does not have to repeat them.
 */
const LATER_RELEASE_VERSION = "1.1.999";

/**
 * The corrections of the task that a release does not name.
 *
 * @param {string} changelog The canonical changelog.
 * @param {string} version The version of the release to read.
 * @returns {string[]} The markers the release does not name.
 */
function missingTaskEntries(changelog, version) {
	const section = latestReleaseSection(changelog, version);
	if (!section) return [...TASK_FIX_ENTRY_MARKERS];
	const fixes = section.split("### Bug Fixes")[1] ?? "";
	return TASK_FIX_ENTRY_MARKERS.filter((marker) => !fixes.includes(marker));
}

/**
 * The canonical changelog with a later release in front of it.
 *
 * @param {string} changelog The canonical changelog.
 * @returns {string} The changelog with a later release before the history.
 */
function withLaterRelease(changelog) {
	const at = changelog.indexOf("\n## ");
	const later = [
		"",
		`## [${LATER_RELEASE_VERSION}](https://example.com/compare/v${TASK_RELEASE_VERSION}...v${LATER_RELEASE_VERSION}) (2026-12-18)`,
		"",
		"### Bug Fixes",
		"",
		"* **harness:** a release after the release of the task ([abc1234](https://example.com/commit/abc1234))",
		"",
	].join("\n");
	return changelog.slice(0, at) + later + changelog.slice(at);
}

test("the release of the task names the correction of the task", () => {
	const changelog = readFileSync(join(repoRoot, "CHANGELOG.md"), "utf-8");
	assert.deepEqual(
		missingTaskEntries(changelog, TASK_RELEASE_VERSION),
		[],
		`the release ${TASK_RELEASE_VERSION} has to name the corrections of the task`,
	);
});

test("the notes of the release of the task name the correction of the task", async () => {
	const { writeLatestReleaseNotes } = await import("../scripts/release-all.ts");
	const root = mkdtempSync(join(tmpdir(), "release-notes-task-"));
	writeFileSync(
		join(root, "CHANGELOG.md"),
		withLaterRelease(readFileSync(join(repoRoot, "CHANGELOG.md"), "utf-8")),
	);
	writeFileSync(
		join(root, "package.json"),
		JSON.stringify(
			{ name: "pi-harness-runtime", version: LATER_RELEASE_VERSION },
			null,
			2,
		),
	);

	writeLatestReleaseNotes(TASK_RELEASE_VERSION, root);

	const notes = readFileSync(join(root, LATEST_RELEASE_NOTES_FILE), "utf-8");
	for (const marker of TASK_FIX_ENTRY_MARKERS) {
		assert.ok(
			notes.includes(marker),
			`the notes of ${TASK_RELEASE_VERSION} have to hold the entry of ${marker}`,
		);
	}
	assert.ok(
		!notes.includes("a release after the release of the task"),
		"the notes hold the section of the release of the task, not the later one",
	);
});

test("a later release does not have to repeat the correction of the task", async () => {
	const { writeLatestReleaseNotes } = await import("../scripts/release-all.ts");
	const root = mkdtempSync(join(tmpdir(), "release-notes-later-"));
	const changelog = withLaterRelease(
		readFileSync(join(repoRoot, "CHANGELOG.md"), "utf-8"),
	);
	writeFileSync(join(root, "CHANGELOG.md"), changelog);
	writeFileSync(
		join(root, "package.json"),
		JSON.stringify(
			{ name: "pi-harness-runtime", version: LATER_RELEASE_VERSION },
			null,
			2,
		),
	);

	writeLatestReleaseNotes(LATER_RELEASE_VERSION, root);

	const notes = readFileSync(join(root, LATEST_RELEASE_NOTES_FILE), "utf-8");
	for (const marker of TASK_FIX_ENTRY_MARKERS) {
		assert.ok(
			!notes.includes(marker),
			`the notes of ${LATER_RELEASE_VERSION} do not have to repeat ${marker}`,
		);
	}
	assert.deepEqual(
		missingTaskEntries(changelog, TASK_RELEASE_VERSION),
		[],
		"the corrections of the task stay in the release that published them",
	);
});

test("the notes of the release are the section of the release", () => {
	const changelog = readFileSync(join(repoRoot, "CHANGELOG.md"), "utf-8");
	const notes = readFileSync(
		join(repoRoot, LATEST_RELEASE_NOTES_FILE),
		"utf-8",
	);

	// The notes file names the release it describes. The version of the
	// manifest moves on with every release, so it never decides which section
	// the notes file holds.
	const named = parseReleaseNotes(notes);
	assert.equal(named.length, 1, "the notes file names one release");
	const version = named[0].version;

	const section = latestReleaseSection(changelog, version);
	assert.ok(section, `the changelog has to name the release ${version}`);
	assert.equal(
		notes.trim(),
		section.trim(),
		"the notes file is the section of the release, so the two agree",
	);
});

/**
 * The pattern of the link to a commit.
 *
 * A release that carries a change names the commit of that change, so a
 * reader of the history can check what really shipped. The link of the
 * repository is the shape of the link that the release tool writes.
 */
const COMMIT_LINK =
	/\(\[[0-9a-f]{7,40}\]\(https?:\/\/[^)]*\/commit\/[0-9a-f]{7,40}\)\)/;

/**
 * The entries of a release that name no commit.
 *
 * @param {string} markdown The text of a release.
 * @returns {string[]} The entries that hold no link to a commit.
 */
function entriesWithoutCommitLink(markdown) {
	return markdown
		.split("\n")
		.filter((line) => line.startsWith("* "))
		.filter((line) => !COMMIT_LINK.test(line));
}

test("every entry of the release of the task names the commit of its change", () => {
	const changelog = readFileSync(join(repoRoot, "CHANGELOG.md"), "utf-8");
	const section = latestReleaseSection(changelog, TASK_RELEASE_VERSION);
	assert.ok(
		section,
		`the changelog has to name the release ${TASK_RELEASE_VERSION}`,
	);
	const entries = section.split("\n").filter((line) => line.startsWith("* "));
	assert.ok(entries.length > 0, "the release of the task names its changes");
	assert.deepEqual(
		entriesWithoutCommitLink(section),
		[],
		`every entry of the release ${TASK_RELEASE_VERSION} names the commit of its change`,
	);
});

test("the notes of the release name the commit of every change", () => {
	const notes = readFileSync(
		join(repoRoot, LATEST_RELEASE_NOTES_FILE),
		"utf-8",
	);
	const named = parseReleaseNotes(notes);
	assert.equal(named.length, 1, "the notes file names one release");
	assert.deepEqual(
		entriesWithoutCommitLink(notes),
		[],
		"every entry of the notes names the commit of its change",
	);
});

test("the release command carries the preset of the changelog", async () => {
	const { standardVersionCommand } = await import("../scripts/release-all.ts");
	const command = standardVersionCommand(["--release-as", "patch"]);
	assert.ok(command.includes("standard-version"));
	assert.ok(command.includes("--release-as patch"));
	assert.ok(
		command.includes(join(repoRoot, "scripts", "changelog-preset.cjs")),
		"the command has to name the preset with an absolute path",
	);
});

/**
 * The preset of the changelog, loaded the way the loader of
 * conventional-changelog loads it.
 *
 * @param {object} env The environment of the preset.
 * @returns {Promise<object>} the options of the preset.
 */
async function loadPreset(env) {
	const previous = { ...process.env };
	for (const key of ["PI_CHANGELOG_FROM", "PI_CHANGELOG_PREVIOUS_TAG"]) {
		delete process.env[key];
	}
	Object.assign(process.env, env);
	try {
		const path = join(repoRoot, "scripts", "changelog-preset.cjs");
		delete require.cache[require.resolve(path)];
		const preset = require(path);
		return await new Promise((resolve, reject) => {
			preset((error, options) => {
				if (error) reject(error);
				else resolve(options);
			});
		});
	} finally {
		for (const key of Object.keys(process.env)) {
			if (!(key in previous)) delete process.env[key];
		}
		Object.assign(process.env, previous);
	}
}

test("the preset pins the range of the entry", async () => {
	const options = await loadPreset({
		PI_CHANGELOG_FROM: "0123456789abcdef",
		PI_CHANGELOG_PREVIOUS_TAG: "v1.1.532",
	});
	assert.equal(options.gitRawCommitsOpts.from, "0123456789abcdef");
});

test("the preset pins the comparison of the entry", async () => {
	const options = await loadPreset({
		PI_CHANGELOG_FROM: "0123456789abcdef",
		PI_CHANGELOG_PREVIOUS_TAG: "v1.1.532",
	});
	const context = options.writerOpts.finalizeContext({ version: "1.1.533" });
	assert.equal(context.previousTag, "v1.1.532");
	assert.equal(context.currentTag, "v1.1.533");
	assert.equal(context.linkCompare, true);
});

test("the preset keeps the comparison link of the repository", async () => {
	const options = await loadPreset({
		PI_CHANGELOG_FROM: "0123456789abcdef",
		PI_CHANGELOG_PREVIOUS_TAG: "v1.1.532",
	});
	const header = options.writerOpts.headerPartial;
	assert.ok(header, "the header of the entry has to be readable");
	assert.ok(
		header.includes("compare/{{previousTag}}...{{currentTag}}"),
		"the comparison of the entry keeps the format of the repository",
	);
});

test("the preset without a range behaves like the default one", async () => {
	const options = await loadPreset({});
	assert.equal(options.gitRawCommitsOpts.from, undefined);
	assert.equal(options.writerOpts.finalizeContext, undefined);
});

/**
 * The tag of the release before the version that is being prepared.
 *
 * The tag of the release that is being prepared does not exist yet: it is
 * created on main after the merge. The range of the entry of that release
 * starts at the tag of the release BEFORE it.
 *
 * @param {string} current the version of the manifest
 * @returns {string | null} the tag of the release before it
 */
function previousReleaseTag(current) {
	const tags = execFileSync("git", ["tag", "--list", "v*.*.*"], {
		cwd: repoRoot,
		encoding: "utf8",
	})
		.split("\n")
		.map((tag) => tag.trim())
		.filter((tag) => /^v\d+\.\d+\.\d+$/.test(tag));
	const compare = (left, right) => {
		const a = left.replace(/^v/, "").split(".").map(Number);
		const b = right.replace(/^v/, "").split(".").map(Number);
		for (let index = 0; index < 3; index += 1) {
			if (a[index] !== b[index]) return a[index] - b[index];
		}
		return 0;
	};
	const older = tags
		.filter((tag) => compare(tag, `v${current}`) < 0)
		.sort(compare);
	return older.length > 0 ? older[older.length - 1] : null;
}

test("the range of the entry starts at the release before it", async () => {
	const { releaseRangeStart } = await import("../scripts/release-all.ts");
	const manifest = JSON.parse(
		readFileSync(join(repoRoot, "package.json"), "utf-8"),
	);
	const previous = previousReleaseTag(manifest.version);
	assert.ok(previous, "the release before has to be found");
	const start = releaseRangeStart(previous.replace(/^v/, ""));
	assert.ok(start, "the release before has to be found");
	assert.match(start, /^[0-9a-f]{40}$/, "the start of the range is a commit");
});

test("the release commit carries the history of the notes", async () => {
	// The history of the notes is normalized before the amend of the
	// release commit runs. Without the history file in the list of that
	// amend the published package keeps a heading that the host of Pi
	// does not read, and the residue stays in the working tree.
	const { releaseCommitPaths } = await import("../scripts/release-all.ts");
	const paths = releaseCommitPaths();
	assert.ok(
		paths.includes("CHANGELOG.md"),
		"the history of the notes belongs to the release commit",
	);
	assert.ok(
		paths.includes("package.json"),
		"the manifest belongs to the release commit",
	);
	assert.ok(
		paths.includes(LATEST_RELEASE_NOTES_FILE),
		"the file of the notes belongs to the release commit",
	);
});
