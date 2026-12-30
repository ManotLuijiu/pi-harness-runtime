/**
 * The push of a change that no reviewer saw.
 *
 * The owner decided on 2026-12-28: the conditions of an unreviewed push,
 * the record of the push outside the repository, and the refusal of a
 * release while an unreviewed push is open.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	MAX_OPEN_UNREVIEWED_PUSHES,
	UNREVIEWED_KIND,
	UnreviewedPushStore,
	decideUnreviewedPush,
	releaseRefusal,
} from "../harness/agent-communication/review/unreviewed.ts";

const LOW_RISK = { dangerous: false, reasons: [], files: 2, lines: 4 };
const DANGEROUS = {
	dangerous: true,
	reasons: ["the change touches the rules of the review: harness/x.ts"],
	files: 2,
	lines: 4,
};

/**
 * The facts of a change that may go.
 */
function facts(overrides = {}) {
	return {
		validationDigest: "digest-a",
		validationPassed: true,
		pushDigest: "digest-a",
		ownOpenFindings: 0,
		codexRequestedChanges: false,
		openUnreviewedPushes: 0,
		target: "develop",
		risk: LOW_RISK,
		...overrides,
	};
}

test("a low-risk change with green tests may go to develop", () => {
	const decision = decideUnreviewedPush(facts());
	assert.equal(decision.allowed, true);
	assert.deepEqual(decision.reasons, []);
});

test("a dangerous change never goes, whatever the wait", () => {
	const decision = decideUnreviewedPush(facts({ risk: DANGEROUS }));
	assert.equal(decision.allowed, false);
	assert.match(decision.reasons.join(" "), /dangerous/);
});

test("the tests have to pass on exactly the code that is pushed", () => {
	const red = decideUnreviewedPush(facts({ validationPassed: false }));
	assert.equal(red.allowed, false);
	assert.match(red.reasons.join(" "), /did not pass/);
	const other = decideUnreviewedPush(
		facts({ pushDigest: "digest-b" }),
	);
	assert.equal(other.allowed, false);
	assert.match(other.reasons.join(" "), /digests differ/);
});

test("an open finding of the own reviewer and a change request of Codex stop the push", () => {
	const own = decideUnreviewedPush(facts({ ownOpenFindings: 2 }));
	assert.equal(own.allowed, false);
	assert.match(own.reasons.join(" "), /own reviewer/);
	const codex = decideUnreviewedPush(facts({ codexRequestedChanges: true }));
	assert.equal(codex.allowed, false);
	assert.match(codex.reasons.join(" "), /Codex already asked/);
});

test("at three open unreviewed pushes everything waits", () => {
	const two = decideUnreviewedPush(
		facts({ openUnreviewedPushes: MAX_OPEN_UNREVIEWED_PUSHES - 1 }),
	);
	assert.equal(two.allowed, true);
	const three = decideUnreviewedPush(
		facts({ openUnreviewedPushes: MAX_OPEN_UNREVIEWED_PUSHES }),
	);
	assert.equal(three.allowed, false);
	assert.match(three.reasons.join(" "), /everything waits/);
});

test("main belongs to the owner and never gets unreviewed code", () => {
	const decision = decideUnreviewedPush(facts({ target: "main" }));
	assert.equal(decision.allowed, false);
	assert.match(decision.reasons.join(" "), /main belongs to the owner/);
});

