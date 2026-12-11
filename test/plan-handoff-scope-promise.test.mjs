/**
 * The scope of a handoff is the guidance of the sender.
 *
 * The review of the handoff asked a plain question: is `--scope` a limit
 * that the receiving session enforces, or the guidance of the sender? The
 * answer is the second one. The scope reaches the session as the paths
 * the work stays inside, and no tool call of the session is checked
 * against it: a session that received a scoped handoff also serves the
 * own work of the owner, and a limit that the harness cannot attribute
 * to the handoff would refuse that work as well.
 *
 * The answer is only worth something when every word says it. This test
 * binds the answer to the package, to the README, to the usage of the
 * command and to the text of the delivery, so a later change cannot
 * quietly turn the guidance into a promise that the code does not keep.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { planDeliveryText } from "../harness/plan-handoff-receiver.ts";

const repoRoot = resolve(import.meta.dirname, "..");

/**
 * A message that carries a scope.
 */
function scopedMessage() {
	return {
		schemaVersion: 1,
		id: "scope-promise-1",
		correlationId: "scope-promise-1",
		createdAt: "2026-12-11T00:00:00.000Z",
		sender: { agentId: "codex", sessionId: "codex-1", workspace: "/tmp/workspace" },
		recipient: { agentId: "agent-a", sessionId: "session-a", generation: 1 },
		workspace: "/tmp/workspace",
		plan: {
			revision: "1",
			hash: "hash-of-the-plan",
			summary: "The plan",
			payload: "# The plan",
		},
		action: "implement",
		scope: { paths: ["src/one.ts"] },
	};
}

test("the README says that the scope is the guidance of the sender", () => {
	const readme = readFileSync(join(repoRoot, "README.md"), "utf8");
	assert.match(
		readme,
		/The scope names the paths the work of the handoff stays inside\./,
		"the README does not name the scope",
	);
	assert.match(
		readme,
		/not a limit that the receiving session/,
		"the README does not say that the scope is not enforced",
	);
	assert.match(
		readme,
		/the approval of the harness for a privileged action stays/,
		"the README does not keep the approval of the harness authoritative",
	);
});

test("the usage of the publish command tells the caller that the scope is not enforced", () => {
	let failure = null;
	try {
		execFileSync("bun", [join(repoRoot, "scripts", "codex-publish.ts")], {
			cwd: repoRoot,
			encoding: "utf8",
			timeout: 60_000,
		});
	} catch (error) {
		failure = error;
	}
	assert.ok(failure, "the command without arguments has to stop the caller");
	assert.equal(failure.status, 2, "the usage has to exit with 2");
	assert.match(
		failure.stderr,
		/not a limit that the receiving session enforces/,
		"the usage does not say that the scope is not enforced",
	);
});

test("the package describes the scope as the guidance of the sender", () => {
	const source = readFileSync(
		join(repoRoot, "packages", "plan-handoff", "src", "message.ts"),
		"utf8",
	);
	assert.match(
		source,
		/It is not a limit that the receiving session/,
		"the package does not say that the scope is not enforced",
	);
	assert.doesNotMatch(
		source,
		/authorized for/,
		"the package still calls the scope an authorization",
	);
});

test("the built package carries the same answer", () => {
	const declaration = readFileSync(
		join(repoRoot, "packages", "plan-handoff", "dist", "message.d.ts"),
		"utf8",
	);
	assert.match(
		declaration,
		/It is not a limit that the receiving session/,
		"the published type does not say that the scope is not enforced",
	);
	assert.doesNotMatch(
		declaration,
		/authorized for/,
		"the published type still calls the scope an authorization",
	);
});

test("the delivery text tells the session that the scope is not enforced", () => {
	const text = planDeliveryText(scopedMessage());
	assert.match(
		text,
		/Scope: the work stays inside src\/one\.ts\./,
		"the delivery text does not present the scope",
	);
	assert.match(
		text,
		/That is the guidance of the sender, not a limit this session enforces\./,
		"the delivery text does not say that the scope is not enforced",
	);
});
