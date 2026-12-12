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
 *
 * What the move of the work has to keep:
 *
 * - the work: a write of the retained store that fails leaves the copy of
 *   the work in the mailbox, and a retry moves it again,
 * - one delivery: a move that a crash left unfinished is finished before
 *   the work is handed over, and a record that carries the marker of a move
 *   is never dispatched,
 * - the truth: a cancelled handoff is never reported as addressed, and the
 *   cancellation of the user stays final.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
	mkdtempSync,
	mkdirSync,
	readFileSync,
	rmSync,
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
	createPlanHandoffMessage,
} from "../packages/plan-handoff/dist/index.js";
import { rebindRetainedHandoffs } from "../harness/plan-handoff-rebind.ts";
import {
	returnUndeliveredWork,
	storedHandoff,
} from "../harness/plan-handoff-retry.ts";
import { startPlanReceiver } from "../harness/plan-handoff-receiver.ts";
import { handoffStatus } from "../harness/plan-handoff-status.ts";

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
			const mailbox = new Mailbox(join(base, "mailboxes", agentId), {
				agentId,
			});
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
 * Run the publish command and read the report and the exit code.
 *
 * A publication that fails or that is cancelled exits with 1, so the
 * report is read from its output and the exit code is read with it.
 */
function publishRaw(args, state, env = {}) {
	const outcome = spawnSync(
		"bun",
		[join(repoRoot, "scripts", "codex-publish.ts"), ...args],
		{
			cwd: state.workspace,
			env: { ...process.env, HOME: state.home, ...env },
			encoding: "utf8",
			timeout: TEST_TIMEOUT_MS - 10_000,
		},
	);
	let report;
	try {
		report = JSON.parse(outcome.stdout);
	} catch {
		report = undefined;
	}
	return { report, status: outcome.status, stderr: outcome.stderr };
}

/**
 * Break the store of the retained handoffs.
 *
 * The store creates its directory when it writes a record, so a file that
 * carries the path of the directory makes every write of the store fail.
 */
function breakRetainedStore(state) {
	const directory = join(state.base, "retained");
	rmSync(directory, { recursive: true, force: true });
	writeFileSync(directory, "the retained store is not a directory\n");
}

/**
 * Let the store of the retained handoffs write again.
 */
