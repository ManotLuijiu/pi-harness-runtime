/**
 * The release is refused while an unreviewed push is open.
 *
 * The owner decided on 2026-12-28: `main` belongs to the owner, and a
 * release is refused while a change that no reviewer saw waits for the
 * review of Codex. The refusal happens before the release touches
 * anything.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	chmodSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UnreviewedPushStore } from "../harness/agent-communication/review/unreviewed.ts";
const REPO = join(import.meta.dirname, "..");
/**
 * Run the release script with a home of its own.
 */
function release(home) {
	try {
		const output = execFileSync(
			"bun",
			[join(REPO, "scripts", "release-all.ts"), "--dry-run"],
			{
				cwd: REPO,
				encoding: "utf8",
				env: { ...process.env, PI_HARNESS_HOME: home },
				stdio: ["ignore", "pipe", "pipe"],
			},
		);
		return { code: 0, output };
	} catch (error) {
		return {
			code: typeof error.status === "number" ? error.status : 1,
			output: `${error.stdout ?? ""}${error.stderr ?? ""}`,
		};
	}
}
/**
 * A repository of its own for the release, with the commands of the
 * release replaced by stubs.
 *
 * The root of the release is the root of the script, so a copy of the
 * script in a directory of its own is a release that touches nothing
 * but that directory. Every command of the release writes a marker
 * before it does anything else, so a run that dispatched a command is
 * visible and a run that did not is visible too.
 */
function releaseFixture() {
	const root = mkdtempSync(join(tmpdir(), "release-fixture-"));
	const bin = mkdtempSync(join(tmpdir(), "release-fixture-bin-"));
	const marker = join(bin, "dispatched.txt");
	mkdirSync(join(root, "scripts"));
	copyFileSync(
		join(REPO, "scripts", "release-all.ts"),
		join(root, "scripts", "release-all.ts"),
	);
	symlinkSync(join(REPO, "harness"), join(root, "harness"));
	copyFileSync(join(REPO, "package.json"), join(root, "package.json"));
	for (const name of ["npx", "npm", "git", "bun"]) {
		const path = join(bin, name);
		writeFileSync(
			path,
			`#!/bin/sh\necho "${name} $*" >> "${marker}"\nexit 0\n`,
			"utf8",
		);
		chmodSync(path, 0o755);
	}
	return {
		root,
		bin,
		marker,
		manifest: join(root, "package.json"),
		cleanup: () => {
			rmSync(root, { recursive: true, force: true });
			rmSync(bin, { recursive: true, force: true });
		},
	};
}
/**
 * Run the normal release entry point against a fixture.
 */
function releaseNormal(fixture, home) {
	try {
		const output = execFileSync(
			process.execPath,
			[join(fixture.root, "scripts", "release-all.ts")],
			{
				cwd: fixture.root,
				encoding: "utf8",
				env: {
					...process.env,
					PI_HARNESS_HOME: home,
					PATH: `${fixture.bin}:${process.env.PATH ?? ""}`,
				},
				stdio: ["ignore", "pipe", "pipe"],
			},
		);
		return { code: 0, output };
	} catch (error) {
		return {
			code: typeof error.status === "number" ? error.status : 1,
			output: `${error.stdout ?? ""}${error.stderr ?? ""}`,
		};
	}
}
test("the release is refused while an unreviewed push is open", () => {
	const home = mkdtempSync(join(tmpdir(), "release-refusal-home-"));
	const fixture = releaseFixture();
	try {
		const store = new UnreviewedPushStore(home);
		store.add({
			commit: "abc123",
			digest: "digest-a",
			reason: "Codex is not available: the usage limit is used up",
			time: "2026-12-28T18:00:00.000Z",
			risk: { dangerous: false, reasons: [], files: 2, lines: 4 },
			todoId: "todo-7",
		});
		const manifest = readFileSync(fixture.manifest, "utf8");
		const refused = releaseNormal(fixture, home);
		assert.notEqual(refused.code, 0, "the release does not run");
		assert.match(refused.output, /release is refused/i);
		assert.match(refused.output, /unreviewed push/i);
		// The refusal happens before the release touches anything: no
		// command of the release ran, and the manifest of the release
		// is the one it had before.
		assert.equal(
			existsSync(fixture.marker),
			false,
			"a command of the release ran",
		);
		assert.equal(
			readFileSync(fixture.manifest, "utf8"),
			manifest,
			"the release changed the manifest",
		);
	} finally {
		fixture.cleanup();
		rmSync(home, { recursive: true, force: true });
	}
});
test("the release is refused when the records of the unreviewed pushes cannot be read", () => {
	const home = mkdtempSync(join(tmpdir(), "release-refusal-corrupt-"));
	const fixture = releaseFixture();
	try {
		// The file of the records is corrupt: the pushes that wait are
		// not known. An unknown state refuses the release, it does not
		// allow it.
		writeFileSync(join(home, "unreviewed-pushes.json"), "{ broken", "utf8");
		const manifest = readFileSync(fixture.manifest, "utf8");
		const refused = releaseNormal(fixture, home);
		assert.notEqual(refused.code, 0, "the release does not run");
		assert.match(refused.output, /release is refused/i);
		assert.match(refused.output, /cannot be read/i);
		assert.equal(
			existsSync(fixture.marker),
			false,
			"a command of the release ran",
		);
		assert.equal(
			readFileSync(fixture.manifest, "utf8"),
			manifest,
			"the release changed the manifest",
		);
	} finally {
		fixture.cleanup();
		rmSync(home, { recursive: true, force: true });
	}
});
test("the normal release of the fixture reaches a command of the release", () => {
	// The run without an open unreviewed push has to dispatch a command
	// of the release: without it, the marker of the fixture would prove
	// nothing.
	const home = mkdtempSync(join(tmpdir(), "release-refusal-home-"));
	const fixture = releaseFixture();
	try {
		releaseNormal(fixture, home);
		assert.ok(
			existsSync(fixture.marker),
			"the release of the fixture did not reach a command",
		);
	} finally {
		fixture.cleanup();
		rmSync(home, { recursive: true, force: true });
	}
});
test("the release runs when no unreviewed push is open", () => {
	const home = mkdtempSync(join(tmpdir(), "release-refusal-home-"));
	try {
		const refused = release(home);
		assert.equal(refused.code, 0, refused.output);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});
