/**
 * The owner of the reminder of the reconciliation.
 *
 * The harness and the Jev package are one reminder system: they share the
 * classifier, the counts and the fingerprint of the state of the items. The
 * agent is told once about a state, and the checkpoint of the package
 * stands down while the request already reconciled its own items.
 *
 * The wiring is what proves that: the state of the items is recorded only
 * after the reminder really went out, and the checkpoint of the package
 * asks the owner of the reminder before it says anything.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const indexSource = readFileSync(
	new URL("../index.ts", import.meta.url),
	"utf8",
);
const lifecycleSource = readFileSync(
	new URL("../harness/request-lifecycle.ts", import.meta.url),
	"utf8",
);

/** The source around a place, with a window before and after it. */
function around(source, needle, before = 0, after = 1200) {
	const at = source.indexOf(needle);
	if (at === -1) return "";
	return source.slice(Math.max(0, at - before), at + after);
}

test("the owner of the reminder compares the told state with the current state", () => {
	const region = around(
		indexSource,
		"async function reconciliationReminderOwned()",
		0,
		1200,
	);
	assert.ok(region, "the owner of the reminder is defined");
	assert.match(
		region,
		/requestLifecycle\.reconciledFingerprint\(\)/,
		"the state the agent was told about is the state of the request",
	);
	assert.match(
		region,
		/reconciliation\?\.fingerprint/,
		"the current state of the request is compared with the told state",
	);
});

test("the checkpoint of the package stands down for the request", () => {
	const settle = around(
		indexSource,
		"async function runReconciliationCheckpoint()",
		0,
		1400,
	);
	assert.ok(settle, "the helper of the checkpoint is registered");
	assert.match(
		settle,
		/if \(await reconciliationReminderOwned\(\)\) return;/,
		"the checkpoint of the package stands down for the request",
	);
	const boundary = around(indexSource, '"agent_before_settle"', 200, 2600);
	assert.ok(boundary, "the boundary before the settle is registered");
	assert.match(
		boundary,
		/if \(await reconciliationReminderOwned\(\)\) return undefined;/,
		"the boundary before the settle stands down for the request",
	);
});

test("the state of the items is recorded only after the reminder was sent", () => {
	const region = around(
		lifecycleSource,
		"const sent = await this.send(decision);",
		0,
		900,
	);
	assert.ok(region, "the send of the decision is in the lifecycle");
	assert.match(
		region,
		/sent === "sent"/,
		"the state is recorded only when the message really went out",
	);
	assert.match(
		region,
		/RECONCILIATION_INSTRUCTION_MARKER/,
		"only the reminder of the reconciliation records the state",
	);
});

test("the lifecycle owns the state the agent was told about", () => {
	const region = around(
		lifecycleSource,
		"reconciledFingerprint(): string",
		0,
		500,
	);
	assert.ok(region, "the state of the items is exposed by the lifecycle");
	assert.match(
		region,
		/return this\.state\.reconciledFingerprint;/,
		"the state is the one the lifecycle kept",
	);
});

test("the classifier of the package is the only one that is used", () => {
	assert.match(
		lifecycleSource,
		/from "\.\.\/packages\/jev-judge\/dist\/todo-reconciliation\.js"/,
		"the lifecycle reads the classifier of the package",
	);
	assert.doesNotMatch(
		lifecycleSource,
		/BLOCKER_KEY = "blocker"/,
		"the incompatible blocker key of the duplicate is gone",
	);
});
