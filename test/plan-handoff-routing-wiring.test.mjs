/**
 * The wiring of the plan handoff.
 *
 * The behaviour of the pieces is tested in their own suites: the routing of
 * a plan, the registration of an instance, the selection of a recipient and
 * the receiver of the mailbox.
 *
 * This suite checks that the harness wires them the way the contract of the
 * handoff asks:
 *
 * - the receiver of the mailbox belongs to the session,
 * - the receiver starts with the registration and stops with the session,
 * - only the instance that was selected executes the plan,
 * - the instance that watched the plan never executes the plan of another
 *   instance.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const indexSource = readFileSync(new URL("../index.ts", import.meta.url), "utf8");
const receiverSource = readFileSync(
	new URL("../harness/plan-handoff-receiver.ts", import.meta.url),
	"utf8",
);
const bridgeSource = readFileSync(
	new URL("../harness/plan-handoff-bridge.ts", import.meta.url),
	"utf8",
);
const statusSource = readFileSync(
	new URL("../harness/plan-handoff-status.ts", import.meta.url),
	"utf8",
);

/**
 * The body of a function of the harness, from its name to the next function
 * that follows it.
 */
function bodyOf(source, marker, length = 4000) {
	const start = source.indexOf(marker);
	assert.ok(start >= 0, `the marker is in the source: ${marker}`);
	return source.slice(start, start + length);
}

/**
 * The body of a function of the source, from its signature to the brace
 * that closes it.
 *
 * A window of a fixed size is not enough: the window of the binding of the
 * lifecycle reaches the function that follows it, and that function calls
 * the owner of the stop itself, so the window would accept a shutdown
 * that the binding does not own.
 */
function functionBodyOf(source, marker) {
	const start = source.indexOf(marker);
	assert.ok(start >= 0, `the marker is in the source: ${marker}`);
	const open = source.indexOf("{", start);
	let depth = 0;
	for (let i = open; i < source.length; i++) {
		const char = source[i];
		if (char === "{") depth++;
		else if (char === "}") {
			depth--;
			if (depth === 0) return source.slice(start, i + 1);
		}
	}
	return "";
}

/**
 * A predicate of the harness, flattened so that the line breaks of the
 * source do not matter.
 */
function predicateOf(source, marker, length = 200) {
	return bodyOf(source, marker, length).replace(/\s+/g, " ");
}

/**
 * The manual mode a predicate reads, and the sender it requires.
 *
 * The value names the variable and the sender of the handoff, so that two
 * predicates of the same rule can be compared with each other.
 */
function manualRuleOf(flattened) {
	const variable = flattened.match(/process\.env\.([A-Z_]+) === "true"/);
	const sender = flattened.match(/([A-Za-z]+)\.sender\.agentId === "([^"]+)"/);
	if (!variable || !sender) return undefined;
	return { variable: variable[1], sender: sender[2] };
}

test("the receiver of the mailbox belongs to the session", () => {
	assert.ok(indexSource.includes("startPlanReceiver("));
	assert.ok(indexSource.includes("planHandoffAgent.registration"));
	assert.ok(indexSource.includes("planReceiver.start()"));
});

test("the receiver starts with the registration and stops with the session", () => {
	const startIndex = indexSource.indexOf("startPlanReceiver({");
	const registrationIndex = indexSource.indexOf(
		"planHandoffAgent = startPlanHandoffRegistration({",
	);
	assert.ok(registrationIndex >= 0, "the instance registers itself");
	assert.ok(
		startIndex > registrationIndex,
		"the receiver starts after the registration",
	);

	// The owner of the lifecycle stops the receiver when the session ends,
	// and the owner is called by the shutdown of the session.
	const owner = bodyOf(indexSource, "function stopPlanHandoffLifecycle(");
	assert.ok(owner, "the owner of the stop exists");
	assert.ok(
		owner.includes("planReceiver.stop()"),
		"the receiver stops with the session",
	);
	// The shutdown that stops the lifecycle belongs to the binding of the
	// lifecycle: a search over the whole file accepts the shutdown of the
	// initializer in its place, and the binding is the one that runs when
	// the session is replaced before the initializer is done.
	const binding = functionBodyOf(
		indexSource,
		"function bindPlanHandoffLifecycle(pi: ExtensionAPI): void {",
	);
	assert.ok(binding, "the body of the binding exists");
	assert.ok(
		binding.includes('pi.on("session_shutdown"'),
		"the binding listens to the session that ends",
	);
	assert.ok(
		binding.includes("stopPlanHandoffLifecycle();"),
		"the shutdown of the session stops the lifecycle of the handoff",
	);
});

