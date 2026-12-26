/**
 * The published package must carry the plugin and the package's own skill,
 * and it must not carry a private skill payload or a local state directory.
 *
 * The history of this repository shipped three things it should not ship:
 *
 *   1. the `.pi/` directory (per-machine extension state and private skills),
 *   2. the private skill payloads (skill content lives in the user's own
 *      Qdrant collection and in the installation-local skill store), and
 *   3. the plugin, which was read from `.pi/plugins/` - a directory that is
 *      not committed, so the plugin only reached an installation when the
 *      release happened to run on a machine that had it.
 *
 * The plugin now lives in `plugins/`, which is committed and published.
 *
 * `skills/harness-runtime/` stays: it is the skill of the package itself, it
 * is written for every user of the package, and it is public content.
 * `skills/browser-fallback/` stays for the same reason: it routes interactive
 * browser work for every user of the package. Every other directory under
 * `skills/` belongs to a user and is never committed.
 *
 * The boundary itself is checked against the exact file list npm produces.
 * The allowlist in the manifest is an intention; the tarball is the fact.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = join(here, "..");

const manifest = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));

/** The paths that must never be committed and never be published. */
const FORBIDDEN_PREFIXES = [
	".pi/",
	".pi-lens/",
	".agents/skills/",
	".claude/skills/",
];

/** The skill directories the package owns and publishes. */
const PACKAGE_SKILL_DIRS = ["skills/harness-runtime/", "skills/browser-fallback/"];

/** The skill files the package must ship. */
const REQUIRED_SKILL_FILES = [
	"skills/harness-runtime/SKILL.md",
	"skills/browser-fallback/SKILL.md",
];

/**
 * The runnable entry points the skills of the package document.
 *
 * A skill that tells an agent to run a file must ship that file. The
 * boundary check above only proves that the skill DOCUMENT is published;
 * without this list the tarball could carry the document and lose the
 * command it names, and the failure would appear in an installation.
 */
const REQUIRED_SKILL_ENTRY_POINTS = {
	"skills/browser-fallback/SKILL.md": [
		"harness/browser/route.ts",
		"harness/browser/shoulder-request.ts",
	],
	"skills/harness-runtime/SKILL.md": [
		"packages/auth/src/run-minimax-auth.ts",
		// The skill ships a runnable TypeScript example that imports
		// these two files of the harness tree. An installed agent that
		// runs the example needs them, so the contract names them.
		"harness/pty-probe.ts",
		"harness/tool-budget.ts",
	],
};

/**
 * The files the browser entry points reach at runtime.
 *
 * The entry points are Bun programs that import their siblings. A tarball
 * that carries the command but not its sibling carries a command that
 * cannot load, so the siblings are required as well.
 */
const BROWSER_RUNTIME_DEPENDENCIES = [
	"harness/browser/authorization.ts",
	"harness/browser/failure.ts",
	"harness/browser/fallback.ts",
	"harness/browser/playwright.ts",
	"harness/browser/shoulder.ts",
];

/** The plugin files the package must ship. */
const REQUIRED_PLUGIN_FILES = [
	"plugins/herdr-clipboard/herdr-plugin.toml",
	"plugins/herdr-clipboard/paste.sh",
	"plugins/herdr-clipboard/start-bridge.sh",
	"plugins/herdr-clipboard/tmux-watch.sh",
];

/**
 * The scripts the published package ships.
 *
 * A script is a program, and a program is only published when the runtime
 * needs it: the postinstall copies the plugin, the skills package spawns the
 * sync script, the skill hints name the qdrant sync, and the clipboard login
 * names the gist poller. The Codex commands manage the bridge and handoffs.
 * The release orchestration, the npm cleanup
 * tooling, the type checker and the test and debug programs belong to the
 * repository.
 */
const REQUIRED_RUNTIME_SCRIPTS = [
	"scripts/copy-plugins.js",
	"scripts/sync-skills.ts",
	"scripts/sync-to-qdrant.ts",
	"scripts/gist-poll.sh",
	"scripts/codex.js",
	"scripts/codex-autosetup.js",
	"scripts/codex-board.ts",
	"scripts/codex-publish.ts",
	"scripts/codex-result.ts",
	"scripts/codex-status.ts",
];

/**
 * The packages that must never be published.
 *
 * `e2e-tester` duplicated `webmcp-tester`: the same API, added in the same
 * commit, with no production importer and a readme that documents an export
 * the package does not have.
 */
const FORBIDDEN_PACKAGES = ["packages/e2e-tester"];

