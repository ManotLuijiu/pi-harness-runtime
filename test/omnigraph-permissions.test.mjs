/**
 * Tests for the separated permissions of the graph.
 *
 * The graph is read and written with three identities that never share
 * one credential. The tests prove the isolation of the scopes: the
 * reader cannot mutate, the draft writer is confined to its own
 * namespace, the publisher promotes and does not author, and the
 * credential of the reader is never reused for another scope.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	assertMayWrite,
	draftNamespaceOf,
	loadScopedToken,
	mayMutate,
	OMNIGRAPH_PUBLISHED_NAMESPACE,
	resolveOmnigraphPermissions,
	writableNamespaceOf,
	OmnigraphScopeError,
} from "../harness/omnigraph/permissions.ts";

/** A home with the key files of the scopes. */
function homeWith(files) {
	const home = mkdtempSync(join(tmpdir(), "omnigraph-permissions-"));
	const keys = join(home, ".pi-harness-runtime", "keys");
	mkdirSync(keys, { recursive: true });
	for (const [name, value] of Object.entries(files)) {
		writeFileSync(join(keys, name), value);
	}
	return home;
}

test("the three scopes are resolved from their own key files", () => {
	const home = homeWith({
		"omnigraph-skills-token.txt": "reader-secret",
		"omnigraph-draft-token.txt": "draft-secret",
		"omnigraph-publisher-token.txt": "publisher-secret",
	});
	const permissions = resolveOmnigraphPermissions({ HOME: home });
	assert.equal(permissions.reader?.scope, "read");
	assert.equal(permissions.draftWriter?.scope, "draft");
	assert.equal(permissions.publisher?.scope, "publish");
	assert.equal(permissions.reader?.token, "reader-secret");
	assert.equal(permissions.draftWriter?.token, "draft-secret");
	assert.equal(permissions.publisher?.token, "publisher-secret");
	rmSync(home, { recursive: true, force: true });
});

test("the credential of the reader is never reused for another scope", () => {
	const home = homeWith({ "omnigraph-skills-token.txt": "reader-secret" });
	const permissions = resolveOmnigraphPermissions({ HOME: home });
	assert.ok(permissions.reader);
	assert.equal(permissions.draftWriter, undefined);
	assert.equal(permissions.publisher, undefined);
	rmSync(home, { recursive: true, force: true });
});

test("the environment wins over the key file", () => {
	const home = homeWith({ "omnigraph-draft-token.txt": "from-file" });
	const token = loadScopedToken("draft", {
		HOME: home,
		OMNIGRAPH_DRAFT_TOKEN: "from-env",
	});
	assert.equal(token, "from-env");
	rmSync(home, { recursive: true, force: true });
});

test("a missing file leaves the scope absent", () => {
	const home = homeWith({});
	assert.equal(loadScopedToken("publish", { HOME: home }), undefined);
	rmSync(home, { recursive: true, force: true });
});

test("the identity of a scope is the hash and not the credential", () => {
	const home = homeWith({ "omnigraph-skills-token.txt": "reader-secret" });
	const permissions = resolveOmnigraphPermissions({ HOME: home });
	assert.ok(permissions.reader);
	assert.ok(!permissions.reader.identity.includes("reader-secret"));
	assert.equal(permissions.reader.identity.length, 16);
	rmSync(home, { recursive: true, force: true });
});

test("the reader identity may not mutate", () => {
	const home = homeWith({ "omnigraph-skills-token.txt": "reader-secret" });
	const permissions = resolveOmnigraphPermissions({ HOME: home });
	const reader = permissions.reader;
	assert.ok(reader);
	assert.equal(mayMutate(reader), false);
	assert.throws(
		() => assertMayWrite(reader, OMNIGRAPH_PUBLISHED_NAMESPACE),
		OmnigraphScopeError,
	);
	rmSync(home, { recursive: true, force: true });
});

test("the draft writer is confined to its own namespace", () => {
	const home = homeWith({
		"omnigraph-skills-token.txt": "reader-secret",
		"omnigraph-draft-token.txt": "draft-secret",
	});
	const permissions = resolveOmnigraphPermissions({ HOME: home });
	const writer = permissions.draftWriter;
	assert.ok(writer);
	const own = draftNamespaceOf(writer);
	assert.ok(own.startsWith("drafts/"));
	assert.equal(writableNamespaceOf(writer), own);
	assert.throws(() => assertMayWrite(writer, OMNIGRAPH_PUBLISHED_NAMESPACE));
	assert.doesNotThrow(() => assertMayWrite(writer, own));
	rmSync(home, { recursive: true, force: true });
});

test("the publisher promotes and does not author", () => {
	const home = homeWith({ "omnigraph-publisher-token.txt": "publisher-secret" });
	const permissions = resolveOmnigraphPermissions({ HOME: home });
	const publisher = permissions.publisher;
	assert.ok(publisher);
	assert.equal(writableNamespaceOf(publisher), OMNIGRAPH_PUBLISHED_NAMESPACE);
	assert.throws(() => draftNamespaceOf(publisher), OmnigraphScopeError);
	rmSync(home, { recursive: true, force: true });
});

test("two draft writers never share a namespace", () => {
	const first = homeWith({ "omnigraph-draft-token.txt": "draft-one" });
	const second = homeWith({ "omnigraph-draft-token.txt": "draft-two" });
	const one = resolveOmnigraphPermissions({ HOME: first }).draftWriter;
	const two = resolveOmnigraphPermissions({ HOME: second }).draftWriter;
	assert.ok(one);
	assert.ok(two);
	assert.notEqual(draftNamespaceOf(one), draftNamespaceOf(two));
	rmSync(first, { recursive: true, force: true });
	rmSync(second, { recursive: true, force: true });
});
