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
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const indexSource = readFileSync(join(root, "index.ts"), "utf8");

/** The source of the default export of the extension. */
const defaultExport = indexSource.slice(indexSource.indexOf("export default async function"));

/**
 * The body of a handler, from its marker to the brace that closes it.
 *
 * A window of a fixed size is not enough: the handler of the session that
 * starts carries the capture of the scope and the start of the lifecycle.
 */
function handlerBodyOf(source, marker) {
	const start = source.indexOf(marker);
	if (start === -1) return "";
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
 * The sources of the repository that can name the registration.
 *
 * The registration of an instance has one owner, so a source that names it
 * besides its own module and the file that calls it is a second
 * registration site.
 */
function collectSources() {
	const sources = { "index.ts": indexSource };
	const walk = (directory, prefix, depth) => {
		for (const entry of readdirSync(directory, { withFileTypes: true })) {
			if (entry.name === "node_modules" || entry.name === "dist") continue;
			const path = join(directory, entry.name);
			const name = prefix ? `${prefix}/${entry.name}` : entry.name;
			if (entry.isDirectory()) {
				if (depth > 0) walk(path, name, depth - 1);
				continue;
			}
			if (!entry.name.endsWith(".ts")) continue;
			sources[name] = readFileSync(path, "utf8");
		}
	};
	walk(join(root, "harness"), "harness", 2);
	walk(join(root, "packages", "plan-handoff", "src"), "packages/plan-handoff/src", 0);
	return sources;
}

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
		/pi\.on\("session_start"/,
		"the binding listens to the session that starts",
	);
	assert.match(
		binding,
		/pi\.on\("session_shutdown",[\s\S]{0,200}?stopPlanHandoffLifecycle\(\)/,
		"the binding listens to the session that ends",
	);
});

test("the binding captures the scope of the session before the lifecycle starts", () => {
	// The scope of a session belongs to the module: a reload emits the
	// session that starts before the initializer of the extension is done,
	// so a binding that only starts the lifecycle leaves the session with
	// the scope of the session before it.
	const binding = functionBody(
		"function bindPlanHandoffLifecycle(pi: ExtensionAPI): void {",
	);
	assert.ok(binding, "the body of the binding exists");
	const handler = handlerBodyOf(binding, 'pi.on("session_start"');
	assert.ok(handler, "the handler of the session that starts exists");
	const capture = handler.indexOf("captureSessionScope(ctx, sessionId)");
	const lifecycle = handler.indexOf("startPlanHandoffLifecycle(pi, ctx)");
	assert.notEqual(capture, -1, "the binding captures the scope of the session");
	assert.notEqual(lifecycle, -1, "the binding starts the lifecycle");
	assert.ok(
		capture < lifecycle,
		"the scope of the session is captured before the lifecycle starts, so the lifecycle belongs to the session it captured",
	);
});

test("the capture of the scope keeps the order of the startup", () => {
	const capture = functionBody("function captureSessionScope(");
	assert.ok(capture, "the owner of the scope exists");
	const order = [
		"activeExtensionContext = ctx;",
		'endWaitOfSession?.("session-switched");',
		"_piSessionId = sessionId;",
		"activeSessionId = sessionId;",
		"readIntakeOwner(sessionId)",
		"requestScopeTracker.restore(restoredOwner);",
		"requestScopeTracker.reset();",
	];
	let previous = -1;
	for (const step of order) {
		const at = capture.indexOf(step);
		assert.notEqual(at, -1, `the capture of the scope runs ${step}`);
		assert.ok(
			at > previous,
			`the capture of the scope runs ${step} after the step before it`,
		);
		previous = at;
	}
});

test("the owner of the lifecycle keeps the order of the startup", () => {
	const owner = functionBody("function startPlanHandoffLifecycle(");
	assert.ok(owner, "the owner of the lifecycle exists");
	const order = [
		"stopPlanHandoffLifecycle();",
		"startExplorationGuard(sessionId);",
		"startPlanHandoffRegistration({",
		"startPlanReceiver({",
		"planReceiver.start();",
	];
	let previous = -1;
	for (const step of order) {
		const at = owner.indexOf(step);
		assert.notEqual(at, -1, `the owner of the lifecycle runs ${step}`);
		assert.ok(
			at > previous,
			`the owner of the lifecycle runs ${step} after the step before it`,
		);
		previous = at;
	}
});

test("the initializer captures the scope with the owner of the module", () => {
	// The initializer and the binding capture the scope of a session with
	// the same owner, so a session that starts twice keeps one scope and a
	// reload that misses the initializer still runs in the scope of the
	// session that starts.
	const initializer = functionBody("async function initAutoContinue(");
	assert.ok(initializer, "the initializer exists");
	assert.match(
		initializer,
		/captureSessionScope\(ctx, sessionId\);/,
		"the initializer captures the scope with the owner of the module",
	);
	// The capture of the scope belongs to the module, so the binding and
	// the initializer share it.
	const capture = functionBody("function captureSessionScope(");
	assert.ok(capture, "the owner of the scope exists");
	assert.match(
		capture,
		/activeExtensionContext = ctx;/,
		"the scope carries the context of the session",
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
	// The call belongs to the owner of the lifecycle, so a registration that
	// moves out of the owner is caught and not only a registration that is
	// added.
	const owner = functionBody("function startPlanHandoffLifecycle(");
	assert.ok(owner, "the owner of the lifecycle exists");
	assert.match(
		owner,
		/startPlanHandoffRegistration\(/,
		"the owner of the lifecycle registers the instance",
	);
	// No other source of the repository registers an instance: the name of
	// the registration belongs to its own module and to the file that calls
	// it, so a second registration site is named.
	const sources = collectSources();
	const callers = Object.entries(sources)
		.filter(([, source]) => source.includes("startPlanHandoffRegistration"))
		.map(([path]) => path)
		.sort();
	assert.deepEqual(
		callers,
		["harness/plan-handoff-registration.ts", "index.ts"],
		"only the module of the registration and the file that calls it name the registration",
	);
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
