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
const realError = console.error;
afterEach(() => {
	globalThis.fetch = realFetch;
	console.error = realError;
});

/** A server with these issues. It records every request. */
function fakeServer(issues, { refusePatch = false, losePatchAnswer = false } = {}) {
	const requests = [];
	console.error = () => {};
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
	const watcher = new PaperclipWatcher(
		{ baseUrl: "https://paperclip.test/api", apiKey: "key" },
		{
			nc: async (event) => void events.push(event),
			sendUserMessage: (content) => void sent.push(content),
			isFree: () => true,
			pollIntervalMs: 3_600_000,
		},
	);
	await watcher.start();
	for (let i = 1; i < polls; i++) await watcher.pollNow();
	watcher.stop();
	return { sent, events };
}

const issue = (over) => ({
	id: "i1",
	identifier: "PAP-1",
	title: "Fix the login",
	status: "todo",
	priority: "high",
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
	assert.deepEqual((await run(2)).sent, []);
	assert.equal(requests.filter((entry) => entry.startsWith("PATCH")).length, 2, "the next poll tries again");
});

test("two polls at the same time take a task once", async () => {
	const issues = [];
	fakeServer(issues);
	const sent = [];
	const watcher = new PaperclipWatcher(
		{ baseUrl: "https://paperclip.test", apiKey: "key" },
		{ nc: async () => {}, sendUserMessage: (content) => void sent.push(content), isFree: () => true, pollIntervalMs: 3_600_000 },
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
			nc: async () => {},
			sendUserMessage: (content) => {
				sent.push(content);
				if (sent.length === 1) throw new Error("the agent is not ready");
			},
			isFree: () => true,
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
		{ nc: async () => {}, sendUserMessage: (content) => void sent.push(content), isFree, pollIntervalMs: 3_600_000 },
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

test("a server that is down at the start is asked again, a refused key is not", async () => {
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

	globalThis.fetch = async () => new Response("{}", { status: 401 });
	const refused = watcherOf(() => true).watcher;
	await refused.start();
	assert.equal(refused.timer, null);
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
