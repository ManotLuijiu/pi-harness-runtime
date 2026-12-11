/**
 * The retry of a published handoff.
 *
 * A retry is idempotent: the identity of the assignment, the exchange of
 * the first publication and the hold of the human travel with it. The
 * tests use temporary directories and the real commands: no real
 * session, no real store of the user, no provider.
 *
 * What the retry has to keep:
 *
 * - the identity of the assignment, so the retry never creates a second
 *   entry in the mailbox of the recipient,
 * - the correlation of the first publication, so the result of the work is
 *   read under the exchange that was published first,
 * - the hold of the human, so a receiver that comes online later still
 *   holds a plan that was published under the manual mode, and only an
 *   explicit release clears that hold,
 * - the idle receiver: a plan that the human holds never reaches a
 *   session before the release.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
	mkdtempSync,
	mkdirSync,
	writeFileSync,
	realpathSync,
} from "node:fs";
import { tmpdir, hostname } from "node:os";
import { join, resolve } from "node:path";

import {
	Mailbox,
	PendingHandoffStore,
	RegistrationStore,
	ReplyStore,
} from "../packages/plan-handoff/dist/index.js";

const repoRoot = resolve(import.meta.dirname, "..");
const TEST_TIMEOUT_MS = 120_000;

/**
 * A temporary home and a temporary workspace with a wiki document.
 */
function fixture() {
	const home = realpathSync(mkdtempSync(join(tmpdir(), "codex-retry-home-")));
	const workspace = realpathSync(
		mkdtempSync(join(tmpdir(), "codex-retry-workspace-")),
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
		base,
		retained: new PendingHandoffStore(join(base, "retained")),
		registry: new RegistrationStore(join(base, "agents")),
		replies: new ReplyStore(join(base, "replies")),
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
		heartbeatAt: Date.now(),
	};
}

/**
 * Run the publish command in the temporary home and workspace.
 */
function publish(args, state, env = {}) {
	const output = execFileSync(
		"bun",
		[join(repoRoot, "scripts", "codex-publish.ts"), ...args],
		{
			cwd: state.workspace,
			env: { ...process.env, HOME: state.home, ...env },
			encoding: "utf8",
			timeout: TEST_TIMEOUT_MS - 10_000,
		},
	);
	return JSON.parse(output);
}

/**
 * Run the status command in the temporary home and workspace.
 */
function status(args, state, env = {}) {
	return execFileSync(
		"bun",
		[join(repoRoot, "scripts", "codex-status.ts"), ...args],
		{
			cwd: state.workspace,
			env: { ...process.env, HOME: state.home, ...env },
			encoding: "utf8",
			timeout: TEST_TIMEOUT_MS - 10_000,
		},
	);
}

/**
 * Run the result command in the temporary home and workspace.
 *
 * The command exits with 1 while the state of the work is still open, so
 * the report is read from its output and the exit code is read with it.
 */
function result(args, state) {
	const outcome = spawnSync("bun", [join(repoRoot, "scripts", "codex-result.ts"), ...args], {
		cwd: state.workspace,
		env: { ...process.env, HOME: state.home },
		encoding: "utf8",
		timeout: TEST_TIMEOUT_MS - 10_000,
	});
	assert.ok(outcome.stdout, `the result command failed: ${outcome.stderr}`);
	return { report: JSON.parse(outcome.stdout), status: outcome.status };
}

/**
 * The arguments of a publication of the plan of the fixture.
 */
function publication(handoffId, correlationId) {
	return [
		"--file",
		"wiki/plan.md",
		"--intent",
		"review",
		"--handoff-id",
		handoffId,
		"--correlation",
		correlationId,
		"--json",
	];
}

/**
 * The entries of a mailbox that hold a handoff.
 */
function entriesOf(state, agentId, handoffId) {
	return state
		.mailbox(agentId)
		.entries()
		.filter((entry) => entry.message.id === handoffId);
}

test("the retry of an offline handoff keeps the identity and the correlation", () => {
	const state = fixture();

	// The publication while no instance runs: the work waits and the
	// human holds it.
	const first = publish(publication("retry-1", "exchange-1"), state, {
		CODEX_MANUAL_MODE: "true",
	});
	assert.equal(first.outcome, "retained");
	assert.equal(first.handoffId, "retry-1");
	assert.equal(first.correlationId, "exchange-1");

	// An instance of the workspace comes online and the same publication
	// is sent again. The manual mode of the retry is off, but the hold of
	// the first publication belongs to the handoff.
	state.registry.upsert(registration("agent-a", "session-a", state.workspace));
	const retry = publish(publication("retry-1", "exchange-1"), state);

	assert.equal(retry.outcome, "retained");
	assert.equal(retry.handoffId, "retry-1");
	assert.equal(
		retry.correlationId,
		"exchange-1",
		"the retry named another correlation",
	);
	assert.equal(
		state.retained.read("retry-1").held,
		true,
		"the retry dropped the hold of the human",
	);
	assert.equal(state.retained.list().length, 1, "the retry created a second record");
});

