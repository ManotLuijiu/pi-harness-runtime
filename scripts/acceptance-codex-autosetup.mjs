#!/usr/bin/env node
/**
 * The acceptance of the automatic setup of the Codex bridge.
 *
 * The program proves the acceptance of the plan end to end, without
 * touching the machine that runs it:
 *
 *   1. The packed artifact of the package is installed into a disposable
 *      directory that has the shape of the Pi extension installation (a
 *      directory named npm whose manifest names the extension project).
 *   2. The lifecycle hook of the installed manifest is run there with a
 *      disposable home, a disposable Codex config home and a fake Codex CLI.
 *   3. The Codex configuration of the disposable config home carries the
 *      entry of the bridge afterwards.
 *
 * The guards are proven with the same installation: a CI install and a
 * generic dependency install leave the Codex settings alone.
 *
 * The configuration of the machine is never touched: its checksum is read
 * before and after the run, and a difference fails the program.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const results = [];

function check(label, actual, expected) {
	const ok = actual === expected;
	results.push({ label, ok, actual, expected });
	console.log(`${ok ? "PASS" : "FAIL"}  ${label}: ${actual}${ok ? "" : ` (expected ${expected})`}`);
}

/** The checksum of the Codex configuration of the machine. */
function machineConfigFingerprint() {
	const path = join(process.env.HOME ?? "/root", ".codex", "config.toml");
	try {
		return createHash("sha256").update(readFileSync(path)).digest("hex");
	} catch {
		return "absent";
	}
}

/** The fake Codex CLI: it keeps the entries in a JSON file of the config home. */
function writeFakeCodex(directory) {
	mkdirSync(directory, { recursive: true });
	const path = join(directory, "codex");
	writeFileSync(
		path,
		`#!/usr/bin/env bash
set -eu
state="\${CODEX_HOME:?}/mcp.json"
case "$1 $2" in
  "mcp list")
    [ -f "$state" ] && cat "$state" || echo '[]'
    ;;
  "mcp add")
    name="$3"; shift 4
    node -e '
const fs = require("fs");
const path = process.argv[1];
const name = process.argv[2];
const command = process.argv[3];
const args = process.argv.slice(4);
const list = fs.existsSync(path) ? JSON.parse(fs.readFileSync(path, "utf8")) : [];
const next = list.filter((entry) => entry.name !== name);
next.push({ name, enabled: true, transport: { type: "stdio", command, args } });
fs.writeFileSync(path, JSON.stringify(next, null, 2));
' "$state" "$name" "$@"
    echo "added $name"
    ;;
  *) echo "unsupported" >&2; exit 2 ;;
esac
`,
	);
	chmodSync(path, 0o755);
	return path;
}

/**
 * The packed artifact of the package, packed without the lifecycle scripts.
 *
 * The packing never runs the postinstall of the package: the install of
 * the acceptance is the one that runs it.
 */
function packArtifact(destination) {
	const output = execFileSync("npm", ["pack", "--ignore-scripts", "--pack-destination", destination, "--json"], {
		cwd: ROOT,
		encoding: "utf8",
	});
	const parsed = JSON.parse(output);
	return join(destination, parsed[0].filename);
}

/**
 * A disposable installation with the shape of the Pi extension install.
 *
 * The name of the root decides whether the hook of the package runs the
 * automatic setup: a directory named npm whose manifest names the
 * extension project.
 */
function installArtifact(tarball, root, { name = "pi-extensions" } = {}) {
	const npmDir = join(root, "npm");
	const packageDir = join(npmDir, "node_modules", "pi-harness-runtime");
	mkdirSync(packageDir, { recursive: true });
	writeFileSync(join(npmDir, "package.json"), `${JSON.stringify({ name, private: true }, null, 2)}\n`);
	execFileSync("tar", ["-xzf", tarball, "-C", packageDir, "--strip-components=1"], { encoding: "utf8" });
	return { npmDir, packageDir };
}

/** The lifecycle hook of the installed manifest, run with the given environment. */
function runPostinstall(packageDir, env) {
	const manifest = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8"));
	const hook = manifest.scripts?.postinstall ?? "";
	if (!hook) throw new Error("the installed manifest has no postinstall hook");
	return spawnSync("sh", ["-c", hook], {
		cwd: packageDir,
		env,
		encoding: "utf8",
		timeout: 120_000,
	});
}

