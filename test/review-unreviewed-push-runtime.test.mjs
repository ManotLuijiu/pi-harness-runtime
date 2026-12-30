/**
 * The runtime and the path of an unreviewed push.
 *
 * The owner decided on 2026-12-28: when Codex is away for more than six
 * hours, or the time is unknown, and the change is low risk, the change
 * may go to `develop` without a reviewer. The rules of the runtime:
 *
 * - A known return within six hours keeps the review in the queue, and
 *   the change waits for the reviewer.
 * - An unknown return, or a later one, opens the path of the unreviewed
 *   push, and the runtime says so.
 * - A dangerous change never goes: the owner gets one question per task.
 * - The runtime decides and reports. It never pushes, and a decision is
 *   never a physical push: the record of a push is written by the
 *   service, and it is never an approval.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentCommunicationRuntime } from "../harness/agent-communication/runtime.ts";
import { JobStore } from "../harness/agent-communication/store.ts";
import { AuthorshipRegistry } from "../harness/agent-communication/review/authorship.ts";
import { ReviewRuntime } from "../harness/agent-communication/review/runtime.ts";
import { ReviewStore } from "../harness/agent-communication/review/store.ts";
import { AvailabilityTracker } from "../harness/agent-communication/review/availability.ts";
import { ReviewQueue } from "../harness/agent-communication/review/queue.ts";
import {
	UNREVIEWED_WAIT_MS,
	UnreviewedPushService,
} from "../harness/agent-communication/review/unreviewed-push.ts";
import {
	UNREVIEWED_KIND,
	UnreviewedPushStore,
} from "../harness/agent-communication/review/unreviewed.ts";
import {
	classifyRisk,
	parseRiskLists,
} from "../harness/agent-communication/review/risk.ts";

const NOW = Date.parse("2026-12-29T10:00:00.000Z");

const LOW_RISK = { dangerous: false, reasons: [], files: 1, lines: 2 };
const DANGEROUS = {
	dangerous: true,
	reasons: ["the change touches the rules of the review: harness/x.ts"],
	files: 1,
	lines: 2,
};

const SENDER = { agentId: "minimax", sessionId: "s1", generation: 1 };

function temporary(prefix) {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function git(root, args) {
	return execFileSync("git", args, {
		cwd: root,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	});
}

/**
 * A repository with one commit, so that a change can be written into it.
 */
function repository() {
	const home = temporary("unreviewed-runtime-repo-");
	const root = join(home.dir, "workspace");
	mkdirSync(join(root, "src"), { recursive: true });
	git(root, ["init", "-q"]);
	git(root, ["config", "user.email", "review@example.com"]);
	git(root, ["config", "user.name", "review test"]);
	writeFileSync(join(root, "src/app.ts"), "export const value = 1;\n");
	git(root, ["add", "-A"]);
	git(root, ["commit", "-q", "-m", "the state before the task"]);
	const revision = git(root, ["rev-parse", "HEAD"]).trim();
	return { root, revision, cleanup: () => home.cleanup() };
}

/**
 * A worker that answers a review.
 *
 * The worker reads the request of the review and answers with the
 * verdict that the test wrote.
 */
function standIn(dir) {
	const path = join(dir, "codex");
	writeFileSync(
		path,
		`#!/usr/bin/env node
const fs = require("node:fs");
const self = process.argv[1];
if (process.argv[2] === "sandbox") { process.exit(0); }
const mcpAt = process.argv.indexOf("mcp");
if (mcpAt !== -1 && process.argv[mcpAt + 1] === "list") {
	process.stdout.write("[]");
	process.exit(0);
}
let data = "";
process.stdin.on("data", (chunk) => { data += chunk; });
process.stdin.on("end", () => {
	let answer = "";
	try { answer = fs.readFileSync(self + ".answer", "utf8"); } catch (error) { answer = ""; }
	process.stdout.write(JSON.stringify({
		type: "item.completed",
		item: { type: "agent_message", text: answer },
		model: "gpt-5-codex",
	}));
});
`,
		"utf8",
	);
	execFileSync("chmod", ["+x", path]);
	return path;
}

/**
 * The world of the service.
 */
