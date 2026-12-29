/**
 * The client and the watcher of Paperclip, against a fake server that
 * answers the way Paperclip 2026.1012.0 does. No network is used.
 */

import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import {
	HARNESS_ISSUE_MARKER,
	PaperclipClient,
	PaperclipWatcher,
	normalizePaperclipBaseUrl,
} from "../packages/paperclip-integration/dist/index.js";

const realFetch = globalThis.fetch;
afterEach(() => {
	globalThis.fetch = realFetch;
});

/** A server with these issues. It records every request. */
function fakeServer(issues, { refusePatch = false, losePatchAnswer = false } = {}) {
	const requests = [];
	globalThis.fetch = async (url, init = {}) => {
		const { pathname } = new URL(url);
		const method = init.method ?? "GET";
		requests.push(`${method} ${pathname}`);
		const json = (body, status = 200) =>
			new Response(JSON.stringify(body), { status });
		if (pathname === "/api/agents/me") {
			return json({ id: "a1", name: "MiniMax", companyId: "c1" });
		}
		if (pathname === "/api/agents/me/inbox-lite") {
			return json(issues.map(({ description, ...item }) => item));
		}
		const issue = issues.find((entry) => pathname === `/api/issues/${entry.id}`);
		if (!issue) return json({ error: "API route not found" }, 404);
		if (method === "PATCH") {
			if (refusePatch) return json({ error: "refused" }, 409);
			Object.assign(issue, JSON.parse(init.body));
			if (losePatchAnswer) throw new TypeError("the connection was closed");
		}
		return json(issue);
	};
	return requests;
}

async function run(polls = 1) {
	const sent = [];
	const events = [];
	const lines = [];
	const watcher = new PaperclipWatcher(
		{ baseUrl: "https://paperclip.test/api", apiKey: "key" },
		{
			log: (line) => void lines.push(line),
			nc: async (event) => void events.push(event),
			sendUserMessage: (content) => void sent.push(content),
			isFree: () => true, projects: () => ["p1"], reserve: () => () => {},
			pollIntervalMs: 3_600_000,
		},
	);
	await watcher.start();
	for (let i = 1; i < polls; i++) await watcher.pollNow();
	watcher.stop();
	return { sent, events, lines };
}

const issue = (over) => ({
	id: "i1",
	identifier: "PAP-1",
	title: "Fix the login",
	status: "todo",
	priority: "high",
	projectId: "p1",
	description: "The page is white.",
	...over,
});

test("an address with and without /api reaches the same path", async () => {
	for (const address of [
		"https://paperclip.test",
		"https://paperclip.test/",
		"https://paperclip.test/api",
		" https://paperclip.test/api/ ",
	]) {
		assert.equal(normalizePaperclipBaseUrl(address), "https://paperclip.test");
	}
	const requests = fakeServer([]);
	await new PaperclipClient({ baseUrl: "https://paperclip.test/api", apiKey: "k" }).getAgentMe();
	assert.deepEqual(requests, ["GET /api/agents/me"]);
});

test("a waiting task is claimed and handed to the agent once", async () => {
	const issues = [issue()];
	const requests = fakeServer(issues);
	const { sent, events } = await run(3);
	assert.equal(sent.length, 1);
	assert.match(sent[0], /PAP-1.*Fix the login/);
	assert.match(sent[0], /The page is white\./);
	assert.equal(issues[0].status, "in_progress");
	assert.deepEqual(events, ["JobStarted"], "a new task is not reported as completed");
	assert.ok(!requests.some((entry) => entry.includes("/companies/")), "the tasks of others are never read");
});

test("only a task that waits is new work", async () => {
	fakeServer([
		issue({ id: "i1", status: "in_progress" }),
		issue({ id: "i2", status: "in_review" }),
		issue({ id: "i3", status: "blocked" }),
		issue({ id: "i4", dependencyReady: false }),
	]);
	assert.deepEqual((await run(2)).sent, []);
});

test("an issue that the harness wrote never comes back as work", async () => {
	const issues = [issue({ description: `Needs your decision.\n${HARNESS_ISSUE_MARKER}` })];
	fakeServer(issues);
	assert.deepEqual((await run(2)).sent, []);
	assert.equal(issues[0].status, "todo", "it is not changed either");
});

test("a task that could not be claimed is not started", async () => {
	const requests = fakeServer([issue()], { refusePatch: true });
	const { sent, lines } = await run(2);
	assert.deepEqual(sent, []);
	assert.match(lines[0], /PAP-1.*409/, "the log names the reason");
	assert.equal(requests.filter((entry) => entry.startsWith("PATCH")).length, 2, "the next poll tries again");
});

