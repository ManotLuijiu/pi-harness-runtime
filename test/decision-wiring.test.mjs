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

test("repeated or malformed assistant text is rejected before question and decision intake", () => {
	const source = around(indexSource, "const result = pqController.detectQuestion(", 1100, 1400);
	const guard = /if\s*\(\s*repetitionGuard\.stoppedByGuard\(\)\s*\|\|\s*detectMalformedFraming\(\{ text: content, hadToolCall: hasToolUsage \}\)\.detected\s*\)\s*\{\s*return;\s*\}/;
	const gate = source.search(guard);
	assert.ok(gate >= 0, "malformed text and guard aborts must exit intake");
	assert.ok(gate < source.indexOf("pqController.detectQuestion("));
	assert.ok(gate < source.indexOf("decisionRuntime.acknowledge("));
	assert.ok(gate < source.indexOf("pqController.detectDecisions("));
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
	const source = around(indexSource, "decisionId: judgeQuestion?.decision.unitId", 900, 200);
	assert.ok(source, "the question does not carry the decision it is about");
	// The window of the owner is the window of the decision: the deadline
	// of the question comes from the bundle and not from the controller.
	assert.match(source, /judgeQuestion\?\.decision\.deadlineAt/);
	assert.match(source, /new Date\(judgeQuestion\.decision\.deadlineAt\)/);
});
test("the decision of a question is found through the runtime", () => {
	const source = around(indexSource, "const decisionEntry = decisionRuntime?.entryFor(");
	assert.ok(source, "the decision of the question is not found");
	assert.match(source, /decisionRuntime\?\.entryFor\(result\.questionText\)/);
});

test("the judge is asked about the decision that the bundle dispatched", () => {
	const source = around(indexSource, "const judgeQuestion = judgeQuestionOf(");
	assert.ok(source, "the question of the judge is not computed");
	assert.match(source, /judgeQuestionOf\(\s*result\.questionText,\s*decisionRuntime/);
	// The question that is asked is the question of the decision when the
	// judge answers a decision, and the question of the message otherwise.
	assert.match(source, /const questionText = judgeQuestion\?\.text \?\? result\.questionText/);
	// The question is created with the kind, the ask type, the
	// alternatives, the deadline and the id of the decision. The question
	// is created in more than one place, so the search stays inside the
	// handler of the message of the agent.
	const handler = indexSource.slice(
		indexSource.indexOf("const result = pqController.detectQuestion("),
	);
	const creationStart = handler.indexOf(
		"const question = pqController.createQuestion({",
	);
	const creation = handler.slice(creationStart, creationStart + 900);
	assert.ok(creation, "the question is not created in the handler");
	assert.match(creation, /text:\s*questionText/);
	assert.match(creation, /askType:\s*judgeQuestion\?\.askType \?\? result\.askType/);
	assert.match(creation, /alternatives:\s*judgeQuestion\?\.alternatives \?\? result\.alternatives/);
	assert.match(creation, /new Date\(judgeQuestion\.decision\.deadlineAt\)/);
	assert.match(creation, /decisionId:\s*judgeQuestion\?\.decision\.unitId/);
});

test("a decision that waits for the human never becomes the question of the judge", () => {
	const source = around(indexSource, 'decisionEntry.answer === "human"', 0, 700);
	assert.ok(source, "the decision that waits for the human is not checked");
	// The handler returns only when there is no decision that may run now:
	// a decision that waits for the human never holds the other decisions.
	assert.match(source, /if \(!judgeQuestion\) return;/);
});

test("a message without a decision keeps the ordinary path of the controller", () => {
	const source = around(indexSource, "const questionText = judgeQuestion?.text", 0, 900);
	assert.ok(source, "the question of the message is not computed");
	// Without a decision the question of the message is asked exactly as
	// before: the guard still needs a detected question.
	assert.match(source, /\(result\.detected \|\| judgeQuestion !== undefined\)/);
	assert.match(source, /questionText !== _lastNotifiedQuestion/);
});

test("the dispatch of a decision is claimed when the work continues", () => {
	const source = around(indexSource, "sharedState.decisionRuntime?.claim(", 0, 200);
	assert.ok(source, "the claim of the dispatch is missing");
	// The claim happens after the continuation reached the host: a
	// decision that the work never received is not claimed.
	const dispatch = indexSource.indexOf(
		'sendHarnessMessage(pi, instruction, { deliverAs: "steer" })',
	);
	const claim = indexSource.indexOf("sharedState.decisionRuntime?.claim(");
	assert.ok(dispatch !== -1, "the continuation dispatch is missing");
	assert.ok(claim !== -1, "the claim of the dispatch is missing");
	assert.ok(
		claim > dispatch,
		"the claim has to happen after the dispatch of the work",
	);
});

test("a failed dispatch of a decision stays visible", () => {
	const source = around(indexSource, "sharedState.decisionRuntime?.failDispatch(", 0, 200);
	assert.ok(source, "the failed dispatch is not recorded");
	// The failure is recorded before the error leaves the handler: the
	// decision waits for its turn again.
	const failure = indexSource.indexOf(
		"sharedState.decisionRuntime?.failDispatch(",
	);
	const thrown = indexSource.indexOf("throw error;", failure);
	assert.ok(thrown !== -1, "the error of the dispatch is missing");
	assert.ok(
		failure < thrown,
		"the failed dispatch has to be recorded before the error",
	);
});

test("the work acknowledges the dispatch of a decision", () => {
	const handler = indexSource.slice(
		indexSource.indexOf("const result = pqController.detectQuestion("),
	);
	const acknowledged = handler.indexOf("decisionRuntime.acknowledge(");
	const planning = handler.indexOf("decisionRuntime.planOf({");
	assert.ok(acknowledged !== -1, "the acknowledgement of the dispatch is missing");
	assert.ok(planning !== -1, "the message is not planned");
	assert.ok(
		acknowledged < planning,
		"the acknowledgement has to happen before the plan of the next message",
	);
	// The decision that waits for its acknowledgement is the one the
	// runtime names.
	assert.match(handler, /decisionRuntime\.pendingDispatch\(\)/);
});
