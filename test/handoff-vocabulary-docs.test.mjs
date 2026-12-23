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

describe("the release notes of 1.1.568", () => {
	for (const file of ["CHANGELOG.latest.md", "CHANGELOG.md"]) {
		test(`${file} describes the priority ordering rule`, () => {
			const text = read(file);
			const start = text.indexOf("## [1.1.568]");
			expect(start).toBeGreaterThan(-1);
			const rest = text.slice(start);
			const end = rest.indexOf("\n## [");
			const section = end === -1 ? rest : rest.slice(0, end);
			expect(section).toContain("**priority:**");
			expect(section).toContain("its priority");
		});
	}
});