test("two polls at the same time take a task once", async () => {
	const issues = [];
	fakeServer(issues);
	const sent = [];
	const watcher = new PaperclipWatcher(
		{ baseUrl: "https://paperclip.test", apiKey: "key" },
		{ log: () => {}, nc: async () => {}, sendUserMessage: (content) => void sent.push(content), isFree: () => true, projects: () => ["p1"], reserve: () => () => {}, pollIntervalMs: 3_600_000 },
	);
	await watcher.start();
	issues.push(issue());
	await Promise.all([watcher.pollNow(), watcher.pollNow()]);
	watcher.stop();
	assert.equal(sent.length, 1);
});

test("a claim whose answer was lost still reaches the agent", async () => {
	const issues = [issue()];
	const requests = fakeServer(issues, { losePatchAnswer: true });
	const { sent } = await run(3);
	assert.equal(sent.length, 1);
	assert.equal(requests.filter((entry) => entry.startsWith("PATCH")).length, 1);
});

test("a task that the agent did not accept is handed over again", async () => {
	fakeServer([issue()]);
	const sent = [];
	const watcher = new PaperclipWatcher(
		{ baseUrl: "https://paperclip.test", apiKey: "key" },
		{
			log: () => {}, nc: async () => {},
			sendUserMessage: (content) => {
				sent.push(content);
				if (sent.length === 1) throw new Error("the agent is not ready");
			},
			isFree: () => true, projects: () => ["p1"], reserve: () => () => {},
			pollIntervalMs: 3_600_000,
		},
	);
	await watcher.start();
	await watcher.pollNow();
	await watcher.pollNow();
	watcher.stop();
	assert.equal(sent.length, 2);
});

test("a request whose body never ends is given up", async () => {
	globalThis.fetch = async (_url, { signal }) =>
		new Response(
			new ReadableStream({
				start(controller) {
					signal.addEventListener("abort", () => controller.error(signal.reason));
				},
			}),
		);
	const client = new PaperclipClient({ baseUrl: "https://paperclip.test", apiKey: "k", requestTimeoutMs: 50 });
	// AbortSignal.timeout does not keep node alive on its own.
	const alive = setTimeout(() => {}, 5_000);
	await assert.rejects(client.getInbox());
	clearTimeout(alive);
});

/** A watcher that records what it sends. */
function watcherOf(isFree) {
	const sent = [];
	const watcher = new PaperclipWatcher(
		{ baseUrl: "https://paperclip.test", apiKey: "key" },
		{ log: () => {}, nc: async () => {}, sendUserMessage: (content) => void sent.push(content), isFree, projects: () => ["p1"], reserve: () => () => {}, pollIntervalMs: 3_600_000 },
	);
	return { watcher, sent };
}

test("a busy agent takes no task, and the task keeps waiting", async () => {
	const issues = [issue()];
	fakeServer(issues);
	let free = false;
	const { watcher, sent } = watcherOf(() => free);
	await watcher.start();
	assert.equal(issues[0].status, "todo");
	free = true;
	await watcher.pollNow();
	watcher.stop();
	assert.equal(sent.length, 1);
});

test("a task goes back when the agent gets busy during the claim", async () => {
	const issues = [issue()];
	fakeServer(issues);
	let holding = true;
	const { watcher, sent } = watcherOf(() => !(holding && issues[0].status === "in_progress"));
	await watcher.start();
	assert.equal(issues[0].status, "todo", "another session can take it");
	assert.deepEqual(sent, []);
	holding = false;
	await watcher.pollNow();
	watcher.stop();
	assert.equal(sent.length, 1);
});

test("one task is handed over at a time", async () => {
	const issues = [issue(), issue({ id: "i2", identifier: "PAP-2" })];
	fakeServer(issues);
	const { watcher, sent } = watcherOf(() => true);
	await watcher.start();
	assert.equal(sent.length, 1);
	assert.equal(issues[1].status, "todo");
	watcher.stop();
});

test("a server that is down at the start is asked again", async () => {
	fakeServer([issue()]);
	const answer = globalThis.fetch;
	globalThis.fetch = async () => {
		throw new TypeError("no connection");
	};
	const { watcher, sent } = watcherOf(() => true);
	await watcher.start();
	assert.ok(watcher.timer, "the watcher keeps polling");
	globalThis.fetch = answer;
	await watcher.pollNow();
	watcher.stop();
	assert.equal(sent.length, 1);
});