/** The documentation the published package ships. */
const ALLOWED_PUBLISHED_MARKDOWN = new Set([
	"README.md",
	"CHANGELOG.md",
	"CHANGELOG.latest.md",
	"AGENTS.md",
	"RULES.md",
	"SECURITY.md",
	"prompts/agents/reviewer.md",
	"prompts/agents/writer.md",
	"prompts/slash-commands.md",
	"prompts/write-review.md",
	"skills/harness-runtime/SKILL.md",
	"skills/browser-fallback/SKILL.md",
]);

function trackedFiles() {
	const out = execFileSync("git", ["ls-files"], {
		cwd: ROOT,
		encoding: "utf8",
	});
	return out.split("\n").filter(Boolean);
}

/**
 * The fenced blocks of a document.
 *
 * Markdown accepts two fence characters: a backtick and a tilde. A block
 * opens with three or more of them, and it closes with a fence of the
 * same character that is at least as long as the one that opened it, so
 * a shorter fence inside a block is content and not the end of it. A
 * block that is never closed runs to the end of the document.
 *
 * A document that writes its examples with a tilde fence shows its
 * commands just as well as one that writes them with a backtick, and an
 * agent reads both. A reader that knows only the backtick fence reads
 * nothing of such a document, so the contract of the package is never
 * checked against it.
 */
function fencedBlocks(document) {
	const blocks = [];
	let block = null;
	let fence = null;
	for (const line of document.split("\n")) {
		const match = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
		if (fence === null) {
			if (!match) continue;
			const marker = match[1];
			// The info string of a fence of backticks may not hold a
			// backtick: such a line is content and not a fence.
			if (marker[0] === "`" && match[2].includes("`")) continue;
			fence = { char: marker[0], length: marker.length };
			block = [];
			continue;
		}
		if (
			match &&
			match[1][0] === fence.char &&
			match[1].length >= fence.length &&
			match[2].trim() === ""
		) {
			blocks.push(block.join("\n"));
			block = null;
			fence = null;
			continue;
		}
		block.push(line);
	}
	// A block that is never closed runs to the end of the document.
	if (block !== null) blocks.push(block.join("\n"));
	return blocks;
}

/**
 * The repository paths a skill document shows inside a fenced code block.
 *
 * A fenced block is where a document shows a command an agent runs or an
 * example it copies. The paths in such a block are files the package has
 * to ship. The scope is the fences on purpose: a document also mentions
 * files in prose (the reference sections name the classes of the harness),
 * and those mentions are descriptions, not commands. A whole-document scan
 * would demand files that the package never runs - and some of them are
 * not even files of the repository.
 */
function shownPaths(document) {
	const shown = new Set();
	const token =
		/(?:\.{1,2}\/)*((?:harness|packages|scripts|skills)\/[\w./-]*\.(?:ts|mjs|js|cjs))/g;
	for (const text of fencedBlocks(document)) {
		for (const match of text.matchAll(token)) shown.add(match[1]);
	}
	return shown;
}

/**
 * The commands a document shows that a list does not name.
 */
function unnamedCommands(document, named) {
	return [...shownPaths(document)].filter((path) => !named.includes(path));
}

/** Whether a path is a skill payload the package must not publish. */
function isForbiddenSkillPath(file) {
	if (!file.startsWith("skills/")) return false;
	return !PACKAGE_SKILL_DIRS.some((dir) => file.startsWith(dir));
}

