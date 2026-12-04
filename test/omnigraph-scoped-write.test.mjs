/**
 * Tests for the scoped write of the graph.
 *
 * The write path of the graph is configuration of the operator, and the
 * scope of the identity is checked before a request leaves the process.
 * The tests prove the refusals, the outcomes of the server, the stable
 * idempotency key and the read-back that confirms a revision.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	assertMayWrite,
	draftNamespaceOf,
	OMNIGRAPH_PUBLISHED_NAMESPACE,
	resolveOmnigraphPermissions,
} from "../harness/omnigraph/permissions.ts";
import {
	idempotencyKeyOf,
	loadOmnigraphWritePath,
	omnigraphWriteUrl,
	readBackRevision,
	revisionOf,
	writeRevision,
} from "../harness/omnigraph/write.ts";

/** A home with the key files of the scopes. */
function homeWith(files) {
	const home = mkdtempSync(join(tmpdir(), "omnigraph-write-"));
	const keys = join(home, ".pi-harness-runtime", "keys");
	mkdirSync(keys, { recursive: true });
	for (const [name, value] of Object.entries(files)) {
		writeFileSync(join(keys, name), value);
	}
	return home;
}

/** The identities of a machine with a reader, a writer and a publisher. */
function identities() {
	const home = homeWith({
		"omnigraph-skills-token.txt": "reader-secret",
		"omnigraph-draft-token.txt": "draft-secret",
		"omnigraph-publisher-token.txt": "publisher-secret",
	});
	const permissions = resolveOmnigraphPermissions({
		HOME: home,
	});
	rmSync(home, { recursive: true, force: true });
	return permissions;
}

/** One revision of a draft. */
function revisionRequest(overrides = {}) {
	return {
		skillId: "release-notes",
		namespace: OMNIGRAPH_PUBLISHED_NAMESPACE,
		state: "published",
		title: "Write the release notes",
		summary: "The notes of a release are derived from the real changelog.",
		body: "Read the changelog and derive the notes.",
		provenance: ["event-0001"],
		...overrides,
	};
}

test("the route of the mutation is configuration and never a constant", () => {
	const home = homeWith({ "omnigraph-write-path.txt": "graphs/skills/mutate" });
	assert.equal(
		loadOmnigraphWritePath({ HOME: home }),
		"graphs/skills/mutate",
	);
	assert.equal(
		loadOmnigraphWritePath({
			HOME: home,
			OMNIGRAPH_WRITE_PATH: "graphs/skills/other",
		}),
		"graphs/skills/other",
	);
	rmSync(home, { recursive: true, force: true });
	assert.equal(loadOmnigraphWritePath({ HOME: "/nonexistent" }), undefined);
});

test("a route that leaves the server is refused", () => {
	assert.throws(() => omnigraphWriteUrl("https://graph.invalid", "../admin"));
	assert.throws(() => omnigraphWriteUrl("https://graph.invalid", "a?b=1"));
	assert.throws(() => omnigraphWriteUrl("https://graph.invalid", ""));
	assert.equal(
		omnigraphWriteUrl("https://graph.invalid", "graphs/skills/mutate"),
		"https://graph.invalid/graphs/skills/mutate",
	);
});

test("the reader identity never sends a write", async () => {
	const permissions = identities();
	let called = 0;
	const result = await writeRevision(revisionRequest(), {
		url: "https://graph.invalid",
		graph: "skills",
		writePath: "graphs/skills/mutate",
		identity: permissions.reader,
		fetchImpl: async () => {
			called += 1;
			return new Response("{}", { status: 200 });
		},
	});
	assert.equal(result.outcome, "denied");
	assert.equal(called, 0);
});

test("the draft writer may not write into the published namespace", async () => {
	const permissions = identities();
	const writer = permissions.draftWriter;
	assert.ok(writer);
	let called = 0;
	const result = await writeRevision(
		revisionRequest({ namespace: OMNIGRAPH_PUBLISHED_NAMESPACE }),
		{
			url: "https://graph.invalid",
			graph: "skills",
			writePath: "graphs/skills/mutate",
			identity: writer,
			fetchImpl: async () => {
				called += 1;
				return new Response("{}", { status: 200 });
			},
		},
	);
	assert.equal(result.outcome, "denied");
	assert.equal(called, 0);
});

