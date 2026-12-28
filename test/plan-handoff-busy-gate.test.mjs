/**
 * The gate that holds a message while the session is busy.
 *
 * A plan that reaches a session that is busy on other work waits in the
 * mailbox of the instance instead of being handed over, and the sender
 * learns why the handover has not happened. The gate of that wait is the
 * one of the receiver, and the live binding of that gate is the one of the
 * extension: it reads the real state of the session.
 *
 * The tests use temporary directories and a fake session: no real session,
 * no real store of the machine, no provider. The store of the replies is
 * the production one, in a temporary directory, so the proof of the reason
 * that the sender receives is the proof of the real store.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { deliverPlanToWorkspace } from "../harness/plan-handoff-delivery.ts";
import {
	claimPlan,
	receivePlans,
	acknowledgePlan,
} from "../harness/plan-handoff-bridge.ts";
import {
	planWaitingReason,
	startPlanReceiver,
} from "../harness/plan-handoff-receiver.ts";
import {
	Mailbox,
	PairingStore,
	PendingHandoffStore,
	ReplyStore,
} from "../packages/plan-handoff/dist/index.js";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const indexSource = readFileSync(join(root, "index.ts"), "utf8");
const receiverSource = readFileSync(
	join(root, "harness", "plan-handoff-receiver.ts"),
	"utf8",
);

/**
 * The body of a block of the source, from its marker to the brace that
 * closes it.
 *
 * A window of a fixed size is not enough: the defer of the receiver is a
 * block with the reason of the wait inside it, and a window that stops in
 * the middle of it hides the answer of the block.
 */
function blockOf(source, marker) {
	const start = source.indexOf(marker);
	if (start === -1) return "";
	const open = source.indexOf("{", start);
	let depth = 0;
	for (let i = open; i < source.length; i++) {
		const char = source[i];
		if (char === "{") depth++;
		else if (char === "}") {
			depth--;
			if (depth === 0) return source.slice(open + 1, i);
		}
	}
	return "";
}

/**
 * The source of a block without its comments.
 *
 * A comment carries the text of the code it talks about, so a match
 * against the source of a block finds a line that is commented out and
 * proves nothing. The comments of the block are removed before the match.
 */
function withoutComments(source) {
	return source
		.split("\n")
		.map((line) => {
			const at = line.indexOf("//");
			return at === -1 ? line : line.slice(0, at);
		})
		.join("\n");
}

/**
 * The files of a directory tree, with their paths.
 */
function filesOf(directory) {
	const found = [];
	const walk = (current) => {
		let entries;
		try {
			entries = readdirSync(current, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			const path = join(current, entry.name);
			if (entry.isDirectory()) walk(path);
			else found.push(path);
		}
	};
	walk(directory);
	return found;
}

/**
 * A temporary directory for a fixture.
 *
 * The directory is returned with its path, so the test can remove it when
 * it is done: a fixture that leaves its directories behind fills the disk
 * of the machine with the runs of the suite.
 */
function temporary() {
	return mkdtempSync(join(tmpdir(), "plan-handoff-busy-gate-"));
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
		host: "host-a",
		pid: 1,
		modelLabel: "minimax",
		busy: false,
		paused: false,
		startedAt: 1_000,
		heartbeatAt: 1_000,
	};
}

/**
 * The stores of a fixture.
 *
 * The stores live in one temporary directory, so the test removes it when
 * it is done.
 */
