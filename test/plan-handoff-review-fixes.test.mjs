/**
 * The repairs of the confirmed findings of the review of the handoff.
 *
 * The review of the shipped diff found nine defects. Each of them is
 * proved here with the sequence that fails without its repair:
 *
 * - a handoff that names only a reference is delivered again (the hash of
 *   a reference is not a hash of the content),
 * - the addressed path answers with the identity that was stored,
 * - the retention keeps a released hold,
 * - the status and the receiver read one rule for the hold,
 * - the store of the retained handoffs refuses an identity that is not a
 *   name,
 * - an identity names one assignment across the stores of the deployment,
 * - a command runs through a link of the package,
 * - a handoff that could not be published is given back,
 * - the scope and the reports name the state that was found.
 *
 * The tests use temporary directories, the real commands and a synthetic
 * registration: no real session, no real store of the user, no provider.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir, hostname } from "node:os";
import { join, resolve } from "node:path";

import {
	Mailbox,
	PendingHandoffStore,
	RegistrationStore,
	createPlanHandoffMessage,
	hashPlanPayload,
} from "../packages/plan-handoff/dist/index.js";
import { validatePlanArtifact } from "../harness/plan-handoff-artifact.ts";
import { rebindRetainedHandoffs } from "../harness/plan-handoff-rebind.ts";

const repoRoot = resolve(import.meta.dirname, "..");

/** A test that starts processes has to say how long it may take. */
const TEST_TIMEOUT_MS = 120_000;

/**
 * A temporary home and a temporary workspace with a wiki document.
 */
