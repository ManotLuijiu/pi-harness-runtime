/**
 * Tests for the local runtime agent: the providers it accepts, the base
 * it talks to and the redirects it refuses.
 *
 * The network is never reached: the global fetch is replaced by a mock
 * that records every request it receives.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import { createServer as createNetServer } from "node:net";

import {
	InvalidBrowserAgentUrlError,
	LocalRuntimeAgent,
	SUPPORTED_BROWSER_AGENT_PROVIDERS,
	UnsupportedProviderError,
} from "../packages/runtime/src/local-runtime-agent.ts";

const BROWSER_AGENT_URL = "http://127.0.0.1:3848";

/** A fetch that answers with the given response and records the calls. */
function mockFetch(answer) {
	const calls = [];
	const original = globalThis.fetch;
	globalThis.fetch = async (url, init) => {
		calls.push({ url: String(url), init });
		return answer(calls.length);
	};
	return {
		calls,
		restore: () => {
			globalThis.fetch = original;
		},
	};
}

/** Run a body with a mocked fetch and restore the real one afterwards. */
async function withMockFetch(answer, run) {
	const mock = mockFetch(answer);
	try {
		return await run(mock);
	} finally {
		mock.restore();
	}
}

/** The answer of the browser agent for a quota route. */
function quotaAnswer() {
	return new Response(
		JSON.stringify({
			provider: "minimax",
			authenticated: true,
			checkedAt: "2026-12-22T00:00:00.000Z",
			usageTextSample: "Token Plan usage",
		}),
		{ status: 200, headers: { "content-type": "application/json" } },
	);
}

/** A port that is free right now. */
function freePort() {
	return new Promise((resolve, reject) => {
		const server = createNetServer();
		server.on("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const { port } = server.address();
			server.close(() => resolve(port));
		});
	});
}

/** The status and the body of a request to the agent itself. */
function httpStatus(port, method, path) {
	return new Promise((resolve, reject) => {
		const req = httpRequest(
			{ host: "127.0.0.1", port, method, path },
			(res) => {
				let body = "";
				res.on("data", (chunk) => {
					body += chunk;
				});
				res.on("end", () => resolve({ status: res.statusCode, body }));
			},
		);
		req.on("error", reject);
		req.end();
	});
}

test("a supported provider reaches the browser agent", async () => {
	await withMockFetch(
		() => quotaAnswer(),
		async (mock) => {
			const agent = new LocalRuntimeAgent({
				browserAgentUrl: BROWSER_AGENT_URL,
			});
			const summary = await agent.getQuota("minimax");
			assert.equal(summary.provider, "minimax");
			assert.equal(summary.authenticated, true);
			assert.equal(mock.calls.length, 1);
			assert.equal(mock.calls[0].url, `${BROWSER_AGENT_URL}/quota/minimax`);
		},
	);
});

test("every supported provider has its own route", async () => {
	await withMockFetch(
		() => quotaAnswer(),
		async (mock) => {
			const agent = new LocalRuntimeAgent({
				browserAgentUrl: BROWSER_AGENT_URL,
			});
			for (const provider of SUPPORTED_BROWSER_AGENT_PROVIDERS) {
				await agent.getQuota(provider);
			}
			assert.deepEqual(
				mock.calls.map((call) => call.url),
				SUPPORTED_BROWSER_AGENT_PROVIDERS.map(
					(provider) => `${BROWSER_AGENT_URL}/quota/${provider}`,
				),
			);
		},
	);
});

test("an unsupported provider makes no request", async () => {
	await withMockFetch(
		() => quotaAnswer(),
		async (mock) => {
			const agent = new LocalRuntimeAgent({
				browserAgentUrl: BROWSER_AGENT_URL,
			});
			await assert.rejects(
				() => agent.getQuota("../../evil"),
				UnsupportedProviderError,
			);
			assert.equal(mock.calls.length, 0);
		},
	);
});

test("a provider that carries a path is refused", async () => {
	const hostile = [
		"..",
		"../..",
		"minimax/../openai",
		"..\\..\\openai",
		"minimax?query=1",
		"minimax#fragment",
		"http://evil.example",
		"//evil.example",
		"",
		" ",
	];
	await withMockFetch(
		() => quotaAnswer(),
		async (mock) => {
			const agent = new LocalRuntimeAgent({
				browserAgentUrl: BROWSER_AGENT_URL,
			});
			for (const provider of hostile) {
				await assert.rejects(
					() => agent.getQuota(provider),
					UnsupportedProviderError,
				);
			}
			assert.equal(mock.calls.length, 0);
		},
	);
});

test("an unsupported provider leaves no auth session", async () => {
	await withMockFetch(
		() => quotaAnswer(),
		async (mock) => {
			const agent = new LocalRuntimeAgent({
				browserAgentUrl: BROWSER_AGENT_URL,
			});
			await assert.rejects(
				() => agent.startAuth("../evil"),
				UnsupportedProviderError,
			);
			assert.deepEqual(agent.getAuthSessions(), []);
			assert.equal(mock.calls.length, 0);
		},
	);
});