function world(overrides = {}) {
	return {
		validation: () => ({ digest: "digest-a", passed: true }),
		pushDigest: () => "digest-a",
		pushDigestOfCommit: () => "digest-a",
		ownOpenFindings: () => 0,
		codexRequestedChanges: () => false,
		openUnreviewedPushes: () => 0,
		risk: () => LOW_RISK,
		// The reviewer is away: the machine tracked two failures.
		reviewerAvailability: () => ({ unavailable: true }),
		// The candidate commit carries the file of the task.
		candidateFiles: () => [{ path: "src/app.ts" }],
		...overrides,
	};
}

/**
 * A runtime with a service of an unreviewed push.
 *
 * The reviewer of the runtime is away: the tracker knows it after two
 * tries, and the words of the machine name the time of the return.
 */
function runtime(options = {}) {
	const repo = options.repo ?? repository();
	const home = temporary("unreviewed-runtime-home-");
	const store = new UnreviewedPushStore(home.dir);
	const service = new UnreviewedPushService({
		store,
		world: world(options.world),
		now: () => NOW,
	});
	const availability = new AvailabilityTracker();
	const queue = new ReviewQueue(home.dir);
	const events = [];
	const review = new ReviewRuntime({
		consult: new AgentCommunicationRuntime({
			store: new JobStore(join(home.dir, "jobs")),
			env: {
				...process.env,
				...(options.clis ? { PATH: `${options.clis}:${process.env.PATH}` } : {}),
			},
			stagingRoot: join(home.dir, "staging"),
			defaultTimeoutMs: 30_000,
			maxTimeoutMs: 120_000,
		}),
		store: new ReviewStore(home.dir),
		authors: new AuthorshipRegistry(home.dir),
		scope: () => ({
			taskId: options.taskId ?? "todos:1",
			startRevision: repo.revision,
			baselineFiles: {},
			chunks: [
				{ id: "chunk-1", files: options.files ?? ["src/app.ts"] },
			],
		}),
		sessionFamily: () => "minimax",
		defaultTimeoutMs: 30_000,
		availability,
		queue,
		unreviewedPush: service,
		events: (event) => {
			events.push(event);
		},
		workspace: () => repo.root,
	});
	// The change of the task: the file of the scope differs from the
	// state before the task.
	writeFileSync(
		join(repo.root, "src/app.ts"),
		"export const value = 1;\nexport const extra = 2;\n",
	);
	return {
		repo,
		home,
		review,
		service,
		store,
		queue,
		events,
		availability,
		cleanup: () => {
			repo.cleanup();
			home.cleanup();
		},
	};
}

/**
 * The lists of the classifier of the risk, as the machine reads them.
 */
function machineRiskLists() {
	const text = readFileSync(
		join(process.cwd(), "harness/agent-communication/review/risk-lists.json"),
		"utf8",
	);
	return parseRiskLists(text);
}

/**
 * A time in the words of the machine.
 *
 * The words of the machine name a whole second: the reader of the
 * availability reads "2026-12-29T16:00:00Z" and not a fraction of a
 * second, so the boundary of the six hours is the boundary of the
 * seconds.
 */
function at(ms) {
	return new Date(Math.floor(ms / 1000) * 1000)
		.toISOString()
		.replace(".000Z", "Z");
}

/**
 * The reviewer is away and comes back at the given time.
 *
 * The tracker needs two tries before the reviewer counts as away, and
 * the words of the machine name the time of the return.
 */
function away(availability, backAt) {
	const detail = backAt
		? `You've hit your usage limit. Try again at ${backAt}`
		: "You've hit your usage limit. Try again later";
	availability.observe("codex", "blocked-auth-or-quota", detail);
	availability.observe("codex", "blocked-auth-or-quota", detail);
	return availability.of("codex");
}

/**
 * An automatic review of the task.
 */
function request(repo) {
	return {
		target: "codex",
		scope: "chunk",
		chunkId: "chunk-1",
		requirements: "the task adds a value to the module",
		workspace: repo.root,
		sender: SENDER,
		automatic: true,
	};
}

