import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
	REVIEW_RECOVERY_NOTICE,
	REVIEW_SUPERVISOR_SIGNAL_NOTICE,
} from "../packages/multi-phase-review/dist/index.js";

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

/** The rule of the bounded review, as the agent document states it. */
function ruleSection() {
	return sectionOf(read("AGENTS.md"), "## The bounded review (CRITICAL)");
}

describe("the bounded review rule", () => {
	test("the agent document states the rule to the agent and the supervisor", () => {
		const section = ruleSection();
		expect(section.length).toBeGreaterThan(0);
		expect(section).toContain("positive finite deadline");
		expect(section).toContain("900000 ms");
		expect(section).toContain("120000 ms");
		expect(section).toContain("checkpoint");
	});

	test("the supervisor notice of the document is the notice of the runtime", () => {
		expect(ruleSection()).toContain(REVIEW_SUPERVISOR_SIGNAL_NOTICE);
	});

	test("the recovery notice of the document is the notice of the runtime", () => {
		expect(ruleSection()).toContain(REVIEW_RECOVERY_NOTICE);
	});

	test("the document bounds every child of a composite on its own", () => {
		expect(ruleSection()).toContain(
			"The bound of the composite does not bound its children: every child carries its own deadline.",
		);
	});

	test("the document reports a configuration gap before the dispatch", () => {
		expect(ruleSection()).toContain("configuration gap");
		expect(ruleSection()).toContain("before the dispatch");
	});

	test("the document refuses a request that carries no positive bound", () => {
		expect(ruleSection()).toContain("not a positive integer");
		expect(ruleSection()).toContain("refused");
	});

	test("the implementation phase carries no bounded review rule", () => {
		const phaseModel = sectionOf(read("AGENTS.md"), "## Phase Model:");
		expect(phaseModel.length).toBeGreaterThan(0);
		expect(phaseModel).not.toContain(REVIEW_RECOVERY_NOTICE);
		expect(phaseModel).not.toContain(REVIEW_SUPERVISOR_SIGNAL_NOTICE);
	});
});