test("the receiver stays idle until the hold is released", () => {
	const state = fixture();

	publish(publication("retry-2", "exchange-2"), state, {
		CODEX_MANUAL_MODE: "true",
	});
	state.registry.upsert(registration("agent-a", "session-a", state.workspace));

	// The retry while the human holds the plan: the mailbox of the
	// instance stays empty, so no session receives the work.
	const retry = publish(publication("retry-2", "exchange-2"), state);
	assert.equal(retry.outcome, "retained");
	assert.equal(
		entriesOf(state, "agent-a", "retry-2").length,
		0,
		"the held plan reached the mailbox of the instance",
	);

	// Only the explicit release clears the hold.
	const release = status(["--release", "retry-2"], state);
	assert.match(release, /hold of the handoff is released/);
	assert.equal(state.retained.read("retry-2").held, false);

	// The retry after the release hands the work over, and the mailbox
	// holds exactly one entry under the original exchange.
	const after = publish(publication("retry-2", "exchange-2"), state);
	assert.equal(after.outcome, "addressed");
	assert.equal(after.correlationId, "exchange-2");
	const entries = entriesOf(state, "agent-a", "retry-2");
	assert.equal(entries.length, 1, "the retry created a second mailbox entry");
	assert.equal(entries[0].message.correlationId, "exchange-2");
	assert.equal(entries[0].message.held, false);
});

test("one result comes back under the original correlation", () => {
	const state = fixture();

	publish(publication("retry-3", "exchange-3"), state, {
		CODEX_MANUAL_MODE: "true",
	});
	state.registry.upsert(registration("agent-a", "session-a", state.workspace));
	publish(publication("retry-3", "exchange-3"), state);
	status(["--release", "retry-3"], state);
	publish(publication("retry-3", "exchange-3"), state);

	// The receiver answers under the correlation of the message it
	// received.
	const entry = entriesOf(state, "agent-a", "retry-3")[0];
	assert.ok(entry, "the handoff did not reach the mailbox");
	state.replies.write({
		id: `${entry.message.id}-received`,
		correlationId: entry.message.correlationId,
		event: "received",
		createdAt: Date.now(),
	});

	const { report, status: exitCode } = result(["--handoff", "retry-3", "--json"], state);
	assert.equal(report.correlationId, "exchange-3");
	assert.equal(report.state, "accepted");
	assert.equal(report.replies.length, 1);
	assert.equal(exitCode, 1, "an open state has to be told to the caller");

	// The reply of the work is stored under the exchange of the first
	// publication, and under no other exchange.
	assert.equal(state.replies.read("exchange-3").length, 1);
	assert.equal(state.replies.read("exchange-1").length, 0);
	assert.equal(state.replies.read("exchange-2").length, 0);
});

test("the retry of a handoff whose recipient went offline keeps its identity", () => {
	const state = fixture();

	// The publication reaches an instance of the workspace.
	state.registry.upsert(registration("agent-a", "session-a", state.workspace));
	const first = publish(publication("retry-4", "exchange-4"), state);
	assert.equal(first.outcome, "addressed");
	assert.equal(entriesOf(state, "agent-a", "retry-4").length, 1);

	// The instance ends, and the same publication is sent again. The work
	// was never delivered, so it goes back into the retained store with
	// its identity, its exchange and its hold, and it is never delivered
	// twice.
	state.registry.remove("agent-a");
	const retry = publish(publication("retry-4", "exchange-4"), state);
	assert.equal(retry.handoffId, "retry-4");
	assert.equal(
		retry.correlationId,
		"exchange-4",
		"the retry named another correlation",
	);
	const record = state.retained.read("retry-4");
	assert.ok(record, "the work of the recipient that ended was lost");
	assert.equal(record.correlationId, "exchange-4");
	assert.equal(
		entriesOf(state, "agent-a", "retry-4").length,
		1,
		"the retry wrote a second mailbox entry",
	);
});

test("the retry of a delivered handoff does not deliver it again", () => {
	const state = fixture();

	state.registry.upsert(registration("agent-a", "session-a", state.workspace));
	publish(publication("retry-5", "exchange-5"), state);

	// The instance claims the message and delivers it.
	const entry = entriesOf(state, "agent-a", "retry-5")[0];
	assert.ok(entry, "the handoff did not reach the mailbox");
	state.mailbox("agent-a").claim("retry-5");
	state.mailbox("agent-a").acknowledge("retry-5");

	const retry = publish(publication("retry-5", "exchange-5"), state);
	assert.equal(retry.handoffId, "retry-5");
	assert.equal(retry.correlationId, "exchange-5");
	assert.equal(
		entriesOf(state, "agent-a", "retry-5").length,
		1,
		"the retry wrote a second mailbox entry",
	);
	assert.equal(
		state.mailbox("agent-a").read("retry-5").state,
		"delivered",
		"the retry changed the state of the delivery",
	);
});