function stores() {
	const base = temporary();
	const mailboxes = new Map();
	return {
		base,
		/**
		 * The workspace of the plan, inside the directory of the fixture.
		 *
		 * The path is resolved before it is used: the routing resolves the
		 * workspace of the plan, and a temporary directory that is a
		 * symbolic link would put the plan outside of its own workspace.
		 */
		workspace() {
			const workspace = join(base, "workspace");
			mkdirSync(workspace, { recursive: true });
			return realpathSync(workspace);
		},
		mailbox(agentId) {
			const existing = mailboxes.get(agentId);
			if (existing) return existing;
			const mailbox = new Mailbox(join(base, "mailboxes", agentId));
			mailboxes.set(agentId, mailbox);
			return mailbox;
		},
		retained: new PendingHandoffStore(join(base, "retained")),
		pairings: new PairingStore(join(base, "pairings.json")),
		/**
		 * The store of the replies, the production one in a temporary
		 * directory. The directory of the real store is fixed to the home
		 * of the user, so a test that used it would write into the state
		 * of the machine.
		 */
		replies: new ReplyStore(join(base, "replies")),
		/**
		 * The files of the store of the replies.
		 *
		 * The store writes one file per reply, so the count of the files
		 * is the count of the replies: a reply that is written twice under
		 * one name is one file, and the count says how many replies the
		 * receiver wrote.
		 */
		replyFiles() {
			return filesOf(join(base, "replies")).filter((path) =>
				path.endsWith(".json"),
			);
		},
		cleanup() {
			rmSync(base, { recursive: true, force: true });
		},
	};
}

/**
 * Route a plan into the mailbox of the recipient the routing selects.
 */
function route(fixture, { workspace, registrations, pairing }) {
	writeFileSync(join(workspace, "plan.md"), "# the plan\n");
	return deliverPlanToWorkspace({
		workspace,
		sender: { agentId: "codex", sessionId: "codex-1" },
		summary: "Codex finished a plan",
		reference: join(workspace, "plan.md"),
		registrations,
		host: "host-a",
		mailbox: fixture.mailbox,
		retained: fixture.retained,
		// The pairing of the fixture decides the recipient, so the
		// delivery reads no pairing of the user: the state of the machine
		// stays untouched.
		pairing: pairing ?? { agentId: registrations[0].agentId },
		correlationId: "exchange-1",
		now: () => 1_000,
	});
}

/**
 * A bridge that writes the replies into the store of the fixture.
 *
 * The bridge of the receiver is the real one, so the plan is claimed and
 * acknowledged as it is in a session. Only the replies go into the store
 * of the fixture, so the sender can read the reason of the wait back and
 * the state of the machine stays untouched.
 */
function bridgeOf(fixture) {
	const calls = [];
	return {
		/**
		 * The replies the receiver wrote, in the order it wrote them.
		 *
		 * The store of the replies writes one file per reply and replaces
		 * the file of an id it knows, so a reply that is written twice
		 * under one name is one file. The calls are the count that sees
		 * every write.
		 */
		calls,
		receive: (options) => receivePlans(options),
		claim: (agentId, messageId, mailbox) =>
			claimPlan(agentId, messageId, mailbox),
		acknowledge: (agentId, messageId, mailbox) =>
			acknowledgePlan(agentId, messageId, mailbox),
		reply: (message, event, detail) => {
			calls.push({ id: message.id, event, detail });
			fixture.replies.write({
				id: `${message.id}-${event}`,
				correlationId: message.correlationId,
				event,
				createdAt: 1_000,
				...(detail ? { detail } : {}),
			});
		},
	};
}

test("the gate names the busy session as the reason a message waits", () => {
	const busy = planWaitingReason({ busy: () => true });
	assert.equal(
		busy,
		"the session is busy with other work, so the plan waits",
		"the gate names the busy session",
	);
	assert.equal(
		planWaitingReason({ busy: () => false }),
		null,
		"a free session takes the plan",
	);
	assert.equal(
		planWaitingReason({}),
		null,
		"a session that says nothing waits for nothing",
	);
});

test("a paused session waits before a busy one does", () => {
	// The order of the reasons is the order of the waits: a paused
	// session does not act at all, a busy session has other work.
	const reason = planWaitingReason({
		paused: () => true,
		busy: () => true,
		pendingMessages: () => true,
	});
	assert.equal(reason, "the session is paused, so the plan waits");
});

