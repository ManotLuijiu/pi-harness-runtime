import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const source = readFileSync(new URL("../index.ts", import.meta.url), "utf8");
const handler = source
	.split(/\/\/ --- agent_settled: Check todos and continue work[^\n]*\n/)[1]
	.split("// Start periodic check")[0]
	.trim();

const staleContextMessage = "This extension ctx is stale after session replacement or reload.";

function fixture({ reconcile = () => {} } = {}) {
	const calls = [];
	const bind = new Function(
		"calls",
		"reconcile",
		`
		let settlementSession = {};
		let settle;
		const pi = { on: (_, callback) => { settle = callback; } };
		const _continuation = { settle: () => false };
		const reconcileObsoleteQuestion = () => {};
		const sharedState = {};
		const runReconciliationCheckpoint = reconcile;
		const mayContinue = () => true;
		const isWaitingForUser = () => false;
		const hasOpenQuestion = () => false;
		const _inferenceInProgress = false;
		const runBdHandoffCheck = () => calls.push("handoff");
		const todoContinuationController = {
			decide: () => ({ action: "continue", nextItemId: "1" }),
			steerToContinue: (id) => {
				calls.push(id);
				return { dispatched: true };
			},
		};
		const updateAutoContinueStatus = () => {};
		${handler}
		return {
			settle: (ctx) => settle({}, ctx),
			end: () => { settlementSession = undefined; },
			start: () => { settlementSession = {}; },
		};
		`,
	);
	return { ...bind(calls, reconcile), calls };
}

test("settlement drops old work when a new session starts during reconciliation", async () => {
	assert.match(source, /pi\.on\("session_start", \(_event, ctx\) => \{\s*settlementSession = \{\};/);
	assert.match(source, /pi\.on\("session_shutdown", \(\) => \{\s*settlementSession = undefined;/);
	const runtime = fixture({
		reconcile: async () => {
			runtime.end();
			runtime.start();
		},
	});
	await runtime.settle({ isIdle: () => assert.fail("old context must never be read") });
	assert.deepEqual(runtime.calls, []);
});

test("settlement exits if Pi invalidates the context before the shutdown callback", async () => {
	const runtime = fixture();
	await runtime.settle({ isIdle: () => { throw new Error(staleContextMessage); } });
	assert.deepEqual(runtime.calls, []);
});

test("settlement continues an idle live session and surfaces unrelated context errors", async () => {
	const runtime = fixture();
	await runtime.settle({ isIdle: () => true, hasPendingMessages: () => false });
	assert.deepEqual(runtime.calls, ["handoff", "1"]);
	await assert.rejects(
		runtime.settle({ isIdle: () => { throw new Error("unexpected context failure"); } }),
		/unexpected context failure/,
	);
});
