/**
 * The reviewer profile must carry a finite deadline.
 *
 * A reviewer runs in the background: it reads, searches, reads again and
 * reports, and nothing observes it while it works. The reference run of this
 * repository lasted 4h44m with 338 turns and no timeout. The deadline is
 * therefore a property of the profile, and the policy has to hold for every
 * profile that can shadow the reviewer - the builtin, a package, the user
 * directories, the configured scan directories, the extra directories and
 * the project directories.
 *
 * The test uses the shipped policy module (`packages/multi-phase-review`),
 * because that module is what the dispatch boundary asks for the deadline.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..");
const packageRoot = join(repoRoot, "packages", "multi-phase-review");

const {
	REVIEW_DEADLINE_MS,
	REVIEW_CHECKPOINT_BEFORE_DEADLINE_MS,
	bindReviewProfileFileSystem,
	collectReviewProfiles,
	isAcceptedDefinitionFile,
	parseReviewProfile,
	resolveEffectiveReviewDeadline,
	resolveReviewDeadline,
	reviewCapableProfiles,
	selectEffectiveProfile,
	unboundedReviewProfiles,
} = await import(join(packageRoot, "dist", "index.js"));

// The policy module reads the file system through the host, so the test
// binds the host implementation of the two operations it needs.
bindReviewProfileFileSystem(
	(dir) =>
		readdirSync(dir, { withFileTypes: true }).map((entry) => ({
			name: entry.name,
			isDirectory: entry.isDirectory(),
			isFile: entry.isFile(),
		})),
	(dir, name) => join(dir, name),
);

const readFile = (path) => (existsSync(path) ? readFileSync(path, "utf8") : undefined);

/** A profile with a body, so the fixture looks like a real definition. */
function profile(name, options = {}) {
	const lines = ["---", `name: ${name}`, "description: a fixture profile"];
	if (options.timeoutMs !== undefined) lines.push(`timeoutMs: ${options.timeoutMs}`);
	lines.push("---", "", "The body of the fixture.");
	return `${lines.join("\n")}\n`;
}

/** A fixture tree of agent directories, one per scope. */
function fixtureTree() {
	const root = mkdtempSync(join(tmpdir(), "reviewer-deadline-"));
	const dirs = {
		builtin: join(root, "builtin"),
		package: join(root, "package", "agents"),
		userOld: join(root, "user-old", "agents"),
		userNew: join(root, "user-new"),
		userScan: join(root, "user-scan"),
		extra: join(root, "extra"),
		projectLegacy: join(root, "project", ".agents"),
		projectPreferred: join(root, "project", ".pi", "agents"),
	};
	for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true });
	return { root, dirs };
}

test("the committed reviewer profile carries a finite deadline", () => {
	const path = join(repoRoot, ".agents", "reviewer.md");
	assert.ok(existsSync(path), "the repository profile of the reviewer is missing");
	const parsed = parseReviewProfile(readFileSync(path, "utf8"));
	assert.equal(parsed.name, "reviewer");
	assert.equal(parsed.invalidTimeoutMs, false);
	assert.equal(parsed.timeoutMs, REVIEW_DEADLINE_MS);
	assert.ok(
		Number.isInteger(parsed.timeoutMs) && (parsed.timeoutMs ?? 0) > 0,
		`the profile declares no usable deadline: ${parsed.timeoutMs}`,
	);
});

test("the default deadline is finite and the checkpoint precedes it", () => {
	assert.equal(REVIEW_DEADLINE_MS, 900_000);
	assert.ok(REVIEW_CHECKPOINT_BEFORE_DEADLINE_MS > 0);
	assert.ok(REVIEW_CHECKPOINT_BEFORE_DEADLINE_MS < REVIEW_DEADLINE_MS);
});

