/**
 * The wiring of the lifecycle of the plan handoff.
 *
 * A reload re-evaluates the module of the extension and emits its
 * session_start before the asynchronous initializer of the extension is
 * done. A lifecycle that is registered by that initializer therefore loses
 * the registration of the instance: the session runs, and the sender finds
 * no recipient for a plan.
 *
 * The lifecycle is bound with the extension, before the first await of the
 * default export, so the handler of the session exists when Pi emits the
 * session that starts.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const indexSource = readFileSync(join(here, "..", "index.ts"), "utf8");

/** The source of the default export of the extension. */
const defaultExport = indexSource.slice(indexSource.indexOf("export default async function"));

/** The source around a place, with a window before and after it. */
function around(needle, before = 0, after = 1200) {
	const at = indexSource.indexOf(needle);
	if (at === -1) return "";
	return indexSource.slice(Math.max(0, at - before), at + after);
}

/**
 * The body of a function, from its signature to the brace that closes it.
 *
 * A window of a fixed size is not enough: the owner of the lifecycle is a
 * long function, and a window that stops in the middle of it hides the
 * statements that come after.
 */
function functionBody(signature) {
	const at = indexSource.indexOf(signature);
	if (at === -1) return "";
	const open = indexSource.indexOf("{", at);
	let depth = 0;
	for (let i = open; i < indexSource.length; i++) {
		const char = indexSource[i];
		if (char === "{") depth++;
		else if (char === "}") {
			depth--;
			if (depth === 0) return indexSource.slice(at, i + 1);
		}
	}
	return "";
}

test("the lifecycle of the plan handoff is bound with the extension", () => {
	assert.match(
		indexSource,
		/function bindPlanHandoffLifecycle\(pi: ExtensionAPI\): void \{/,
		"the binding exists",
	);
	// The handlers of the binding live in the body of the binding: a
	// handler that waits elsewhere does not bind the lifecycle in time,
	// and a search over the whole file accepts the handler of the
	// initializer in the place of the handler of the binding.
	const binding = functionBody(
		"function bindPlanHandoffLifecycle(pi: ExtensionAPI): void {",
	);
	assert.ok(binding, "the body of the binding exists");
	assert.match(
		binding,
		/pi\.on\("session_start",[\s\S]{0,200}?startPlanHandoffLifecycle\(pi, ctx\)/,
		"the binding listens to the session that starts",
	);
	assert.match(
		binding,
		/pi\.on\("session_shutdown",[\s\S]{0,200}?stopPlanHandoffLifecycle\(\)/,
		"the binding listens to the session that ends",
	);
});

test("the binding happens before the first await of the default export", () => {
	const body = defaultExport.split("\n");
	const bindingLine = body.findIndex((line) => line.includes("bindPlanHandoffLifecycle(pi);"));
	assert.notEqual(bindingLine, -1, "the default export binds the lifecycle");
	// The first await of the body of the default export, at the level of the
	// body itself: an await inside a callback of a tool is not an await of
	// the body. The lines are compared with the lines, never a character
	// offset with a line number.
	let firstAwait = -1;
	for (const [offset, line] of body.entries()) {
		if (!/^\tawait |^\tconst .* = await |^\tlet .* = await /.test(line)) continue;
		firstAwait = offset;
		break;
	}
	assert.notEqual(firstAwait, -1, "the default export awaits something");
	assert.ok(
		bindingLine < firstAwait,
		"the lifecycle is bound before the body awaits, so the handler of the session exists when Pi emits it",
	);
});

test("the lifecycle is bound only once per activation", () => {
	assert.match(
		indexSource,
		/let planHandoffLifecycleBound = false;/,
		"the owner of the binding remembers that it ran",
	);
	const binding = around("function bindPlanHandoffLifecycle(pi: ExtensionAPI): void {", 0, 400);
	assert.match(
		binding,
		/if \(planHandoffLifecycleBound\) return;/,
		"a second binding does not register a second handler",
	);
});

test("the initializer does not own a second registration", () => {
	// One call site of the registration: the owner of the lifecycle. The
	// initializer delegates to it, it does not register an agent of its own.
	// The import carries no parenthesis, so only the call counts.
	const calls = indexSource.match(/startPlanHandoffRegistration\(/g) ?? [];
	assert.equal(calls.length, 1, "the registration has exactly one call site");
	assert.match(
		indexSource,
		/startPlanHandoffLifecycle\(pi, ctx\);/,
		"the initializer delegates to the owner of the lifecycle",
	);
});

test("the owner of the lifecycle starts the registration and the receiver", () => {
	const owner = functionBody("function startPlanHandoffLifecycle(");
	assert.ok(owner, "the owner of the lifecycle exists");
	assert.match(
		owner,
		/planHandoffAgent = startPlanHandoffRegistration\(\{/,
		"the instance registers itself",
	);
	assert.match(
		owner,
		/planReceiver = startPlanReceiver\(\{/,
		"the instance reads its own mailbox",
	);
	assert.match(
		owner,
		/planReceiver\.start\(\);/,
		"the receiver runs",
	);
});

test("the owner of the lifecycle claims the session before the lease", () => {
	const owner = functionBody("function startPlanHandoffLifecycle(");
	const ownerOfSession = owner.indexOf("activeSessionId = sessionId;");
	const registration = owner.indexOf("startPlanHandoffRegistration({");
	assert.notEqual(ownerOfSession, -1, "the owner of the session is known");
	assert.notEqual(registration, -1, "the instance registers itself");
	assert.ok(
		ownerOfSession < registration,
		"the owner of the session is known before the registration, so the lease of a handoff belongs to this session",
	);
});

test("a session that starts twice keeps one registration", () => {
	const owner = functionBody("function startPlanHandoffLifecycle(");
	assert.match(
		owner,
		/if \(planHandoffSessionId === sessionId && planHandoffAgent && planReceiver\) \{[\s\S]{0,80}?return;/,
		"a second start of the same session does not register a second agent",
	);
	assert.match(
		owner,
		/stopPlanHandoffLifecycle\(\);/,
		"the registration of the previous session leaves the store of the agents",
	);
});

test("the session that ends removes the instance from the store of the agents", () => {
	const owner = functionBody("function stopPlanHandoffLifecycle(");
	assert.ok(owner, "the owner of the stop exists");
	assert.match(
		owner,
		/planHandoffAgent\.stop\(\);[\s\S]{0,120}?planHandoffAgent = null;/,
		"the registration stops and is cleared",
	);
	assert.match(
		owner,
		/planReceiver\.stop\(\);[\s\S]{0,120}?planReceiver = null;/,
		"the receiver stops and is cleared",
	);
});
