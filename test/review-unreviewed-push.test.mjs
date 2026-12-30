/**
 * The service of an unreviewed push.
 *
 * The owner decided on 2026-12-28: when Codex is not available for more
 * than six hours, or the time is unknown, and the change is low risk,
 * the change goes to `develop` without a reviewer. The service decides
 * and records; it never pushes.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	UNREVIEWED_WAIT_MS,
	UnreviewedPushService,
	backWithinSixHours,
} from "../harness/agent-communication/review/unreviewed-push.ts";
import {
	UNREVIEWED_KIND,
	UnreviewedPushStore,
} from "../harness/agent-communication/review/unreviewed.ts";

const LOW_RISK = { dangerous: false, reasons: [], files: 2, lines: 4 };
const DANGEROUS = {
	dangerous: true,
	reasons: ["the change touches the rules of the review: harness/x.ts"],
	files: 2,
	lines: 4,
};

const NOW = Date.parse("2026-12-29T10:00:00.000Z");

/**
 * The world of a change that may go.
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
		// The candidate commit carries one file.
		candidateFiles: () => [{ path: "docs/readme.md" }],
		...overrides,
	};
}

/**
 * The request of a push.
 */
function request(overrides = {}) {
	return {
		todoId: "todo-1",
		commit: "abc1234",
		target: "develop",
		reason: "the reviewer is not available: usage limit",
		files: [{ path: "docs/readme.md" }],
		...overrides,
	};
}

/**
 * A service with a store of its own.
 */
function service(options = {}) {
	const root = mkdtempSync(join(tmpdir(), "unreviewed-push-"));
	const store = new UnreviewedPushStore(root);
	const instance = new UnreviewedPushService({
		store,
		world: world(options.world),
		now: () => NOW,
		...options.service,
	});
	return { root, store, service: instance };
}

/**
 * Remove the directory of a service.
 */
function cleanup(root) {
	rmSync(root, { recursive: true, force: true });
}

test("a known return within six hours keeps the review in the queue", () => {
	const { root, store, service: instance } = service();
	try {
		const outcome = instance.authorize(
			request({ backAt: new Date(NOW + 3 * 60 * 60 * 1000).toISOString() }),
		);
		assert.equal(outcome.kind, "queued");
		assert.match(outcome.reason, /waits in the queue/);
		assert.deepEqual(store.open(), []);
	} finally {
		cleanup(root);
	}
});

test("a return that is more than six hours away opens the unreviewed path", () => {
	const { root, store, service: instance } = service();
	try {
		const outcome = instance.authorize(
			request({ backAt: new Date(NOW + UNREVIEWED_WAIT_MS + 1000).toISOString() }),
		);
		assert.equal(outcome.kind, "authorized");
		assert.equal(store.open().length, 1);
	} finally {
		cleanup(root);
	}
});

test("an unknown return time opens the unreviewed path", () => {
	const { root, store, service: instance } = service();
	try {
		const outcome = instance.authorize(request());
		assert.equal(outcome.kind, "authorized");
		assert.equal(store.open().length, 1);
	} finally {
		cleanup(root);
	}
});

test("a time that cannot be read is an unknown time", () => {
	assert.equal(backWithinSixHours(undefined, NOW), false);
	assert.equal(backWithinSixHours("not a time", NOW), false);
	assert.equal(
		backWithinSixHours(new Date(NOW + 60_000).toISOString(), NOW),
		true,
	);
});

test("a dangerous change is refused, whatever the wait", () => {
	const { root, store, service: instance } = service({
		world: { risk: () => DANGEROUS },
	});
	try {
		const outcome = instance.authorize(request());
		assert.equal(outcome.kind, "refused");
		assert.match(outcome.reasons.join(" "), /dangerous/);
		assert.deepEqual(store.open(), []);
	} finally {
		cleanup(root);
	}
});