test("only the instance that was selected executes the plan", () => {
	const trigger = bodyOf(indexSource, "async function triggerPiForPlan");
	// The plan is executed by the recipient of the routing, and the local
	// session only acts when it is that recipient.
	assert.ok(trigger.includes("isLocalPlanRecipient(routedRecipient)"));
	assert.ok(trigger.includes("await planReceiver?.poll()"));
});

test("the identity of the recipient is the runtime identity", () => {
	const guard = bodyOf(indexSource, "function isLocalPlanRecipient");
	assert.ok(guard.includes("recipient.agentId === planReceiver.agentId"));
	assert.ok(guard.includes("recipient.sessionId === planReceiver.sessionId"));
	assert.ok(guard.includes("recipient.generation === planReceiver.generation"));
});

test("the watcher never executes the plan of another instance", () => {
	const trigger = bodyOf(indexSource, "async function triggerPiForPlan");
	// The local session sends the plan itself only in the path without a
	// routing, where there is no recipient to choose.
	const fallback = trigger.indexOf("sendHarnessMessage(pi, triggerMsg");
	const guard = trigger.indexOf("isLocalPlanRecipient(routedRecipient)");
	assert.ok(fallback >= 0, "the path without a routing sends the plan");
	assert.ok(fallback < guard, "the fallback is the path without a recipient");
	// After the decision the plan only rides on the receiver of this
	// instance.
	const after = trigger.slice(guard);
	assert.ok(
		!after.includes("sendHarnessMessage("),
		"the plan of another instance is never sent",
	);
	assert.ok(after.includes("await planReceiver?.poll()"));
});

test("the receiver hands the plan over and acknowledges it", () => {
	assert.ok(receiverSource.includes("bridge.claim("));
	assert.ok(receiverSource.includes("bridge.acknowledge("));
	// The delivery is awaited: a plan that was not handed over stays
	// claimed and is delivered again in the next round. The wait is
	// bounded, so a delivery that never settles does not keep the mailbox.
	assert.ok(
		receiverSource.includes(
			"options.deliver(withArtifactSource(message, artifact))",
		),
	);
	assert.ok(receiverSource.includes("await withTimeout("));
});

test("a plan that the human holds is never claimed", () => {
	// The hold of the message wins over the environment of the receiver,
	// so a plan that the human holds is never claimed.
	assert.ok(receiverSource.includes("isMessageHeld(message, options.hold)"));
});

test("the manual mode holds the handoffs of Codex", () => {
	// The receiver holds a plan while the manual mode is on and the sender
	// is Codex: the plan waits in the mailbox instead of being handed
	// over.
	const hold = predicateOf(indexSource, "hold: (message) =>");
	const rule = manualRuleOf(hold);
	assert.ok(rule, `the hold of the receiver reads no manual mode: ${hold}`);
	assert.equal(rule.variable, "CODEX_MANUAL_MODE");
	assert.equal(rule.sender, "codex");
});

test("the status and the receiver agree on the manual mode", () => {
	// The status names a held plan with the same rule the receiver uses:
	// the row of the session and the receiver never disagree about which
	// handoff waits for the human.
	const hold = manualRuleOf(predicateOf(indexSource, "hold: (message) =>"));
	const held = manualRuleOf(predicateOf(indexSource, "held: (candidate) =>"));
	assert.ok(hold, "the hold of the receiver reads no manual mode");
	assert.ok(held, "the held predicate of the status reads no manual mode");
	assert.equal(held.variable, hold.variable);
	assert.equal(held.sender, hold.sender);
});

test("the publication and the receiver agree on the manual mode", () => {
	// The hold of the publication uses the same rule as the receiver: a
	// plan that was published under the manual mode waits even when the
	// receiver of the instance comes up with the manual mode off.
	const hold = manualRuleOf(predicateOf(indexSource, "hold: (message) =>"));
	const published = manualRuleOf(
		predicateOf(bridgeSource, "export function isHeldByTheHuman", 400),
	);
	assert.ok(hold, "the hold of the receiver reads no manual mode");
	assert.ok(
		published,
		"the hold of the publication reads no manual mode",
	);
	assert.equal(published.variable, hold.variable);
	assert.equal(published.sender, hold.sender);
});

test("the receiver and the status read the hold of the message", () => {
	// The hold of the message wins over the environment of the reader:
	// the receiver and the status never disagree about a handoff that
	// waits for the human.
	assert.ok(
		receiverSource.includes("isMessageHeld(message, options.hold)"),
		"the receiver does not read the hold of the message",
	);
	assert.ok(
		statusSource.includes("isMessageHeld(message, options.held)"),
		"the status does not read the hold of the message",
	);
});