/**
 * Wait for a fact that the production reaches on its own.
 *
 * The wait is bounded: a receiver that never polls again fails the test
 * instead of hanging it.
 */
async function waitFor(fact, timeoutMs) {
	const deadline = Date.now() + timeoutMs;
	while (!fact() && Date.now() < deadline) {
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	return fact();
}

test("the gate holds the message in the mailbox while the session is busy", async () => {
	const fixture = stores();

	try {
		const workspace = fixture.workspace();
		const reg = registration("agent-a", "session-a", workspace);
		route(fixture, { workspace, registrations: [reg] });

		const delivered = [];
		let busy = true;
		const bridge = bridgeOf(fixture);
		const receiver = startPlanReceiver({
			registration: reg,
			mailbox: fixture.mailbox(reg.agentId),
			bridge,
			deliver: (message) => {
				delivered.push(message);
			},
			defer: () => planWaitingReason({ busy: () => busy }),
			// The receiver of the production polls on its own: the round of
			// the test is short, so the handover does not wait for two
			// seconds.
			intervalMs: 10,
		});

		// The session is busy on other work: the message waits.
		assert.equal(await receiver.poll(), 0, "nothing was handed over");
		assert.equal(delivered.length, 0, "the session saw nothing");
		const waiting = fixture.mailbox("agent-a").pending();
		assert.equal(waiting.length, 1, "the message waits in the mailbox");
		// The sender reads the reason of the wait out of the store of the
		// replies: the exchange carries the reason of the gate.
		const replies = fixture.replies.read("exchange-1");
		const queued = replies.filter((reply) => reply.event === "queued");
		assert.equal(queued.length, 1, "the sender learns that the plan waits");
		assert.equal(
			queued[0].detail,
			"the session is busy with other work, so the plan waits",
			"the reason of the wait names the busy session",
		);
		assert.equal(
			replies.filter((reply) => reply.event === "received").length,
			0,
			"a message that waits is not received",
		);
		// A second round finds the same reason and writes no second
		// reply: the sender reads the reason once.
		assert.equal(await receiver.poll(), 0, "the message waits again");
		assert.equal(
			bridge.calls.filter((call) => call.event === "queued").length,
			1,
			"the receiver wrote the reason of the wait once",
		);
		assert.equal(
			fixture.replyFiles().length,
			1,
			"the receiver wrote one reply while the message waits",
		);

		// The session is free again: the message is handed over. The
		// receiver of the production polls on its own, so the handover waits
		// for the round of the receiver and not for a poll of the test: a
		// receiver that never polls again would keep the message in the
		// mailbox, and the test would say so.
		busy = false;
		receiver.start();
		assert.equal(
			await waitFor(() => delivered.length === 1, 5_000),
			true,
			"the receiver hands the message over on its own",
		);
		assert.equal(delivered.length, 1, "the session saw the message");
		assert.equal(
			fixture.mailbox("agent-a").read(delivered[0].id).state,
			"delivered",
			"the message leaves the mailbox as delivered",
		);
		// The exchange carries the receipt of the handover as well, and
		// the receiver wrote no reply twice.
		const after = fixture.replies.read("exchange-1");
		assert.equal(
			after.filter((reply) => reply.event === "received").length,
			1,
			"the sender learns that the plan was taken",
		);
		assert.equal(
			bridge.calls.filter((call) => call.event === "received").length,
			1,
			"the receiver wrote the receipt of the handover once",
		);
		assert.equal(
			fixture.replyFiles().length,
			2,
			"the receiver wrote the wait and the receipt, and nothing else",
		);
	} finally {
		fixture.cleanup();
	}
});

test("the live binding of the gate reads the state of the session", () => {
	// The gate of the receiver is bound with the extension: the busy
	// branch of the gate is the idle state of the session, and a session
	// that has messages that wait reads them first. A binding that names
	// another state lets a message reach a session that cannot take it.
	const defer = withoutComments(blockOf(indexSource, "defer: () => {"));
	assert.notEqual(defer, "", "the extension binds the gate of the receiver");
	assert.match(
		defer,
		/busy: \(\) => !ctx\.isIdle\(\)/,
		"the busy branch of the gate reads the idle state of the session",
	);
	assert.match(
		defer,
		/pendingMessages: \(\) => ctx\.hasPendingMessages\(\)/,
		"the gate reads the messages that wait",
	);
	assert.match(
		defer,
		/isExplicitlyPaused\?\.\(\) === true/,
		"the paused branch of the gate reads the pause of the session",
	);
	// The reason of the gate has to reach the receiver: a binding that
	// computes the reason and answers something else holds every message
	// without a reason, and the sender learns nothing. The block answers
	// exactly once, so an early answer cannot hold the gate open.
	const answers = defer.match(/\breturn\b/g) ?? [];
	assert.equal(answers.length, 1, "the block answers once");
	assert.match(
		defer,
		/return reason \?\? false;/,
		"the binding answers the reason of the gate to the receiver",
	);
	assert.match(
		indexSource,
		/defer: \(\) => \{[\s\S]{0,1200}?planWaitingReason\(\{/,
		"the gate is the defer of the receiver",
	);
});

test("the production bridge writes the reason of the wait into the reply store", () => {
	// The fixture of the tests writes the replies into a store of its own,
	// because the directory of the real store is fixed to the home of the
	// user. The bridge of the production is the one that carries the
	// reason of the wait to the sender, so it is proved here: it writes
	// the event and the detail of the wait into the store of the replies.
	const bridge = blockOf(receiverSource, "const realBridge: PlanReceiverBridge");
	assert.notEqual(bridge, "", "the receiver has a production bridge");
	assert.match(
		bridge,
		/planHandoffReplies\(\)\.write\(\{/,
		"the production bridge writes into the store of the replies",
	);
	assert.match(
		bridge,
		/event,/,
		"the production bridge writes the event of the reply",
	);
	assert.match(
		bridge,
		/\.\.\.\(detail \? \{ detail \} : \{\}\)/,
		"the production bridge writes the detail of the wait",
	);
	// The reply belongs to the exchange of the plan: the key of the reply
	// is the correlation of the message, and a message without a
	// correlation carries no reply.
	assert.match(
		bridge,
		/const correlationId = message\.correlationId;/,
		"the production bridge keys the reply by the correlation of the message",
	);
	assert.match(
		bridge,
		/if \(!correlationId\) return;/,
		"a message without a correlation carries no reply",
	);
});

test("a message that is held by the human waits in the mailbox as well", async () => {
	const fixture = stores();

	try {
		const workspace = fixture.workspace();
		const reg = registration("agent-a", "session-a", workspace);
		route(fixture, { workspace, registrations: [reg] });

		const delivered = [];
		const receiver = startPlanReceiver({
			registration: reg,
			mailbox: fixture.mailbox(reg.agentId),
			bridge: bridgeOf(fixture),
			deliver: (message) => {
				delivered.push(message);
			},
			hold: () => true,
		});

		assert.equal(await receiver.poll(), 0, "nothing was handed over");
		assert.equal(delivered.length, 0, "the session saw nothing");
		assert.equal(
			fixture.mailbox("agent-a").pending().length,
			1,
			"the message waits in the mailbox",
		);
		// The receiver read the message and held it, so the sender learns
		// that the message waits for the human.
		const queued = fixture.replies
			.read("exchange-1")
			.filter((reply) => reply.event === "queued");
		assert.equal(queued.length, 1, "the sender learns that the plan waits");
		assert.equal(
			queued[0].detail,
			"the plan waits for the human",
			"the reason of the wait names the human",
		);
	} finally {
		fixture.cleanup();
	}
});