test("the suites have to pass on exactly the code that is pushed", () => {
	const red = service({ world: { validation: () => ({ digest: "digest-a", passed: false }) } });
	try {
		const outcome = red.service.authorize(request());
		assert.equal(outcome.kind, "refused");
		assert.match(outcome.reasons.join(" "), /did not pass/);
	} finally {
		cleanup(red.root);
	}
	// The code of the commit is not the code that the suites measured:
	// the push does not go.
	const other = service({
		world: { pushDigestOfCommit: () => "digest-b" },
	});
	try {
		const outcome = other.service.authorize(request());
		assert.equal(outcome.kind, "refused");
		assert.match(outcome.reasons.join(" "), /digests differ/);
	} finally {
		cleanup(other.root);
	}
});

test("the push is judged on the code of the commit and not on the worktree", () => {
	// The worktree holds a code that the suites never measured, and the
	// commit carries the code that they measured: the push goes, because
	// the commit is what the branch receives.
	const good = service({
		world: {
			pushDigest: () => "digest-worktree",
			pushDigestOfCommit: () => "digest-a",
		},
	});
	try {
		const outcome = good.service.authorize(request());
		assert.equal(outcome.kind, "authorized");
	} finally {
		cleanup(good.root);
	}
	// The commit carries another code: the push does not go.
	const bad = service({
		world: {
			pushDigest: () => "digest-a",
			pushDigestOfCommit: () => "digest-other",
		},
	});
	try {
		const outcome = bad.service.authorize(request());
		assert.equal(outcome.kind, "refused");
		assert.match(outcome.reasons.join(" "), /digests differ/);
	} finally {
		cleanup(bad.root);
	}
});

test("an open finding of the own reviewer stops the push", () => {
	const { root, service: instance } = service({
		world: { ownOpenFindings: () => 2 },
	});
	try {
		const outcome = instance.authorize(request());
		assert.equal(outcome.kind, "refused");
		assert.match(outcome.reasons.join(" "), /own reviewer/);
	} finally {
		cleanup(root);
	}
});

test("a change request of Codex stops the push", () => {
	const { root, service: instance } = service({
		world: { codexRequestedChanges: () => true },
	});
	try {
		const outcome = instance.authorize(request());
		assert.equal(outcome.kind, "refused");
		assert.match(outcome.reasons.join(" "), /Codex already asked/);
	} finally {
		cleanup(root);
	}
});

test("at three open unreviewed pushes everything waits", () => {
	const { root, service: instance } = service({
		world: { openUnreviewedPushes: () => 3 },
	});
	try {
		const outcome = instance.authorize(request());
		assert.equal(outcome.kind, "refused");
		assert.match(outcome.reasons.join(" "), /unreviewed pushes are open/);
	} finally {
		cleanup(root);
	}
});

test("main never gets unreviewed code", () => {
	const { root, service: instance } = service();
	try {
		const outcome = instance.authorize(request({ target: "main" }));
		assert.equal(outcome.kind, "refused");
		assert.match(outcome.reasons.join(" "), /main belongs to the owner/);
	} finally {
		cleanup(root);
	}
});

test("the record of the push is released-unreviewed and never approved", () => {
	const { root, store, service: instance } = service();
	try {
		const outcome = instance.authorize(request());
		assert.equal(outcome.kind, "authorized");
		const record = store.open()[0];
		assert.equal(record.kind, UNREVIEWED_KIND);
		assert.notEqual(record.kind, "approved");
		assert.equal(record.status, "pending");
		assert.equal(record.commit, "abc1234");
		assert.equal(record.digest, "digest-a");
		assert.equal(record.todoId, "todo-1");
		assert.equal(record.reason, "the reviewer is not available: usage limit");
		assert.equal(record.risk.dangerous, false);
		assert.ok(Date.parse(record.time) > 0);
	} finally {
		cleanup(root);
	}
});

test("the risk of the change is read before the wait of the reviewer", () => {
	// A dangerous change never waits for the reviewer and never goes
	// without one: the owner decides about it, whatever the machine
	// knows about the time of the return.
	const { root, store, service: instance } = service({
		world: { risk: () => DANGEROUS },
	});
	try {
		const outcome = instance.authorize(
			request({ backAt: new Date(NOW + 3 * 60 * 60 * 1000).toISOString() }),
		);
		assert.equal(outcome.kind, "refused");
		assert.match(outcome.reasons.join(" "), /dangerous/);
		assert.deepEqual(store.open(), []);
	} finally {
		cleanup(root);
	}
});