test("the draft writer writes into its own namespace", async () => {
	const permissions = identities();
	const writer = permissions.draftWriter;
	assert.ok(writer);
	const namespace = draftNamespaceOf(writer);
	let sent = null;
	const result = await writeRevision(revisionRequest({ namespace }), {
		url: "https://graph.invalid",
		graph: "skills",
		writePath: "graphs/skills/mutate",
		identity: writer,
		fetchImpl: async (url, init) => {
			sent = { url, body: JSON.parse(init.body) };
			return new Response(JSON.stringify({ revision: sent.body.revision }), {
				status: 200,
			});
		},
	});
	assert.equal(result.outcome, "written");
	assert.equal(sent.body.namespace, namespace);
	assert.equal(sent.body.state, "draft");
});

test("the outcomes of the server are told apart", async () => {
	const permissions = identities();
	const publisher = permissions.publisher;
	assert.ok(publisher);
	const cases = [
		[409, "conflict"],
		[401, "denied"],
		[403, "denied"],
		[404, "unsupported"],
		[405, "unsupported"],
		[501, "unsupported"],
		[503, "unavailable"],
		[400, "invalid"],
	];
	for (const [status, outcome] of cases) {
		const result = await writeRevision(revisionRequest(), {
			url: "https://graph.invalid",
			graph: "skills",
			writePath: "graphs/skills/mutate",
			identity: publisher,
			fetchImpl: async () => new Response("{}", { status }),
		});
		assert.equal(result.outcome, outcome, `status ${status}`);
	}
});

test("the idempotency key is stable for the same content", () => {
	const request = revisionRequest();
	const revision = revisionOf(request);
	assert.equal(idempotencyKeyOf(request, revision), idempotencyKeyOf(request, revision));
	const other = revisionRequest({ body: "Another body." });
	assert.notEqual(
		idempotencyKeyOf(request, revision),
		idempotencyKeyOf(other, revisionOf(other)),
	);
});

test("the revision is the hash of the content", () => {
	const request = revisionRequest();
	const revision = revisionOf(request);
	assert.equal(revision.length, 64);
	assert.equal(revision, revisionOf(revisionRequest()));
	assert.notEqual(revision, revisionOf(revisionRequest({ body: "Other." })));
});

test("the writes of one skill are serialized", async () => {
	const permissions = identities();
	const publisher = permissions.publisher;
	assert.ok(publisher);
	const order = [];
	let release = null;
	const first = writeRevision(revisionRequest(), {
		url: "https://graph.invalid",
		graph: "skills",
		writePath: "graphs/skills/mutate",
		identity: publisher,
		fetchImpl: async () => {
			order.push("first-start");
			await new Promise((resolve) => {
				release = resolve;
			});
			order.push("first-end");
			return new Response("{}", { status: 200 });
		},
	});
	const second = writeRevision(revisionRequest({ title: "Other" }), {
		url: "https://graph.invalid",
		graph: "skills",
		writePath: "graphs/skills/mutate",
		identity: publisher,
		fetchImpl: async () => {
			order.push("second-start");
			return new Response("{}", { status: 200 });
		},
	});
	await new Promise((resolve) => setTimeout(resolve, 10));
	assert.deepEqual(order, ["first-start"]);
	release();
	await first;
	await second;
	assert.deepEqual(order, ["first-start", "first-end", "second-start"]);
});

test("the read-back confirms the revision and reports a mismatch", async () => {
	const permissions = identities();
	const publisher = permissions.publisher;
	assert.ok(publisher);
	const revision = revisionOf(revisionRequest());
	const confirmed = await readBackRevision({
		url: "https://graph.invalid",
		graph: "skills",
		identity: publisher,
		skillId: "release-notes",
		namespace: OMNIGRAPH_PUBLISHED_NAMESPACE,
		revision,
		fetchImpl: async () =>
			new Response(
				JSON.stringify({ columns: ["revision"], rows: [[revision]] }),
				{ status: 200 },
			),
	});
	assert.equal(confirmed.confirmed, true);
	const mismatch = await readBackRevision({
		url: "https://graph.invalid",
		graph: "skills",
		identity: publisher,
		skillId: "release-notes",
		namespace: OMNIGRAPH_PUBLISHED_NAMESPACE,
		revision,
		fetchImpl: async () =>
			new Response(
				JSON.stringify({ columns: ["revision"], rows: [["other"]] }),
				{ status: 200 },
			),
	});
	assert.equal(mismatch.confirmed, false);
});

test("the scope of the identity is checked before the request", () => {
	const permissions = identities();
	const reader = permissions.reader;
	assert.ok(reader);
	assert.throws(() =>
		assertMayWrite(reader, OMNIGRAPH_PUBLISHED_NAMESPACE),
	);
});