test("a reviewer that is back in exactly six hours keeps the review in the queue", () => {
	const ctx = runtime();
	try {
		const state = away(
			ctx.availability,
			at(NOW + UNREVIEWED_WAIT_MS),
		);
		assert.equal(state.unavailable, true, "the reviewer is away");
		const started = ctx.review.start(request(ctx.repo));
		assert.equal(started.status, "refused");
		assert.match(started.diagnostic, /waits in the queue/);
		assert.equal(ctx.queue.list().length, 1, "the review waits in the queue");
		assert.equal(ctx.store.open().length, 0, "nothing was pushed");
		assert.equal(
			ctx.events.filter((event) => event.kind === "owner-question").length,
			0,
			"the owner is not asked",
		);
	} finally {
		ctx.cleanup();
	}
});

test("a return that is more than six hours away opens the unreviewed path", () => {
	const ctx = runtime();
	try {
		// One second past the six hours: the wait is over.
		away(ctx.availability, at(NOW + UNREVIEWED_WAIT_MS + 1000));
		const started = ctx.review.start(request(ctx.repo));
		assert.equal(started.status, "refused");
		assert.match(started.diagnostic, /may go to develop without a review/);
		assert.equal(ctx.store.open().length, 0, "the runtime records no push");
		assert.equal(
			ctx.events.filter((event) => event.kind === "owner-question").length,
			0,
			"the owner is not asked: the change may go",
		);
	} finally {
		ctx.cleanup();
	}
});

test("an unknown return time opens the unreviewed path", () => {
	const ctx = runtime();
	try {
		away(ctx.availability, undefined);
		const started = ctx.review.start(request(ctx.repo));
		assert.equal(started.status, "refused");
		assert.match(started.diagnostic, /may go to develop without a review/);
		assert.equal(ctx.store.open().length, 0, "the runtime records no push");
	} finally {
		ctx.cleanup();
	}
});

test("a dangerous change asks the owner once and never goes", () => {
	const ctx = runtime({ world: { risk: () => DANGEROUS } });
	try {
		away(ctx.availability, undefined);
		const started = ctx.review.start(request(ctx.repo));
		assert.equal(started.status, "refused");
		assert.match(started.diagnostic, /the owner decides/);
		assert.equal(ctx.store.open().length, 0, "nothing was pushed");
		const questions = ctx.events.filter(
			(event) => event.kind === "owner-question",
		);
		assert.equal(questions.length, 1, "the owner is asked once");
		assert.equal(questions[0].needsOwner, true);
		assert.equal(questions[0].todo, "todos:1");
		// A second refusal of the same task asks the owner again not:
		// one question per task is enough.
		const again = ctx.review.start(request(ctx.repo));
		assert.equal(again.status, "refused");
		assert.equal(
			ctx.events.filter((event) => event.kind === "owner-question").length,
			1,
			"the owner is asked once per task",
		);
	} finally {
		ctx.cleanup();
	}
});

test("a change of a lock file alone asks the owner once and never goes", () => {
	// The change of the task is the lock file and nothing else. A lock
	// file is not read by a reviewer, but it is a change of the
	// dependencies of the machine, and the rules of the risk see it.
	const ctx = runtime({
		files: ["bun.lock"],
		world: { risk: (files) => classifyRisk(files, machineRiskLists()) },
	});
	try {
		writeFileSync(
			join(ctx.repo.root, "bun.lock"),
			'{"lockfileVersion":1,"packages":{"a":{}}}\n',
		);
		away(ctx.availability, undefined);
		const started = ctx.review.start(request(ctx.repo));
		assert.equal(started.status, "refused");
		assert.match(started.diagnostic, /the owner decides/);
		assert.equal(ctx.store.open().length, 0, "nothing was pushed");
		const questions = ctx.events.filter(
			(event) => event.kind === "owner-question",
		);
		assert.equal(questions.length, 1, "the owner is asked once");
		assert.equal(questions[0].needsOwner, true);
	} finally {
		ctx.cleanup();
	}
});

test("the risk of the change sees the files that the review leaves out", () => {
	// A lock file is not read by a reviewer, but it is a change of the
	// dependencies of the machine, and the rules of the risk have to see
	// it. The scope leaves it out of the review; the risk must not.
	const seen = [];
	const ctx = runtime({
		files: ["src/app.ts", "bun.lock"],
		world: {
			risk: (files) => {
				seen.push(files);
				return DANGEROUS;
			},
		},
	});
	try {
		away(ctx.availability, undefined);
		ctx.review.start(request(ctx.repo));
		assert.equal(seen.length, 1, "the risk was asked");
		const paths = seen[0].map((file) => file.path);
		assert.ok(paths.includes("bun.lock"), "the lock file is in the risk");
		assert.ok(paths.includes("src/app.ts"), "the source is in the risk");
	} finally {
		ctx.cleanup();
	}
});

