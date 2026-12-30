#!/usr/bin/env bun
/**
 * Release all workspace packages at the same version.
 *
 * 1. Runs standard-version to bump root version
 * 2. Reads the new version from root package.json
 * 3. Updates all workspace package.json files to the same version
 * 4. Amends the existing commit to include workspace changes
 *
 * Usage:
 *   bun scripts/release-all.ts              # bump patch
 *   bun scripts/release-all.ts --release-as minor
 *   bun scripts/release-all.ts --release-as 0.9.0
 *   bun scripts/release-all.ts --dry-run
 */

import { readFile, writeFile } from "node:fs/promises";
import { execFileSync, execSync } from "node:child_process";
import { resolve, join } from "node:path";
import {
	existsSync,
	readdirSync,
	readFileSync,
	writeFileSync,
} from "node:fs";

import {
	latestReleaseSection,
	LATEST_RELEASE_NOTES_FILE,
	normalizeReleaseNoteHeadings,
	withLatestReleaseNotes,
} from "../harness/release-notes.ts";
import {
	UnreviewedPushStore,
	releaseRefusal,
} from "../harness/agent-communication/review/unreviewed.ts";
import { harnessRoot } from "../harness/harness-root.ts";

const ROOT = resolve(import.meta.dirname, "..");

function getWorkspaceDirs(): string[] {
	let workspacesRaw: string;
	try {
		workspacesRaw = execSync(
			`node -e "console.log(JSON.stringify(require('./package.json').workspaces))"`,
			{ cwd: ROOT, encoding: "utf-8" },
		);
	} catch {
		return [];
	}
	let workspaceGlobs: string[];
	try {
		workspaceGlobs = JSON.parse(workspacesRaw);
	} catch {
		return [];
	}
	const dirs: string[] = [];
	for (const glob of workspaceGlobs.flat()) {
		if (!glob.endsWith("/*")) continue;
		const base = resolve(ROOT, glob.replace(/\/\*$/, ""));
		let entries: string[];
		try {
			entries = readdirSync(base);
		} catch {
			continue;
		}
		for (const entry of entries) {
			const pkgPath = join(base, entry, "package.json");
			if (existsSync(pkgPath)) {
				dirs.push(resolve(base, entry));
			}
		}
	}
	return dirs;
}

async function getRootVersion(): Promise<string> {
	let version: string;
	try {
		const raw = await readFile(join(ROOT, "package.json"), "utf-8");
		version = JSON.parse(raw).version;
	} catch {
		throw new Error("Cannot read root package.json");
	}
	if (!version) throw new Error("Root package.json has no version field");
	return version;
}

/**
 * The order of two versions, the way the registry orders them.
 *
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
function compareVersions(a: string, b: string): number {
	const parts = (value: string) =>
		value
			.split("-")[0]
			.split(".")
			.map((piece) => Number.parseInt(piece, 10) || 0);
	const left = parts(a);
	const right = parts(b);
	for (let i = 0; i < 3; i += 1) {
		const diff = (left[i] ?? 0) - (right[i] ?? 0);
		if (diff !== 0) return diff > 0 ? 1 : -1;
	}
	return 0;
}

/**
 * The version of the last tag of the repository.
 *
 * @returns {string | null}
 */
function lastTagVersion(): string | null {
	try {
		const tag = execSync("git describe --tags --abbrev=0", {
			cwd: ROOT,
			encoding: "utf-8",
		}).trim();
		const match = /^v(\d+\.\d+\.\d+)/.exec(tag);
		return match ? match[1] : null;
	} catch {
		// There is no tag yet, so there is nothing to align with.
		return null;
	}
}

/**
 * Move the manifest to the last tag when it is behind it.
 *
 * The manifest of the working branch can lag behind the published
 * history - a release that was prepared elsewhere, or a merge that did
 * not carry the manifest, leaves it behind. A bump from a stale
 * manifest produces a version that is older than what is on the
 * registry, and the registry refuses to publish it.
 *
 * The last tag is the truth about what was published. When the
 * manifest is behind it, the manifest is moved to it, and the bump
 * follows from there.
 *
 * @returns {string | null} the version the manifest was moved to
 */
