import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dirname, "..");

/** The text of a file of the repository. */
function read(relative) {
	return readFileSync(join(ROOT, relative), "utf8");
}

/**
 * The section of a markdown file that starts with a heading.
 *
 * The section ends at the next heading of the same or a higher level, so
 * the check reads the part of the document that carries the claim and
 * not the rest of the file.
 */
function sectionOf(text, heading) {
	const start = text.indexOf(heading);
	if (start === -1) return "";
	const rest = text.slice(start + heading.length);
	const next = rest.search(/\n#{1,3} /);
	return next === -1 ? rest : rest.slice(0, next);
}

describe("the vocabulary of a handoff", () => {
	test("the agent document names every delivery acknowledgement", () => {
		const section = sectionOf(read("AGENTS.md"), "### The vocabulary of a handoff");
		expect(section.length).toBeGreaterThan(0);
		for (const state of [
			"accepted",
			"queued",
			"refused",
			"failed",
			"unknown",
		]) {
			expect(section).toContain(`\`${state}\``);
		}
	});

	test("the agent document names every reply event", () => {
		const section = sectionOf(read("AGENTS.md"), "### The vocabulary of a handoff");
		for (const event of [
			"received",
			"started",
			"result",
			"question",
			"blocked",
			"completed",
			"queued",
			"failed",
		]) {
			expect(section).toContain(`\`${event}\``);
		}
	});

	test("the agent document names the three keys of a blocked todo", () => {
		const section = sectionOf(read("AGENTS.md"), "### The vocabulary of a handoff");
		for (const key of ["blockedReason", "whoCanClear", "nextAction"]) {
			expect(section).toContain(`\`${key}\``);
		}
	});

	test("the agent document states that an informational message records no work", () => {
		const section = sectionOf(read("AGENTS.md"), "### The vocabulary of a handoff");
		expect(section).toContain("`inform`");
		expect(section).toContain("neither a todo nor a receipt");
	});
});

/**
 * The sections of a changelog, newest first.
 *
 * A section starts at the heading of a release and ends at the heading of
 * the next release, so a check reads the notes of one release and not the
 * notes of another one. The sections do not name a version, so a check
 * stays true when a newer release is cut.
 *
 * @param {string} text The content of a changelog.
 * @returns {string[]} the sections, newest first.
 */
function releaseSections(text) {
	const starts = [...text.matchAll(/^## \[/gm)].map((match) => match.index);
	return starts.map((start, index) => {
		const end = index + 1 < starts.length ? starts[index + 1] : text.length;
		return text.slice(start, end);
	});
}

describe("the release notes", () => {
	test("the history names the release that introduced the priority rule", () => {
		const naming = releaseSections(read("CHANGELOG.md")).filter((section) =>
			section.includes("**priority:**"),
		);
		expect(naming.length).toBeGreaterThan(0);
		expect(naming[0]).toContain("its priority");
	});

	test("the installed notes name the priority rule of the newest release", () => {
		const sections = releaseSections(read("CHANGELOG.latest.md"));
		expect(sections.length).toBeGreaterThan(0);
		expect(sections[0]).toContain("**priority:**");
		expect(sections[0]).toContain("its priority");
	});

	test("the installed notes are the newest section of the history", () => {
		const history = releaseSections(read("CHANGELOG.md"));
		const installed = releaseSections(read("CHANGELOG.latest.md"));
		expect(history.length).toBeGreaterThan(0);
		expect(installed[0].trim()).toBe(history[0].trim());
	});
});
