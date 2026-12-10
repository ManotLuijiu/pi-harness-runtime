/**
 * The wiring of the disk status in the harness.
 *
 * The measurement, the thresholds and the lifecycle of the sampler have
 * their own suites. This one protects the seams that put the disk into the
 * session of Pi:
 *
 * - the sampler starts with the session and stops with it, so a session
 *   that is ending never keeps a timer alive,
 * - the row of the workspace carries the cached measurement, so the paint
 *   of the footer never touches the filesystem,
 * - a new measurement publishes the row again, so the number on the screen
 *   is not minutes old,
 * - the path of the measurement stays observational: no du, no sudo, no
 *   process, no recursive scan and no judge.
 *
 * The tests read the source of the harness: no program of the machine is
 * called, no model is asked anything and no file of the disk is filled.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const indexSource = readFileSync(new URL("../index.ts", import.meta.url), "utf8");
const samplerSource = readFileSync(
	new URL("../harness/workspace-disk-sampler.ts", import.meta.url),
	"utf8",
);
const contractsSource = readFileSync(
	new URL("../packages/contracts/src/workspace-disk.ts", import.meta.url),
	"utf8",
);
const formatSource = readFileSync(
	new URL("../packages/contracts/src/workspace-env-format.ts", import.meta.url),
	"utf8",
);

/**
 * The body of a callback: from its head to its closing brace.
 *
 * A window of characters breaks when the body grows, so the body of the
 * callback ends where the callback ends.
 */
function callbackBody(needle) {
	const at = indexSource.indexOf(needle);
	if (at === -1) return "";
	const lineStart = indexSource.lastIndexOf("\n", at) + 1;
	const indent = /^\t*/.exec(indexSource.slice(lineStart))[0].length;
	const lines = indexSource.slice(at).split("\n");
	for (let i = 1; i < lines.length; i++) {
		const line = lines[i];
		const lineIndent = /^\t*/.exec(line)[0].length;
		if (lineIndent === indent && line.trim() === "},") {
			return lines.slice(0, i + 1).join("\n");
		}
	}
	return lines.join("\n");
}

/**
 * The body of the callback that contains a needle.
 *
 * The file holds many handlers of the same event, so the first one is
 * not always the one that does the work. The handler that contains the
 * call is the one that matters.
 */
function callbackBodyContaining(needle, wanted) {
	let searchFrom = 0;
	for (;;) {
		const at = indexSource.indexOf(needle, searchFrom);
		if (at === -1) return "";
		const body = callbackBodyFrom(at);
		if (body.includes(wanted)) return body;
		searchFrom = at + needle.length;
	}
}

/**
 * The body of the callback that starts at an offset.
 */
function callbackBodyFrom(at) {
	const lineStart = indexSource.lastIndexOf("\n", at) + 1;
	const indent = /^\t*/.exec(indexSource.slice(lineStart))[0].length;
	const lines = indexSource.slice(at).split("\n");
	for (let i = 1; i < lines.length; i++) {
		const line = lines[i];
		const lineIndent = /^\t*/.exec(line)[0].length;
		if (lineIndent === indent && line.trim() === "},") {
			return lines.slice(0, i + 1).join("\n");
		}
	}
	return lines.join("\n");
}

test("the sampler starts with the session of Pi", () => {
	const body = callbackBody('pi.on("session_start", async () => {');
	assert.ok(body, "the harness does not start a session");

	// The sampler is started after the environment of the workspace is
	// known, because the measurement belongs to that workspace.
	const detection = body.indexOf("formatEnvForAgent");
	const start = body.indexOf("startWorkspaceDiskSampler()");
	assert.ok(detection >= 0, "the session does not detect the environment");
	assert.ok(start >= 0, "the session does not start the sampler of the disk");
	assert.ok(start > detection, "the sampler starts before the workspace is known");
});

test("the sampler stops with the session of Pi", () => {
	const body = callbackBodyContaining(
		'pi.on("session_shutdown", () => {',
		"stopWorkspaceDiskSampler()",
	);
	assert.ok(body, "the harness does not end a session");

	// The timer of the sampler belongs to the session that is ending.
	assert.match(body, /stopWorkspaceDiskSampler\(\)/);
});

test("the row of the workspace carries the cached measurement", () => {
	const body = callbackBody("async function setWorkspaceEnvStatus(");
	assert.ok(body, "the harness does not publish the row of the workspace");

	// The value of the row is the cached snapshot, never a measurement that
	// is started by the paint of the footer.
	assert.match(body, /disk: workspaceDiskSampler\?\.current \?\? undefined/);
	assert.doesNotMatch(body, /await measureDiskUsage/);
	// The setter is kept, so a new measurement can publish the row again.
	assert.match(body, /workspaceEnvStatusSetter = setStatus/);
});

test("a new measurement publishes the row again", () => {
	const body = callbackBody("function startWorkspaceDiskSampler()");
	assert.ok(body, "the harness does not start the sampler of the disk");

	// The callback of the sampler republishes the row of the workspace.
	assert.match(body, /onUpdate: \(\) => \{\s*publishWorkspaceEnvStatus\(\);/);
});

test("the path of the measurement stays observational", () => {
	const sources = [
		["harness/workspace-disk-sampler.ts", samplerSource],
		["packages/contracts/src/workspace-disk.ts", contractsSource],
	];

	for (const [name, source] of sources) {
		// The comments may name the things that the path must not do, so
		// only the code is scanned.
		const code = source
			.split("\n")
			.filter((line) => !/^\s*(\*|\/\/|\/\*)/.test(line))
			.join("\n");

		assert.doesNotMatch(code, /\bexecSync\b|\bexecFileSync\b|\bspawnSync\b/, `${name} runs a process`);
		assert.doesNotMatch(code, /child_process/, `${name} runs a process`);
		assert.doesNotMatch(code, /\bsudo\b/, `${name} asks for a privilege`);
		assert.doesNotMatch(code, /\brmSync\b|\bunlinkSync\b|\brmdirSync\b/, `${name} deletes a file`);
		assert.doesNotMatch(code, /\breaddir(Sync)?\b/, `${name} scans a directory`);
	}
});

test("the paint of the footer never touches the filesystem", () => {
	// The formatter of the row is synchronous and only formats the value
	// that it receives.
	assert.match(formatSource, /export function formatEnvStatusLine\(env: WorkspaceEnvResult\): string/);
	const body = formatSource.slice(
		formatSource.indexOf("export function formatEnvStatusLine"),
	);
	assert.doesNotMatch(body.slice(0, body.indexOf("\n}\n")), /await /);
	assert.doesNotMatch(body.slice(0, body.indexOf("\n}\n")), /statfs|readFile/);
});

test("the disk of the workspace is optional in the row", () => {
	// A session that has not measured the disk yet has no disk in the row,
	// and a measurement that failed says that it is unavailable.
	assert.match(formatSource, /disk\?: DiskSnapshot/);
	assert.match(formatSource, /if \(env\.disk\) \{/);
	assert.match(formatSource, /status \+= ` \| Disk: \$\{formatDisk\(env\.disk\)\}`/);
});