test("the decision reads the risk before the wait of the reviewer", () => {
	// The decision of the machine is a reading of the world, and it
	// reads the risk before the wait: a dangerous change does not wait
	// for the reviewer, the owner decides about it.
	const { root, service: instance } = service({
		world: { risk: () => DANGEROUS },
	});
	try {
		const verdict = instance.decide(
			request({ backAt: new Date(NOW + 3 * 60 * 60 * 1000).toISOString() }),
		);
		assert.equal(verdict.allowed, false);
		assert.equal(verdict.queued, false, "a dangerous change does not wait");
		assert.equal(verdict.dangerous, true);
		assert.match(verdict.reasons.join(" "), /dangerous/);
	} finally {
		cleanup(root);
	}
});

test("the authorization refuses while the reviewer is there", () => {
	// The caller does not decide that the reviewer is away: the machine
	// tracks it, and a healthy reviewer refuses the push.
	const { root, store, service: instance } = service({
		world: { reviewerAvailability: () => ({ unavailable: false }) },
	});
	try {
		const outcome = instance.authorize(request());
		assert.equal(outcome.kind, "refused");
		assert.match(outcome.reasons.join(" "), /available/);
		assert.deepEqual(store.open(), []);
	} finally {
		cleanup(root);
	}
});

test("the wait of the reviewer is the time the machine tracked", () => {
	// The machine knows when the reviewer is back, and the path stays
	// closed while the wait lasts.
	const backAt = new Date(NOW + 3 * 60 * 60 * 1000).toISOString();
	const { root, store, service: instance } = service({
		world: { reviewerAvailability: () => ({ unavailable: true, backAt }) },
	});
	try {
		const outcome = instance.authorize(request());
		assert.equal(outcome.kind, "queued");
		assert.match(outcome.reason, /waits in the queue/);
		assert.deepEqual(store.open(), []);
	} finally {
		cleanup(root);
	}
});

test("the facts of the push come from the candidate commit", () => {
	// The files of a push that names its commit come from Git: the
	// description of the caller is not a fact of the repository.
	const seen = [];
	const { root, service: instance } = service({
		world: {
			candidateFiles: (commit, target) => {
				seen.push([commit, target]);
				return [{ path: "harness/agent-communication/review/runtime.ts" }];
			},
			pushDigestOfCommit: (commit, paths) => {
				seen.push(["digest", commit, paths.join(",")]);
				return "digest-a";
			},
		},
	});
	try {
		const outcome = instance.authorize(
			request({ files: [{ path: "docs/readme.md" }] }),
		);
		assert.equal(outcome.kind, "authorized");
		assert.deepEqual(seen[0], ["abc1234", "develop"]);
		assert.deepEqual(seen[1], [
			"digest",
			"abc1234",
			"harness/agent-communication/review/runtime.ts",
		]);
	} finally {
		cleanup(root);
	}
});

test("the service never pushes and never writes a verdict", () => {
	const { root, service: instance } = service();
	try {
		const outcome = instance.authorize(request());
		assert.equal(outcome.kind, "authorized");
		const text = JSON.stringify(outcome);
		assert.ok(!text.includes("approved"));
	} finally {
		cleanup(root);
	}
});

test("the decision alone writes nothing", () => {
	const { root, store, service: instance } = service();
	try {
		const verdict = instance.decide(request());
		assert.equal(verdict.allowed, true);
		assert.equal(verdict.queued, false);
		assert.deepEqual(store.open(), []);
	} finally {
		cleanup(root);
	}
});

test("the record of the same commit and digest is written once", () => {
	const { root, store, service: instance } = service();
	try {
		instance.authorize(request());
		instance.authorize(request());
		assert.equal(store.open().length, 1);
	} finally {
		cleanup(root);
	}
});

test("a push whose digest of the code is unknown does not go", () => {
	const { root, service: instance } = service({
		world: world({ pushDigestOfCommit: () => undefined }),
	});
	try {
		const outcome = instance.decide(request());
		assert.equal(outcome.allowed, false);
		assert.ok(
			outcome.reasons.some((reason) => reason.includes("digest")),
			`the reason names the digest: ${outcome.reasons.join("; ")}`,
		);
	} finally {
		cleanup(root);
	}
});
