/**
 * The offline route of the handoff.
 *
 * A publication that no instance can receive waits in the store of the
 * retained handoffs. The tests use temporary directories and the real
 * command: no real session, no real store of the user, no provider.
 *
 * What the route has to keep:
 *
 * - the identity of the assignment, so a retry never creates a second one,
 * - the hold of the human, so a receiver that comes online later still
 *   holds a plan that was published under the manual mode,
 * - the scope of the paths, so a rebind never widens the work,
 * - the verified copy of the plan, so a file that was removed after the
 *   publication does not cost the work.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	mkdtempSync,
	mkdirSync,
	writeFileSync,
	realpathSync,
	unlinkSync,
} from "node:fs";
import { tmpdir, hostname } from "node:os";
import { join, resolve } from "node:path";

import {
	Mailbox,
	PendingHandoffStore,
} from "../packages/plan-handoff/dist/index.js";
import { rebindRetainedHandoffs } from "../harness/plan-handoff-rebind.ts";
import {
	planDeliveryText,
	withArtifactSource,
} from "../harness/plan-handoff-receiver.ts";
import { validatePlanArtifact } from "../harness/plan-handoff-artifact.ts";

const repoRoot = resolve(import.meta.dirname, "..");

/**
 * A temporary home and a temporary workspace with a wiki document.
 */
function fixture() {
	const home = realpathSync(mkdtempSync(join(tmpdir(), "codex-offline-home-")));
	const workspace = realpathSync(
		mkdtempSync(join(tmpdir(), "codex-offline-workspace-")),
	);
	mkdirSync(join(workspace, "wiki"), { recursive: true });
	writeFileSync(
		join(workspace, "wiki", "plan.md"),
		"# The plan\n\nDo the thing.\n",
	);
	const base = join(home, ".pi-harness-runtime", "plan-handoff");
	const mailboxes = new Map();
	return {
		home,
		workspace,
		retained: new PendingHandoffStore(join(base, "retained")),
		mailbox(agentId) {
			const existing = mailboxes.get(agentId);
			if (existing) return existing;
			const mailbox = new Mailbox(join(base, "mailboxes", agentId));
			mailboxes.set(agentId, mailbox);
			return mailbox;
		},
	};
}

/**
 * A registration of an instance, as the store of the runtime writes it.
 */
function registration(agentId, sessionId, workspace) {
	return {
		agentId,
		sessionId,
		generation: 1,
		workspace,
		host: hostname(),
		pid: 1,
		modelLabel: "minimax",
		busy: false,
		paused: false,
		startedAt: 1_000,
		heartbeatAt: 1_000,
	};
}

/**
 * Run the publish command in the temporary home and workspace.
 */
function publish(args, { home, workspace }, env = {}) {
	const output = execFileSync(
		"bun",
		[join(repoRoot, "scripts", "codex-publish.ts"), ...args],
		{
			cwd: workspace,
			env: { ...process.env, HOME: home, ...env },
			encoding: "utf8",
		},
	);
	return JSON.parse(output);
}

/**
 * Run the publish command and expect it to refuse.
 */
function publishExpectingRefusal(args, { home, workspace }) {
	try {
		execFileSync(
			"bun",
			[join(repoRoot, "scripts", "codex-publish.ts"), ...args],
			{
				cwd: workspace,
				env: { ...process.env, HOME: home },
				encoding: "utf8",
				stdio: ["pipe", "pipe", "pipe"],
			},
		);
	} catch (error) {
		return error;
	}
	throw new Error("the command accepted a publication it has to refuse");
}

/**
 * Run the status command in the temporary home and workspace.
 */
function status(args, { home, workspace }) {
	return execFileSync(
		"bun",
		[join(repoRoot, "scripts", "codex-status.ts"), ...args],
		{
			cwd: workspace,
			env: { ...process.env, HOME: home },
			encoding: "utf8",
		},
	);
}

/**
 * Rebind the retained handoffs to an instance of the workspace.
 */
function rebind(state, agentId = "agent-a") {
	return rebindRetainedHandoffs({
		retained: state.retained,
		registrations: [
			registration(agentId, "session-a", state.workspace),
		],
		mailbox: (id) => state.mailbox(id),
		mailboxes: [state.mailbox(agentId)],
		workspace: state.workspace,
		now: () => Date.now(),
	});
}

test("two identical offline publishes keep one record and name one handoff", () => {
	const state = fixture();
	const args = [
		"--file",
		"wiki/plan.md",
		"--intent",
		"review",
		"--handoff-id",
		"offline-1",
		"--json",
	];

	const first = publish(args, state);
	const second = publish(args, state);

	assert.equal(first.outcome, "retained");
	assert.equal(second.outcome, "retained");
	assert.equal(first.handoffId, "offline-1");
	assert.equal(second.handoffId, "offline-1");
	assert.equal(
		first.correlationId,
		second.correlationId,
		"the retry named another correlation",
	);

	const records = state.retained.list();
	assert.equal(records.length, 1, "the retry created a second record");
	assert.equal(records[0].id, "offline-1");
});

test("a reuse of the identity for another document is refused", () => {
	const state = fixture();
	publish(
		[
			"--file",
			"wiki/plan.md",
			"--intent",
			"review",
			"--handoff-id",
			"offline-2",
			"--json",
		],
		state,
	);
	writeFileSync(join(state.workspace, "wiki", "other.md"), "# Another\n");

	const error = publishExpectingRefusal(
		[
			"--file",
			"wiki/other.md",
			"--intent",
			"review",
			"--handoff-id",
			"offline-2",
			"--json",
		],
		state,
	);
	assert.match(String(error.stderr), /names another assignment/);
	assert.equal(state.retained.list().length, 1);
});