function alignVersionWithLastTag(): string | null {
	const tagged = lastTagVersion();
	if (!tagged) return null;

	const manifestPath = join(ROOT, "package.json");
	let manifest: { version?: string };
	try {
		manifest = JSON.parse(readFileSync(manifestPath, "utf-8"));
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		throw new Error(`the root manifest could not be read: ${message}`);
	}
	const current = manifest.version;
	if (!current) throw new Error("Root package.json has no version field");
	if (compareVersions(current, tagged) >= 0) return null;

	console.log(
		`   The manifest is at ${current} and the last tag is ${tagged}.`,
	);
	console.log("   The manifest is moved to the tag, and the bump follows.");
	manifest.version = tagged;
	writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
	return tagged;
}

async function setWorkspaceVersion(
	workspacePath: string,
	version: string,
): Promise<void> {
	const pkgPath = join(workspacePath, "package.json");
	if (!existsSync(pkgPath)) return;
	let pkg: Record<string, unknown>;
	try {
		const raw = await readFile(pkgPath, "utf-8");
		pkg = JSON.parse(raw);
	} catch (err) {
		console.warn(`  Cannot update ${pkgPath}: ${String(err)}`);
		return;
	}
	pkg.version = version;
	// The parse above already collapsed any duplicate keys (a duplicate
	// "version" key is valid JSON but makes bun install warn or fail), so the
	// plain serialization is enough. It cannot throw: the value came from
	// JSON.parse and holds nothing but JSON types.
	await writeFile(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);
	const name =
		typeof pkg.name === "string"
			? `${pkg.name}@${version}`
			: workspacePath.replace(`${ROOT}/`, "");
	console.log(`  Updated ${name}`);
}

/** Hand the prepared develop release to GitHub's App-authenticated workflow. */
function dispatchReleaseWorkflow(): void {
	execSync(
		"gh workflow run auto-merge.yml --ref develop -f open_release_pr=true",
		{ cwd: ROOT, stdio: "inherit" },
	);
}

/**
 * The version that the release branch carries.
 *
 * The version of the release is the version of `main`, because `main` is
 * what npm receives. The local manifest can be ahead of it or behind it,
 * so the branch is the truth here.
 *
 * @returns {{ version: string, sha: string }}
 */
function releaseBranchVersion(): { version: string; sha: string } {
	try {
		execSync("git fetch --quiet origin main", { cwd: ROOT });
		const raw = execSync("git show origin/main:package.json", {
			cwd: ROOT,
			encoding: "utf-8",
		});
		const manifest = JSON.parse(raw);
		if (!manifest.version) {
			throw new Error("origin/main has no version in its package.json");
		}
		const sha = execSync("git rev-parse origin/main", {
			cwd: ROOT,
			encoding: "utf-8",
		}).trim();
		return { version: manifest.version, sha };
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		throw new Error(`the release branch could not be read: ${message}`);
	}
}

/**
 * Is the version already on the registry?
 *
 * A version that is published cannot be published again. The tag for it
 * would publish nothing, and the release would look like a failure
 * without saying why.
 *
 * @param {string} version
 * @returns {boolean}
 */
function versionIsPublished(version: string): boolean {
	try {
		const output = execSync(
			`npm view pi-harness-runtime versions --json`,
			{ cwd: ROOT, encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] },
		);
		const versions = JSON.parse(output);
		const list = Array.isArray(versions) ? versions : [versions];
		return list.includes(version);
	} catch {
		// The registry could not be read. The release workflow checks
		// the registry again and stops when it cannot read it, so the
		// tag is not the only gate.
		return false;
	}
}

/**
 * Tag the release branch and push the tag.
 *
 * The tag is the release: it names the version and it triggers the
 * release workflow, which publishes to npm. It sits on `main`, because
 * `main` is the branch npm publishes, and the workflow refuses a tag
 * that is somewhere else.
 */
async function tagReleaseBranch(): Promise<void> {
	console.log("\n🏷️  Tagging the release branch...\n");
	try {
		const { version, sha } = releaseBranchVersion();
		const tag = `v${version}`;
		console.log(
			`   The release branch carries ${version} at ${sha.slice(0, 8)}.`,
		);

		const existing = execSync(
			`git ls-remote --tags origin "refs/tags/${tag}"`,
			{ cwd: ROOT, encoding: "utf-8" },
		).trim();
		if (existing) {
			console.log(`   The tag ${tag} is already on the remote.`);
			console.log("   Nothing was pushed.");
			return;
		}

		if (versionIsPublished(version)) {
			console.log(`   ${version} is already on the registry.`);
			console.log(
				"   The tag would publish nothing, so it was not created.",
			);
			return;
		}

		execSync(`git tag -a ${tag} ${sha} -m "Release ${version}"`, {
			cwd: ROOT,
			stdio: "inherit",
		});
		execSync(`git push origin ${tag}`, { cwd: ROOT, stdio: "inherit" });
		console.log(`\n✅ The tag ${tag} is pushed.`);
		console.log(
			"   The release workflow publishes it to npm and creates the",
		);
		console.log("   GitHub release.\n");
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		console.error(`   The tag was not pushed: ${message}`);
		process.exitCode = 1;
	}
}