function fixture() {
	const home = realpathSync(mkdtempSync(join(tmpdir(), "codex-fixes-home-")));
	const workspace = realpathSync(
		mkdtempSync(join(tmpdir(), "codex-fixes-workspace-")),
	);
	mkdirSync(join(workspace, "wiki"), { recursive: true });
	writeFileSync(join(workspace, "wiki", "plan.md"), "# The plan\n\nDo it.\n");
	const base = join(home, ".pi-harness-runtime", "plan-handoff");
	const mailboxes = new Map();
	return {
		home,
		workspace,
		base,
		retained: new PendingHandoffStore(join(base, "retained")),
		registry: new RegistrationStore(join(base, "agents")),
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
		startedAt: Date.now(),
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
 * Run the publish command and expect it to refuse.
 */
function publishExpectingRefusal(args, state, env = {}) {
	try {
		execFileSync(
			"bun",
			[join(repoRoot, "scripts", "codex-publish.ts"), ...args],
			{
				cwd: state.workspace,
				env: { ...process.env, HOME: state.home, ...env },
				encoding: "utf8",
				timeout: TEST_TIMEOUT_MS - 10_000,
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
 * A message of a handoff, as the publication writes it.
 */
function messageOf(state, options = {}) {
	return createPlanHandoffMessage({
		id: options.id ?? "handoff-1",
		correlationId: options.correlationId ?? "exchange-1",
		sender: {
			agentId: options.senderAgentId ?? "codex",
			sessionId: "codex-1",
			workspace: state.workspace,
			label: "codex",
		},
		recipient: {
			agentId: "agent-a",
			sessionId: "session-a",
			generation: 1,
			workspace: state.workspace,
		},
		plan: {
			revision: "1",
			summary: "The plan",
			...(options.reference === undefined
				? {}
				: { reference: options.reference }),
			...(options.payload === undefined ? {} : { payload: options.payload }),
			...(options.hash === undefined ? {} : { hash: options.hash }),
		},
		action: "inform",
	});
}

test("a plan that names only a reference is delivered like the watcher delivers it", () => {
	const state = fixture();
	// The message of the watcher: it names a path and it carries no
	// content, so its hash is the hash of that path.
	const message = messageOf(state, { reference: "wiki/plan.md" });

	const result = validatePlanArtifact({
		message,
		workspace: state.workspace,
	});

	assert.equal(result.ok, true, result.reason);
	assert.equal(result.source, "reference");
});

test("a plan that carries the hash of the content is still refused when the file changed", () => {
	const state = fixture();
	const message = messageOf(state, {
		reference: "wiki/plan.md",
		hash: hashPlanPayload("# The original plan\n"),
	});

	writeFileSync(join(state.workspace, "wiki", "plan.md"), "# Another plan\n");

	const result = validatePlanArtifact({
		message,
		workspace: state.workspace,
	});

	assert.equal(result.ok, false);
	assert.match(result.reason, /changed since it was published/);
});

test("the retry of an addressed publication names the exchange that was stored", () => {
	const state = fixture();
	state.registry.upsert(registration("agent-a", "session-a", state.workspace));

	const args = [
		"--file",
		"wiki/plan.md",
		"--intent",
		"review",
		"--handoff-id",
		"addressed-1",
		"--json",
	];
	const first = publish(args, state);
	const second = publish(args, state);

	assert.equal(first.outcome, "addressed");
	assert.equal(second.outcome, "addressed");
	assert.equal(
		second.correlationId,
		first.correlationId,
		"the retry named another exchange",
	);
	assert.equal(second.handoffId, first.handoffId);

	const mailbox = new Mailbox(join(state.base, "mailboxes", "agent-a"));
	assert.equal(mailbox.entries().length, 1, "the retry created a second plan");
});

test("the retention keeps a released hold", () => {
	const state = fixture();
	publish(
		[
			"--file",
			"wiki/plan.md",
			"--intent",
			"review",
			"--handoff-id",
			"released-1",
			"--json",
		],
		state,
	);

	const record = state.retained.read("released-1");
	assert.ok(record, "the handoff was not retained");
	assert.equal(
		record.held,
		false,
		"the record does not carry the release of the hold",
	);

	// The receiver comes online with the manual mode on: the publication
	// decided that the plan is handed over, so the receiver does not hold
	// it again.
	const result = rebindRetainedHandoffs({
		retained: state.retained,
		registrations: [
			registration("agent-a", "session-a", state.workspace),
		],
		mailbox: (id) => state.mailbox(id),
		mailboxes: [state.mailbox("agent-a")],
		workspace: state.workspace,
		now: () => Date.now(),
	});
	assert.equal(result.rebound.length, 1, "the plan was not handed over");
	const queued = state.mailbox("agent-a").pending();
	assert.equal(queued.length, 1);
	assert.equal(
		queued[0].message.held,
		false,
		"the plan does not carry the release of the hold",
	);
});

test("the status names the hold that the receiver applies", () => {
	const state = fixture();
	state.registry.upsert(registration("agent-a", "session-a", state.workspace));

	// The plan of the watcher: it carries no hold of its own, so the
	// environment of the reader decides.
	state.mailbox("agent-a").publish(messageOf(state, { reference: "wiki/plan.md" }));

	const rows = JSON.parse(status(["--json"], state, { CODEX_MANUAL_MODE: "true" }));

	assert.equal(rows.length, 1);
	assert.equal(
		rows[0].state,
		"held",
		"the status does not name the hold of the receiver",
	);
});

test("the store of the retained handoffs refuses an identity that is not a name", () => {
	const state = fixture();
	const outside = join(state.base, "escape.json");

	assert.throws(
		() =>
			state.retained.retain({
				id: "../escape",
				correlationId: "exchange-1",
				workspace: state.workspace,
				state: "awaiting-recipient",
				createdAt: Date.now(),
				expiresAt: Date.now() + 1_000,
				sender: { agentId: "codex", sessionId: "codex-1" },
				action: "review",
				hash: hashPlanPayload("# The plan\n"),
				summary: "The plan",
			}),
		/not a name/,
	);
	assert.equal(existsSync(outside), false, "a file outside the store was written");
	assert.equal(state.retained.read("../escape"), undefined);
});

test("an identity names one assignment across the stores of the deployment", () => {
	const state = fixture();
	publish(
		[
			"--file",
			"wiki/plan.md",
			"--intent",
			"review",
			"--handoff-id",
			"cross-1",
			"--json",
		],
		state,
	);

	// An instance comes up, and the same identity is published again with
	// another document: the identity is taken in the store of the retained
	// handoffs, so the publication is refused.
	state.registry.upsert(registration("agent-a", "session-a", state.workspace));
	writeFileSync(join(state.workspace, "wiki", "other.md"), "# Another\n");

	const error = publishExpectingRefusal(
		[
			"--file",
			"wiki/other.md",
			"--intent",
			"review",
			"--handoff-id",
			"cross-1",
			"--json",
		],
		state,
	);
	assert.match(String(error.stderr), /names another assignment/);
	assert.equal(state.retained.list().length, 1);
});

test("an identity of a mailbox of the deployment is refused as well", () => {
	const state = fixture();
	state.registry.upsert(registration("agent-a", "session-a", state.workspace));

	// The first publication is addressed to the instance: the mailbox of
	// the instance holds the identity.
	const addressed = publish(
		[
			"--file",
			"wiki/plan.md",
			"--intent",
			"review",
			"--handoff-id",
			"cross-2",
			"--json",
		],
		state,
	);
	assert.equal(addressed.outcome, "addressed");

	// The instance ends, and the same identity is published again with
	// another document: the identity is taken in the mailbox of the
	// instance that ended, so the publication is refused.
	state.registry.remove("agent-a");
	writeFileSync(join(state.workspace, "wiki", "other.md"), "# Another\n");

	const error = publishExpectingRefusal(
		[
			"--file",
			"wiki/other.md",
			"--intent",
			"review",
			"--handoff-id",
			"cross-2",
			"--json",
		],
		state,
	);
	assert.match(String(error.stderr), /names another assignment/);
	assert.equal(state.retained.list().length, 0);
});

test("a command runs through a link of the package", () => {
	const state = fixture();
	const directory = join(state.home, "bin");
	mkdirSync(directory, { recursive: true });
	const link = join(directory, "harness-codex-status");
	symlinkSync(join(repoRoot, "scripts", "codex-status.ts"), link);

	// Node keeps the path of the link, so the program has to find itself
	// by its real path. Bun resolves the link and hides the difference.
	const result = spawnSync("node", [link, "--json"], {
		cwd: state.workspace,
		encoding: "utf8",
		timeout: TEST_TIMEOUT_MS - 10_000,
		env: { ...process.env, HOME: state.home },
	});

	assert.equal(result.status, 0, result.stderr);
	assert.deepEqual(JSON.parse(result.stdout), []);
});

test("a handoff that could not be published is given back", () => {
	const state = fixture();
	state.retained.retainWithExpiry(
		{
			id: "given-back-1",
			correlationId: "exchange-1",
			workspace: state.workspace,
			state: "awaiting-recipient",
			createdAt: Date.now(),
			sender: { agentId: "codex", sessionId: "codex-1" },
			action: "review",
			hash: hashPlanPayload("# The plan\n"),
			summary: "The plan",
			payload: "# The plan\n",
		},
		Date.now(),
	);

	const failing = {
		publish() {
			throw new Error("the mailbox is not writable");
		},
	};
	const result = rebindRetainedHandoffs({
		retained: state.retained,
		registrations: [
			registration("agent-a", "session-a", state.workspace),
		],
		mailbox: () => failing,
		mailboxes: [state.mailbox("agent-a")],
		workspace: state.workspace,
		now: () => Date.now(),
	});

	assert.equal(result.rebound.length, 0);
	assert.equal(
		result.waiting[0].reason,
		"the handoff could not be published into the mailbox",
	);
	const record = state.retained.read("given-back-1");
	assert.equal(
		record.state,
		"awaiting-recipient",
		"the handoff was not given back to the rebind",
	);
});

test("the scope of a publication is resolved against the workspace", () => {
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
			"scope-1",
			"--json",
		],
		state,
	);

	const record = state.retained.read("scope-1");
	assert.deepEqual(record.scope.paths, ["src/one.ts"]);

	const error = publishExpectingRefusal(
		[
			"--file",
			"wiki/plan.md",
			"--intent",
			"implement",
			"--scope",
			"../outside.ts",
			"--handoff-id",
			"scope-2",
			"--json",
		],
		state,
	);
	assert.match(String(error.stderr), /outside the workspace/);
});

test("the reports name the state that was found", () => {
	const state = fixture();
	const args = [
		"--file",
		"wiki/plan.md",
		"--intent",
		"review",
		"--handoff-id",
		"state-1",
		"--json",
	];
	publish(args, state);

	// The handoff was claimed by an instance whose mailbox cannot be read:
	// the claim cannot be reconciled, so the retry says that the handoff is
	// claimed instead of claiming that it waits for a recipient.
	mkdirSync(join(state.base, "mailboxes"), { recursive: true });
	writeFileSync(join(state.base, "mailboxes", "agent-a"), "not a mailbox");
	state.retained.claim(
		"state-1",
		registration("agent-a", "session-a", state.workspace),
		Date.now(),
	);
	const retry = publish(args, state);
	assert.equal(retry.outcome, "retained");
	assert.match(retry.reason, /its state is claimed/);

	// The release of a handoff that was never held says that it was not
	// held, and the release of an unknown handoff says that it is unknown.
	assert.match(status(["--release", "state-1"], state), /not held/);
	assert.match(status(["--release", "unknown-1"], state), /not known/);
});
