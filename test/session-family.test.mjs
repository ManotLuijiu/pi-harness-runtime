/**
 * The family of the session, remembered for the task of the session.
 *
 * The family of the session is an author of the task it works on: the
 * session wrote the change. The registry of the authorship holds that
 * fact, so a review of the task may not go to a reviewer of the same
 * family.
 *
 * The rules that must hold:
 *
 * - The family is recorded as soon as the family and the task are both
 *   known, and not only when the session changes its model.
 * - A family that could not be written, because the registry does not
 *   exist yet, is written as soon as the registry is there.
 * - A family that was active for a task stays an author of that task,
 *   even when the session moves on to another task.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { AuthorshipRegistry } from "../harness/agent-communication/review/authorship.ts";
import { SessionFamilyRecorder } from "../harness/agent-communication/review/session-family.ts";

const here = dirname(fileURLToPath(import.meta.url));
const indexSource = readFileSync(join(here, "..", "index.ts"), "utf8");

/**
 * A directory that goes away with the test.
 */
function temporary(prefix) {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	return {
		dir,
		cleanup: () => rmSync(dir, { recursive: true, force: true }),
	};
}

test("a family that could not be written is written when the registry is there", () => {
	const home = temporary("session-family-home-");
	try {
		// The consultation is registered after the first turn of the
		// session: the registry does not exist yet.
		let registry;
		const recorder = new SessionFamilyRecorder(() => registry);
		recorder.note("openai-codex", "task-under-test");
		assert.deepEqual(
			new AuthorshipRegistry(home.dir).taskFamilies("task-under-test"),
			[],
			"the family is not known before the registry is there",
		);
		// The registry is there now, and the next turn writes the pair.
		registry = new AuthorshipRegistry(home.dir);
		recorder.note("openai-codex", "task-under-test");
		assert.deepEqual(
			registry.taskFamilies("task-under-test"),
			["openai"],
			"the family of the session is an author of its task",
		);
	} finally {
		home.cleanup();
	}
});

test("the family before a switch of the model stays an author of the task", () => {
	const home = temporary("session-family-home-");
	try {
		const registry = new AuthorshipRegistry(home.dir);
		const recorder = new SessionFamilyRecorder(() => registry);
		recorder.note("openai-codex", "task-under-test");
		recorder.note("anthropic", "task-under-test");
		assert.deepEqual(
			registry.taskFamilies("task-under-test"),
			["anthropic", "openai"],
			"the family that wrote the change and the family that wrote after it are both authors",
		);
	} finally {
		home.cleanup();
	}
});

test("the family of a session that moves to another task stays an author of the first task", () => {
	const home = temporary("session-family-home-");
	try {
		const registry = new AuthorshipRegistry(home.dir);
		const recorder = new SessionFamilyRecorder(() => registry);
		recorder.note("openai-codex", "task-under-test");
		recorder.note("openai-codex", "another-task");
		assert.deepEqual(
			registry.taskFamilies("task-under-test"),
			["openai"],
			"the family wrote the change of the first task",
		);
		assert.deepEqual(
			registry.taskFamilies("another-task"),
			["openai"],
			"the family wrote the change of the second task",
		);
	} finally {
		home.cleanup();
	}
});

test("a switch of the model does not move the family of the task it wrote", () => {
	const home = temporary("session-family-home-");
	try {
		const registry = new AuthorshipRegistry(home.dir);
		const recorder = new SessionFamilyRecorder(() => registry);
		recorder.note("openai-codex", "task-under-test");
		recorder.note("anthropic", "another-task");
		assert.deepEqual(
			registry.taskFamilies("task-under-test"),
			["openai"],
			"the family that wrote the change stays with its task",
		);
		assert.deepEqual(
			registry.taskFamilies("another-task"),
			["anthropic"],
			"the new family is an author of the task of the new turn",
		);
	} finally {
		home.cleanup();
	}
});

test("the session records its family on every turn and not only when the model changes", () => {
	const start = indexSource.indexOf("function noteActiveProvider(");
	assert.ok(start > -1, "the active provider is noted in the session");
	const region = indexSource.slice(start, start + 2000);
	const note = region.indexOf("sessionFamilies.note(");
	const guard = region.indexOf("if (p !== lastActiveProvider)");
	assert.ok(note > -1, "the family of the session is recorded");
	assert.ok(guard > -1, "the change of the model is noticed");
	assert.ok(
		note < guard,
		"the family is recorded before the guard of the change of the model, so the first model of the session is not lost",
	);
});

test("the provider of the run is noted before the run can edit the task", () => {
	// The run may switch its model between two turns: the provider that
	// runs the turn is known before the turn edits the task or asks for
	// a review of it, so the family of that provider is recorded for the
	// task before the change is written.
	const handlers = [];
	let at = indexSource.indexOf('pi.on("before_agent_start"');
	while (at > -1) {
		handlers.push(indexSource.slice(at, at + 1200));
		at = indexSource.indexOf('pi.on("before_agent_start"', at + 1);
	}
	assert.ok(handlers.length > 0, "the run has a handler of its own");
	assert.ok(
		handlers.some((region) =>
			region.includes("noteActiveProvider(ctx.model?.id ?? null)"),
		),
		"the provider of the run is noted before the run can edit the task",
	);
});