/**
 * The files that belong to the release commit.
 *
 * The history of the notes carries the section of the release with the
 * heading that the host of Pi reads, and it is normalized before the
 * amend runs. Without the history file in this list the published
 * package keeps the heading level that the host does not read, and the
 * residue stays in the working tree of the next release.
 */
export function releaseCommitPaths(): string[] {
	// The lockfile carries the version of every workspace package, so it
	// belongs to the release commit next to the manifests. A release that
	// stages the manifests alone leaves the lockfile at the version before
	// the release, and the frozen installation of the continuous
	// integration then reads a workspace that the manifests do not
	// describe.
	return [
		"packages/*/package.json",
		"package.json",
		"CHANGELOG.md",
		LATEST_RELEASE_NOTES_FILE,
		"bun.lock",
	];
}

/**
 * Write the version of the release into the workspace entries of the
 * lockfile.
 *
 * Bun writes the version of a workspace package into the lockfile when it
 * rewrites the entry of the package, and it rewrites the entry when the
 * dependencies of the package change. A release that only changes the
 * version of the packages therefore leaves the lockfile at the version
 * before the release, and the lockfile of the release commit names a
 * version that the manifests of the same commit do not carry. The release
 * owns the version of the packages, so the release writes the version into
 * the lockfile itself.
 *
 * @param version The version of the release.
 * @param lockfilePath The lockfile of the workspace.
 * @returns The number of the workspace entries that were written.
 * @throws When the lockfile cannot be read or written, or when it has no
 * entry for a workspace of the repository. A release that carries a stale
 * lockfile is a broken release, so the release stops here.
 */
export function syncLockfileWorkspaceVersions(
	version: string,
	lockfilePath: string = join(ROOT, "bun.lock"),
): number {
	let raw: string;
	try {
		raw = readFileSync(lockfilePath, "utf-8");
	} catch (err) {
		throw new Error(
			`Cannot read the lockfile ${lockfilePath}: ${String(err)}`,
		);
	}
	let updated = 0;
	for (const workspace of getWorkspaceDirs()) {
		const relative = workspace.replace(`${ROOT}/`, "");
		const header = `"${relative}": {`;
		const start = raw.indexOf(header);
		if (start < 0) {
			throw new Error(
				`The lockfile has no entry for the workspace ${relative}. The refresh of the lockfile has to run first.`,
			);
		}
		const end = raw.indexOf("\n    },", start);
		const block = end < 0 ? raw.slice(start) : raw.slice(start, end);
		const field = /"version": "[^"]*"/.exec(block);
		// The root entry of the workspace carries no version of its own.
		if (!field) continue;
		const replacement = `"version": "${version}"`;
		const written = block.replace(field[0], replacement);
		raw =
			raw.slice(0, start) + written + raw.slice(start + block.length);
		updated += 1;
	}
	writeFileSync(lockfilePath, raw);
	return updated;
}

/**
 * Refresh the lockfile of the workspace and write the version of the
 * release into its workspace entries.
 *
 * The refresh lets bun write the dependency graph of the lockfile, and
 * the version of the release is written afterwards, because bun keeps the
 * version of a workspace package until it rewrites the entry of the
 * package. The refresh writes the lockfile alone: the installed
 * dependencies stay as they are.
 *
 * @param version The version of the release.
 */
export function refreshLockfile(version: string): void {
	execSync("bun install --lockfile-only", { cwd: ROOT, stdio: "inherit" });
	const updated = syncLockfileWorkspaceVersions(version);
	console.log(
		`   Refreshed the lockfile and wrote ${updated} workspace versions.`,
	);
}

