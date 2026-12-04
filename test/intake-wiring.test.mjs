/**
 * The wiring of the capture of the work of a request.
 *
 * The behaviour of the pieces is tested in their own suites: the coverage
 * of the request in the package, the boundary of the capture in the seam
 * of the harness.
 *
 * This suite checks that the harness wires them the way the contract of
 * the repair asks:
 *
 * - the identity of the request is captured with the scheduling and is
 *   revalidated before the capture is sent,
 * - the advisory travels as a custom message of the session: it does not
 *   enter the editable input of the owner and it starts no turn of its own,
 * - the coverage of the request is read through the scope of the request,
 *   so a completed item of an earlier request cannot silence it,
 * - the editable input of the owner is never touched.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { sendIntakeAdvisory } from "../harness/intake-capture.ts";

const indexSource = readFileSync(new URL("../index.ts", import.meta.url), "utf8");

/** A host of the session that records what it received. */
function hostWith() {
	const sent = { messages: [], userMessages: [] };
	return {
		sent,
		sendUserMessage(content) {
			sent.userMessages.push(content);
		},
		sendMessage(message, options) {
			sent.messages.push({ message, options });
		},
	};
}

test("the advisory is a custom message of the session", async () => {
	const host = hostWith();
	await sendIntakeAdvisory(host, "Record the work of this request.", {
		customType: "harness:task-capture",
	});
	assert.equal(host.sent.messages.length, 1);
	assert.equal(host.sent.userMessages.length, 0);
	const { message } = host.sent.messages[0];
	assert.equal(message.customType, "harness:task-capture");
	assert.equal(message.content, "Record the work of this request.");
	assert.equal(message.display, false);
});

test("the advisory starts no turn of its own", async () => {
	const host = hostWith();
	await sendIntakeAdvisory(host, "Record the work of this request.");
	const { options } = host.sent.messages[0];
	// The advisory waits for the next turn: an internal instruction must
	// never start a turn, and it must never steer the turn that runs.
	assert.equal(options.deliverAs, "nextTurn");
	assert.equal(options.triggerTurn, undefined);
});

test("the advisory carries the identity of the request", async () => {
	const host = hostWith();
	await sendIntakeAdvisory(host, "Record the work of this request.", {
		details: { generation: 7 },
	});
	const { message } = host.sent.messages[0];
	assert.deepEqual(message.details, { generation: 7 });
});

test("the advisory notes its own origin", async () => {
	const host = hostWith();
	const noted = [];
	await sendIntakeAdvisory(host, "Record the work of this request.", {
		note: (text) => noted.push(text),
	});
	assert.deepEqual(noted, ["Record the work of this request."]);
});

test("the runtime sends the advisory of the capture as a custom message", () => {
	assert.match(indexSource, /await sendIntakeAdvisory\(/);
	// The advisory of the capture is not a request of the human: it must
	// not travel through the path of the user messages.
	assert.doesNotMatch(
		indexSource,
		/sendHarnessMessage\(\s*pi,\s*handoff/,
		"the advisory of the capture is not a user message",
	);
});

test("the runtime captures the identity of the request with the scheduling", () => {
	assert.match(
		indexSource,
		/const capturedIdentity = identityOfRequest\(\);[\s\S]{0,400}?setTimeout\(/,
		"the identity of the request is captured before the judge thinks",
	);
	assert.match(
		indexSource,
		/identity: capturedIdentity,[\s\S]{0,200}?currentIdentity: identityOfRequest,/,
		"the capture compares the captured identity with the running one",
	);
});

test("the runtime judges the request through the seam of the capture", () => {
	assert.match(indexSource, /await captureRequestWork\(\{/);
	assert.doesNotMatch(
		indexSource,
		/intake\.evaluateWithTodos\(/,
		"the runtime does not judge the request by itself",
	);
});

test("the runtime reads the coverage of the request through its scope", () => {
	assert.match(
		indexSource,
		/const reader = sharedState\.todoScopeReader;/,
		"the coverage of the request is read through the scope of the request",
	);
	assert.match(
		indexSource,
		/uncoveredSteps\(steps, list, \{ scope: list \}\)/,
		"the list of the request is the scope that the matcher trusts",
	);
});

test("the editable input of the owner is never touched", () => {
	assert.doesNotMatch(indexSource, /setEditorText/);
	assert.doesNotMatch(indexSource, /pasteToEditor/);
});


test("the runtime stamps the advisory with the request that was captured", () => {
	assert.match(
		indexSource,
		/options\?\.generation\s*\?\?\s*requestScopeTracker\.generation/,
		"the advisory carries the generation of the captured request",
	);
});

test("the runtime removes an obsolete advisory before the provider is called", () => {
	assert.match(indexSource, /filterObsoleteIntakeAdvisories\(/);
	assert.match(
		indexSource,
		/recorded\.messages as typeof quarantined/,
		"the messages of the run carry no obsolete advisory",
	);
});
test("the runtime filters the advisories with the owner of the request", () => {
	assert.match(
		indexSource,
		/filterObsoleteIntakeAdvisories\(\s*quarantined,\s*currentIntakeOwner\(\)/,
		"the filter compares the owner of the request, not its number alone",
	);
	assert.doesNotMatch(
		indexSource,
		/filterObsoleteIntakeAdvisories\(\s*quarantined,\s*requestScopeTracker\.generation/,
		"the number of the request alone cannot own an advisory",
	);
});

test("the runtime removes an advisory whose work is recorded", () => {
	assert.match(indexSource, /await dropRecordedIntakeAdvisories\(/);
	assert.match(
		indexSource,
		/uncoveredSteps\(steps, list, \{ scope: list \}\)\.length === 0/,
		"the boundary reads the scoped list of the request",
	);
});

test("the runtime keeps the owner of the request with the session", () => {
	assert.match(indexSource, /writeIntakeOwner\(/);
	assert.match(indexSource, /readIntakeOwner\(/);
	assert.match(
		indexSource,
		/requestScopeTracker\.restore\(restoredOwner\)/,
		"a resumed session restores the owner of the request that was running",
	);
});

test("the advisory carries the token of the request", () => {
	assert.match(
		indexSource,
		/options\?\.request\s*\?\?\s*requestScopeTracker\.request/,
		"the advisory carries the token of the captured request",
	);
});
