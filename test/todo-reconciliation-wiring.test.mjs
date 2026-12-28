/**
 * The wiring of the reconciliation checkpoint.
 *
 * The agent closes its own todos with the real todo tool, so the harness
 * never closes one. Before the agent hands control back for a decision, the
 * checkpoint asks it to compare the open items with the work and the
 * validation that already happened, so the finished work is closed and the
 * blocked checks stay open with their reason.
 *
 * The wiring is what proves that the checkpoint is bookkeeping and nothing
 * else: it asks, it never closes an item, it never dispatches the work of a
 * blocked item, it never consumes the attempt budget of a task, and it never
 * touches a question or a wait timer.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const indexSource = readFileSync(join(here, "..", "index.ts"), "utf8");
const controllerSource = readFileSync(
	join(here, "..", "packages", "jev-judge", "src", "continuation-controller.ts"),
	"utf8",
);
const reconciliationSource = readFileSync(
	join(here, "..", "packages", "jev-judge", "src", "todo-reconciliation.ts"),
	"utf8",
);

/** The source around a place, with a window before and after it. */
function around(source, needle, before = 0, after = 1200) {
	const at = source.indexOf(needle);
	if (at === -1) return "";
	return source.slice(Math.max(0, at - before), at + after);
}

test("the partial completion names the blocked live verification", () => {
	assert.ok(
		reconciliationSource.includes("Partially complete\u2014live verification blocked"),
		"the reminder of the partial completion carries the exact phrase",
	);
});

test("the checkpoint has a source of its own", () => {
	assert.match(
		controllerSource,
		/export const ADVISORY_SOURCE_TODO_RECONCILIATION = "todo-reconciliation";/,
		"the controller names the source of the checkpoint",
	);
});

test("the transport gives the checkpoint a custom type of its own", () => {
	const region = around(indexSource, "const customType =", 0, 700);
	assert.ok(region, "the advisory transport of the harness is registered");
	assert.match(
		region,
		/source === ADVISORY_SOURCE_TODO_RECONCILIATION\s*\?\s*"harness:todo-reconciliation"/,
		"the checkpoint is not mistaken for an exploration or a handoff",
	);
});

test("the boundary before the settle asks the agent to reconcile", () => {
	const region = around(indexSource, '"agent_before_settle"', 200, 2600);
	assert.ok(region, "the boundary before the settle is registered");
	assert.match(
		region,
		/buildReconciliationCheckpoint\(\)/,
		"the boundary builds the checkpoint of the reconciliation",
	);
	assert.match(
		region,
		/type: "custom_message"/,
		"the checkpoint is a message of the harness",
	);
	assert.match(
		region,
		/customType: "harness:todo-reconciliation"/,
		"the checkpoint carries the custom type of its own",
	);
	assert.match(region, /display: false/, "the checkpoint is a hidden message");
	assert.match(region, /continue: true/, "the boundary runs one more request");
});

test("the settle handler asks before it returns", () => {
	const region = around(
		indexSource,
		'pi.on("agent_settled", async (_event, ctx) => {',
		0,
		6000,
	);
	assert.ok(region, "the settle handler of the harness is registered");
	const ask = region.indexOf("await runReconciliationCheckpoint();");
	const group = region.indexOf("await sharedState.scopeRuntime?.checkGroupFinished();");
	const early = region.indexOf("if (!mayContinue(");
	assert.ok(group >= 0, "the group check runs in the settle handler");
	assert.ok(ask > group, "the checkpoint runs after the group check");
	assert.ok(early > ask, "the checkpoint runs before the early return of the handler");
});

test("the checkpoint asks and never closes an item", () => {
	const region = around(indexSource, "async function runReconciliationCheckpoint()", 0, 1400);
	assert.ok(region, "the helper of the checkpoint is registered");
	assert.match(region, /requestReconciliation\(\)/, "the checkpoint asks the controller");
	assert.doesNotMatch(
		region,
		/setStatus\(|markComplete\(|setSubject\(|closeTodo/,
		"the harness never closes a todo by itself",
	);
	assert.doesNotMatch(
		region,
		/decide\(|continueItem\(|dispatchAdvisory\(/,
		"the checkpoint never dispatches the work of a blocked item",
	);
});

test("the checkpoint waits for the judge to be idle", () => {
	const region = around(indexSource, "async function runReconciliationCheckpoint()", 0, 1400);
	assert.match(
		region,
		/if \(isWaitingForUser\(\)\) return;/,
		"no request happens behind the wait of the judge",
	);
});

test("the controller reads the list fresh and knows an unreadable list", () => {
	const region = around(controllerSource, "private async readReconciliation()", 0, 1600);
	assert.ok(region, "the controller reads the list for the checkpoint");
	assert.match(region, /await this\.todoProvider\.getSnapshot\(\)/, "the list is read");
	assert.match(
		region,
		/this\.todoProvider\.lastError/,
		"a list that could not be read is unknown and not empty",
	);
	assert.match(
		region,
		/state: "unknown"/,
		"the unknown state of the list is a state of its own",
	);
});

test("the controller asks again only when the work moved", () => {
	assert.match(
		controllerSource,
		/if \(state\.fingerprint === this\._reconciliationFingerprint\) return null;/,
		"the same state is not asked twice",
	);
	assert.match(
		controllerSource,
		/reconciliationFingerprint\(open\)/,
		"the bound of the checkpoint is the fingerprint of the open work",
	);
});

test("the controller never closes a todo by itself", () => {
	const region = around(controllerSource, "async requestReconciliation()", 0, 2600);
	assert.ok(region, "the checkpoint of the controller is registered");
	assert.doesNotMatch(
		region,
		/setStatus\(|markComplete\(|closeTodo/,
		"the controller does not close an item",
	);
	assert.match(
		region,
		/source: ADVISORY_SOURCE_TODO_RECONCILIATION/,
		"the checkpoint is delivered through the advisory path",
	);
});