test("the runtime never emits a push event", () => {
	const ctx = runtime();
	try {
		away(ctx.availability, undefined);
		ctx.review.start(request(ctx.repo));
		assert.equal(
			ctx.events.filter((event) => event.kind === "pushed-unreviewed").length,
			0,
			"a decision is not a push",
		);
		assert.equal(
			ctx.events.filter((event) => event.kind === "committed").length,
			0,
			"the runtime commits nothing",
		);
	} finally {
		ctx.cleanup();
	}
});

test("the runtime authorizes a push and the record waits for the confirmation", () => {
	const ctx = runtime();
	try {
		const outcome = ctx.review.authorizeUnreviewedPush({
			todoId: "todos:1",
			commit: "abc1234",
			reason: "the reviewer is not available: usage limit",
		});
		assert.equal(outcome.kind, "authorized");
		assert.equal(ctx.store.open().length, 1);
		assert.equal(ctx.store.confirmed().length, 0, "the push did not happen yet");
		// The caller owns the push and confirms that it happened.
		assert.equal(ctx.review.confirmUnreviewedPush("abc1234"), true);
		assert.equal(ctx.store.confirmed().length, 1);
	} finally {
		ctx.cleanup();
	}
});

test("the push of an authorized change goes to develop and the record matches it", () => {
	// A local bare remote: the push of the caller is a real push, and
	// the ref of the remote is the fact that the push happened. The
	// message to the owner belongs to the card of Telegram and not to
	// this plan.
	const ctx = runtime();
	try {
		const bare = join(ctx.home.dir, "remote.git");
		git(ctx.repo.root, ["init", "-q", "--bare", bare]);
		git(ctx.repo.root, ["remote", "add", "origin", bare]);
		git(ctx.repo.root, ["checkout", "-q", "-b", "develop"]);
		git(ctx.repo.root, ["add", "-A"]);
		git(ctx.repo.root, ["commit", "-q", "-m", "the change of the task"]);
		const commit = git(ctx.repo.root, ["rev-parse", "HEAD"]).trim();

		const outcome = ctx.review.authorizeUnreviewedPush({
			todoId: "todos:1",
			commit,
			reason: "the reviewer is not available: usage limit",
		});
		assert.equal(outcome.kind, "authorized");
		assert.equal(ctx.store.open().length, 1, "the record waits for the push");
		assert.equal(ctx.store.confirmed().length, 0, "the push did not happen yet");

		// The caller owns the push: the runtime never pushes.
		git(ctx.repo.root, ["push", "-q", "origin", "develop"]);
		const remote = git(bare, ["rev-parse", "develop"]).trim();
		assert.equal(remote, commit, "the remote has the exact commit of the change");

		assert.equal(ctx.review.confirmUnreviewedPush(commit), true);
		const released = ctx.store.confirmed();
		assert.equal(released.length, 1, "the record of the push is released");
		assert.equal(released[0].kind, UNREVIEWED_KIND, "the record is never an approval");
		assert.equal(released[0].commit, commit, "the record names the commit");
		assert.ok(released[0].digest, "the record names the code that went");
		assert.equal(released[0].todoId, "todos:1");
	} finally {
		ctx.cleanup();
	}
});

test("a push that failed leaves no released record", () => {
	const ctx = runtime();
	try {
		// There is no remote: the push of the caller fails.
		const outcome = ctx.review.authorizeUnreviewedPush({
			todoId: "todos:1",
			commit: ctx.repo.revision,
			reason: "the reviewer is not available: usage limit",
		});
		assert.equal(outcome.kind, "authorized");
		assert.throws(() => git(ctx.repo.root, ["push", "-q", "origin", "develop"]));

		// The push did not happen: nothing is released, and the record
		// waits for the push that may come.
		assert.equal(
			ctx.store.confirmed().length,
			0,
			"a record of a push that failed was released",
		);
		assert.equal(ctx.store.open().length, 1, "the record waits");
	} finally {
		ctx.cleanup();
	}
});