function gitAmendCommit(): void {
	// The notes of the release and the manifest that names them belong to
	// the release commit, so the published package carries both.
	for (const paths of releaseCommitPaths()) {
		try {
			execSync(`git add -- ${paths}`, { cwd: ROOT });
		} catch (err) {
			console.warn(`   Could not stage ${paths}:`, String(err));
		}
	}
	let status: string;
	try {
		status = execSync("git status --short", {
			cwd: ROOT,
			encoding: "utf-8",
		}).trim();
	} catch {
		return;
	}
	if (!status) {
		console.log("   No workspace changes to commit.");
		return;
	}
	console.log(`   Staged:\n${status}`);
	try {
		execSync("git commit --amend --no-edit", { cwd: ROOT });
		console.log("   Committed (amended).");
	} catch (err) {
		console.warn("   Could not amend commit:", String(err));
	}
}

/**
 * Give the changelog the heading level the native host reads.
 *
 * The preset of standard-version writes a patch release with a `###`
 * heading, and the host of Pi only starts an entry at a `## ` heading.
 * Without this step the release notes of the runtime never appear under
 * the native Extension Updates section of the host.
 *
 * Only the level of the heading of a release changes: the content of the
 * release and its comparison links stay exactly as they were written.
 */
function normalizeChangelogHeadings(): void {
	const changelogPath = join(ROOT, "CHANGELOG.md");
	if (!existsSync(changelogPath)) return;
	const markdown = readFileSync(changelogPath, "utf-8");
	const { markdown: normalized, changed } = normalizeReleaseNoteHeadings(markdown);
	if (changed === 0) return;
	writeFileSync(changelogPath, normalized);
	console.log(
		`   ${changed} release heading(s) now use the level the host reads.`,
	);
}

/**
 * The commit the changelog entry of the next release starts at.
 *
 * The tags of this repository live on `main`, and `main` is not an ancestor
 * of `develop`. The commit that was published last is therefore the common
 * ancestor of the branch of the work and the tag of the published version.
 *
 * @param version The version that was published last.
 * @returns {string | null} the commit, or null when it cannot be found.
 */
export function releaseRangeStart(version: string): string | null {
	const tag = `v${version}`;
	if (!tagExists(tag)) {
		try {
			execSync(`git fetch --quiet origin tag ${tag}`, { cwd: ROOT });
		} catch {
			// The tag may not be reachable. The lookup below decides.
		}
	}
	try {
		return execSync(`git merge-base HEAD ${tag}`, {
			cwd: ROOT,
			encoding: "utf-8",
		}).trim();
	} catch {
		return null;
	}
}

/**
 * Does the repository know the tag?
 *
 * @param tag The name of the tag.
 * @returns {boolean} true when the tag is here.
 */
function tagExists(tag: string): boolean {
	try {
		execSync(`git rev-parse --verify --quiet ${tag}`, {
			cwd: ROOT,
			stdio: ["ignore", "ignore", "ignore"],
		});
		return true;
	} catch {
		return false;
	}
}

/**
 * The command that writes the changelog entry and bumps the version.
 *
 * The preset of the changelog pins the range of the entry, so that the entry
 * of a release holds the changes of that release. The loader of the preset
 * only accepts an absolute path.
 *
 * @param parts The options of the release, for example "--release-as patch".
 * @returns {string} the command of standard-version.
 */
export function standardVersionCommand(parts: string[]): string {
	return [
		"npx standard-version",
		...parts,
		"--skip.tag",
		`--preset ${join(ROOT, "scripts/changelog-preset.cjs")}`,
	].join(" ");
}

/**
 * Pin the range of the changelog entry of the next release.
 *
 * Without the pin the entry takes the range from the last tag that is
 * reachable from the branch, and that tag is an old one: the entry of a
 * release then holds the changes of every release since it.
 *
 * @param previousVersion The version that was published last.
 */
export function pinChangelogRange(previousVersion: string): void {
	const from = releaseRangeStart(previousVersion);
	if (!from) {
		console.warn(
			`   The range of the entry is not pinned: the tag of ${previousVersion} could not be found.`,
		);
		return;
	}
	process.env.PI_CHANGELOG_FROM = from;
	process.env.PI_CHANGELOG_PREVIOUS_TAG = `v${previousVersion}`;
}

/**
 * Write the changelog entry of the release and bump the version.
 *
 * The range of the entry is pinned before standard-version runs, so that the
 * entry of a release holds the changes of that release.
 *
 * @param command The command of standard-version.
 */