test("a profile without a deadline is detected", () => {
	const { root, dirs } = fixtureTree();
	try {
		writeFileSync(join(dirs.userNew, "reviewer.md"), profile("reviewer"));
		const profiles = collectReviewProfiles(
			[{ path: dirs.userNew, scope: "user", discoveryPriority: 3 }],
			readFile,
		);
		assert.equal(profiles.length, 1);
		assert.equal(profiles[0].timeoutMs, undefined);
		assert.equal(profiles[0].invalidTimeoutMs, false);
		assert.equal(unboundedReviewProfiles(profiles).length, 1);
		assert.equal(unboundedReviewProfiles(profiles)[0].path, join(dirs.userNew, "reviewer.md"));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("an invalid deadline is invalid, not absent", () => {
	const parsed = parseReviewProfile(profile("reviewer", { timeoutMs: 0 }));
	assert.equal(parsed.invalidTimeoutMs, true);
	assert.equal(parsed.timeoutMs, undefined);

	const negative = parseReviewProfile(profile("reviewer", { timeoutMs: -5 }));
	assert.equal(negative.invalidTimeoutMs, true);

	const fractional = parseReviewProfile(profile("reviewer", { timeoutMs: 1.5 }));
	assert.equal(fractional.invalidTimeoutMs, true);
});

test("every scope that can shadow the reviewer is collected", () => {
	const { root, dirs } = fixtureTree();
	try {
		writeFileSync(join(dirs.builtin, "reviewer.md"), profile("reviewer", { timeoutMs: 900_000 }));
		writeFileSync(join(dirs.package, "reviewer.md"), profile("reviewer", { timeoutMs: 900_000 }));
		writeFileSync(join(dirs.userOld, "reviewer.md"), profile("reviewer", { timeoutMs: 900_000 }));
		writeFileSync(join(dirs.userNew, "reviewer.md"), profile("reviewer", { timeoutMs: 900_000 }));
		writeFileSync(join(dirs.userScan, "reviewer.md"), profile("reviewer", { timeoutMs: 900_000 }));
		writeFileSync(join(dirs.extra, "reviewer.md"), profile("reviewer", { timeoutMs: 900_000 }));
		writeFileSync(join(dirs.projectLegacy, "reviewer.md"), profile("reviewer", { timeoutMs: 900_000 }));
		writeFileSync(join(dirs.projectPreferred, "reviewer.md"), profile("reviewer", { timeoutMs: 900_000 }));

		const profiles = collectReviewProfiles(
			[
				{ path: dirs.builtin, scope: "builtin", discoveryPriority: 0 },
				{ path: dirs.package, scope: "package", discoveryPriority: 1 },
				{ path: dirs.userOld, scope: "user", discoveryPriority: 2 },
				{ path: dirs.userNew, scope: "user", discoveryPriority: 3 },
				{ path: dirs.userScan, scope: "user", discoveryPriority: 4 },
				{ path: dirs.extra, scope: "user", discoveryPriority: 5 },
				{ path: dirs.projectLegacy, scope: "project", discoveryPriority: 0 },
				{ path: dirs.projectPreferred, scope: "project", discoveryPriority: 1 },
			],
			readFile,
		);

		assert.equal(profiles.length, 8);
		assert.equal(reviewCapableProfiles(profiles).length, 8);
		assert.equal(unboundedReviewProfiles(profiles).length, 0);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("a later scope replaces an earlier profile of the same name", () => {
	const { root, dirs } = fixtureTree();
	try {
		writeFileSync(join(dirs.builtin, "reviewer.md"), profile("reviewer", { timeoutMs: 111_000 }));
		writeFileSync(join(dirs.package, "reviewer.md"), profile("reviewer", { timeoutMs: 222_000 }));
		writeFileSync(join(dirs.userNew, "reviewer.md"), profile("reviewer", { timeoutMs: 333_000 }));
		writeFileSync(join(dirs.projectLegacy, "reviewer.md"), profile("reviewer", { timeoutMs: 444_000 }));

		const profiles = collectReviewProfiles(
			[
				{ path: dirs.builtin, scope: "builtin", discoveryPriority: 0 },
				{ path: dirs.package, scope: "package", discoveryPriority: 1 },
				{ path: dirs.userNew, scope: "user", discoveryPriority: 3 },
				{ path: dirs.projectLegacy, scope: "project", discoveryPriority: 0 },
			],
			readFile,
		);

		const effective = selectEffectiveProfile(profiles, "reviewer");
		assert.ok(effective);
		assert.equal(effective.scope, "project");
		assert.equal(effective.timeoutMs, 444_000);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("a later directory wins inside one scope", () => {
	const { root, dirs } = fixtureTree();
	try {
		writeFileSync(join(dirs.userOld, "reviewer.md"), profile("reviewer", { timeoutMs: 111_000 }));
		writeFileSync(join(dirs.userNew, "reviewer.md"), profile("reviewer", { timeoutMs: 222_000 }));

		const profiles = collectReviewProfiles(
			[
				{ path: dirs.userOld, scope: "user", discoveryPriority: 2 },
				{ path: dirs.userNew, scope: "user", discoveryPriority: 3 },
			],
			readFile,
		);

		const effective = selectEffectiveProfile(profiles, "reviewer");
		assert.ok(effective);
		assert.equal(effective.timeoutMs, 222_000);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("the deadline of the effective profile decides the deadline", () => {
	const { root, dirs } = fixtureTree();
	try {
		writeFileSync(join(dirs.userNew, "reviewer.md"), profile("reviewer", { timeoutMs: 600_000 }));
		const profiles = collectReviewProfiles(
			[{ path: dirs.userNew, scope: "user", discoveryPriority: 3 }],
			readFile,
		);
		const deadline = resolveEffectiveReviewDeadline(profiles, "reviewer", { now: 1_000 });
		assert.equal(deadline.source, "profile");
		assert.equal(deadline.timeoutMs, 600_000);
		assert.equal(deadline.deadlineAt, 601_000);
		assert.equal(deadline.checkpointAt, 481_000);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("a shadowing profile without a deadline still yields a finite deadline", () => {
	const { root, dirs } = fixtureTree();
	try {
		writeFileSync(join(dirs.projectLegacy, "reviewer.md"), profile("reviewer"));
		const profiles = collectReviewProfiles(
			[{ path: dirs.projectLegacy, scope: "project", discoveryPriority: 0 }],
			readFile,
		);
		const deadline = resolveEffectiveReviewDeadline(profiles, "reviewer", { now: 1_000 });
		assert.equal(deadline.source, "default");
		assert.equal(deadline.timeoutMs, REVIEW_DEADLINE_MS);
		assert.ok(Number.isFinite(deadline.deadlineAt));
		assert.ok(deadline.checkpointAt < deadline.deadlineAt);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("a deadline without a profile falls back to the default", () => {
	const deadline = resolveReviewDeadline(undefined, { now: 1_000 });
	assert.equal(deadline.source, "default");
	assert.equal(deadline.timeoutMs, REVIEW_DEADLINE_MS);
	assert.equal(deadline.deadlineAt, 1_000 + REVIEW_DEADLINE_MS);
});

test("chain files and legacy skill paths are not profiles", () => {
	assert.equal(isAcceptedDefinitionFile("/root/agents", "/root/agents/chain.md"), true);
	assert.equal(isAcceptedDefinitionFile("/root/agents", "/root/agents/reviewer.chain.md"), false);
	assert.equal(
		isAcceptedDefinitionFile("/root/.agents", "/root/.agents/skills/review/SKILL.md"),
		false,
	);
	assert.equal(isAcceptedDefinitionFile("/root/.agents", "/root/.agents/reviewer.md"), true);
});

test("the effective user profile of this machine is bounded", () => {
	// The user scope is what the runtime uses when the project does not
	// name a reviewer. The file is machine state, so the assertion holds
	// only where the file exists.
	const path = join(homedir(), ".agents", "reviewer.md");
	if (!existsSync(path)) return;
	const parsed = parseReviewProfile(readFileSync(path, "utf8"));
	assert.equal(parsed.name, "reviewer");
	assert.equal(parsed.invalidTimeoutMs, false);
	assert.ok(
		Number.isInteger(parsed.timeoutMs) && (parsed.timeoutMs ?? 0) > 0,
		`the effective user profile declares no usable deadline: ${parsed.timeoutMs}`,
	);
});

test("the compiled package is in sync with the source", () => {
	const source = readFileSync(join(packageRoot, "src", "review-deadline.ts"), "utf8");
	const compiled = readFileSync(join(packageRoot, "dist", "review-deadline.js"), "utf8");
	for (const marker of [
		"REVIEW_DEADLINE_MS",
		"REVIEW_CHECKPOINT_BEFORE_DEADLINE_MS",
		"resolveEffectiveReviewDeadline",
		"unboundedReviewProfiles",
	]) {
		assert.ok(source.includes(marker), `the source is missing ${marker}`);
		assert.ok(compiled.includes(marker), `the compiled artifact is missing ${marker}`);
	}
});