test("the runtime refuses the push when the service is not registered", () => {
	const ctx = runtime();
	try {
		// A runtime without the service of an unreviewed push fails
		// closed: the push does not go without a reviewer.
		const bare = new ReviewRuntime({
			consult: new AgentCommunicationRuntime({
				store: new JobStore(join(ctx.home.dir, "jobs-bare")),
				env: { ...process.env },
				stagingRoot: join(ctx.home.dir, "staging-bare"),
			}),
			store: new ReviewStore(join(ctx.home.dir, "reviews-bare")),
			authors: new AuthorshipRegistry(join(ctx.home.dir, "authors-bare")),
			scope: () => undefined,
		});
		const outcome = bare.authorizeUnreviewedPush({
			todoId: "todos:1",
			commit: "abc1234",
			reason: "the reviewer is not available",
		});
		assert.equal(outcome.kind, "refused");
		assert.match(outcome.reasons.join(" "), /not registered/);
	} finally {
		ctx.cleanup();
	}
});

test("the review of the change closes the record of the push", async () => {
	const clis = temporary("unreviewed-runtime-cli-");
	const codex = standIn(clis.dir);
	writeFileSync(
		`${codex}.answer`,
		JSON.stringify({
			verdict: "approved",
			summary: "the change is read",
			coverage: ["src/app.ts"],
			limitations: ["none"],
			findings: [],
		}),
		"utf8",
	);
	const ctx = runtime({ clis: clis.dir });
	try {
		const outcome = ctx.review.authorizeUnreviewedPush({
			todoId: "todos:1",
			commit: "abc1234",
			reason: "the reviewer is not available: usage limit",
		});
		assert.equal(outcome.kind, "authorized");
		assert.equal(ctx.store.open().length, 1);
		// The reviewer came back, and the review of the change came
		// later: its verdict closes the record of the push.
		ctx.availability.observe("codex", "completed", "the reviewer is back");
		const started = ctx.review.start({
			...request(ctx.repo),
			automatic: false,
		});
		const record = await ctx.review.wait(started.jobId, 30_000);
		assert.equal(record.status, "completed");
		assert.equal(record.payload?.verdict, "approved");
		assert.equal(ctx.store.open().length, 0, "the record is closed");
		assert.equal(ctx.store.list()[0].status, "reviewed");
		assert.equal(ctx.store.list()[0].result, "approved");
	} finally {
		ctx.cleanup();
		clis.cleanup();
	}
});

test("the service authorizes a push without pushing it", () => {
	const repo = repository();
	const home = temporary("unreviewed-push-remote-");
	const remote = join(home.dir, "remote.git");
	git(home.dir, ["init", "-q", "--bare", remote]);
	git(repo.root, ["remote", "add", "origin", remote]);
	writeFileSync(
		join(repo.root, "src/app.ts"),
		"export const value = 1;\nexport const extra = 2;\n",
	);
	git(repo.root, ["add", "-A"]);
	git(repo.root, ["commit", "-q", "-m", "the change of the task"]);
	const commit = git(repo.root, ["rev-parse", "HEAD"]).trim();
	const store = new UnreviewedPushStore(home.dir);
	const service = new UnreviewedPushService({
		store,
		world: world(),
		now: () => NOW,
	});
	try {
		const outcome = service.authorize({
			todoId: "todos:1",
			commit,
			target: "develop",
			reason: "the reviewer is not available: usage limit",
			files: [{ path: "src/app.ts" }],
		});
		assert.equal(outcome.kind, "authorized");
		// The service never pushes: the remote has no branch at all.
		const refs = execFileSync(
			"git",
			["--git-dir", remote, "for-each-ref", "--format=%(refname)"],
			{ encoding: "utf8" },
		);
		assert.equal(refs.trim(), "", "no push happened");
		// The record is not an approval.
		const records = store.open();
		assert.equal(records.length, 1);
		assert.equal(records[0].kind, UNREVIEWED_KIND);
		assert.equal(records[0].status, "pending");
		assert.equal(records[0].commit, commit);
		assert.notEqual(records[0].kind, "approved");
		// The record lives outside the repository.
		assert.ok(store.file.startsWith(home.dir));
		assert.ok(readFileSync(store.file, "utf8").includes(commit));
	} finally {
		rmSync(home.dir, { recursive: true, force: true });
		repo.cleanup();
	}
});