test("a session that was replaced does not break the poll", async () => {
	const issues = [issue()];
	fakeServer(issues);
	const { watcher, sent } = watcherOf(() => {
		throw new Error("This extension ctx is stale after session replacement");
	});
	await watcher.start();
	await watcher.pollNow();
	watcher.stop();
	assert.deepEqual(sent, []);
	assert.equal(issues[0].status, "todo");
});

test("the task of another project, or of none, is left alone", async () => {
	const issues = [issue({ projectId: "p2" }), issue({ id: "i2", projectId: null })];
	fakeServer(issues);
	assert.deepEqual((await run(2)).sent, []);
	assert.deepEqual(issues.map((entry) => entry.status), ["todo", "todo"]);
});

test("a task that the human cancels during the claim stays cancelled", async () => {
	const issues = [issue()];
	fakeServer(issues);
	const answer = globalThis.fetch;
	globalThis.fetch = async (url, init) => {
		const response = await answer(url, init);
		// The human cancels right after the claim arrived.
		if (init?.method === "PATCH" && issues[0].status === "in_progress") issues[0].status = "cancelled";
		return response;
	};
	const { watcher, sent } = watcherOf(() => issues[0].status !== "cancelled");
	await watcher.start();
	watcher.stop();
	assert.equal(issues[0].status, "cancelled");
	assert.deepEqual(sent, []);
});

test("a watcher that was stopped takes nothing any more", async () => {
	const issues = [issue()];
	fakeServer(issues);
	const { watcher, sent } = watcherOf(() => true);
	watcher.stop();
	await watcher.pollNow();
	assert.deepEqual(sent, []);
	assert.equal(issues[0].status, "todo");
});

test("a task that was moved to another project after the list is not taken", async () => {
	const issues = [issue()];
	fakeServer(issues);
	const answer = globalThis.fetch;
	globalThis.fetch = async (url, init) => {
		const response = await answer(url, init);
		if (String(url).endsWith("inbox-lite")) issues[0].projectId = "p2";
		return response;
	};
	assert.deepEqual((await run()).sent, []);
	assert.equal(issues[0].status, "todo");
});

test("a task is given back with one change, also when its answer is lost", async () => {
	const issues = [issue()];
	const requests = fakeServer(issues);
	const answer = globalThis.fetch;
	globalThis.fetch = async (url, init) => {
		const response = await answer(url, init);
		if (init?.method === "PATCH" && issues[0].status === "todo") {
			// Somebody else takes the task at once, and our answer is lost.
			issues[0].status = "in_progress";
			throw new TypeError("the connection was closed");
		}
		return response;
	};
	// The agent becomes busy when the claim arrives.
	const { watcher } = watcherOf(() => issues[0].status === "todo");
	await watcher.start();
	watcher.stop();
	assert.equal(requests.filter((entry) => entry.startsWith("PATCH")).length, 2, "one claim, one give-back");
	assert.equal(issues[0].status, "in_progress");
});

/** Two watchers that share the lock of one project, as two sessions do. */
function sharedWatchers(count = 2) {
	let taken = false;
	const sent = [];
	const watchers = Array.from({ length: count }, (_, index) => new PaperclipWatcher(
		{ baseUrl: "https://paperclip.test", apiKey: `key-${index}` },
		{
			log: () => {}, nc: async () => {}, isFree: () => true, projects: () => ["p1"], pollIntervalMs: 3_600_000,
			sendUserMessage: () => void sent.push(index),
			reserve: () => {
				if (taken) return undefined;
				taken = true;
				return () => void (taken = false);
			},
		},
	));
	return { watchers, sent, isTaken: () => taken };
}

test("two sessions that poll at the same time take a task once", async () => {
	fakeServer([issue()]);
	const { watchers, sent, isTaken } = sharedWatchers();
	await Promise.all(watchers.map((watcher) => watcher.start()));
	await Promise.all(watchers.map((watcher) => watcher.pollNow()));
	watchers.forEach((watcher) => watcher.stop());
	assert.equal(sent.length, 1);
	assert.equal(isTaken(), false);
});

for (const status of [401, 403, 404, 503]) {
	test(`a session that gets ${status} keeps no healthy one from the tasks`, async () => {
		const issues = [];
		fakeServer(issues);
		const answer = globalThis.fetch;
		let broken = false;
		globalThis.fetch = async (url, init) =>
			broken && JSON.stringify(init.headers).includes("key-0") ? new Response("{}", { status }) : answer(url, init);
		const { watchers, sent, isTaken } = sharedWatchers();
		await Promise.all(watchers.map((watcher) => watcher.start()));
		broken = true;
		issues.push(issue());
		await watchers[0].pollNow();
		assert.equal(isTaken(), false);
		await watchers[1].pollNow();
		assert.deepEqual(sent, [1]);
		// The problem was short: the first session goes on by itself.
		broken = false;
		issues.push(issue({ id: "i2", identifier: "PAP-2" }));
		await watchers[0].pollNow();
		watchers.forEach((watcher) => watcher.stop());
		assert.deepEqual(sent, [1, 0]);
	});
}

