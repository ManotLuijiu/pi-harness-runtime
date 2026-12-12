/**
 * The release of the hold of a handoff.
 *
 * The state of the handoffs lives under the home of the user, so the
 * tests run the real command with a temporary home: the state of the
 * machine stays out of it, and the command is the one the owner runs.
 *
 * A record that cannot be read is not a record that is gone: the release
 * has to name the unknown state instead of reporting a handoff that
 * does not exist.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	realpathSync,
	writeFileSync,
} from "node:fs";
import { tmpdir, hostname } from "node:os";
import { join, resolve } from "node:path";

import {
	createPlanHandoffMessage,
	Mailbox,
	PendingHandoffStore,
	RegistrationStore,
} from "../packages/plan-handoff/dist/index.js";

const repoRoot = resolve(import.meta.dirname, "..");
const TEST_TIMEOUT_MS = 120_000;

/**
 * A temporary home with the state of the handoffs of the user.
 */
function fixture() {
	const home = realpathSync(mkdtempSync(join(tmpdir(), "codex-release-home-")));
	const base = join(home, ".pi-harness-runtime", "plan-handoff");
	return {
		home,
		base,
		registry: new RegistrationStore(join(base, "agents")),
		retained: new PendingHandoffStore(join(base, "retained")),
		mailbox: new Mailbox(join(base, "mailboxes", "agent-a"), {
			agentId: "agent-a",
		}),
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
 * A held message of a handoff.
 */
function heldMessage(id, correlationId) {
	return createPlanHandoffMessage({
		id,
		correlationId,
		sender: {
			agentId: "codex",
			sessionId: "codex-1",
			workspace: "/tmp/workspace",
		},
		recipient: {
			agentId: "agent-a",
			sessionId: "session-a",
			generation: 1,
			workspace: "/tmp/workspace",
		},
		plan: { revision: "1", summary: "The plan" },
		action: "inform",
		held: true,
		now: () => 1_000,
	});
}

/**
 * Run the status command in the temporary home.
 */
function status(args, state) {
	return execFileSync(
		"bun",
		[join(repoRoot, "scripts", "codex-status.ts"), ...args],
		{
			cwd: repoRoot,
			env: { ...process.env, HOME: state.home },
			encoding: "utf8",
			timeout: TEST_TIMEOUT_MS - 10_000,
		},
	);
}

test("the release of a hold names an unknown state when the entry of the mailbox cannot be read", () => {
	const state = fixture();
	state.registry.upsert(
		registration("agent-a", "session-a", "/tmp/workspace"),
	);
	state.mailbox.publish(heldMessage("h1", "e1"));
	writeFileSync(
		join(state.base, "mailboxes", "agent-a", "h1.json"),
		"{ this is not a mailbox entry\n",
	);

	const output = status(["--release", "h1"], state);

	assert.match(
		output,
		/the state of the handoff is unknown: the message is not valid JSON/,
	);
	assert.doesNotMatch(output, /the handoff is not known/);
});

test("the release of a hold names an unknown state when the record of the retained store cannot be read", () => {
	const state = fixture();
	mkdirSync(join(state.base, "retained"), { recursive: true });
	writeFileSync(
		join(state.base, "retained", "h1.json"),
		"{ this is not a retained handoff\n",
	);

	const output = status(["--release", "h1"], state);

	assert.match(
		output,
		/the state of the handoff is unknown: the handoff is not valid JSON/,
	);
	assert.doesNotMatch(output, /the handoff is not known/);
});

test("the release of a hold still releases a hold that can be read", () => {
	const state = fixture();
	state.registry.upsert(
		registration("agent-a", "session-a", "/tmp/workspace"),
	);
	state.mailbox.publish(heldMessage("h1", "e1"));

	const output = status(["--release", "h1"], state);

	assert.match(output, /the hold of the handoff is released/);
	const entry = state.mailbox.lookup("h1");
	assert.equal(entry.outcome, "found");
	assert.equal(entry.entry.message.held, false);
});

test("the release of a hold of a handoff that no store knows still says so", () => {
	const state = fixture();

	const output = status(["--release", "h1"], state);

	assert.match(output, /the handoff is not known/);
});
