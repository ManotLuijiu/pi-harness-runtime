/**
 * The wiring of the decisions of a message.
 *
 * The bundle of the decisions is only useful when the harness reaches it:
 * the message of the agent is planned beside the question, the delegations
 * of the workspace are read, and a question that carries a decision nobody
 * has to answer never reaches the judge.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const indexSource = readFileSync(join(here, "..", "index.ts"), "utf8");

/** The source around a place, with a window before and after it. */
function around(source, needle, before = 0, after = 1400) {
	const at = source.indexOf(needle);
	if (at === -1) return "";
	return source.slice(Math.max(0, at - before), at + after);
}

test("the runtime of the decisions is created with the delegations of the workspace", () => {
	const source = around(indexSource, "sharedState.decisionRuntime = new DecisionRuntime(");
	assert.ok(source, "the runtime of the decisions is not created");
	assert.match(source, /delegations:\s*\(\)\s*=>\s*delegationStore\.list\(/);
	assert.match(source, /workspace:\s*delegationWorkspace\(\)/);
});

test("the message of the agent is planned beside the question", () => {
	const source = around(indexSource, "const result = pqController.detectQuestion(");
	assert.ok(source, "the question is not detected");
	assert.match(source, /pqController\.detectDecisions\(/);
	assert.match(source, /decisionRuntime\.planOf\(/);
	// The plan reads the units, the generation of the request and the text
	// of the request: the facts the authorization is decided on.
	assert.match(source, /units:\s*decisions\.units/);
	assert.match(source, /generation:\s*requestScopeTracker\.generation/);
	assert.match(source, /requestText:\s*currentRequestText/);
});

test("a question that carries a decision nobody has to answer never reaches the judge", () => {	const source = around(indexSource, "decisionRuntime?.suppressedBy(");
	assert.ok(source, "the suppression of an already authorized decision is missing");
	// The handler returns before the question is created. The question is
	// created in more than one place, so the comparison stays inside the
	// handler of the message of the agent.
	const handler = indexSource.slice(
		indexSource.indexOf("const result = pqController.detectQuestion("),
	);
	const suppression = handler.indexOf("decisionRuntime?.suppressedBy(");
	const registration = handler.indexOf("pqController.createQuestion({");
	assert.ok(suppression !== -1, "the suppression is missing in the handler");
	assert.ok(registration !== -1, "the question is not created in the handler");
	assert.ok(
		suppression < registration,
		"the suppression has to happen before the question is created",
	);
});

test("the state of the decisions reaches the existing row of the judge", () => {
	const source = around(indexSource, "function showDecisionStatus(");
	assert.ok(source, "the status of the decisions is not shown");
	// The line of the decisions is added to the row of the judge: the row
	// stays the row of the judge.
	assert.match(source, /_currentAutoContinueState\s*\?\s*`\$\{_currentAutoContinueState\} \| `/);
	assert.match(source, /_setAutoContinueStatus\?\.\(statusText\)/);
	// The plan of the bundle is the source of the line.
	assert.match(source, /sharedState\.decisionRuntime/);
	assert.match(source, /decisionStatusOf\(runtime\.current\(\), Date\.now\(\)\)/);
});

test("the status of the decisions is shown when the message is planned", () => {
	const handler = indexSource.slice(
		indexSource.indexOf("const result = pqController.detectQuestion("),
	);
	const planning = handler.indexOf("decisionRuntime.planOf({");
	const shown = handler.indexOf("showDecisionStatus();");
	assert.ok(planning !== -1, "the message is not planned");
	assert.ok(shown !== -1, "the status of the decisions is not shown");
	assert.ok(
		shown > planning,
		"the status is shown after the plan of the message exists",
	);
});
test("a decision that waits for the human never reaches the judge", () => {
	const handler = indexSource.slice(
		indexSource.indexOf("const result = pqController.detectQuestion("),
	);
	const blocked = handler.indexOf('decisionEntry.answer === "human"');
	const registration = handler.indexOf("pqController.createQuestion({");
	assert.ok(blocked !== -1, "the decision that waits for the human is not checked");
	assert.ok(registration !== -1, "the question is not created in the handler");
	assert.ok(
		blocked < registration,
		"the decision that waits for the human has to be checked before the question is created",
	);
	// The decision stays open instead of being closed by the judge.
	assert.match(
		around(indexSource, 'decisionEntry.answer === "human"', 0, 700),
		/return;/,
	);
});
test("the question of the message carries the deadline of its decision", () => {
	const source = around(indexSource, "decisionId: decisionEntry?.unitId", 900, 200);
	assert.ok(source, "the question does not carry the decision it is about");
	// The window of the owner is the window of the decision: the deadline
	// of the question comes from the bundle and not from the controller.
	assert.match(source, /decisionEntry\?\.deadlineAt/);
	assert.match(source, /new Date\(decisionEntry\.deadlineAt\)/);
});
test("the decision of a question is found through the runtime", () => {
	const source = around(indexSource, "const decisionEntry = decisionRuntime?.entryFor(");
	assert.ok(source, "the decision of the question is not found");
	assert.match(source, /decisionRuntime\?\.entryFor\(result\.questionText\)/);
});
