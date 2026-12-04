/**
* The ownership of a request.
*
* A request is owned by the session that runs it and by a token that
* belongs to that request alone. The number of the request is a counter
* and it starts again at zero in every process, so it can never own a
* message that waits in the queue of a session.
*
* The suite drives the store of the owner and the tracker of the scope:
* the owner of a session is kept, a session that carries none owns
* nothing of an old request, and an owner that cannot be read is unknown.
*/

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The store of the owner lives in the home directory of the machine. The
// suite names a store of its own, so the store of the machine is never
// touched, whatever else runs in the same process.
const store = mkdtempSync(join(tmpdir(), "intake-owner-"));
process.env.PI_INTAKE_OWNER_DIR = store;

const {
	mintRequestToken,
	ownerFileName,
	ownersDiffer,
	readIntakeOwner,
	writeIntakeOwner,
} = await import("../harness/intake-ownership.ts");
const { RequestScopeTracker } = await import("../harness/jev-request-scope.ts");

test("the token of a request is not the token of another request", () => {
	const first = mintRequestToken(1);
	const second = mintRequestToken(1);
	assert.notEqual(first, second);
	assert.match(first, /^1-/);
});

test("two owners differ when a field that both of them know says so", () => {
	assert.equal(
		ownersDiffer(
			{ session: "a", request: "t", generation: 1 },
			{ session: "b", request: "t", generation: 1 },
		),
		true,
	);
	assert.equal(
		ownersDiffer(
			{ session: "a", request: "t1", generation: 1 },
			{ session: "a", request: "t2", generation: 1 },
		),
		true,
	);
	assert.equal(
		ownersDiffer(
			{ session: "a", request: "t", generation: 1 },
			{ session: "a", request: "t", generation: 2 },
		),
		true,
	);
});

test("an unknown field is not a difference", () => {
	assert.equal(
		ownersDiffer(
			{ session: "a", request: "t", generation: 1 },
			{ session: "a", request: "t" },
		),
		false,
	);
	assert.equal(
		ownersDiffer(
			{ generation: 1 },
			{ session: "a", request: "t", generation: 1 },
		),
		false,
	);
	assert.equal(ownersDiffer({}, {}), false);
});

test("the owner of a session is kept and read back", () => {
	writeIntakeOwner({ session: "session-a", request: "token-a", generation: 3 });
	const owner = readIntakeOwner("session-a");
	assert.equal(owner?.session, "session-a");
	assert.equal(owner?.request, "token-a");
	assert.equal(owner?.generation, 3);
});

test("a session that never carried an owner has none", () => {
	assert.equal(readIntakeOwner("session-unknown"), undefined);
});

test("an owner that cannot be read is unknown", () => {
	mkdirSync(store, { recursive: true });
	writeFileSync(
		join(store, ownerFileName("session-broken")),
		"{ not json",
	);
	assert.equal(readIntakeOwner("session-broken"), undefined);
});

test("the name of the file of an owner is safe", () => {
	assert.equal(ownerFileName("session/with spaces"), "session_with_spaces.json");
});

test("the tracker mints a token per request", () => {
	const tracker = new RequestScopeTracker({ readTodos: async () => [] });
	tracker.begin();
	const first = tracker.request;
	assert.ok(first.length > 0);
	tracker.begin();
	assert.notEqual(tracker.request, first);
});

test("the tracker mints a token when the session changes", () => {
	const tracker = new RequestScopeTracker({ readTodos: async () => [] });
	tracker.begin();
	const first = tracker.request;
	tracker.reset();
	assert.notEqual(tracker.request, first);
});

test("the owner of a request that has not begun is unknown", () => {
	const tracker = new RequestScopeTracker({ readTodos: async () => [] });
	// No request has begun: the tracker carries no token. An unknown token
	// is an unknown owner, not an owner that differs from every other one.
	assert.equal(tracker.owner("session-a").request, undefined);
	tracker.begin();
	assert.ok(tracker.owner("session-a").request);
});

test("the tracker restores the owner of a resumed request", () => {
	const tracker = new RequestScopeTracker({ readTodos: async () => [] });
	tracker.restore({ request: "token-restored", generation: 7 });
	assert.equal(tracker.request, "token-restored");
	assert.equal(tracker.generation, 7);
});