function restoreRetainedStore(state) {
	rmSync(join(state.base, "retained"), { force: true });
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
 * A message of a handoff that waits in the mailbox of a recipient.
 */
function messageOf(state, handoffId, correlationId, agentId, sessionId) {
	return createPlanHandoffMessage({
		id: handoffId,
		correlationId,
		sender: {
			agentId: "codex",
			sessionId: "codex-cli",
			workspace: state.workspace,
		},
		recipient: {
			agentId,
			sessionId,
			generation: 1,
			workspace: state.workspace,
		},
		plan: { revision: "1", summary: "the plan of the fixture", payload: "the plan" },
		action: "review",
	});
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

test("the move of a handoff survives a failed write of the retained store", () => {
	const state = fixture();

	// The publication reaches an instance of the workspace.
	state.registry.upsert(registration("agent-a", "session-a", state.workspace));
	const first = publish(publication("retry-6", "exchange-6"), state);
	assert.equal(first.outcome, "addressed");
	assert.equal(entriesOf(state, "agent-a", "retry-6").length, 1);

	// The instance ends, and the store of the retained handoffs cannot be
	// written any more.
	state.registry.remove("agent-a");
	breakRetainedStore(state);

	// The retry fails, and it fails truthfully: the work was not published,
	// and the copy of the work is still there.
	const failed = publishRaw(publication("retry-6", "exchange-6"), state);
	assert.equal(
		failed.status,
		1,
		"a failed publication has to be told to the caller",
	);
	assert.equal(failed.report?.outcome, "failed");
	assert.equal(
		state.mailbox("agent-a").read("retry-6").state,
		"pending",
		"the work was lost with the failed write",
	);
	assert.equal(
		state.retained.read("retry-6"),
		undefined,
		"the failed write queued a record of the work",
	);

	// The store writes again and the same publication is sent once more.
	restoreRetainedStore(state);
	const retry = publishRaw(publication("retry-6", "exchange-6"), state);
	assert.equal(retry.report?.outcome, "retained");
	const record = state.retained.read("retry-6");
	assert.ok(record, "the work of the recipient that ended was lost");
	assert.equal(record.correlationId, "exchange-6");
	assert.equal(record.migration, undefined, "the move was left unfinished");

	// An instance of the workspace comes online: the work is handed over
	// once, under the identity of the first publication.
	state.registry.upsert(registration("agent-b", "session-b", state.workspace));
	const after = publish(publication("retry-6", "exchange-6"), state);
	assert.equal(after.outcome, "addressed");
	assert.equal(after.handoffId, "retry-6");
	assert.equal(after.correlationId, "exchange-6");

	// The copy of the recipient that ended is not claimable any more, and
	// the mailbox of the new instance holds one entry under the original
	// identity: the work waits in exactly one place.
	const old = state.mailbox("agent-a").read("retry-6");
	assert.equal(old.state, "cancelled");
	assert.equal(old.cancelledBy, "migration");
	const delivered = entriesOf(state, "agent-b", "retry-6");
	assert.equal(delivered.length, 1, "the work was handed over twice");
	assert.equal(delivered[0].message.correlationId, "exchange-6");
	const claimable = [state.mailbox("agent-a"), state.mailbox("agent-b")]
		.flatMap((mailbox) => mailbox.claimable())
		.filter((entry) => entry.message.id === "retry-6");
	assert.equal(claimable.length, 1, "the work waits in two mailboxes");
});

test("the retry of a cancelled handoff is not addressed", () => {
	const state = fixture();

	state.registry.upsert(registration("agent-a", "session-a", state.workspace));
	const first = publish(publication("retry-7", "exchange-7"), state);
	assert.equal(first.outcome, "addressed");

	// The user cancels the handoff.
	state.mailbox("agent-a").cancel("retry-7");
	const cancelled = state.mailbox("agent-a").read("retry-7");
	assert.equal(cancelled.state, "cancelled");
	assert.equal(cancelled.cancelledBy, "user");

	// The same publication is sent again: the cancellation of the user is
	// final, and the retry never reports the handoff as addressed.
	const retry = publishRaw(publication("retry-7", "exchange-7"), state);
	assert.equal(retry.status, 1, "a cancelled handoff has to be told to the caller");
	assert.equal(retry.report?.outcome, "cancelled");
	const entry = state.mailbox("agent-a").read("retry-7");
	assert.equal(entry.state, "cancelled", "the retry re-armed the cancelled handoff");
	assert.equal(
		entry.cancelledBy,
		"user",
		"the retry changed the reason of the cancellation",
	);
});

test("a move that a crash left unfinished is finished and handed over once", () => {
	const state = fixture();

	// The publication reaches an instance of the workspace.
	state.registry.upsert(registration("agent-a", "session-a", state.workspace));
	publish(publication("retry-8", "exchange-8"), state);

	// The instance ends, and the process dies between the durable write of
	// the record and the invalidation of the copy in the mailbox.
	state.registry.remove("agent-a");
	const message = state.mailbox("agent-a").read("retry-8").message;
	state.retained.retain({
		id: message.id,
		correlationId: message.correlationId,
		workspace: state.workspace,
		state: "awaiting-recipient",
		createdAt: Date.now(),
		expiresAt: Date.now() + 60_000,
		summary: message.plan.summary,
		reference: message.plan.reference,
		action: message.action,
		revision: message.plan.revision,
		hash: message.plan.hash,
		payload: message.plan.payload,
		migration: { messageId: message.id, agentId: "agent-a" },
	});

	// An instance of the workspace comes online and the same publication is
	// sent again: the move is finished and the work is handed over once.
	state.registry.upsert(registration("agent-b", "session-b", state.workspace));
	const retry = publish(publication("retry-8", "exchange-8"), state);
	assert.equal(retry.outcome, "addressed");
	assert.equal(retry.handoffId, "retry-8");
	assert.equal(retry.correlationId, "exchange-8");

	const old = state.mailbox("agent-a").read("retry-8");
	assert.equal(
		old.state,
		"cancelled",
		"the copy of the recipient that ended is still there",
	);
	assert.equal(old.cancelledBy, "migration");
	assert.equal(
		state.retained.read("retry-8").migration,
		undefined,
		"the move is still unfinished",
	);
	const delivered = entriesOf(state, "agent-b", "retry-8");
	assert.equal(delivered.length, 1, "the work was handed over twice");
	const claimable = [state.mailbox("agent-a"), state.mailbox("agent-b")]
		.flatMap((mailbox) => mailbox.claimable())
		.filter((entry) => entry.message.id === "retry-8");
	assert.equal(claimable.length, 1, "the work waits in two mailboxes");
});

test("a record whose move cannot be finished is never dispatched", () => {
	const state = fixture();

	// A record that carries the marker of a move, and a mailbox that cannot
	// be read: the move cannot be finished, so the work is not handed over.
	state.retained.retain({
		id: "retry-9",
		correlationId: "exchange-9",
		workspace: state.workspace,
		state: "awaiting-recipient",
		createdAt: Date.now(),
		expiresAt: Date.now() + 60_000,
		summary: "the plan of the fixture",
		migration: { messageId: "retry-9", agentId: "agent-a" },
	});

	const rebound = rebindRetainedHandoffs({
		retained: state.retained,
		mailboxes: [state.mailbox("agent-a")],
		registrations: [registration("agent-b", "session-b", state.workspace)],
		mailbox: () => ({
			read() {
				throw new Error("the mailbox cannot be read");
			},
		}),
		workspace: state.workspace,
	});

	assert.equal(rebound.rebound.length, 0, "a record with an unfinished move was dispatched");
	assert.equal(rebound.waiting.length, 1);
	assert.match(rebound.waiting[0].reason, /not finished/);
});

test("a record whose move cannot be read is never dispatched", () => {
	const state = fixture();

	// A record that carries the marker of a move, and a mailbox that cannot
	// be listed: a copy that is not found is not a proof that the copy is
	// gone, so the move cannot be finished and the work is not handed over.
	state.retained.retain({
		id: "retry-10",
		correlationId: "exchange-10",
		workspace: state.workspace,
		state: "awaiting-recipient",
		createdAt: Date.now(),
		expiresAt: Date.now() + 60_000,
		summary: "the plan of the fixture",
		migration: { messageId: "retry-10", agentId: "agent-a" },
	});

	const rebound = rebindRetainedHandoffs({
		retained: state.retained,
		mailboxes: [state.mailbox("agent-a")],
		registrations: [registration("agent-b", "session-b", state.workspace)],
		mailbox: () => ({
			readable: () => false,
			lookup: () => ({
				outcome: "unreadable",
				reason: "the mailbox cannot be read",
			}),
			read() {
				return undefined;
			},
		}),
		workspace: state.workspace,
	});

	assert.equal(rebound.rebound.length, 0, "a record with an unfinished move was dispatched");
	assert.equal(rebound.waiting.length, 1);
	assert.match(rebound.waiting[0].reason, /not finished/);
	assert.ok(
		state.retained.read("retry-10").migration,
		"the move of the record is finished",
	);
});

test("a copy of the move that cannot be decoded leaves the move unfinished", () => {
	const state = fixture();

	// A record that carries the marker of a move, and a mailbox whose copy
	// of the work cannot be decoded: the state of the delivery is unknown,
	// so the move waits and the evidence of the copy stays where it is.
	state.retained.retain({
		id: "retry-11",
		correlationId: "exchange-11",
		workspace: state.workspace,
		state: "awaiting-recipient",
		createdAt: Date.now(),
		expiresAt: Date.now() + 60_000,
		summary: "the plan of the fixture",
		migration: { messageId: "retry-11", agentId: "agent-a" },
	});
	const directory = join(state.base, "mailboxes", "agent-a");
	mkdirSync(directory, { recursive: true });
	writeFileSync(join(directory, "retry-11.json"), "{ this is not json");

	const rebound = rebindRetainedHandoffs({
		retained: state.retained,
		registrations: [registration("agent-b", "session-b", state.workspace)],
		mailbox: state.mailbox,
		mailboxes: [state.mailbox("agent-a")],
		workspace: state.workspace,
	});

	assert.equal(rebound.rebound.length, 0, "a record with an unfinished move was dispatched");
	assert.equal(rebound.waiting.length, 1);
	assert.match(rebound.waiting[0].reason, /not finished/);
	assert.equal(
		readFileSync(join(directory, "retry-11.json"), "utf8"),
		"{ this is not json",
		"the copy of the mailbox was replaced",
	);
});

test("the row of the retained store shows a handoff whose copy was moved", () => {
	const state = fixture();

	// A copy that a move invalidated, and the record of the work that waits
	// in the store of the retained handoffs.
	const message = createPlanHandoffMessage({
		id: "retry-10",
		correlationId: "exchange-10",
		sender: { agentId: "codex", sessionId: "codex-cli", workspace: state.workspace },
		recipient: {
			agentId: "agent-a",
			sessionId: "session-a",
			generation: 1,
			workspace: state.workspace,
		},
		plan: { revision: "1", summary: "the plan of the fixture", payload: "the plan" },
		action: "review",
	});
	state.mailbox("agent-a").publish(message);
	state.mailbox("agent-a").cancel(message.id, "migration");
	state.retained.retain({
		id: message.id,
		correlationId: message.correlationId,
		workspace: state.workspace,
		state: "awaiting-recipient",
		createdAt: Date.now(),
		expiresAt: Date.now() + 60_000,
		summary: "the plan of the fixture",
	});

	const rows = handoffStatus({
		mailboxes: [state.mailbox("agent-a")],
		replies: state.replies,
		retained: state.retained,
		workspace: state.workspace,
	});
	const row = rows.find((entry) => entry.id === message.id);
	assert.ok(row, "the moved handoff is not in the status");
	assert.equal(
		row.state,
		"pending",
		"the row of the retained store was hidden by the moved copy",
	);
});
test("the retry stops when the entry of the former recipient cannot be read", () => {
	const state = fixture();

	// The first publication reaches a live instance of the workspace.
	state.registry.upsert(registration("agent-a", "session-a", state.workspace));
	const first = publish(publication("unknown-1", "exchange-1"), state);
	assert.equal(first.outcome, "addressed");
	assert.equal(first.correlationId, "exchange-1");
	assert.equal(entriesOf(state, "agent-a", "unknown-1").length, 1);

	// The entry of the former recipient cannot be decoded any more: the
	// delivery state of the work is unknown, and it is not gone.
	const entry = join(state.base, "mailboxes", "agent-a", "unknown-1.json");
	writeFileSync(entry, "{ this is not a mailbox entry\n");

	// The former recipient is gone and another instance of the workspace
	// is live.
	state.registry.remove("agent-a");
	state.registry.upsert(registration("agent-b", "session-b", state.workspace));

	// The retry of the same handoff must not queue a new copy for the
	// other instance: the state of the original entry is unknown.
	const retry = publishRaw(publication("unknown-1", "exchange-1"), state);
	assert.equal(retry.status, 1, "the retry of an unknown state did not fail");
	assert.equal(retry.report.outcome, "failed");
	assert.match(
		retry.report.reason,
		/delivery state of the handoff is unknown/,
		"the reason does not name the unknown state",
	);
	assert.equal(
		retry.report.correlationId,
		"exchange-1",
		"the retry named another correlation",
	);
	assert.equal(
		entriesOf(state, "agent-b", "unknown-1").length,
		0,
		"the retry queued a second copy of the work",
	);
	assert.equal(
		state.mailbox("agent-b").entries().length,
		0,
		"the retry queued work under another correlation",
	);
	assert.equal(
		state.retained.read("unknown-1"),
		undefined,
		"the retry requeued the work in the store of the retained handoffs",
	);
	assert.equal(
		readFileSync(entry, "utf8"),
		"{ this is not a mailbox entry\n",
		"the entry that cannot be read was replaced",
	);
});

test("the retry stops when the mailboxes of the deployment cannot be enumerated", () => {
	const state = fixture();

	// A deployment whose mailboxes cannot be listed is a deployment whose
	// copies are unknown: the retry cannot tell that no store holds the
	// work.
	const mailboxes = join(state.base, "mailboxes");
	mkdirSync(mailboxes, { recursive: true });
	rmSync(mailboxes, { recursive: true, force: true });
	writeFileSync(mailboxes, "the mailboxes are not a directory\n");

	state.registry.upsert(registration("agent-a", "session-a", state.workspace));
	const retry = publishRaw(publication("unknown-2", "exchange-2"), state);
	assert.equal(retry.status, 1, "the retry of an unknown state did not fail");
	assert.equal(retry.report.outcome, "failed");
	assert.match(
		retry.report.reason,
		/could not be enumerated/,
		"the reason does not name the enumeration of the mailboxes",
	);
	assert.equal(
		state.mailbox("agent-a").entries().length,
		0,
		"the retry queued work under another correlation",
	);
});

test("the retry stops when the record of the retained store cannot be read", () => {
	const state = fixture();

	// The work waits for an instance, so the store of the retained
	// handoffs holds the record of the work.
	const first = publish(publication("unknown-3", "exchange-3"), state);
	assert.equal(first.outcome, "retained");
	const record = join(state.base, "retained", "unknown-3.json");
	assert.ok(record && state.retained.read("unknown-3"));

	// The record cannot be decoded any more: the state of the work is
	// unknown, and it is not gone.
	writeFileSync(record, "{ this is not a retained handoff\n");

	state.registry.upsert(registration("agent-a", "session-a", state.workspace));
	const retry = publishRaw(publication("unknown-3", "exchange-3"), state);
	assert.equal(retry.status, 1, "the retry of an unknown state did not fail");
	assert.equal(retry.report.outcome, "failed");
	assert.match(
		retry.report.reason,
		/store of the retained handoffs holds the handoff and cannot be read/,
		"the reason does not name the store that cannot be read",
	);
	assert.equal(
		entriesOf(state, "agent-a", "unknown-3").length,
		0,
		"the retry queued a second copy of the work",
	);
});

test("the retry stops when a mailbox cannot be read and the work waits for a recipient", () => {
	const state = fixture();

	// The work waits for an instance, so the store of the retained handoffs
	// holds the record of the work and the record is free to be dispatched.
	const first = publish(publication("unknown-4", "exchange-4"), state);
	assert.equal(first.outcome, "retained");

	// A copy of the work in another mailbox cannot be decoded: the work
	// may have been delivered already, so it may not be dispatched again.
	const directory = join(state.base, "mailboxes", "agent-a");
	mkdirSync(directory, { recursive: true });
	writeFileSync(join(directory, "unknown-4.json"), "{ this is not a mailbox entry\n");

	state.registry.upsert(registration("agent-b", "session-b", state.workspace));
	const retry = publishRaw(publication("unknown-4", "exchange-4"), state);
	assert.equal(retry.status, 1, "the retry of an unknown state did not fail");
	assert.equal(retry.report.outcome, "failed");
	assert.match(
		retry.report.reason,
		/mailbox of agent-a holds the handoff and cannot be read/,
		"the reason does not name the mailbox that cannot be read",
	);
	assert.equal(
		entriesOf(state, "agent-b", "unknown-4").length,
		0,
		"the retry dispatched a work whose delivery state is unknown",
	);
});

test("the receiver of an instance does not pick up a work whose copy cannot be read", async () => {
	const state = fixture();

	// The work waits for an instance: the store of the retained handoffs
	// holds the record of the work.
	const first = publish(publication("unknown-5", "exchange-5"), state);
	assert.equal(first.outcome, "retained");

	// A copy of the work waits in the mailbox of a recipient that runs no
	// more, and its bytes cannot be decoded: the delivery state of the work
	// is unknown.
	state.mailbox("agent-a").publish(
		createPlanHandoffMessage({
			id: "unknown-5",
			correlationId: "exchange-5",
			sender: {
				agentId: "codex",
				sessionId: "codex-cli",
				workspace: state.workspace,
			},
			recipient: {
				agentId: "agent-a",
				sessionId: "session-a",
				generation: 1,
				workspace: state.workspace,
			},
			plan: { revision: "1", summary: "the plan of the fixture", payload: "the plan" },
			action: "review",
		}),
	);
	const file = join(state.base, "mailboxes", "agent-a", "unknown-5.json");
	const repaired = readFileSync(file, "utf8");
	writeFileSync(file, "{ this is not a mailbox entry\n");

	// The instance of the workspace comes online and its receiver picks the
	// work up. The publish command is never run: the automatic path of the
	// receiver is the one that has to hold.
	const live = registration("agent-b", "session-b", state.workspace);
	const delivered = [];
	const rounds = [];
	const receiver = startPlanReceiver({
		registration: live,
		mailbox: state.mailbox("agent-b"),
		deliver: (message) => {
			delivered.push(message);
		},
		rebind: () => {
			rounds.push(
				rebindRetainedHandoffs({
					retained: state.retained,
					registrations: [live],
					mailbox: (agentId) => state.mailbox(agentId),
					mailboxes: [
						state.mailbox("agent-a"),
						state.mailbox("agent-b"),
					],
					workspace: state.workspace,
					now: () => 2_000,
				}),
			);
		},
	});

	await receiver.poll();

	// The work is not handed over: the state of the copy is unknown.
	assert.equal(delivered.length, 0, "the work was handed over over an unknown state");
	assert.equal(
		entriesOf(state, "agent-b", "unknown-5").length,
		0,
		"the receiver queued a second copy of the work",
	);
	assert.equal(
		state.retained.read("unknown-5")?.state,
		"awaiting-recipient",
		"the work was claimed over an unknown state",
	);
	assert.equal(
		readFileSync(file, "utf8"),
		"{ this is not a mailbox entry\n",
		"the copy of the mailbox was replaced",
	);
	assert.match(
		rounds[0].waiting[0].reason,
		/mailbox of agent-a holds the handoff and cannot be read/,
		"the reason does not name the mailbox that cannot be read",
	);

	// The copy is repaired: the work waits for a recipient once more and
	// reaches the session exactly once.
	writeFileSync(file, repaired);
	await receiver.poll();

	assert.equal(delivered.length, 1, "the work was not delivered after the recovery");
	assert.equal(
		entriesOf(state, "agent-b", "unknown-5").length,
		1,
		"the work was queued twice",
	);
	assert.equal(
		state.retained.read("unknown-5")?.state,
		"claimed",
		"the work was not claimed after the recovery",
	);
});

test("the receiver of an instance does not pick up a work that an offline agent already took", async () => {
	const state = fixture();

	// Two works wait for a recipient, and the store of the retained
	// handoffs holds the record of each of them.
	const taken = publish(publication("offline-1", "exchange-1"), state);
	assert.equal(taken.outcome, "retained");
	const accepted = publish(publication("offline-2", "exchange-2"), state);
	assert.equal(accepted.outcome, "retained");

	// The copies of the works wait in the mailbox of a recipient that runs
	// no more: the first one was taken by a session, the second one was
	// delivered.
	state
		.mailbox("agent-a")
		.publish(messageOf(state, "offline-1", "exchange-1", "agent-a", "session-a"));
	state.mailbox("agent-a").claim("offline-1");
	state
		.mailbox("agent-a")
		.publish(messageOf(state, "offline-2", "exchange-2", "agent-a", "session-a"));
	state.mailbox("agent-a").claim("offline-2");
	state.mailbox("agent-a").acknowledge("offline-2");

	// The instance of the workspace comes online and its receiver picks the
	// works up. The publish command is never run.
	const live = registration("agent-b", "session-b", state.workspace);
	const delivered = [];
	const rounds = [];
	const receiver = startPlanReceiver({
		registration: live,
		mailbox: state.mailbox("agent-b"),
		deliver: (message) => {
			delivered.push(message);
		},
		rebind: () => {
			rounds.push(
				rebindRetainedHandoffs({
					retained: state.retained,
					registrations: [live],
					mailbox: (agentId) => state.mailbox(agentId),
					mailboxes: [
						state.mailbox("agent-a"),
						state.mailbox("agent-b"),
					],
					workspace: state.workspace,
					now: () => 2_000,
				}),
			);
		},
	});

	await receiver.poll();

	// The works are not handed over: one of them was taken by a session
	// and the other one was delivered.
	assert.equal(delivered.length, 0, "a work was handed over over a copy that was taken already");
	assert.equal(
		entriesOf(state, "agent-b", "offline-1").length,
		0,
		"a second copy of the taken work was queued",
	);
	assert.equal(
		entriesOf(state, "agent-b", "offline-2").length,
		0,
		"a second copy of the delivered work was queued",
	);
	assert.equal(
		state.retained.read("offline-1")?.state,
		"awaiting-recipient",
		"the work of the taken copy was claimed",
	);
	assert.equal(
		state.retained.read("offline-2")?.state,
		"awaiting-recipient",
		"the work of the delivered copy was claimed",
	);

	// The copies keep their state: the evidence of the work is never
	// touched.
	assert.equal(
		state.mailbox("agent-a").lookup("offline-1").entry.state,
		"claimed",
	);
	assert.equal(
		state.mailbox("agent-a").lookup("offline-2").entry.state,
		"delivered",
	);

	// The reasons name the state of every copy.
	const reasons = rounds[0].waiting.map((entry) => entry.reason);
	assert.ok(
		reasons.some((reason) => /was claimed in the mailbox of agent-a/.test(reason)),
		"the reason does not name the taken copy",
	);
	assert.ok(
		reasons.some((reason) =>
			/was delivered in the mailbox of agent-a and stays accepted/.test(reason),
		),
		"the reason does not name the delivered copy",
	);
});

test("the user cancellation at the boundary of the move keeps the work out of the store", () => {
	const state = fixture();

	// The copy of the work waits in the mailbox of a recipient that runs
	// no more: the move takes the work back into the store of the
	// retained handoffs.
	const built = messageOf(
		state,
		"retry-move-1",
		"exchange-move-1",
		"agent-a",
		"session-a",
	);
	state.mailbox("agent-a").publish(built);

	// The user cancels the copy right before the invalidation of the
	// move: the decision arrives at the boundary of the transition.
	let predecessor;
	predecessor = new Mailbox(join(state.base, "mailboxes", "agent-a"), {
		agentId: "agent-a",
		beforeInvalidate: (id) => {
			predecessor.cancel(id, "user");
		},
	});

	const options = {
		retained: state.retained,
		registrations: [],
		mailbox: (agentId) =>
			agentId === "agent-a" ? predecessor : state.mailbox(agentId),
		mailboxes: [predecessor],
		now: () => 2_000,
	};
	const search = storedHandoff(options, built.id);
	assert.equal(search.outcome, "found");
	const outcome = returnUndeliveredWork(options, search.stored);

	// The cancellation of the user is final: the work is not taken back
	// into the store, and the copy keeps the decision of the user.
	assert.equal(outcome?.outcome, "cancelled");
	const record = state.retained.read("retry-move-1");
	assert.equal(record?.state, "cancelled");
	const copy = predecessor.lookup("retry-move-1");
	assert.equal(copy.outcome, "found");
	assert.equal(copy.entry.state, "cancelled");
	assert.equal(copy.entry.cancelledBy, "user");
});

test("the receiver of an instance does not deliver a work that the user cancelled after the round selected it", async () => {
	const state = fixture();

	// The work waits for an instance: the store of the retained handoffs
	// holds the record of the work.
	const published = publish(publication("cancel-race-1", "exchange-1"), state);
	assert.equal(published.outcome, "retained");

	// The instance of the workspace comes online and its receiver picks the
	// work up.
	const live = registration("agent-b", "session-b", state.workspace);
	const delivered = [];
	const receiver = startPlanReceiver({
		registration: live,
		mailbox: state.mailbox("agent-b"),
		deliver: (message) => {
			delivered.push(message);
		},
		rebind: () => {
			rebindRetainedHandoffs({
				retained: state.retained,
				registrations: [live],
				mailbox: (agentId) => state.mailbox(agentId),
				mailboxes: [state.mailbox("agent-a"), state.mailbox("agent-b")],
				workspace: state.workspace,
				now: () => 2_000,
			});
		},
		// The user cancels the copy after the round selected it and before
		// the claim: the decision arrives at the boundary of the delivery.
		defer: (message) => {
			state.mailbox("agent-b").cancel(message.id, "user");
			return false;
		},
	});

	await receiver.poll();

	// The work is not delivered: the cancellation of the user wins over the
	// receiver that selected the work before the cancellation.
	assert.equal(
		delivered.length,
		0,
		"the work was delivered although the user cancelled it",
	);
	const copy = state.mailbox("agent-b").lookup("cancel-race-1");
	assert.equal(copy.outcome, "found");
	assert.equal(copy.entry.state, "cancelled");
	assert.equal(copy.entry.cancelledBy, "user");
});