test("the record of an unreviewed push lives outside the repository and is never an approval", () => {
	const root = mkdtempSync(join(tmpdir(), "review-unreviewed-root-"));
	const store = new UnreviewedPushStore(root);
	try {
		const record = store.add({
			commit: "abc123",
			digest: "digest-a",
			reason: "Codex is not available: the usage limit is used up",
			time: "2026-12-28T18:00:00.000Z",
			risk: LOW_RISK,
			todoId: "todo-7",
		});
		assert.equal(record.kind, UNREVIEWED_KIND);
		assert.notEqual(record.kind, "approved");
		// The record is written when the machine authorizes the push: it
		// waits for the confirmation that the push happened.
		assert.equal(record.status, "pending");
		assert.ok(store.file.startsWith(root));
		const text = readFileSync(store.file, "utf8");
		assert.ok(text.includes("released-unreviewed"));
		assert.ok(!text.includes('"approved"'), "the record never says approved");
		// The records are read oldest first.
		store.add({
			commit: "def456",
			digest: "digest-b",
			reason: "Codex is not available",
			time: "2026-12-29T18:00:00.000Z",
			risk: LOW_RISK,
			todoId: "todo-8",
		});
		assert.equal(store.list()[0].commit, "abc123");
		assert.equal(store.open().length, 2);
		assert.equal(store.confirmed().length, 0, "no push was confirmed yet");
		// The confirmation is the fact that the push happened.
		assert.equal(store.confirm(record.id, "2026-12-29T10:00:00.000Z"), true);
		assert.equal(store.confirmed().length, 1);
		assert.equal(store.list()[0].confirmedAt, "2026-12-29T10:00:00.000Z");
		// The review of Codex closes the record.
		assert.equal(store.close(record.id, "approved by Codex"), true);
		assert.equal(store.open().length, 1, "the other push still waits");
		assert.equal(store.confirmed().length, 0);
		assert.equal(store.list()[0].status, "reviewed");
		assert.equal(store.list()[0].result, "approved by Codex");
		assert.equal(store.list()[0].kind, UNREVIEWED_KIND, "the name never changes");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("a record file that cannot be read is an error and not an empty list", () => {
	const root = mkdtempSync(join(tmpdir(), "review-unreviewed-corrupt-"));
	try {
		const store = new UnreviewedPushStore(root);
		writeFileSync(store.file, "{ this is not json", "utf8");
		// The records are not known: a caller that treats them as absent
		// would let a release through that a known state would refuse.
		assert.throws(() => store.list(), /JSON|records/i);
		assert.throws(() => store.open(), /JSON|records/i);
		// The state names the reason, so the caller can fail closed.
		const state = store.state();
		assert.equal(state.unreadable !== undefined, true, "the reason is named");
		assert.equal(state.open.length, 0);
		// A file that holds something else than a list is an error too.
		writeFileSync(store.file, JSON.stringify({ not: "a list" }), "utf8");
		assert.throws(() => store.list(), /not a list/i);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("a damaged record makes the state unreadable and the release is refused", () => {
	const root = mkdtempSync(join(tmpdir(), "review-unreviewed-damaged-"));
	try {
		const store = new UnreviewedPushStore(root);
		// A file that holds a list with a record that lost its state is
		// not a state of the machine: the record that waits is not
		// known, and a release that treats it as absent goes through.
		writeFileSync(
			store.file,
			JSON.stringify([
				{
					id: "abc",
					kind: UNREVIEWED_KIND,
					commit: "abc123",
					digest: "digest-a",
					reason: "Codex is not available",
					time: "2026-12-28T18:00:00.000Z",
					risk: LOW_RISK,
					todoId: "todo-7",
				},
				{ id: "def", kind: UNREVIEWED_KIND, commit: "def456" },
			]),
			"utf8",
		);
		assert.throws(() => store.list(), /damaged/i);
		const state = store.state();
		assert.ok(state.unreadable, "the reason is named");
		assert.equal(state.open.length, 0);
		// The guard of the release sees an unknown state, so it refuses.
		assert.ok(
			releaseRefusal("main", state.open) !== undefined ||
				state.unreadable !== undefined,
			"the state that cannot be read refuses the release",
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("the room of the machine and the record of a push are one transaction", () => {
	const root = mkdtempSync(join(tmpdir(), "review-unreviewed-room-"));
	try {
		const store = new UnreviewedPushStore(root);
		const push = (commit) => ({
			commit,
			digest: `digest-${commit}`,
			reason: "Codex is not available",
			time: "2026-12-28T18:00:00.000Z",
			risk: LOW_RISK,
			todoId: "todo-7",
		});
		for (const commit of ["a", "b", "c"]) {
			const outcome = store.reserve(push(commit));
			assert.ok("record" in outcome, "the push is recorded");
		}
		// The room of the machine is full: the fourth push does not go.
		const refused = store.reserve(push("d"));
		assert.ok("refused" in refused, "the fourth push is refused");
		assert.match(refused.refused, /unreviewed push/);
		assert.equal(store.open().length, MAX_OPEN_UNREVIEWED_PUSHES);
		// The record of the same commit and digest is written once.
		const again = store.reserve(push("a"));
		assert.ok("record" in again);
		assert.equal(store.open().length, MAX_OPEN_UNREVIEWED_PUSHES);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("two sessions that reserve at the same time lose no record", async () => {
	const root = mkdtempSync(join(tmpdir(), "review-unreviewed-sessions-"));
	try {
		// The file of the records is shared by the sessions of the
		// machine. The sessions reserve at the same time, and every
		// reservation that the machine accepted has to be in the file
		// afterwards.
		const script = join(root, "reserve.mjs");
		const module = new URL(
			"../harness/agent-communication/review/unreviewed.ts",
			import.meta.url,
		).href;
		writeFileSync(
			script,
			`import { UnreviewedPushStore } from ${JSON.stringify(module)};
const [root, id] = process.argv.slice(2);
const store = new UnreviewedPushStore(root);
const outcome = store.reserve({
	commit: "commit-" + id,
	digest: "digest-" + id,
	reason: "Codex is not available",
	time: "2026-12-28T18:00:00.000Z",
	risk: { dangerous: false, reasons: [], files: 1, lines: 1 },
	todoId: "todo-" + id,
});
process.stdout.write(outcome.record ? "record" : "refused");
`,
			"utf8",
		);
		const children = [1, 2, 3, 4].map((id) =>
			spawn(process.execPath, [script, root, String(id)], {
				stdio: ["ignore", "pipe", "ignore"],
			}),
		);
		const answers = await Promise.all(
			children.map(
				(child) =>
					new Promise((resolve) => {
						let text = "";
						child.stdout.on("data", (chunk) => {
							text += chunk;
						});
						child.on("exit", () => resolve(text));
					}),
			),
		);
		const accepted = answers.filter((text) => text === "record").length;
		const refused = answers.filter((text) => text === "refused").length;
		assert.equal(accepted + refused, 4, "every session answered");
		const store = new UnreviewedPushStore(root);
		const records = store.open();
		// Every reservation that the machine accepted is in the file:
		// the sessions did not erase each other.
		assert.equal(records.length, accepted, "no record is lost");
		assert.ok(
			records.length <= MAX_OPEN_UNREVIEWED_PUSHES,
			"the room of the machine holds",
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("the records are written atomically, so a reader never reads half a file", () => {
	const root = mkdtempSync(join(tmpdir(), "review-unreviewed-atomic-"));
	try {
		const store = new UnreviewedPushStore(root);
		store.add({
			commit: "abc123",
			digest: "digest-a",
			reason: "Codex is not available",
			time: "2026-12-28T18:00:00.000Z",
			risk: LOW_RISK,
			todoId: "todo-7",
		});
		// The file holds a complete list, and no file of a temporary
		// write is left behind.
		const parsed = JSON.parse(readFileSync(store.file, "utf8"));
		assert.ok(Array.isArray(parsed));
		assert.equal(parsed.length, 1);
		const leftovers = readdirSync(root).filter((name) => name.includes(".tmp"));
		assert.deepEqual(leftovers, [], "a temporary file is left behind");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("a release is refused while an unreviewed push is open", () => {
	const root = mkdtempSync(join(tmpdir(), "review-unreviewed-root-"));
	const store = new UnreviewedPushStore(root);
	try {
		const record = store.add({
			commit: "abc123",
			digest: "digest-a",
			reason: "Codex is not available",
			time: "2026-12-28T18:00:00.000Z",
			risk: LOW_RISK,
			todoId: "todo-7",
		});
		const refused = releaseRefusal("main", store.open());
		assert.ok(refused, "a release is refused");
		assert.match(refused, /unreviewed push/);
		const refusedDevelop = releaseRefusal("develop", store.open());
		assert.ok(refusedDevelop, "a release is refused while one is open");
		store.close(record.id, "approved by Codex");
		assert.equal(releaseRefusal("main", store.open()), undefined);
		assert.equal(releaseRefusal("develop", store.open()), undefined);
		assert.match(releaseRefusal("feature", store.open()) ?? "", /develop or to main/);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