async function runStandardVersion(command: string): Promise<void> {
	// The version that is published last is the start of the range of the
	// entry, and the manifest still carries it before the bump.
	const previousVersion = await getRootVersion();
	pinChangelogRange(previousVersion);
	try {
		execSync(command, { cwd: ROOT, stdio: "inherit" });
	} catch {
		console.error("standard-version failed.");
		process.exit(1);
	}
	normalizeChangelogHeadings();
}

/**
 * Write the file the host reads for the notes of the runtime.
 *
 * The host of Pi reads the changelog of a package from the file its manifest
 * names with `pi.changelogPath`. That file carries the section of the
 * installed release only, so the startup shows one release and the full
 * history stays in `CHANGELOG.md`, which the package still ships.
 *
 * A version that the changelog does not name has no section. The file is
 * then empty and the log carries the reason: the notes stay omitted and the
 * history is never used as a fallback.
 *
 * The manifest and the file change together. A manifest that names a file
 * that does not exist leaves the host without any notes.
 *
 * @param version The version of the release that is prepared.
 * @param root The directory of the package, the root of the repository.
 */
export function writeLatestReleaseNotes(
	version: string,
	root: string = ROOT,
): void {
	const changelogPath = join(root, "CHANGELOG.md");
	if (!existsSync(changelogPath)) {
		console.warn(
			`   No changelog to read: the notes of ${version} stay omitted.`,
		);
	} else {
		const markdown = readFileSync(changelogPath, "utf-8");
		const section = latestReleaseSection(markdown, version);
		if (!section) {
			console.warn(
				`   The changelog has no section for ${version}: the notes of the runtime stay omitted.`,
			);
		}
		writeFileSync(
			join(root, LATEST_RELEASE_NOTES_FILE),
			section ? `${section}\n` : "",
		);
	}

	const manifestPath = join(root, "package.json");
	const manifest = JSON.parse(readFileSync(manifestPath, "utf-8"));
	writeFileSync(
		manifestPath,
		`${JSON.stringify(withLatestReleaseNotes(manifest), null, 2)}\n`,
	);
}

