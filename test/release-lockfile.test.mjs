import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	releaseCommitPaths,
	syncLockfileWorkspaceVersions,
} from "../scripts/release-all.ts";

const ROOT = join(import.meta.dirname, "..");

/** The workspace directories of the repository, the way the release sees them. */
function workspaceDirs() {
	const root = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
	const dirs = [];
	for (const glob of root.workspaces.flat()) {
		const base = join(ROOT, glob.replace(/\/\*$/, ""));
		for (const name of readdirSync(base)) {
			const dir = join(base, name);
			if (existsSync(join(dir, "package.json"))) dirs.push(dir);
		}
	}
	return dirs;
}

/** The relative path of a workspace, the way the lockfile names it. */
function relativeOf(dir) {
	return dir.replace(`${ROOT}/`, "");
}

describe("the lockfile of the release", () => {
	test("the release commit carries the lockfile of the workspace", () => {
		expect(releaseCommitPaths()).toContain("bun.lock");
	});

	test("the lockfile names the version of every workspace manifest", () => {
		const raw = readFileSync(join(ROOT, "bun.lock"), "utf8");
		for (const dir of workspaceDirs()) {
			const relative = relativeOf(dir);
			const manifest = JSON.parse(
				readFileSync(join(dir, "package.json"), "utf8"),
			);
			const start = raw.indexOf(`"${relative}": {`);
			expect(start).toBeGreaterThan(-1);
			const end = raw.indexOf("\n    },", start);
			const entry = raw.slice(start, end < 0 ? undefined : end);
			expect(entry).toContain(`"version": "${manifest.version}"`);
		}
	});

	test("the writer gives every workspace entry the version of the release and keeps the other entries", () => {
		const dirs = workspaceDirs();
		const entries = dirs
			.map(
				(dir) =>
					`    "${relativeOf(dir)}": {\n      "name": "@probe/${dir.split("/").pop()}",\n      "version": "1.0.0",\n    },`,
			)
			.join("\n");
		const synthetic = [
			"{",
			'  "lockfileVersion": 1,',
			'  "workspaces": {',
			'    "": {',
			'      "name": "probe-root",',
			"    },",
			entries,
			"  },",
			'  "packages": {',
			'    "picocolors": {',
			'      "version": "1.0.0",',
			"    },",
			"  },",
			"}",
			"",
		].join("\n");

		const dir = mkdtempSync(join(tmpdir(), "release-lock-"));
		const path = join(dir, "bun.lock");
		writeFileSync(path, synthetic, "utf8");

		const updated = syncLockfileWorkspaceVersions("2.0.0", path);

		expect(updated).toBe(dirs.length);
		const raw = readFileSync(path, "utf8");
		for (const dir of dirs) {
			const start = raw.indexOf(`"${relativeOf(dir)}": {`);
			const end = raw.indexOf("\n    },", start);
			expect(raw.slice(start, end)).toContain('"version": "2.0.0"');
		}
		expect(raw.match(/"version": "2\.0\.0"/g)?.length).toBe(dirs.length);
		expect(raw).toContain('"picocolors": {\n      "version": "1.0.0",');
	});

	test("the writer refuses a lockfile without an entry for a workspace", () => {
		const dir = mkdtempSync(join(tmpdir(), "release-lock-"));
		const path = join(dir, "bun.lock");
		writeFileSync(path, '{\n  "workspaces": {\n  },\n}\n', "utf8");
		expect(() => syncLockfileWorkspaceVersions("2.0.0", path)).toThrow(
			/no entry for the workspace/,
		);
	});
});
