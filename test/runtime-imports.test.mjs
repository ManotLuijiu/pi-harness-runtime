/**
 * Every relative import of a published file must resolve.
 *
 * The published app is a SINGLE npm package. Every internal app lives in
 * `packages/<name>/` and the runtime reaches it through relative paths, so
 * a relative import that does not resolve is a module graph that breaks
 * when it runs - in a consumer's installation, long after the release.
 *
 * The check that used to guard this only followed specifiers that contained
 * "packages/", so an import INSIDE a package (`./locks.js`) was never
 * looked at, and the compiled output was never scanned at all. That gap let
 * a package whose entry point could not be imported reach the registry.
 *
 * The rules the guard applies:
 *
 *   1. A type-only import is erased by the compiler, so it needs no runtime
 *      target and is skipped.
 *   2. Comments are removed before the scan, so a commented-out import is
 *      not a broken import.
 *   3. A relative import resolves when the target exists: as written, as the
 *      TypeScript source of a `.js` specifier, or as a directory entry point.
 *   4. A compiled file (`.js`) must reach a PUBLISHED file - a consumer never
 *      sees the repository. A TypeScript source is resolved at compile time,
 *      so it may reach a source file in the repository.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { builtinModules } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import {
	extractBareImports,
	extractRelativeValueImports,
	extractStaticBareImports,
	extractValueImports,
	findModuleScopeRequires,
	hasLocalRequire,
	packageNameOf,
	resolveRelativeImport,
	stripComments,
	// The helper is a repository script, not a published package, and the
	// repository does not compile it. The ".js" specifier therefore has
	// no file behind it outside bun, which maps the specifier to the
	// TypeScript source. Naming the source keeps the test runnable under
	// node as well, the way the other test files name their sources.
} from "../scripts/lib/runtime-imports.ts";

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = join(here, "..");

/** The files that may carry an import. */
function isScannable(file) {
	if (!/\.(ts|mts|cts|mjs|js|cjs)$/.test(file)) return false;
	if (file.endsWith(".d.ts") || file.endsWith(".d.mts")) return false;
	return true;
}

/** The repository's tracked files, or null when this is not a Git checkout. */
function trackedFiles() {
	try {
		const out = execFileSync("git", ["ls-files"], {
			cwd: ROOT,
			encoding: "utf8",
		});
		return out.split("\n").filter(Boolean);
	} catch {
		return null;
	}
}

/**
 * The files npm would publish.
 *
 * The list comes from npm itself, so the check sees what a consumer gets.
 */
