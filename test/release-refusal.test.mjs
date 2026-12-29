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
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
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

test("the release is refused while an unreviewed push is open", () => {
	const home = mkdtempSync(join(tmpdir(), "release-refusal-home-"));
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
		const refused = release(home);
		assert.notEqual(refused.code, 0, "the release does not run");
		assert.match(refused.output, /release is refused/i);
		assert.match(refused.output, /unreviewed push/i);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test("the release is refused when the records of the unreviewed pushes cannot be read", () => {
	const home = mkdtempSync(join(tmpdir(), "release-refusal-corrupt-"));
	try {
		// The file of the records is corrupt: the pushes that wait are
		// not known. An unknown state refuses the release, it does not
		// allow it.
		writeFileSync(join(home, "unreviewed-pushes.json"), "{ broken", "utf8");
		const refused = release(home);
		assert.notEqual(refused.code, 0, "the release does not run");
		assert.match(refused.output, /release is refused/i);
		assert.match(refused.output, /cannot be read/i);
	} finally {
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