test("a reuse of the identity for another scope is refused", () => {
	const state = fixture();
	publish(
		[
			"--file",
			"wiki/plan.md",
			"--intent",
			"implement",
			"--scope",
			"src/one.ts",
			"--handoff-id",
			"offline-3",
			"--json",
		],
		state,
	);

	const error = publishExpectingRefusal(
		[
			"--file",
			"wiki/plan.md",
			"--intent",
			"implement",
			"--scope",
			"src/other.ts",
			"--handoff-id",
			"offline-3",
			"--json",
		],
		state,
	);
	assert.match(String(error.stderr), /names another assignment/);
	assert.equal(state.retained.list().length, 1);
});

test("an identity that a store cannot hold is refused", () => {
	const state = fixture();

	const error = publishExpectingRefusal(
		[
			"--file",
			"wiki/plan.md",
			"--intent",
			"inform",
			"--handoff-id",
			"bad/name",
			"--json",
		],
		state,
	);
	assert.match(String(error.stderr), /not a name that a store/);
	assert.equal(state.retained.list().length, 0);
});

test("a publication under the manual mode is held when the receiver comes online", () => {
	const state = fixture();
	const report = publish(
		[
			"--file",
			"wiki/plan.md",
			"--intent",
			"review",
			"--handoff-id",
			"held-1",
			"--json",
		],
		state,
		{ CODEX_MANUAL_MODE: "true" },
	);
	assert.equal(report.outcome, "retained");

	const record = state.retained.read("held-1");
	assert.ok(record, "the handoff was not retained");
	assert.equal(record.held, true, "the hold of the manual mode was lost");

	// The receiver comes online with the manual mode off: the hold of the
	// publication still waits for the human.
	const result = rebind(state);
	assert.equal(result.rebound.length, 0, "the held handoff was handed over");
	assert.equal(result.waiting[0].reason, "the handoff is held by the human");
	assert.equal(state.mailbox("agent-a").pending().length, 0);
});

test("an explicit release hands the held handoff over", () => {
	const state = fixture();
	publish(
		[
			"--file",
			"wiki/plan.md",
			"--intent",
			"review",
			"--handoff-id",
			"held-2",
			"--json",
		],
		state,
		{ CODEX_MANUAL_MODE: "true" },
	);

	const output = status(["--release", "held-2"], state);
	assert.match(output, /hold of the handoff is released/);

	const result = rebind(state);
	assert.equal(result.rebound.length, 1, "the released handoff stayed waiting");
	const queued = state.mailbox("agent-a").pending();
	assert.equal(queued.length, 1);
	assert.equal(queued[0].message.id, "held-2");
});

test("the scope of an offline publication survives the rebind", () => {
	const state = fixture();
	publish(
		[
			"--file",
			"wiki/plan.md",
			"--intent",
			"implement",
			"--scope",
			"src/one.ts",
			"--scope",
			"src/two.ts",
			"--handoff-id",
			"scoped-1",
			"--json",
		],
		state,
	);

	const record = state.retained.read("scoped-1");
	assert.ok(record, "the handoff was not retained");
	assert.deepEqual(record.scope.paths, ["src/one.ts", "src/two.ts"]);

	const result = rebind(state);
	assert.equal(result.rebound.length, 1);
	const message = state.mailbox("agent-a").pending()[0].message;
	assert.deepEqual(
		message.scope.paths,
		["src/one.ts", "src/two.ts"],
		"the rebind widened or lost the scope",
	);

	const text = planDeliveryText(message);
	assert.match(
		text,
		/Scope: the work stays inside src\/one\.ts, src\/two\.ts\./,
		"the delivery text does not present the scope",
	);
});

test("a file that was removed after the publication is delivered as the verified copy", () => {
	const state = fixture();
	publish(
		[
			"--file",
			"wiki/plan.md",
			"--intent",
			"implement",
			"--handoff-id",
			"removed-1",
			"--json",
		],
		state,
	);
	assert.equal(rebind(state).rebound.length, 1);

	unlinkSync(join(state.workspace, "wiki", "plan.md"));
	const message = state.mailbox("agent-a").pending()[0].message;

	const validation = validatePlanArtifact({
		message,
		workspace: state.workspace,
	});
	assert.equal(validation.ok, true);
	assert.equal(
		validation.source,
		"payload",
		"the removed file did not fall back to the verified copy",
	);

	const text = planDeliveryText(withArtifactSource(message, validation));
	assert.match(text, /The plan:/, "the delivery text has no verified copy");
	assert.doesNotMatch(
		text,
		/Read the plan at:/,
		"the delivery text names a file that is gone",
	);
});

test("a message with only a reference keeps the behavior of the watcher", () => {
	const state = fixture();
	const message = {
		schemaVersion: 1,
		id: "reference-1",
		correlationId: "reference-1",
		createdAt: "2026-12-11T00:00:00.000Z",
		sender: { agentId: "codex", sessionId: "codex-1", workspace: state.workspace },
		recipient: { agentId: "agent-a", sessionId: "session-a", generation: 1 },
		workspace: state.workspace,
		plan: {
			revision: "1",
			hash: "hash-of-nothing",
			summary: "The plan",
			reference: "wiki/missing.md",
		},
		action: "review",
	};

	const validation = validatePlanArtifact({
		message,
		workspace: state.workspace,
	});
	assert.equal(validation.ok, true);
	assert.equal(validation.source, "reference");

	const text = planDeliveryText(withArtifactSource(message, validation));
	assert.match(text, /Read the plan at: wiki\/missing\.md/);
});