/** The exact file list npm would publish. */
let publishedFileList = null;
function publishedFiles() {
	// The list is the same for every check, and packing is slow, so it is
	// taken once.
	if (publishedFileList) return publishedFileList;
	const out = execFileSync(
		"npm",
		["pack", "--dry-run", "--json", "--ignore-scripts"],
		{ cwd: ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
	);
	const parsed = JSON.parse(out);
	const entries = Array.isArray(parsed) ? parsed : [parsed];
	publishedFileList = entries
		.flatMap((entry) => entry?.files ?? [])
		.map((file) => file.path);
	return publishedFileList;
}

test("the package allowlist ships the plugin and the package's own skill", () => {
	const files = manifest.files ?? [];

	assert.ok(
		files.some((entry) => entry === "/plugins/**/*" || entry === "plugins/**/*"),
		"the plugin directory must be in the files allowlist",
	);
	for (const dir of PACKAGE_SKILL_DIRS) {
		assert.ok(
			files.some(
				(entry) => entry === `/${dir}**/*` || entry === `${dir}**/*`,
			),
			`the package's own skill ${dir} must be in the files allowlist`,
		);
	}
	assert.ok(
		!files.some((entry) => entry.startsWith(".pi/")),
		"the .pi directory must not be in the files allowlist",
	);
	assert.ok(
		!files.some(
			(entry) => entry === "skills/**/*" || entry === "/skills/**/*",
		),
		"the whole skills directory must not be in the files allowlist - only the package's own skill",
	);
});

test("the package allowlist names only the runtime scripts", () => {
	const files = manifest.files ?? [];
	const scriptEntries = files.filter((entry) =>
		entry.replace(/^\//, "").startsWith("scripts/"),
	);

	assert.deepEqual(
		scriptEntries.map((entry) => entry.replace(/^\//, "")),
		REQUIRED_RUNTIME_SCRIPTS,
		"the allowlist must name exactly the scripts the runtime needs",
	);
});

test("the package allowlist does not use a basename-only markdown pattern", () => {
	// npm matches a pattern without a slash against the basename at every
	// depth, so `*.md` would ship the markdown of every directory. The
	// documentation of the package is named file by file instead.
	const files = manifest.files ?? [];
	const basenamePatterns = files.filter((entry) => /(^|\/)\*\.mdx?$/.test(entry));

	assert.deepEqual(
		basenamePatterns,
		[],
		"a basename-only markdown pattern would publish the documents of every directory",
	);
});

test("the package declares the skill directory to pi", () => {
	// `pi.skills` tells pi where to find the skills of the package. The
	// package ships its own skills, and this is where they live.
	assert.deepEqual(
		manifest.pi?.skills,
		["./skills"],
		"pi.skills must point at the directory that holds the package's own skill",
	);
});

test("no private skill payload and no local state is tracked by git", () => {
	const tracked = trackedFiles();
	const offenders = tracked.filter(
		(file) =>
			FORBIDDEN_PREFIXES.some((prefix) => file.startsWith(prefix)) ||
			isForbiddenSkillPath(file),
	);
	assert.deepEqual(
		offenders,
		[],
		`these paths must not be committed: ${offenders.join(", ")}`,
	);
});

test("the package's own skill is tracked with the files it needs", () => {
	const tracked = new Set(trackedFiles());
	for (const required of REQUIRED_SKILL_FILES) {
		assert.ok(tracked.has(required), `${required} must be tracked`);
		assert.ok(existsSync(join(ROOT, required)), `${required} must exist`);
	}
});

test("the plugin is tracked with every file it needs", () => {
	const tracked = new Set(trackedFiles());
	for (const required of REQUIRED_PLUGIN_FILES) {
		assert.ok(tracked.has(required), `${required} must be tracked`);
		assert.ok(existsSync(join(ROOT, required)), `${required} must exist`);
	}
});

test("the postinstall copies the plugin from the committed directory", () => {
	const script = readFileSync(join(ROOT, "scripts", "copy-plugins.js"), "utf8");
	assert.match(
		script,
		/join\(__dirname,\s*"\.\.",\s*"plugins"\)/,
		"the copy script must read from the plugins/ directory",
	);
	assert.doesNotMatch(
		script,
		/"\.pi"/,
		"the copy script must not read from the .pi directory",
	);
});

test("the postinstall chains the automatic Codex setup under its guards", () => {
	const hook = manifest.scripts?.postinstall ?? "";

	assert.match(
		hook,
		/scripts\/codex-autosetup\.js/,
		"the postinstall must call the automatic setup of the Codex bridge",
	);
	assert.match(
		hook,
		/\$\{CI:-\}/,
		"the automatic setup must not run in CI",
	);
	assert.match(
		hook,
		/pi-extensions/,
		"the automatic setup must only run in an install of the published package",
	);
	assert.match(
		hook,
		/;\s*true\s*\)\s*$/,
		"the postinstall must end with a form that never fails the installation",
	);
});

test("the ignore rules keep the local directories out of the index", () => {
	const gitignore = readFileSync(join(ROOT, ".gitignore"), "utf8");
	const lines = gitignore.split("\n").map((line) => line.trim());

	for (const rule of [".pi/", ".pi-lens/", "/skills/*", "/.agents/skills/"]) {
		assert.ok(
			lines.includes(rule),
			`the .gitignore must contain "${rule}"`,
		);
	}
});

test("the ignore rules let the package's own skills through", () => {
	const gitignore = readFileSync(join(ROOT, ".gitignore"), "utf8");
	const rules = gitignore.split("\n").map((line) => line.trim());
	for (const dir of PACKAGE_SKILL_DIRS) {
		assert.ok(
			rules.includes(`!/${dir}`),
			`the .gitignore must un-ignore the package's own skill ${dir}`,
		);
	}
});

test("the ignore rules still protect the private release skill", () => {
	const gitignore = readFileSync(join(ROOT, ".gitignore"), "utf8");
	assert.match(
		gitignore,
		/\.pi\/skills\/release\/\*/,
		"the private release skill must stay ignored",
	);
});

test("the published tarball ships the runtime scripts and no other script", { timeout: 60_000 }, () => {
	const files = publishedFiles();
	const shipped = files.filter((file) => file.startsWith("scripts/"));

	assert.deepEqual(
		shipped.sort(),
		[...REQUIRED_RUNTIME_SCRIPTS].sort(),
		"the published package ships exactly the runtime scripts",
	);
});

test("the published tarball ships the product documentation only", { timeout: 60_000 }, () => {
	const files = publishedFiles();
	const documents = files.filter((file) => file.endsWith(".md"));
	const offenders = documents.filter((file) => !ALLOWED_PUBLISHED_MARKDOWN.has(file));

	assert.deepEqual(
		offenders,
		[],
		`these documents must not be published: ${offenders.join(", ")}`,
	);
});

test("the published tarball carries no duplicate package, no test and no nested dependency", { timeout: 60_000 }, () => {
	const files = publishedFiles();
	const offenders = files.filter(
		(file) =>
			FORBIDDEN_PACKAGES.some((name) => file.startsWith(`${name}/`)) ||
			file.includes("/node_modules/") ||
			/^packages\/[^/]+\/(tests?|__tests__)\//.test(file),
	);

	assert.deepEqual(
		offenders,
		[],
		`these files must not be published: ${offenders.join(", ")}`,
	);
});

test("the published tarball still ships the skill and the plugin", { timeout: 60_000 }, () => {
	const files = new Set(publishedFiles());
	for (const required of [...REQUIRED_SKILL_FILES, ...REQUIRED_PLUGIN_FILES]) {
		assert.ok(files.has(required), `${required} must be in the tarball`);
	}
});

test("the published tarball ships the commands the skills tell an agent to run", { timeout: 60_000 }, () => {
	const files = new Set(publishedFiles());

	for (const [skill, entryPoints] of Object.entries(
		REQUIRED_SKILL_ENTRY_POINTS,
	)) {
		for (const entryPoint of entryPoints) {
			assert.ok(
				files.has(entryPoint),
				`${entryPoint} must be in the tarball - ${skill} tells an installed agent to run it`,
			);
		}
	}
});

test("the published tarball ships the runtime dependencies of the browser commands", { timeout: 60_000 }, () => {
	const files = new Set(publishedFiles());

	for (const dependency of BROWSER_RUNTIME_DEPENDENCIES) {
		assert.ok(
			files.has(dependency),
			`${dependency} must be in the tarball - the browser commands import it`,
		);
	}
});

test("the skills document exactly the entry points the package requires", () => {
	// The list above is the contract, and the documents are the fact. A
	// skill that names a command the contract does not require would ship
	// a command the package does not guarantee, and a contract entry point
	// that no skill names is a file nobody is told to run.
	for (const [skill, entryPoints] of Object.entries(
		REQUIRED_SKILL_ENTRY_POINTS,
	)) {
		const document = readFileSync(join(ROOT, skill), "utf8");
		for (const entryPoint of entryPoints) {
			assert.ok(
				document.includes(entryPoint),
				`${skill} must document ${entryPoint}`,
			);
		}
	}
});

/**
 * The marker of the block of the request helper that needs no evidence.
 *
 * The request helper refuses a request that cannot prove that Playwright
 * cannot do the work, so every command that reads the session of Shoulder
 * carries the file of the failure. The one case without a failure is the
 * case where Playwright is not installed at all, and the document marks
 * that block with this comment.
 */
const NO_EVIDENCE_MARKER = "# no failure to hand over";

test("every command that reads the session of Shoulder carries the evidence of the failure", () => {
	// The document is the contract of the agent, and a command that is
	// copied has to be the command that works. The request helper refuses
	// a request that cannot prove that Playwright cannot do the work, so
	// a command without the file of the failure lands on that refusal.
	// The block of the case where Playwright is not installed at all is
	// the only one without the evidence, and the document marks it.
	const document = readFileSync(
		join(ROOT, "skills/browser-fallback/SKILL.md"),
		"utf8",
	);
	const withoutEvidence = [];
	for (const block of fencedBlocks(document)) {
		if (block.includes(NO_EVIDENCE_MARKER)) continue;
		for (const command of block.split("\n")) {
			if (!command.includes("$BROWSER_REQUEST")) continue;
			if (command.includes("--failure-file")) continue;
			withoutEvidence.push(command.trim());
		}
	}
	assert.deepEqual(
		withoutEvidence,
		[],
		"every command of the request helper carries the evidence of the failure of Playwright, except the block that carries the marker of the case without a failure",
	);
});

test("the contract names every relative import a skill document shows", () => {
	// The documents of the skills show runnable examples. A relative
	// import in such an example is a file an installed agent needs, so
	// the contract has to name it: otherwise the tarball may carry the
	// document and lose the file the example imports.
	for (const skill of Object.keys(REQUIRED_SKILL_ENTRY_POINTS)) {
		const document = readFileSync(join(ROOT, skill), "utf8");
		const imported = [
			...document.matchAll(/from\s+["'](\.\.?\/[^"']+)["']/g),
		].map((match) => match[1].replace(/^\.\//, ""));

		for (const target of imported) {
			assert.ok(
				REQUIRED_SKILL_ENTRY_POINTS[skill].includes(target),
				`${skill} shows the import of ${target}, so the contract has to name it`,
			);
		}
	}
});

test("the contract names every runnable command a skill document shows", () => {
	// The two checks above look at the contract and at the imports of the
	// documents. A RUN COMMAND is neither: it is a path of the repository
	// that the document tells an agent to execute. Without this check a
	// skill could name a command the contract does not require, and the
	// tarball could carry the document and lose the file the command
	// names - the failure would appear in an installation, long after the
	// release.
	for (const skill of Object.keys(REQUIRED_SKILL_ENTRY_POINTS)) {
		const document = readFileSync(join(ROOT, skill), "utf8");
		for (const target of shownPaths(document)) {
			assert.ok(
				REQUIRED_SKILL_ENTRY_POINTS[skill].includes(target),
				`${skill} shows the command for ${target}, so the contract has to name it`,
			);
		}
	}
});

test("a command in a tilde fence is a command the document shows", () => {
	// Markdown accepts two fence characters: a backtick and a tilde. A
	// document that writes its example with a tilde shows its command
	// just as well, and an agent reads it. A reader that knows only the
	// backtick fence reads nothing of such a document, so the contract of
	// the package is never checked against the command it shows.
	const document = [
		"# The skill",
		"",
		"~~~sh",
		"bun scripts/new-helper.ts",
		"~~~",
		"",
		"```sh",
		"bun scripts/other-helper.ts",
		"```",
	].join("\n");
	assert.deepEqual(
		[...shownPaths(document)].sort(),
		["scripts/new-helper.ts", "scripts/other-helper.ts"],
		"the reader reads the blocks of both fence characters",
	);
});

test("a fence of backticks longer than the one that opened the block is content", () => {
	// A block opens with a fence of three backticks and closes with one
	// of four or more. A shorter fence inside such a block is content:
	// the block runs on, and the command in it is a command the document
	// shows.
	const document = [
		"````sh",
		"```sh",
		"bun scripts/new-helper.ts",
		"```",
		"````",
	].join("\n");
	assert.deepEqual(
		[...shownPaths(document)],
		["scripts/new-helper.ts"],
		"the shorter fence inside the block is content",
	);
});

test("the contract names every command a document shows in a tilde fence", () => {
	// A command that a document shows in a tilde fence is a command the
	// document shows: the contract has to name it, or the published skill
	// tells an agent to run a file the package does not ship.
	const document = ["~~~sh", "bun scripts/new-helper.ts", "~~~"].join("\n");
	assert.deepEqual(
		unnamedCommands(
			document,
			REQUIRED_SKILL_ENTRY_POINTS["skills/browser-fallback/SKILL.md"],
		),
		["scripts/new-helper.ts"],
		"the command of the tilde fence is not named by the contract",
	);
});

test("every script of the manifest names a file the consumer receives", { timeout: 60_000 }, () => {
	const files = new Set(publishedFiles());
	const fileToken = /^[A-Za-z0-9_][A-Za-z0-9_./-]*\.[A-Za-z0-9]+$/;

	for (const [name, command] of Object.entries(manifest.scripts ?? {})) {
		for (const token of command.split(/\s+/)) {
			if (!fileToken.test(token)) continue;
			const path = token.replace(/^\.\//, "");
			assert.ok(
				files.has(path),
				`the script "${name}" names ${path}, which the consumer does not receive`,
			);
		}
	}
});

test("the duplicate tester package is gone and the working one stays", () => {
	assert.ok(
		!existsSync(join(ROOT, "packages", "e2e-tester")),
		"packages/e2e-tester duplicates packages/webmcp-tester and must not exist",
	);
	assert.ok(
		existsSync(join(ROOT, "packages", "webmcp-tester", "src", "index.ts")),
		"packages/webmcp-tester is the working tester and must stay",
	);
});