function publishedFiles() {
	try {
		const out = execFileSync(
			"npm",
			["pack", "--dry-run", "--json", "--ignore-scripts"],
			{ cwd: ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
		);
		const parsed = JSON.parse(out);
		const entries = Array.isArray(parsed) ? parsed : [parsed];
		return entries.flatMap((entry) => entry?.files ?? []).map((file) => file.path);
	} catch {
		return null;
	}
}

/**
 * The names of the workspace packages.
 *
 * They ship inside this one tarball and are never installed as separate
 * packages, so a bare import that names one of them cannot resolve.
 */
function workspacePackageNames() {
	const names = new Set();
	const packagesDir = join(ROOT, "packages");
	if (!existsSync(packagesDir)) return names;
	for (const name of readdirSync(packagesDir)) {
		const manifestPath = join(packagesDir, name, "package.json");
		if (!existsSync(manifestPath)) continue;
		try {
			const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
			if (manifest.name) names.add(manifest.name);
		} catch {
			// A manifest that cannot be read names no package.
		}
	}
	return names;
}

/**
 * Every bare import of the given files that names a workspace package.
 */
function bareWorkspaceImports(files) {
	const workspace = workspacePackageNames();
	const problems = [];
	for (const file of files) {
		if (!isScannable(file)) continue;
		const full = join(ROOT, file);
		if (!existsSync(full)) continue;
		const content = readFileSync(full, "utf8");
		for (const specifier of extractBareImports(content)) {
			const name = packageNameOf(specifier);
			if (!workspace.has(name)) continue;
			problems.push(`${file} imports ${specifier} but ${name} is never installed`);
		}
	}
	return problems;
}

/**
 * Every relative import of the given files that does not resolve.
 *
 * @param {string[]} files The files to scan, relative to the repository root.
 * @param {Set<string>} published The files a consumer receives.
 * @returns {string[]} One line per broken import.
 */
function brokenImports(files, published) {
	const problems = [];
	for (const file of files) {
		if (!isScannable(file)) continue;
		const full = join(ROOT, file);
		if (!existsSync(full)) continue;
		const content = readFileSync(full, "utf8");
		for (const specifier of extractRelativeValueImports(content)) {
			const result = resolveRelativeImport({
				importer: full,
				specifier,
				exists: existsSync,
				isPublished: (candidate) =>
					published.has(relative(ROOT, candidate).split("\\").join("/")),
			});
			if (!result.ok) {
				problems.push(`${file} imports ${specifier} but ${result.reason}`);
			}
		}
	}
	return problems;
}

test("a comment is not an import", () => {
	const source = [
		"// import { a } from './commented-out.js';",
		"/*",
		"import { b } from './also-commented-out.js';",
		"*/",
		"import { c } from './real.js';",
	].join("\n");
	assert.equal(
		stripComments(source).includes("commented-out"),
		false,
		"the comments must be gone",
	);
	assert.deepEqual(extractRelativeValueImports(source), ["./real.js"]);
});

test("a string that looks like a comment is not a comment", () => {
	const source = `const note = "// not a comment";\nimport { a } from "./real.js";`;
	assert.deepEqual(extractRelativeValueImports(source), ["./real.js"]);
});

test("an import that spans several lines is a runtime import", () => {
	// The clause of an import may span several lines. A parser that reads
	// the clause as one line never sees these imports, so a published
	// importer can reach a target that no scan ever checked.
	const source = [
		"import {",
		"\tapplyToolCallBudgetForTool,",
		"\tresolveScopeFacts,",
		'} from "./harness/tool-budget-wiring.ts";',
		'import { single } from "./single.ts";',
	].join("\n");
	assert.deepEqual(extractRelativeValueImports(source), [
		"./harness/tool-budget-wiring.ts",
		"./single.ts",
	]);
});

test("an import whose bindings stand on two lines is a runtime import", () => {
	// The clause of an import may end a line before its named bindings
	// start. A reader that ends the clause at every newline outside the
	// braces never sees this import, so a published importer can reach a
	// target that no scan ever checked.
	const source = [
		"import ToolCallBudget,",
		'\t{ applyToolCallBudgetForTool } from "./harness/tool-budget.ts";',
	].join("\n");
	assert.deepEqual(extractRelativeValueImports(source), [
		"./harness/tool-budget.ts",
	]);
});

test("the clause of an import ends at the statement that follows it", () => {
	// The clause of an import ends with its statement. A newline before
	// anything but the bindings of the import or its `from` ends the
	// clause, so the reader never reaches into the statement that follows.
	const source = [
		"import ToolCallBudget",
		"const answer = 42;",
	].join("\n");
	assert.deepEqual(extractRelativeValueImports(source), []);

	// The `from` of the import may stand on the next line: that is the
	// clause of the same statement.
	const continued = [
		"import ToolCallBudget",
		'from "./harness/tool-budget.ts";',
	].join("\n");
	assert.deepEqual(extractRelativeValueImports(continued), [
		"./harness/tool-budget.ts",
	]);
});

test("a statement that is not an import does not reach the from of another statement", () => {
	// The clause of an import ends with its statement. An `export` that is
	// not a re-export must not borrow the `from` of the statement that
	// follows it.
	//
	// The type-only import stands between the export and the value import
	// on purpose. A type-only import is erased by the compiler, so the
	// right answer is the value import alone. An extractor that runs over
	// the statement boundary and borrows the `from` of the type-only
	// statement answers with the target of that statement as well, and the
	// two answers differ. With a value import directly after the export,
	// both answers would be the same and the fixture would prove nothing.
	const source = [
		"export const answer = 42;",
		'import type { Later } from "./later-type.ts";',
		'import { later } from "./later.ts";',
	].join("\n");
	assert.deepEqual(extractRelativeValueImports(source), ["./later.ts"]);
});

test("a type-only import is not a runtime import", () => {
	const source = [
		'import type { JobStateMachine } from "../../harness/job-state-machine.js";',
		'import { runJob } from "./runner.js";',
		'export type { Options } from "./options.js";',
	].join("\n");
	assert.deepEqual(extractRelativeValueImports(source), ["./runner.js"]);
});

test("a quoted name that holds a brace is an import", () => {
	// The name of an export may be quoted, and a quoted name may hold a
	// brace. A matcher that ends the block of the names at the first
	// closing brace never sees the import, and a published importer may
	// reach a target that no scan ever checked.
	const source = [
		'import { "a}b" as c } from "./quoted.js";',
		'import { plain } from "./plain.js";',
	].join("\n");
	assert.deepEqual(extractRelativeValueImports(source), [
		"./quoted.js",
		"./plain.js",
	]);
});

test("a template literal that is not an import is not an import", () => {
	// The clause of an import never reaches into a literal: a template
	// literal that shows a from is documentation, not an import.
	const source = [
		'export const doc = `see import { x } from "./not-an-import.js"`;',
		'import { run } from "./runner.js";',
	].join("\n");
	assert.deepEqual(extractValueImports(source), ["./runner.js"]);
});

test("a bare specifier is not a relative import", () => {
	const source = [
		'import { readFile } from "node:fs/promises";',
		'import { thing } from "@pi-harness/skills";',
		'import("./dynamic.js");',
	].join("\n");
	assert.deepEqual(extractRelativeValueImports(source), ["./dynamic.js"]);
});

test("a relative import resolves to the file, the source or the entry point", () => {
	const dir = mkdtempSync(join(tmpdir(), "runtime-imports-"));
	writeFileSync(join(dir, "plain.js"), "export const a = 1;\n");
	writeFileSync(join(dir, "typed.ts"), "export const b = 1;\n");
	mkdirSync(join(dir, "folder"));
	writeFileSync(join(dir, "folder", "index.js"), "");
	const importer = join(dir, "importer.js");

	const exact = resolveRelativeImport({
		importer,
		specifier: "./plain.js",
		exists: existsSync,
	});
	assert.equal(exact.ok, true);
	assert.equal(exact.target, join(dir, "plain.js"));

	// A `.js` specifier also reaches the TypeScript source of that name.
	const typed = resolveRelativeImport({
		importer,
		specifier: "./typed.js",
		exists: existsSync,
	});
	assert.equal(typed.ok, true);
	assert.equal(typed.target, join(dir, "typed.ts"));

	const folder = resolveRelativeImport({
		importer,
		specifier: "./folder",
		exists: existsSync,
	});
	assert.equal(folder.ok, true);
	assert.equal(folder.target, join(dir, "folder", "index.js"));

	const missing = resolveRelativeImport({
		importer,
		specifier: "./not-there.js",
		exists: existsSync,
	});
	assert.equal(missing.ok, false);
	assert.match(missing.reason, /does not exist/);
});

test("a compiled file must reach a published file", () => {
	const dir = mkdtempSync(join(tmpdir(), "runtime-imports-"));
	writeFileSync(join(dir, "published.js"), "");
	writeFileSync(join(dir, "private.js"), "");
	const importer = join(dir, "importer.js");

	const published = resolveRelativeImport({
		importer,
		specifier: "./published.js",
		exists: existsSync,
		isPublished: (candidate) => candidate === join(dir, "published.js"),
	});
	assert.equal(published.ok, true);

	const privateTarget = resolveRelativeImport({
		importer,
		specifier: "./private.js",
		exists: existsSync,
		isPublished: (candidate) => candidate === join(dir, "published.js"),
	});
	assert.equal(privateTarget.ok, false);
	assert.match(privateTarget.reason, /not published/);

	// A TypeScript source is resolved at compile time, so it may reach a
	// source file that is not published.
	const source = resolveRelativeImport({
		importer: join(dir, "importer.ts"),
		specifier: "./private.js",
		exists: existsSync,
		isPublished: () => false,
	});
	assert.equal(source.ok, true);
});

test("a published TypeScript source must reach a published file", () => {
	const dir = mkdtempSync(join(tmpdir(), "runtime-imports-"));
	writeFileSync(join(dir, "published.ts"), "");
	writeFileSync(join(dir, "private.ts"), "");
	const importer = join(dir, "importer.ts");
	const source = join(dir, "source.ts");
	const isPublished = (candidate) =>
		candidate === importer || candidate === join(dir, "published.ts");

	// The harness tree ships as TypeScript source, so a published `.ts`
	// file is a runtime artifact: a consumer runs it as it is. It has to
	// reach a published target, exactly like a compiled file.
	const published = resolveRelativeImport({
		importer,
		specifier: "./published.ts",
		exists: existsSync,
		isPublished,
	});
	assert.equal(published.ok, true);

	const privateTarget = resolveRelativeImport({
		importer,
		specifier: "./private.ts",
		exists: existsSync,
		isPublished,
	});
	assert.equal(privateTarget.ok, false);
	assert.match(privateTarget.reason, /not published/);

	// The same import from a source file that is NOT published is
	// resolved by the compiler before it ships and may reach a source.
	const unpublished = resolveRelativeImport({
		importer: source,
		specifier: "./private.ts",
		exists: existsSync,
		isPublished,
	});
	assert.equal(unpublished.ok, true);
});

test("an import inside a template literal is documentation, not an import", () => {
	const source = [
		"const doc = `",
		"## Usage",
		"",
		"\\`\\`\\`typescript",
		'import { WebMCPTester } from "@pi-harness/webmcp-tester";',
		"\\`\\`\\`",
		"`;",
		'import { run } from "./runner.js";',
	].join("\n");
	assert.deepEqual(extractValueImports(source), ["./runner.js"]);
});

test("a bare import is separated from a relative one", () => {
	const source = [
		'import { readFile } from "node:fs/promises";',
		'import { skill } from "@pi-harness/skills";',
		'import { local } from "./local.js";',
	].join("\n");
	assert.deepEqual(extractBareImports(source), ["node:fs/promises", "@pi-harness/skills"]);
	assert.deepEqual(extractRelativeValueImports(source), ["./local.js"]);
	assert.equal(packageNameOf("@pi-harness/skills"), "@pi-harness/skills");
	assert.equal(packageNameOf("@pi-harness/skills/sub/path.js"), "@pi-harness/skills");
	assert.equal(packageNameOf("zod"), "zod");
});

/**
 * The two published-file tests pack the whole application and read the
 * tarball. That takes several seconds, and the runner's default per-test
 * timeout is five seconds - enough on a fast machine, not enough on a
 * slow one. The timeout is stated per test so that a slow runner never
 * decides which assertion runs.
 */
const TEST_TIMEOUT_MS = 120_000;

/**
 * The packages the published package declares.
 *
 * The consumer installs one package, so that package has to carry the
 * dependencies of every module it ships.
 */
function declaredDependencyNames() {
	const manifest = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
	const names = new Set();
	for (const group of [
		manifest.dependencies,
		manifest.optionalDependencies,
		manifest.peerDependencies,
	]) {
		for (const name of Object.keys(group ?? {})) names.add(name);
	}
	return names;
}

/**
 * Every static import of the given files that names a package the
 * published package does not declare.
 *
 * A dynamic import is a different case: it is resolved when the code
 * reaches it, so a module may treat the package as optional. Only a
 * static import breaks the import of the module.
 */
function undeclaredImports(files) {
	const declared = declaredDependencyNames();
	const workspace = workspacePackageNames();
	const builtins = new Set([
		...builtinModules,
		...builtinModules.map((name) => `node:${name}`),
	]);
	const problems = [];
	for (const file of files) {
		if (!isScannable(file)) continue;
		const full = join(ROOT, file);
		if (!existsSync(full)) continue;
		const content = readFileSync(full, "utf8");
		for (const specifier of extractStaticBareImports(content)) {
			const name = packageNameOf(specifier);
			if (!name || builtins.has(name)) continue;
			if (declared.has(name) || workspace.has(name)) continue;
			problems.push(`${file} imports ${name}, which the package does not declare`);
		}
	}
	return problems;
}

/**
 * Every published module that calls `require` when it is loaded.
 *
 * The published package is an ES module, and Node has no `require` there.
 */
function moduleScopeRequires(files) {
	const problems = [];
	for (const file of files) {
		if (!/\.js$/.test(file)) continue;
		const full = join(ROOT, file);
		if (!existsSync(full)) continue;
		const content = readFileSync(full, "utf8");
		// A module that builds its own `require` owns a working one.
		if (hasLocalRequire(content)) continue;
		for (const specifier of findModuleScopeRequires(content)) {
			problems.push(`${file} calls require(${specifier}) when the module is loaded`);
		}
	}
	return problems;
}

test("no tracked file names a workspace package in a bare import", { timeout: TEST_TIMEOUT_MS }, () => {
	const files = trackedFiles();
	if (files === null) {
		return; // not a Git checkout - nothing to scan
	}
	assert.deepEqual(bareWorkspaceImports(files), []);
});

test("no published file names a workspace package in a bare import", { timeout: TEST_TIMEOUT_MS }, () => {
	const files = publishedFiles();
	if (files === null) {
		return; // npm is not available - the CI verifier covers it
	}
	assert.deepEqual(bareWorkspaceImports(files), []);
});

test("no tracked file carries a relative import that does not resolve", { timeout: TEST_TIMEOUT_MS }, () => {
	const files = trackedFiles();
	if (files === null) {
		return; // not a Git checkout - nothing to scan
	}
	const tracked = new Set(files);
	assert.deepEqual(brokenImports(files, tracked), []);
});

test("no published file carries a relative import that does not resolve", { timeout: TEST_TIMEOUT_MS }, () => {
	const files = publishedFiles();
	if (files === null) {
		return; // npm is not available - the CI verifier covers it
	}
	const published = new Set(files);
	assert.deepEqual(brokenImports(files, published), []);
});

test("no published file imports a package the package does not declare", { timeout: TEST_TIMEOUT_MS }, () => {
	const files = publishedFiles();
	if (files === null) {
		return; // npm is not available - the CI verifier covers it
	}
	assert.deepEqual(undeclaredImports(files), []);
});

test("no published module calls require when it is loaded", { timeout: TEST_TIMEOUT_MS }, () => {
	const files = publishedFiles();
	if (files === null) {
		return; // npm is not available - the CI verifier covers it
	}
	assert.deepEqual(moduleScopeRequires(files), []);
});

test("a static import is separated from a dynamic one", () => {
	const source = [
		'import { execa } from "execa";',
		'import type { Browser } from "playwright";',
		'const { chromium } = await import("playwright");',
		'import "./side-effect.js";',
	].join("\n");
	// A type-only import is erased at compile time and a relative import
	// is never a package, so neither names a dependency.
	assert.deepEqual(extractStaticBareImports(source), ["execa"]);
	assert.deepEqual(extractBareImports(source), ["execa", "playwright"]);
});

test("a require inside a function is not a module scope require", () => {
	const inside = [
		"export function read() {",
		'\tconst { readFileSync } = require("node:fs");',
		"\treturn readFileSync;",
		"}",
	].join("\n");
	assert.deepEqual(findModuleScopeRequires(inside), []);

	const outside = [
		'import { spawn } from "node:child_process";',
		'const exec = promisify(require("node:child_process").exec);',
	].join("\n");
	assert.deepEqual(findModuleScopeRequires(outside), ["node:child_process"]);

	const documented = [
		'// const { readFile } = require("node:fs");',
		'const text = "require(\'node:fs\')";',
	].join("\n");
	assert.deepEqual(findModuleScopeRequires(documented), []);
});
