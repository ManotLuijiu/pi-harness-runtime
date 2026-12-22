/**
 * The commands of the handoff in the published package.
 *
 * A standalone Codex finds the commands of the handoff after the install:
 * the manifest names them, the tarball carries them, and the bin entries
 * point at the files of the tarball.
 *
 * The test packs the artifact for real, without publishing it: the tarball
 * is the thing the user installs.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const repoRoot = resolve(import.meta.dirname, "..");

/**
 * The manifest of the package.
 */
function manifest() {
	return JSON.parse(
		readFileSync(resolve(repoRoot, "package.json"), "utf8"),
	);
}

/**
 * The commands of the handoff and the bin entry of each one.
 */
const COMMANDS = {
	"harness-codex": "scripts/codex.js",
	"harness-codex-publish": "scripts/codex-publish.ts",
	"harness-codex-result": "scripts/codex-result.ts",
	"harness-codex-status": "scripts/codex-status.ts",
};

test("the manifest names the commands of the handoff", () => {
	const data = manifest();
	for (const [name, file] of Object.entries(COMMANDS)) {
		assert.equal(
			data.bin?.[name],
			file,
			`the manifest has no bin entry ${name}`,
		);
		assert.ok(
			data.files.includes(`/${file}`),
			`the files of the package do not carry ${file}`,
		);
	}
});

// The test packs the artifact for real, so it needs more than the default
// timeout of bun (5 seconds): the pack of the whole package takes about
// four seconds on a fast machine and more than that on a runner of CI.
test("the packed artifact carries the commands of the handoff", { timeout: 30_000 }, () => {
	const output = execFileSync("npm", ["pack", "--dry-run", "--json"], {
		cwd: repoRoot,
		encoding: "utf8",
		stdio: ["pipe", "pipe", "pipe"],
	});
	const [tarball] = JSON.parse(output);
	const names = tarball.files.map((file) => file.path);
	for (const file of Object.values(COMMANDS)) {
		assert.ok(
			names.includes(file),
			`the tarball of the package has no ${file}`,
		);
	}
	assert.ok(names.includes("packages/agent-bridge/dist/cli.js"));
	assert.ok(
		names.includes("scripts/codex-autosetup.js"),
		"the tarball of the package has no scripts/codex-autosetup.js",
	);
});