test("the exported auth methods refuse an unsupported provider", async () => {
	await withMockFetch(
		() => quotaAnswer(),
		async (mock) => {
			const agent = new LocalRuntimeAgent({
				browserAgentUrl: BROWSER_AGENT_URL,
			});
			await assert.rejects(
				() => agent.checkAuth("../evil"),
				UnsupportedProviderError,
			);
			assert.equal(mock.calls.length, 0);
		},
	);
});

test("a redirect is refused and not followed", async () => {
	await withMockFetch(
		() =>
			new Response("", {
				status: 302,
				headers: { location: "http://evil.example/steal" },
			}),
		async (mock) => {
			const agent = new LocalRuntimeAgent({
				browserAgentUrl: BROWSER_AGENT_URL,
			});
			await assert.rejects(() => agent.getQuota("minimax"), /redirect/);
			assert.equal(mock.calls.length, 1);
			assert.equal(mock.calls[0].url, `${BROWSER_AGENT_URL}/quota/minimax`);
			assert.equal(mock.calls[0].init.redirect, "manual");
		},
	);
});

test("the browser agent base must be an http address", () => {
	for (const base of [
		"file:///etc/passwd",
		"javascript:alert(1)",
		"ftp://example.test",
		"not a url",
		"",
	]) {
		assert.throws(
			() => new LocalRuntimeAgent({ browserAgentUrl: base }),
			InvalidBrowserAgentUrlError,
		);
	}
});

test("a base with a path keeps its prefix", async () => {
	await withMockFetch(
		() => quotaAnswer(),
		async (mock) => {
			const agent = new LocalRuntimeAgent({
				browserAgentUrl: `${BROWSER_AGENT_URL}/agent`,
			});
			await agent.getQuota("minimax");
			assert.equal(
				mock.calls[0].url,
				`${BROWSER_AGENT_URL}/agent/quota/minimax`,
			);
		},
	);
});

test("the inbound handler refuses a provider that is not served", async () => {
	await withMockFetch(
		() => quotaAnswer(),
		async (mock) => {
			const port = await freePort();
			const agent = new LocalRuntimeAgent({
				port,
				host: "127.0.0.1",
				browserAgentUrl: BROWSER_AGENT_URL,
			});
			await agent.start();
			try {
				const refused = await httpStatus(port, "GET", "/quota/..%2F..");
				assert.equal(refused.status, 400);
				assert.match(refused.body, /Unsupported provider/);

				const served = await httpStatus(port, "GET", "/quota/minimax");
				assert.equal(served.status, 200);

				const withoutProvider = await httpStatus(port, "GET", "/quota");
				assert.equal(withoutProvider.status, 404);

				const wrongMethod = await httpStatus(
					port,
					"GET",
					"/auth/minimax/start",
				);
				assert.equal(wrongMethod.status, 405);
			} finally {
				await agent.stop();
			}
			assert.equal(mock.calls.length, 1);
			assert.equal(mock.calls[0].url, `${BROWSER_AGENT_URL}/quota/minimax`);
		},
	);
});

test("the inbound auth route starts a session for a served provider", async () => {
	await withMockFetch(
		() => new Response("{}", { status: 200 }),
		async (mock) => {
			const port = await freePort();
			const agent = new LocalRuntimeAgent({
				port,
				host: "127.0.0.1",
				browserAgentUrl: BROWSER_AGENT_URL,
			});
			await agent.start();
			try {
				const started = await httpStatus(
					port,
					"POST",
					"/auth/minimax/start",
				);
				assert.equal(started.status, 200);
				assert.equal(agent.getAuthSessions().length, 1);
				assert.equal(agent.getAuthSessions()[0].provider, "minimax");
			} finally {
				await agent.stop();
			}
			assert.equal(mock.calls.length, 1);
			assert.equal(
				mock.calls[0].url,
				`${BROWSER_AGENT_URL}/auth/minimax/start`,
			);
		},
	);
});

test("the health route reports the browser agent", async () => {
	await withMockFetch(
		() => quotaAnswer(),
		async (mock) => {
			const port = await freePort();
			const agent = new LocalRuntimeAgent({
				port,
				host: "127.0.0.1",
				browserAgentUrl: BROWSER_AGENT_URL,
			});
			await agent.start();
			try {
				const health = await httpStatus(port, "GET", "/health");
				assert.equal(health.status, 200);
				assert.match(health.body, /"browserAgent":"reachable"/);
			} finally {
				await agent.stop();
			}
			assert.equal(mock.calls.length, 1);
			assert.equal(mock.calls[0].url, `${BROWSER_AGENT_URL}/health`);
		},
	);
});