async function main(): Promise<void> {
	const args = process.argv.slice(2);
	const isDryRun = args.includes("--dry-run");

	// The rule of the owner (2026-12-28): a release is refused while an
	// unreviewed push is open. An unreviewed push is a change that no
	// reviewer saw; it waits for the review of Codex, and the release
	// of `main` waits with it.
	//
	// The root of the state is the root of the session as well, so the
	// release sees the pushes that the session recorded.
	const unreviewedRoot = harnessRoot();
	const state = new UnreviewedPushStore(unreviewedRoot).state();
	if (state.unreadable) {
		console.error(
			`\n[release] The release is refused: the records of the unreviewed pushes cannot be read: ${state.unreadable}\n`,
		);
		process.exit(1);
	}
	const refusal = releaseRefusal("main", state.open);
	if (refusal) {
		console.error(`\n[release] The release is refused: ${refusal}\n`);
		process.exit(1);
	}

	// The tag step runs alone. It happens after the merge, and it does
	// not change anything but the tag.
	if (args.includes("--tag")) {
		await tagReleaseBranch();
		return;
	}

	const releaseArgs = args.filter((a) => a !== "--dry-run");
	const cmdParts = releaseArgs.filter((a) => !a.startsWith("--dry-run"));
	// The tag is not created here. A tag names a release, and a release
	// is a version of `main` - the branch npm publishes. The tag is
	// created on main by tag-release.yml after the gated merge.
	const stdCmd = standardVersionCommand(cmdParts);
	const cmd = isDryRun ? `${stdCmd} --dry-run` : stdCmd;

	console.log("\n🚀 Synced monorepo release\n");

	// Step 0: Align the manifest with the published history.
	//
	// A bump from a manifest that is behind the last tag produces a
	// version the registry has already passed. The tag is the truth
	// about what was published, so the manifest follows it and the
	// bump happens from there.
	if (!isDryRun) {
		console.log("📦 Step 0: Aligning the manifest with the last tag...");
		alignVersionWithLastTag();
	}

	// Step 1: Run standard-version
	console.log("📦 Step 1: Running standard-version...");
	console.log(`   $ ${cmd}`);
	if (!isDryRun) {
		await runStandardVersion(cmd);
	}

	// Step 2: Get new version
	const newVersion = await getRootVersion();
	console.log(`\n📋 Step 2: Root version is ${newVersion}`);

	// Step 2b: Write the file the host reads for the notes.
	//
	// The host shows the section of the installed release only. The full
	// history stays in the changelog, which the package still ships.
	if (!isDryRun) {
		console.log("\n📦 Step 2b: Writing the notes of the release...");
		writeLatestReleaseNotes(newVersion);
	}

	// Step 3: Sync workspaces
	const workspaces = getWorkspaceDirs();
	console.log(
		`\n📦 Step 3: Syncing ${workspaces.length} workspace packages to ${newVersion}...`,
	);
	if (!isDryRun) {
		await Promise.all(
			workspaces.map((ws) => setWorkspaceVersion(ws, newVersion)),
		);
	} else {
		for (const ws of workspaces) {
			const name = ws.replace(`${ROOT}/`, "");
			console.log(`  [dry-run] Would sync ${name} → ${newVersion}`);
		}
	}

	// Step 3b: Refresh the lockfile of the workspace.
	//
	// The lockfile carries the version of every workspace package, so it
	// is refreshed after the versions were written and before the release
	// commit stages it.
	if (!isDryRun) {
		console.log("\n🔒 Step 3b: Refreshing the lockfile of the workspace...");
		refreshLockfile(newVersion);
	}

	// Step 4: Amend commit to include workspace changes
	if (!isDryRun) {
		console.log("\n🔧 Step 4: Amending commit with workspace changes...");
		gitAmendCommit();
	}

	// Step 5: Push
	if (!isDryRun) {
		console.log("\n🚀 Step 5: Pushing to origin...");
		try {
			execSync("git push origin develop", {
				cwd: ROOT,
				stdio: "inherit",
			});
		} catch {
			console.error("Git push failed.");
			process.exit(1);
		}
	}

	// Step 6: Build and verify the package
	//
	// Nothing is published here. npm is published by the release
	// workflow, from `main`, with the OIDC credential of the registry.
	// A version that is published from a branch that is not the release
	// branch is a version that no gate ever saw.
	//
	// The build and the verification still run here, so a broken package
	// is found before the merge and not after it.
	if (!isDryRun) {
		console.log(
			"\n📦 Step 6: Building and verifying the package (no publish)...",
		);
		try {
			execSync("bun scripts/build-packages.ts", {
				cwd: ROOT,
				stdio: "inherit",
			});
			execSync("bun scripts/verify-package-contents.ts --pack", {
				cwd: ROOT,
				stdio: "inherit",
			});
		} catch {
			console.error("The build or the package verification failed.");
			process.exit(1);
		}
	}

	// Step 6b: Publish the review status of the candidate.
	//
	// The merge and the tag of a candidate happen on a runner that
	// cannot read the state of this machine: the approval of a reviewer
	// lives in the blackboard of the project. The status of the
	// candidate is therefore written where both can see it, as a check
	// run of the exact commit that was pushed.
	//
	// The release stops when the candidate carries no approval of the
	// reviewer. The rule of the owner is not an approval, and `main`
	// belongs to the owner.
	if (!isDryRun) {
		console.log(
			"\n🔎 Step 6b: Publishing the review status of the candidate...",
		);
		try {
			execFileSync(
				"bun",
				[join(ROOT, "scripts", "publish-release-review-status.ts")],
				{ cwd: ROOT, stdio: "inherit" },
			);
		} catch {
			console.error(
				"\n[release] The release is refused: the candidate carries no approval of the reviewer.\n",
			);
			process.exit(1);
		}
	}

	// Step 7: Start the automated PR, merge and tag handoff.
	//
	// `main` is the branch npm publishes, so a change reaches it
	// through a pull request. The auto merge workflow merges that
	// request once the sensitive terms check and the tests pass.
	if (!isDryRun) {
		console.log(
			"\nStep 7: Dispatching the release workflow on develop...",
		);
		dispatchReleaseWorkflow();
	}

	console.log(`\n✅ Release ${newVersion} is prepared on develop.\n`);
	console.log("   The next steps are:");
	console.log(
		"   1. The pull request into main is merged once the gates pass.",
	);
	console.log(
		`   2. GitHub tags v${newVersion} on main after the gated merge.`,
	);
	console.log(
		"      The tag triggers the release workflow, which publishes to",
	);
	console.log("      npm through OIDC and creates the GitHub release.\n");
}

if (import.meta.main) {
	main().catch((err) => {
		console.error("Error:", err);
		process.exit(1);
	});
}
