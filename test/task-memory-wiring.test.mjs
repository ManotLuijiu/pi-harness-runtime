/**
 * The wiring of the recovery of the task memory.
 *
 * The behaviour of the pieces is tested in their own suites: the
 * selection of the occasion, the nudge about the task list and the
 * delivery of the reminder are tested in
 * `test/task-memory-reminder.test.mjs`.
 *
 * This suite checks that the harness wires them the way the contract of
 * the handoff asks:
 *
 * - the recovery of a compaction replays the saved continuation of the
 *   request, and the replay stops when the work of the request is
 *   complete,
 * - an unknown state of the work is not a completion: the replay goes on,
 * - the state of the work comes from the same accessor that the other
 *   guards use, so the three gates cannot drift apart.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const indexSource = readFileSync(new URL("../index.ts", import.meta.url), "utf8");
const reminderSource = readFileSync(
	new URL("../harness/task-memory-reminder.ts", import.meta.url),
	"utf8",
);

/** The body of the registration of the reminders of the task memory. */
function registrationBody() {
	const start = indexSource.indexOf("registerTaskMemoryReminders(pi, {");
	assert.ok(start >= 0, "the harness registers the reminders of the task memory");
	return indexSource.slice(start, start + 1400);
}

test("the recovery of the request replays the saved continuation", () => {
	assert.ok(indexSource.includes("recoveryText: () => explorationGuard?.continuationAfterCompaction()"));
});

test("the recovery knows the work of the request", () => {
	const body = registrationBody();
	assert.match(body, /workState: currentRequestWorkState,/);
});

test("the state of the work comes from the accessor of the work context", () => {
	// One accessor serves the context event, the automatic resume and the
	// recovery of the task memory, so the three gates read one state.
	const uses = indexSource.match(/workState: currentRequestWorkState,/g) ?? [];
	assert.ok(
		uses.length >= 2,
		"the recovery and the other guards read the same accessor of the work state",
	);
});

test("the reminder asks for the work state only for the recovery", () => {
	// The guard belongs to the recovery of a compaction: the other
	// occasions of the reminder are not about the saved checkpoint.
	const branch = reminderSource.slice(
		reminderSource.indexOf('if (reason === "recovery")'),
		reminderSource.indexOf('if (reason === "recovery")') + 900,
	);
	assert.match(branch, /workStateOf\(options\.workState\)/);
});

test("a complete state of the work stops the replay and an unknown one does not", () => {
	assert.match(reminderSource, /!== "complete"\) recovery = saved;/);
});