test("the session that claimed a task delivers it after an outage, whoever polls in between", async () => {
	const issues = [issue()];
	fakeServer(issues);
	const answer = globalThis.fetch;
	const { watchers, sent, isTaken } = sharedWatchers();
	globalThis.fetch = async (url, init) => {
		const response = await answer(url, init);
		if (init?.method === "PATCH") throw new TypeError("the connection was closed");
		return response;
	};
	await watchers[0].start();
	assert.equal(issues[0].status, "in_progress");
	for (const status of [503, 401]) {
		globalThis.fetch = async () => new Response("{}", { status });
		await watchers[0].pollNow();
	}
	globalThis.fetch = answer;
	await watchers[1].start();
	assert.deepEqual(sent, []);
	await watchers[0].pollNow();
	watchers.forEach((watcher) => watcher.stop());
	assert.deepEqual(sent, [0]);
	assert.equal(isTaken(), false);
});

test("a session that ends during a claim gives the task back, then the project", async () => {
	const issues = [issue()];
	fakeServer(issues);
	const answer = globalThis.fetch;
	let lost = 0;
	const { watchers, sent, isTaken } = sharedWatchers(1);
	globalThis.fetch = async (url, init) => {
		if (issues[0].status === "in_progress" && lost++ === 0) throw new TypeError("no connection");
		const response = await answer(url, init);
		if (init?.method === "PATCH" && issues[0].status === "in_progress") watchers[0].stop();
		return response;
	};
	await watchers[0].start();
	assert.equal(issues[0].status, "todo");
	assert.deepEqual(sent, []);
	assert.equal(isTaken(), false);
});

test("a claim whose answer was lost is finished here, also when the owner moved the project", async () => {
	const issues = [issue()];
	fakeServer(issues);
	const answer = globalThis.fetch;
	let projects = ["p1"];
	const sent = [];
	const watcher = new PaperclipWatcher(
		{ baseUrl: "https://paperclip.test", apiKey: "key" },
		{ log: () => {}, nc: async () => {}, sendUserMessage: () => void sent.push(1), isFree: () => true, projects: () => projects, reserve: () => () => {}, pollIntervalMs: 3_600_000 },
	);
	globalThis.fetch = async (url, init) => {
		const response = await answer(url, init);
		if (init?.method === "PATCH") throw new TypeError("the connection was closed");
		return response;
	};
	await watcher.start();
	assert.equal(issues[0].status, "in_progress");
	globalThis.fetch = answer;
	projects = [];
	issues.push(issue({ id: "i2", identifier: "PAP-2" }));
	await watcher.pollNow();
	await watcher.pollNow();
	watcher.stop();
	assert.equal(issues[0].status, "in_progress");
	assert.deepEqual(sent, [1], "the claimed task, and no new one");
	assert.equal(issues[1].status, "todo");
});

test("a project that another session reserves does not hold up the next project", async () => {
	const issues = [issue(), issue({ id: "i2", identifier: "PAP-2", projectId: "p2" })];
	fakeServer(issues);
	const sent = [];
	const watcher = new PaperclipWatcher(
		{ baseUrl: "https://paperclip.test", apiKey: "key" },
		{ log: () => {}, nc: async () => {}, sendUserMessage: (content) => void sent.push(content), isFree: () => true, projects: () => ["p1", "p2"], reserve: (project) => (project === "p1" ? undefined : () => {}), pollIntervalMs: 3_600_000 },
	);
	await watcher.start();
	watcher.stop();
	assert.equal(sent.length, 1);
	assert.match(sent[0], /PAP-2/);
	assert.equal(issues[0].status, "todo");
});

test("a session that ends gives its claim back also when nothing can be read", async () => {
	const issues = [issue()];
	fakeServer(issues);
	const answer = globalThis.fetch;
	const { watchers } = sharedWatchers(1);
	globalThis.fetch = async (url, init) => {
		if (issues[0].status === "in_progress" && init?.method !== "PATCH") return new Response("{}", { status: 503 });
		const response = await answer(url, init);
		if (init?.method === "PATCH" && issues[0].status === "in_progress") watchers[0].stop();
		return response;
	};
	await watchers[0].start();
	assert.equal(issues[0].status, "todo");
});