/** The entries of the disposable Codex configuration. */
function entriesOf(codexHome) {
	const path = join(codexHome, "mcp.json");
	if (!existsSync(path)) return [];
	try {
		return JSON.parse(readFileSync(path, "utf8"));
	} catch {
		return [];
	}
}

const before = machineConfigFingerprint();
const workspace = mkdtempSync(join(tmpdir(), "codex-autosetup-acceptance-"));
console.log(`the disposable workspace is ${workspace}`);

try {
	const tarball = packArtifact(workspace);
	console.log(`the packed artifact is ${tarball}`);

	// 1. The supported path: the install of the Pi extension.
	{
		const root = join(workspace, "extension");
		const { packageDir } = installArtifact(tarball, root);
		const home = join(root, "home");
		const codexHome = join(root, "codex");
		const bin = join(root, "bin");
		mkdirSync(home, { recursive: true });
		mkdirSync(codexHome, { recursive: true });
		writeFakeCodex(bin);
		const env = {
			...process.env,
			HOME: home,
			CODEX_HOME: codexHome,
			PATH: `${bin}:${process.env.PATH}`,
		};
		delete env.CI;
		const result = runPostinstall(packageDir, env);
		check("the hook of the install succeeds", result.status, 0);
		const entries = entriesOf(codexHome);
		const entry = entries.find((item) => item.name === "pi-harness");
		check("the bridge is registered", entry ? "yes" : "no", "yes");
		check(
			"the entry points at the installed bridge",
			entry?.transport?.args?.[0]?.endsWith("packages/agent-bridge/dist/cli.js") ? "yes" : "no",
			"yes",
		);
	}

	// 2. The guard of a CI install.
	{
		const root = join(workspace, "ci");
		const { packageDir } = installArtifact(tarball, root);
		const home = join(root, "home");
		const codexHome = join(root, "codex");
		const bin = join(root, "bin");
		mkdirSync(home, { recursive: true });
		mkdirSync(codexHome, { recursive: true });
		writeFakeCodex(bin);
		const env = { ...process.env, HOME: home, CODEX_HOME: codexHome, PATH: `${bin}:${process.env.PATH}`, CI: "1" };
		const result = runPostinstall(packageDir, env);
		check("the hook of a CI install succeeds", result.status, 0);
		check("a CI install leaves the Codex settings alone", entriesOf(codexHome).length, 0);
	}

	// 3. The guard of a generic dependency install.
	{
		const root = join(workspace, "dependency");
		const { packageDir } = installArtifact(tarball, root, { name: "an-application" });
		const home = join(root, "home");
		const codexHome = join(root, "codex");
		const bin = join(root, "bin");
		mkdirSync(home, { recursive: true });
		mkdirSync(codexHome, { recursive: true });
		writeFakeCodex(bin);
		const env = { ...process.env, HOME: home, CODEX_HOME: codexHome, PATH: `${bin}:${process.env.PATH}` };
		delete env.CI;
		const result = runPostinstall(packageDir, env);
		check("the hook of a dependency install succeeds", result.status, 0);
		check("a dependency install leaves the Codex settings alone", entriesOf(codexHome).length, 0);
	}

	// 4. The opt-out of the environment.
	{
		const root = join(workspace, "opt-out");
		const { packageDir } = installArtifact(tarball, root);
		const home = join(root, "home");
		const codexHome = join(root, "codex");
		const bin = join(root, "bin");
		mkdirSync(home, { recursive: true });
		mkdirSync(codexHome, { recursive: true });
		writeFakeCodex(bin);
		const env = {
			...process.env,
			HOME: home,
			CODEX_HOME: codexHome,
			PATH: `${bin}:${process.env.PATH}`,
			PI_HARNESS_CODEX_AUTOSETUP: "0",
		};
		delete env.CI;
		const result = runPostinstall(packageDir, env);
		check("the hook of an opted out install succeeds", result.status, 0);
		check("an opted out install leaves the Codex settings alone", entriesOf(codexHome).length, 0);
	}
} finally {
	rmSync(workspace, { recursive: true, force: true });
}

check("the configuration of the machine is untouched", machineConfigFingerprint(), before);

const failed = results.filter((result) => !result.ok);
console.log(`\n${results.length - failed.length} pass, ${failed.length} fail`);
if (failed.length) {
	for (const result of failed) {
		console.log(`  FAIL ${result.label}: got ${result.actual}, expected ${result.expected}`);
	}
	process.exitCode = 1;
}
