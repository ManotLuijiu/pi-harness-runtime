/**
 * The validation of the artifact of a plan at the delivery.
 *
 * The tests use temporary directories and a fake clock: no real session, no
 * real store of the user, no provider.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { validatePlanArtifact } from "../harness/plan-handoff-artifact.ts";
import { hashPlanPayload } from "../packages/plan-handoff/dist/index.js";

/** A temporary workspace. */
function workspace() {
	return realpathSync(mkdtempSync(join(tmpdir(), "plan-handoff-artifact-")));
}

/**
 * A message of the plan handoff, as the publication writes it.
 */
function message(options = {}) {
	const {
		senderWorkspace,
		recipientWorkspace,
		reference,
		payload,
		hash,
	} = options;
	return {
		schemaVersion: 1,
		id: "handoff-1",
		sender: {
			agentId: "codex",
			sessionId: "codex-1",
			workspace: senderWorkspace,
			label: "codex",
		},
		recipient: {
			agentId: "agent-a",
			sessionId: "session-a",
			generation: 1,
			workspace: recipientWorkspace,
		},
		plan: {
			revision: "rev-1",
			hash: hash ?? "",
			summary: "The plan",
			...(reference === undefined ? {} : { reference }),
			...(payload === undefined ? {} : { payload }),
		},
		action: "review",
		correlationId: "exchange-1",
		createdAt: 1_000,
	};
}

test("the artifact of the same worktree is accepted", () => {
	const root = workspace();
	mkdirSync(join(root, "wiki"), { recursive: true });
	const content = "# The plan\n";
	writeFileSync(join(root, "wiki", "plan.md"), content);

	const result = validatePlanArtifact({
		message: message({
			senderWorkspace: root,
			recipientWorkspace: root,
			reference: "wiki/plan.md",
			hash: hashPlanPayload(content),
		}),
		workspace: root,
	});

	assert.equal(result.ok, true, result.reason);
});

test("an artifact that escapes the worktree is refused", () => {
	const root = workspace();
	const outside = workspace();
	writeFileSync(join(outside, "plan.md"), "# Outside\n");

	const result = validatePlanArtifact({
		message: message({
			senderWorkspace: root,
			recipientWorkspace: root,
			reference: join(outside, "plan.md"),
		}),
		workspace: root,
	});

	assert.equal(result.ok, false);
	assert.match(result.reason, /outside the worktree/);
});

test("an artifact that changed since the publication is refused", () => {
	const root = workspace();
	mkdirSync(join(root, "wiki"), { recursive: true });
	const content = "# The plan\n";
	writeFileSync(join(root, "wiki", "plan.md"), content);
	const published = message({
		senderWorkspace: root,
		recipientWorkspace: root,
		reference: "wiki/plan.md",
		hash: hashPlanPayload(content),
	});

	// The document changed after the publication.
	writeFileSync(join(root, "wiki", "plan.md"), "# Another plan\n");

	const result = validatePlanArtifact({
		message: published,
		workspace: root,
	});

	assert.equal(result.ok, false);
	assert.match(result.reason, /changed since it was published/);
});

test("a plan of another worktree is refused", () => {
	const root = workspace();
	const other = workspace();

	const result = validatePlanArtifact({
		message: message({
			senderWorkspace: other,
			recipientWorkspace: root,
		}),
		workspace: root,
	});

	assert.equal(result.ok, false);
	assert.match(result.reason, /worktree/);
});

test("a plan that travels with its content has no file to check", () => {
	const root = workspace();

	const result = validatePlanArtifact({
		message: message({
			senderWorkspace: root,
			recipientWorkspace: root,
			payload: "# The plan\n",
		}),
		workspace: root,
	});

	assert.equal(result.ok, true, result.reason);
});

test("an artifact that cannot be read keeps the behaviour of the repository", () => {
	const root = workspace();

	const result = validatePlanArtifact({
		message: message({
			senderWorkspace: root,
			recipientWorkspace: root,
			reference: "wiki/plan.md",
		}),
		workspace: root,
	});

	assert.equal(result.ok, true, result.reason);
});
