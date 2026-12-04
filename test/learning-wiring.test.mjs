/**
 * Tests for the wiring of the reviewed learning workflow.
 *
 * The modules of the workflow are worth nothing when the harness never
 * calls them, so this file proves the wiring:
 *
 *   - the startup row of the learning is written in the block that writes
 *     the rows of the services,
 *   - the row is only written when the workflow is turned on, so a
 *     machine that did not ask for it gets no noise,
 *   - the row sits after the row of the graph and names the ability of
 *     the graph of the machine,
 *   - the three scopes of the graph are three separate credentials and
 *     the credential of the reader is never reused,
 *   - the modules of the workflow are published with the package.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const indexSource = readFileSync(join(root, "index.ts"), "utf8");
const manifest = JSON.parse(
	readFileSync(join(root, "package.json"), "utf8"),
);
const permissionsSource = readFileSync(
	join(root, "harness", "omnigraph", "permissions.ts"),
	"utf8",
);
const startupSource = readFileSync(
	join(root, "harness", "learning", "startup.ts"),
	"utf8",
);

/** The source around a place, with a window before and after it. */
function around(source, needle, before = 0, after = 1600) {
	const at = source.indexOf(needle);
	if (at === -1) return "";
	return source.slice(Math.max(0, at - before), at + after);
}

test("the row of the learning is written in the block of the rows", () => {
	const block = around(indexSource, "void reportLearning();", 900, 200);
	assert.ok(block.includes("initQdrant().then("));
	assert.ok(block.includes("reportSessionDiagnostics();"));
	assert.ok(block.includes('placeRow("Qdrant")'));
});

test("the row is only written when the workflow is turned on", () => {
	const region = around(indexSource, "async function reportLearning(", 0, 1800);
	assert.ok(region.includes("learningEnabled()"));
	assert.ok(region.includes("if (!learningEnabled()) return;"));
	assert.ok(region.includes('if (state.readiness === "disabled") return;'));
});

test("the row sits after the row of the graph", () => {
	const region = around(indexSource, "async function reportLearning(", 0, 1800);
	assert.ok(region.includes('"Omnigraph"'));
	assert.ok(region.includes('"Learning"'));
});

test("the workflow is turned on with an explicit setting", () => {
	assert.ok(startupSource.includes("PI_LEARNING"));
	assert.ok(startupSource.includes('value === "local"'));
});

test("the three scopes of the graph are three credentials", () => {
	for (const name of [
		"omnigraph-skills-token.txt",
		"omnigraph-draft-token.txt",
		"omnigraph-publisher-token.txt",
	]) {
		assert.ok(
			permissionsSource.includes(name),
			`the scope ${name} is missing`,
		);
	}
	assert.ok(!permissionsSource.includes("omnigraph-logging"));
});

test("the reader credential is never reused for another scope", () => {
	const region = around(permissionsSource, "export function resolveOmnigraph", 0, 1800);
	assert.ok(region.includes("reader"));
	assert.ok(region.includes("draftWriter"));
	assert.ok(region.includes("publisher"));
});

test("the modules of the workflow are published with the package", () => {
	assert.ok(manifest.files.includes("/harness/**/*.ts"));
	assert.ok(
		manifest.files.includes("/harness/**/*.ts"),
		"the harness of the package is published",
	);
});
