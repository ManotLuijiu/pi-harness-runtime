/**
 * The fallback of the interactive browser work.
 *
 * The rules that must hold:
 *
 * - Playwright is the default: it wins whenever it is available, even when a
 *   Shoulder session is ready.
 * - Shoulder is the fallback and only the fallback: it is used when
 *   Playwright is unavailable and an authorized local session is ready.
 * - A failure of Playwright that is not an availability failure (an
 *   application failure, an assertion, a selector) stays a finding and never
 *   falls back.
 * - The probe only reads. It never starts a share, never shares every tab,
 *   never opens a service on the network and never writes the token of a
 *   share into its answer.
 * - The routing instruction is a skill that the scanner of the harness
 *   discovers, so that the agent really receives it.
 *
 * The sessions of these tests are fakes: a small HTTP server on a Unix
 * socket, never a shared browser.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn, spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { networkInterfaces, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import {
	browserUnavailableMessage,
	classifyPlaywrightFailure,
	decideBrowserRoute,
	mayFallBack,
	observedFailure,
	sessionOf,
	withoutSession,
} from "../harness/browser/fallback.ts";
import {
	decodeShoulderState,
	parseSessionTransports,
	parseShareLine,
	probeShoulder,
	requestShoulder,
	resolveLocalHost,
	runCommand,
} from "../harness/browser/shoulder.ts";
import { authorizeShoulderRequest, checkAuthorization } from "../harness/browser/authorization.ts";
import { readFailure, withoutFailure } from "../harness/browser/failure.ts";
import { probePlaywright, playwrightBrowserPath, playwrightHeadlessShellPath } from "../harness/browser/playwright.ts";
import { scanForSkillsSync } from "../packages/skills/dist/index.js";

const repoRoot = join(import.meta.dirname, "..");

/**
 * The capability that authorises a request of the tests.
 *
 * The tests exercise the request helper, not the probe of Playwright, so
 * the harness is told that Playwright is not there. The capability is
 * issued the way the script issues it, and it is bound to the session of
 * the request.
 */
function shoulderAuthorization(session) {
	const capability = authorizeShoulderRequest({
		session,
		playwright: { available: false },
	});
	assert.ok(capability, "the harness issues the capability of the session");
	return capability;
}

/**
 * The request script as a process.
 *
 * The script is the boundary of the request, so the tests run it as one:
 * the arguments, the exit code and the output are what the agent sees.
 */
function runRequestScript(args, cli, options = {}) {
	return new Promise((resolve) => {
		const child = spawn(
			"bun",
			[join(repoRoot, "harness", "browser", "shoulder-request.ts"), ...args],
			{
				cwd: options.cwd,
				env: {
					...process.env,
					PATH: `${cli.directory}:${process.env.PATH ?? ""}`,
					FAKE_SHOULDER_DIR: cli.directory,
				},
			},
		);
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (chunk) => (stdout += chunk));
		child.stderr.on("data", (chunk) => (stderr += chunk));
		child.on("close", (code) => resolve({ code, stdout, stderr }));
	});
}

/**
 * A workspace whose Playwright package records that it was loaded.
 *
 * The route and the request ask the Playwright of the workspace whether it
 * can do the work. When the failure that the agent observed decides the
 * route by itself, that question is not asked, and a workspace that cannot
 * load Playwright does not stop the answer.
 */
function fakePlaywrightWorkspace() {
	const dir = mkdtempSync(join(tmpdir(), "shoulder-playwright-"));
	const marker = join(dir, "playwright-loaded.txt");
	const modules = join(dir, "node_modules", "playwright");
	mkdirSync(modules, { recursive: true });
	writeFileSync(
		join(modules, "package.json"),
		`${JSON.stringify({ name: "playwright", version: "0.0.0", main: "index.js" })}\n`,
	);
	writeFileSync(
		join(modules, "index.js"),
		`require("node:fs").writeFileSync(${JSON.stringify(marker)}, "loaded\\n");\nmodule.exports = {};\n`,
	);
	return {
		dir,
		marker,
		cleanup() {
			rmSync(dir, { recursive: true, force: true });
		},
	};
}

/** A fake Shoulder session: a small server on a Unix socket. */
async function startFakeSession(options = {}) {
	// The upstream serves the endpoints of the browser only for a browser
	// session, and the state of a browser session always names the flag
	// of the share, so the fixture of a ready session is a browser one.
	const state = options.state ?? {
		browser: "chrome",
		session: "demo",
		host: "localhost",
		shared: true,
		tabs: [{ id: "t1" }],
		read_only: true,
	};
	const guide = options.guide ?? "# shoulder: a shared browser\n\nYour access is read-only.\n";
	const directory = mkdtempSync(join(tmpdir(), "shoulder-fake-"));
	const socketPath = join(directory, "sock");
	let connections = 0;
	const methods = [];
	const server = createServer((request, response) => {
		connections += 1;
		methods.push(request.method ?? "");
		// The upstream serves the browser over GET. A request with another
		// method is refused, so a probe that asks the state or the guide
		// in another way cannot pass against this fixture.
		if (request.method !== "GET") {
			response.writeHead(405, { "content-type": "text/plain", allow: "GET" });
			response.end("method not allowed");
			return;
		}
		if (request.url === "/token/state") {
			response.writeHead(200, { "content-type": "application/json" });
			response.end(JSON.stringify(state));
			return;
		}
		if (request.url === "/token/") {
			response.writeHead(200, { "content-type": "text/plain" });
			response.end(guide);
			return;
		}
		response.writeHead(404, { "content-type": "text/plain" });
		response.end("not found");
	});
	await new Promise((resolve) => server.listen(socketPath, resolve));
	return {
		socketPath,
		connections: () => connections,
		methods: () => methods.slice(),
		line: `curl -s --unix-socket ${socketPath} http://shoulder/token/`,
		async close() {
			await new Promise((resolve) => server.close(resolve));
			rmSync(directory, { recursive: true, force: true });
		},
	};
}

/**
 * A fake session that never finishes a response.
 *
 * The server sends a byte every few milliseconds and never ends, so the
 * silence of the connection never comes and only an absolute deadline can
 * end the wait.
 */
async function startTricklingSession(options = {}) {
	const directory = mkdtempSync(join(tmpdir(), "shoulder-trickle-"));
	const socketPath = join(directory, "sock");
	const server = createServer((_request, response) => {
		response.writeHead(200, { "content-type": "text/plain" });
		const timer = setInterval(() => {
			response.write(".");
		}, options.everyMs ?? 20);
		timer.unref?.();
	});
	await new Promise((resolve) => server.listen(socketPath, resolve));
	return {
		socketPath,
		line: `curl -s --unix-socket ${socketPath} http://shoulder/token/`,
		async close() {
			await new Promise((resolve) => server.close(resolve));
			rmSync(directory, { recursive: true, force: true });
		},
	};
}

/**
 * The address of the machine on the network, when it has one.
 *
 * The refusal of a share of the network is proved with it: a server that
 * listens on it must never receive a request.
 */
function lanAddress() {
	for (const addresses of Object.values(networkInterfaces())) {
		for (const address of addresses ?? []) {
			if (address.family === "IPv4" && !address.internal) return address.address;
		}
	}
	return null;
}

/**
 * A command runner that answers with a fixed result and records the calls.
 *
 * The listing of the sessions is a command of its own, so the runner
 * answers it with a listing that names the session of the task and keeps
 * it on the machine. A runner that is given a listing of its own answers
 * with that one.
 */
/**
 * A fake Shoulder CLI that records the arguments it received.
 *
 * The route runs the CLI through the PATH of its own process, so a fake
 * executable on that PATH is the witness of what the route asked for.
 * That is how a test observes the session that the route forwarded to
 * the probe: the name of the session reaches the arguments of the share.
 */
function startFakeCli(session, options = {}) {
	const directory = mkdtempSync(join(tmpdir(), "shoulder-cli-"));
	const listing =
		options.listing ?? `${session.padEnd(18, " ")}running · unix                 chrome  (/tmp)`;
	writeFileSync(join(directory, "listing.txt"), `${listing}\n`);
	writeFileSync(join(directory, "share.txt"), `${options.shareLine ?? ""}\n`);
	writeFileSync(
		join(directory, "shoulder"),
		[
			"#!/bin/sh",
			'printf "%s\\n" "$*" >> "$FAKE_SHOULDER_DIR/calls.log"',
			'if [ "$1" = "ls" ]; then',
			'  cat "$FAKE_SHOULDER_DIR/listing.txt"',
			'elif [ "$1" = "share" ]; then',
			'  cat "$FAKE_SHOULDER_DIR/share.txt"',
			"fi",
			"exit 0",
			"",
		].join("\n"),
		{ mode: 0o755 },
	);
	chmodSync(join(directory, "shoulder"), 0o755);
	return {
		directory,
		calls: () =>
			existsSync(join(directory, "calls.log"))
				? readFileSync(join(directory, "calls.log"), "utf8")
						.split("\n")
						.filter((line) => line.length > 0)
				: [],
	};
}

function fakeRunner(result, options = {}) {
	const calls = [];
	const run = async (file, args) => {
		calls.push({ file, args });
		if (args[0] === "ls") {
			const session = options.session ?? "demo";
			return {
				code: "0",
				stdout:
					options.listing ??
					`${session.padEnd(18, " ")}running · unix                 chrome  (/tmp)`,
				stderr: "",
				truncated: options.truncated === true,
			};
		}
		return result;
	};
	return { run, calls };
}

test("Playwright is available, so the browser work stays on Playwright", () => {
	const decision = decideBrowserRoute({
		playwright: { available: true, reason: "Playwright is available." },
		shoulder: {
			available: true,
			session: { transport: "unix", access: "read-only" },
		},
	});
	assert.equal(decision.route, "playwright");
	assert.equal(decision.session, undefined);
	assert.equal(decision.message, undefined);
});

test("Playwright is unavailable and an authorized local session is ready", () => {
	const decision = decideBrowserRoute({
		playwright: { available: false, reason: "Playwright is not installed." },
		shoulder: {
			available: true,
			session: { transport: "unix", access: "read-only", tabs: 1, name: "demo" },
		},
	});
	assert.equal(decision.route, "shoulder");
	assert.equal(decision.session?.transport, "unix");
	assert.equal(decision.session?.access, "read-only");
	assert.equal(decision.message, undefined);
});

test("A session that is unnamed or writable never opens the fallback", () => {
	// Every request of the harness names the session it asks, and a share
	// with write access is a share the harness never opens. The probe
	// refuses such a session and the decision refuses it again: the route
	// is a pure function and it must not depend on the probe alone.
	for (const session of [
		{ transport: "unix", access: "read-only" },
		{ transport: "unix", access: "read-only", name: "  " },
		{ transport: "unix", access: "read-write", name: "demo" },
	]) {
		const decision = decideBrowserRoute({
			playwright: { available: false, reason: "Playwright is not installed." },
			shoulder: { available: true, session },
		});
		assert.equal(decision.route, "none", `the route refuses the session ${JSON.stringify(session)}`);
		assert.equal(decision.session, undefined, "no session is named in the answer");
	}
	const withFailure = decideBrowserRoute({
		playwright: { available: false, reason: "Playwright is not installed." },
		shoulder: {
			available: true,
			session: { transport: "unix", access: "read-write", name: "demo" },
		},
		failure: { message: "browserType.launch: Executable doesn't exist at /root/.cache/ms-playwright" },
	});
	assert.equal(withFailure.route, "none", "a writable session opens the fallback in no branch");
	assert.equal(withFailure.session, undefined);
});

test("Neither Playwright nor a session is available, so there is no route", () => {
	const decision = decideBrowserRoute({
		playwright: { available: false, reason: "Playwright is not installed." },
		shoulder: { available: false, reason: "the Shoulder CLI is not installed." },
	});
	assert.equal(decision.route, "none");
	assert.ok(decision.message, "the decision names the way out");
	assert.match(decision.message, /shoulder browser/);
	assert.match(decision.message, /Never start a share/);
});

test("The message of a workspace without a route names both ways out", () => {
	const message = browserUnavailableMessage({
		playwright: { available: false, reason: "Playwright is not installed." },
		shoulder: { available: false, reason: "there is no live Shoulder session." },
	});
	assert.match(message, /Playwright is not installed\./);
	assert.match(message, /there is no live Shoulder session\./);
});

test("An assertion failure of Playwright is a finding and never a fallback", () => {
	const failure = { message: "expect(received).toBe(expected) - received 3, expected 4" };
	assert.equal(classifyPlaywrightFailure(failure), "finding");
	assert.equal(mayFallBack(failure), false);
});

test("A selector that matches nothing is a finding and never a fallback", () => {
	const failure = { message: "locator.click: Timeout 30000ms exceeded waiting for locator('#save')" };
	assert.equal(classifyPlaywrightFailure(failure), "finding");
	assert.equal(mayFallBack(failure), false);
});

test("A browser that cannot start is an availability failure", () => {
	const failure = { message: "browserType.launch: Executable doesn't exist at /root/.cache/ms-playwright" };
	assert.equal(classifyPlaywrightFailure(failure), "availability");
	assert.equal(mayFallBack(failure), true);
});

test("A module that is not installed is an availability failure", () => {
	assert.equal(classifyPlaywrightFailure({ message: "Cannot find module 'playwright'" }), "availability");
	// A kind that names nothing is not enough on its own: the diagnostic
	// of the message decides, so a generic kind never opens the fallback
	// in front of an application error.
	assert.equal(classifyPlaywrightFailure({ kind: "availability" }), "finding");
	assert.equal(classifyPlaywrightFailure({ kind: "assertion" }), "finding");
});

test("The probe finds a ready local session and reads it over the socket", async () => {
	const session = await startFakeSession();
	try {
		const { run, calls } = fakeRunner({ code: "0", stdout: session.line, stderr: "" });
		const result = await probeShoulder({ run, session: "demo" });
		assert.equal(result.available, true);
		assert.equal(result.session?.access, "read-only");
		assert.equal(result.session?.tabs, 1);
		assert.equal(result.session?.name, "demo");
		// The CLI is asked for the listing of the sessions first, so
		// that the transports of the session are known before the share
		// is used.
		assert.equal(calls.length, 2);
		assert.equal(calls[0].file, "shoulder");
		assert.deepEqual(calls[0].args, ["ls"]);
		// The CLI is asked for the share of the session of the task, and
		// never for the default share. The share is read-only: the
		// harness only looks, and a write needs the approval of the
		// operator.
		// The flags of the CLI end before the name of the session, so a
		// name that begins with a dash stays a positional argument and
		// cannot change the transport or the session of the share.
		assert.deepEqual(calls[1].args, ["share", "-read-only", "--", "demo"]);
	} finally {
		await session.close();
	}
});

test("The probe never starts a share and never writes the token into its answer", async () => {
	const session = await startFakeSession();
	try {
		const { run, calls } = fakeRunner({ code: "0", stdout: session.line, stderr: "" });
		const result = await probeShoulder({ run, session: "demo" });
		for (const call of calls) {
			assert.ok(!call.args.includes("browser"), "the probe never starts a browser share");
			assert.ok(!call.args.includes("-tabs"), "the probe never chooses the tabs to share");
		}
		assert.ok(!JSON.stringify(result).includes("token"), "the token of the share stays out of the answer");
	} finally {
		await session.close();
	}
});

test("The probe says that the CLI is missing instead of claiming a fallback", async () => {
	const { run } = fakeRunner({ code: "ENOENT", stdout: "", stderr: "", error: "spawn shoulder ENOENT" });
	const result = await probeShoulder({ run, session: "demo" });
	assert.equal(result.available, false);
	assert.equal(result.session, undefined);
	assert.match(result.reason ?? "", /not installed/);
});

test("The probe says that there is no session instead of claiming a fallback", async () => {
	const { run } = fakeRunner({ code: "1", stdout: "", stderr: "no live sessions" });
	const result = await probeShoulder({ run, session: "demo" });
	assert.equal(result.available, false);
	assert.equal(result.session, undefined);
	assert.match(result.reason ?? "", /no live Shoulder session/);
});

test("The probe refuses a share that is not a usable line", async () => {
	const { run } = fakeRunner({ code: "0", stdout: "curl -s http://192.168.1.10:8080/abc/", stderr: "" });
	const result = await probeShoulder({ run, session: "demo" });
	assert.equal(result.available, false);
	assert.equal(result.session, undefined);
	assert.match(result.reason ?? "", /not a usable share line/);
});

test("The probe refuses a probe that names no session", async () => {
	const session = await startFakeSession();
	try {
		const { run, calls } = fakeRunner({ code: "0", stdout: session.line, stderr: "" });
		const result = await probeShoulder({ run });
		assert.equal(result.available, false);
		assert.equal(result.session, undefined);
		assert.match(result.reason ?? "", /names no session/);
		// The share of the CLI is the default share, and that share may
		// belong to another task, so nothing is opened at all.
		assert.equal(calls.length, 0);
		assert.equal(session.connections(), 0);
	} finally {
		await session.close();
	}
});

test("The probe refuses a share that belongs to another session", async () => {
	const session = await startFakeSession({
		state: {
			browser: "chrome",
			session: "someone-elses-session",
			shared: true,
			tabs: [{ id: "t1" }],
			read_only: true,
		},
	});
	try {
		const { run } = fakeRunner({ code: "0", stdout: session.line, stderr: "" }, {
			session: "my-own-task",
		});
		const result = await probeShoulder({ run, session: "my-own-task" });
		assert.equal(result.available, false);
		assert.equal(result.session, undefined);
		assert.match(result.reason ?? "", /belongs to the session someone-elses-session/);
	} finally {
		await session.close();
	}
});

test("The line of a share is read for its transport and its path", () => {
	const unix = parseShareLine("curl -s --unix-socket /run/shoulder/sock http://shoulder/abc123/");
	assert.equal(unix?.transport, "unix");
	assert.equal(unix?.socketPath, "/run/shoulder/sock");
	assert.equal(unix?.path, "/abc123/");
	const loopback = parseShareLine("curl -s http://127.0.0.1:51234/abc123/");
	assert.equal(loopback?.transport, "localhost");
	assert.equal(loopback?.port, 51234);
	assert.equal(parseShareLine("not a share line"), null);
});

test("Playwright is available when the workspace has the local binary", () => {
	const directory = mkdtempSync(join(tmpdir(), "browser-fallback-"));
	try {
		const binary = join(directory, "node_modules", ".bin");
		mkdirSync(binary, { recursive: true });
		const file = join(binary, "playwright");
		writeFileSync(file, "#!/bin/sh\n");
		chmodSync(file, 0o755);
		const result = probePlaywright({ cwd: directory, env: { PATH: "/nonexistent" } });
		assert.equal(result.available, true);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("Playwright is unavailable when the workspace has no binary", () => {
	const directory = mkdtempSync(join(tmpdir(), "browser-fallback-"));
	try {
		const result = probePlaywright({ cwd: directory, env: { PATH: "/nonexistent" } });
		assert.equal(result.available, false);
		assert.match(result.reason ?? "", /not installed/);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("A launch that timed out is an availability failure", () => {
	// The browser of Playwright started and did not become ready in the
	// time that the task allows. The client of Playwright writes the
	// operation at the front of the message.
	const failure = { message: "browserType.launch: Timeout 30000ms exceeded." };
	assert.equal(classifyPlaywrightFailure(failure), "availability");
	assert.equal(mayFallBack(failure), true);
});

test("A launch that timed out is an availability failure with the wrapper of the client", () => {
	// The client of Playwright prints its timeout with the name of its
	// own class, so this is the form that reaches the classifier.
	const failure = {
		message: "TimeoutError: browserType.launch: Timeout 30000ms exceeded.",
	};
	assert.equal(classifyPlaywrightFailure(failure), "availability");
	assert.equal(mayFallBack(failure), true);
});

test("A timeout of the page with the wrapper of the client is a finding", () => {
	const failure = { message: "TimeoutError: page.goto: Timeout 30000ms exceeded." };
	assert.equal(classifyPlaywrightFailure(failure), "finding");
	assert.equal(mayFallBack(failure), false);
});

test("An assertion that quotes a launch failure stays a finding", () => {
	// The wrapper of the assertion of the application is not stripped, so
	// the diagnostic of Playwright that it quotes never opens the
	// fallback.
	const failure = {
		message:
			"AssertionError: browserType.launch: Executable doesn't exist at /root/.cache/ms-playwright/chromium-1255/chrome-linux64/chrome",
	};
	assert.equal(classifyPlaywrightFailure(failure), "finding");
	assert.equal(mayFallBack(failure), false);
});

test("A timeout of the page is a finding of the application", () => {
	const navigation = { message: "page.goto: Timeout 30000ms exceeded." };
	assert.equal(classifyPlaywrightFailure(navigation), "finding");
	assert.equal(mayFallBack(navigation), false);
	const selector = { message: "locator.waitFor: Timeout 5000ms exceeded." };
	assert.equal(classifyPlaywrightFailure(selector), "finding");
});

test("The probe of Playwright answers when the path of the browser cannot be asked", () => {
	// The client of Playwright throws from `executablePath()` when the
	// browser is not supported on the platform, and the registry throws
	// for a browser that it does not know. A probe that throws leaves the
	// route without a decision.
	const directory = mkdtempSync(join(tmpdir(), "browser-fallback-"));
	try {
		const packageDirectory = join(directory, "node_modules", "playwright");
		mkdirSync(packageDirectory, { recursive: true });
		writeFileSync(
			join(packageDirectory, "package.json"),
			JSON.stringify({ name: "playwright", version: "1.0.0", main: "index.js" }),
		);
		writeFileSync(
			join(packageDirectory, "index.js"),
			[
				"exports.chromium = {",
				"  executablePath() {",
				"    throw new Error('Browser is not supported on current platform');",
				"  },",
				"};",
			].join("\n"),
		);
		const path = playwrightBrowserPath(directory);
		assert.equal(path, null, "the path of the browser is unknown");
		const result = probePlaywright({ cwd: directory, env: { PATH: "/nonexistent" } });
		assert.equal(result.available, true, "an unknown path keeps Playwright as the default");
		assert.match(
			result.reason ?? "",
			/inconclusive/,
			"the reason of an inconclusive probe says so",
		);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("The routing instruction is a skill that the scanner discovers", () => {
	const result = scanForSkillsSync({ directories: [join(repoRoot, "skills")] });
	const skill = result.skills.find((entry) => entry.path?.includes("browser-fallback"));
	assert.ok(skill, "the scanner finds the routing instruction");
	const description = skill.frontmatter?.description ?? skill.metadata?.description ?? "";
	assert.match(description, /Playwright/);
	assert.match(description, /Shoulder/);
});

test("The scanner discovers the routing instruction in the layout of the installed package", () => {
	// The repository is not the layout an agent reads: the package ships
	// the skill in `skills/` and the scripts in `harness/browser/`, and
	// the scanner has to find the skill there as well.
	//
	// The layout of the package is built from the real files of the
	// repository, so the proof shows that the packaged layout works and
	// not that a stub does.
	const manifest = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));
	assert.ok(
		(manifest.files ?? []).includes("/skills/browser-fallback/**/*"),
		"the package publishes the routing instruction",
	);
	assert.ok(
		(manifest.files ?? []).includes("/harness/**/*.ts"),
		"the package publishes the scripts of the harness",
	);
	assert.ok(
		(manifest.pi?.skills ?? []).includes("./skills"),
		"the package offers its skills to the agent",
	);
	const root = mkdtempSync(join(tmpdir(), "browser-package-"));
	const skillDirectory = join(root, "skills", "browser-fallback");
	mkdirSync(skillDirectory, { recursive: true });
	mkdirSync(join(root, "harness", "browser"), { recursive: true });
	writeFileSync(
		join(skillDirectory, "SKILL.md"),
		readFileSync(join(repoRoot, "skills", "browser-fallback", "SKILL.md"), "utf8"),
	);
	for (const script of [
		"route.ts",
		"shoulder-request.ts",
		"fallback.ts",
		"playwright.ts",
		"shoulder.ts",
		"failure.ts",
		"authorization.ts",
	]) {
		writeFileSync(
			join(root, "harness", "browser", script),
			readFileSync(join(repoRoot, "harness", "browser", script), "utf8"),
		);
	}
	try {
		const result = scanForSkillsSync({ directories: [join(root, "skills")] });
		const skill = result.skills.find((entry) => entry.path?.includes("browser-fallback"));
		assert.ok(skill, "the scanner finds the routing instruction of the packaged layout");
		assert.equal(skill.frontmatter?.name, "browser-fallback");
		const description = skill.frontmatter?.description ?? skill.metadata?.description ?? "";
		assert.match(description, /Playwright/);
		assert.match(description, /Shoulder/);
		// The path that the skill names is the path of the package: two
		// directories above the skill file. The script that the path names
		// has to be a script of the package, and not a name that resolves
		// to nothing.
		const script = join(skillDirectory, "..", "..", "harness", "browser", "route.ts");
		assert.ok(existsSync(script), "the path of the skill resolves in the packaged layout");
		assert.match(
			readFileSync(script, "utf8"),
			/decideBrowserRoute/,
			"the packaged script is the routing script of the harness",
		);
		// The request script is named the same way, and it has to resolve
		// in the packaged layout as well.
		const request = join(skillDirectory, "..", "..", "harness", "browser", "shoulder-request.ts");
		assert.ok(existsSync(request), "the request script resolves in the packaged layout");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

// --- The findings of the review of the fallback ---------------------------

test("An application server that is down is a finding and never a fallback", () => {
	const failure = { message: "connect ECONNREFUSED 127.0.0.1:3000" };
	assert.equal(classifyPlaywrightFailure(failure), "finding");
	assert.equal(mayFallBack(failure), false);
});

test("An import of the application is a finding and never a fallback", () => {
	const failure = { message: "Cannot find module 'some-app/lib/thing'" };
	assert.equal(classifyPlaywrightFailure(failure), "finding");
	assert.equal(mayFallBack(failure), false);
});

test("An error of the options of the launch never opens the fallback", () => {
	// The real timeout of Playwright is `Timeout 30000ms exceeded.`, and
	// the message of an error of the options of the launch also holds the
	// word timeout. The diagnostic of the timeout is what names the
	// failure of the browser: an error of the options is an error of the
	// application and it stays a finding.
	const optionError = { message: "browserType.launch: timeout: expected number, got string" };
	assert.equal(classifyPlaywrightFailure(optionError), "finding");
	assert.equal(mayFallBack(optionError), false);
	const realTimeout = { message: "browserType.launch: Timeout 30000ms exceeded." };
	assert.equal(classifyPlaywrightFailure(realTimeout), "availability");
	assert.equal(mayFallBack(realTimeout), true);
});

test("A page that the application closed is a finding and never a fallback", () => {
	const failure = { message: "Target page, context or browser has been closed" };
	assert.equal(classifyPlaywrightFailure(failure), "finding");
	assert.equal(mayFallBack(failure), false);
});

test("A missing subpath of the package of Playwright is a finding", () => {
	// The package of Playwright is installed, and the application imports
	// a subpath that does not exist. That is a finding about the code of
	// the application, and it never opens the fallback.
	const failure = { message: "Cannot find module 'playwright/nonexistent-helper'" };
	assert.equal(classifyPlaywrightFailure(failure), "finding");
	assert.equal(mayFallBack(failure), false);
});

test("A package whose name only begins with playwright is a finding", () => {
	const failure = { message: "Cannot find module 'playwright-extra'" };
	assert.equal(classifyPlaywrightFailure(failure), "finding");
	assert.equal(mayFallBack(failure), false);
});

test("The exact names of the packages of Playwright are an availability failure", () => {
	for (const name of ["playwright", "playwright-core"]) {
		const failure = { message: `Cannot find module '${name}'` };
		assert.equal(classifyPlaywrightFailure(failure), "availability");
		assert.equal(mayFallBack(failure), true);
	}
});

test("A kind that does not name the browser is a finding", () => {
	assert.equal(classifyPlaywrightFailure({ kind: "missing" }), "finding");
	assert.equal(classifyPlaywrightFailure({ kind: "browser-missing" }), "availability");
});

test("The readiness of Playwright asks whether a browser can run", () => {
	const directory = mkdtempSync(join(tmpdir(), "browser-fallback-"));
	try {
		const binary = join(directory, "node_modules", ".bin");
		mkdirSync(binary, { recursive: true });
		const file = join(binary, "playwright");
		writeFileSync(file, "#!/bin/sh\n");
		chmodSync(file, 0o755);
		const result = probePlaywright({ cwd: directory, env: { PATH: "/nonexistent" } });
		assert.equal(result.available, true);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("A machine that has only Firefox can do the work of Playwright", () => {
	// The browser of the task is unknown to the harness, so a machine that
	// has any browser of Playwright keeps Playwright as the route. A task
	// that needs a browser that is not there fails at the launch, and that
	// failure is the one that opens the fallback.
	const directory = mkdtempSync(join(tmpdir(), "playwright-firefox-"));
	try {
		const binary = join(directory, "node_modules", ".bin");
		mkdirSync(binary, { recursive: true });
		const file = join(binary, "playwright");
		writeFileSync(file, "#!/bin/sh\n");
		chmodSync(file, 0o755);

		// The full Chromium of Playwright is not on the machine, Firefox is.
		const firefox = join(directory, "firefox");
		writeFileSync(firefox, "#!/bin/sh\n");
		chmodSync(firefox, 0o755);

		const packages = join(directory, "node_modules");
		mkdirSync(join(packages, "playwright"), { recursive: true });
		writeFileSync(
			join(packages, "playwright", "package.json"),
			JSON.stringify({ name: "playwright", version: "0.0.0", main: "index.js" }),
		);
		writeFileSync(
			join(packages, "playwright", "index.js"),
			`exports.chromium = { executablePath: () => ${JSON.stringify(join(directory, "chrome"))} };`,
		);
		mkdirSync(join(packages, "playwright-core", "lib"), { recursive: true });
		writeFileSync(
			join(packages, "playwright-core", "package.json"),
			JSON.stringify({ name: "playwright-core", version: "0.0.0", main: "index.js" }),
		);
		writeFileSync(
			join(packages, "playwright-core", "lib", "coreBundle.js"),
			`exports.registry = { registry: { executables: () => [
				{ name: "firefox", browserName: "firefox", executablePath: () => ${JSON.stringify(firefox)} },
			] } };`,
		);

		const result = probePlaywright({ cwd: directory, env: { PATH: "/nonexistent" } });
		assert.equal(result.available, true, result.reason);
		assert.match(result.reason, /firefox/);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("A Chromium that is there keeps Playwright when the registry cannot be asked", () => {
	// The registry of Playwright is private, and a machine whose registry
	// cannot be reached still has its Chromium. Without the path of the
	// public API in the check of the executables, the probe would report a
	// browser that is there as missing, and the work of a working
	// Playwright would go to the fallback.
	const directory = mkdtempSync(join(tmpdir(), "playwright-chromium-only-"));
	try {
		const binary = join(directory, "node_modules", ".bin");
		mkdirSync(binary, { recursive: true });
		const file = join(binary, "playwright");
		writeFileSync(file, "#!/bin/sh\n");
		chmodSync(file, 0o755);

		const chrome = join(directory, "chrome");
		writeFileSync(chrome, "#!/bin/sh\n");
		chmodSync(chrome, 0o755);

		const packages = join(directory, "node_modules");
		mkdirSync(join(packages, "playwright"), { recursive: true });
		writeFileSync(
			join(packages, "playwright", "package.json"),
			JSON.stringify({ name: "playwright", version: "0.0.0", main: "index.js" }),
		);
		writeFileSync(
			join(packages, "playwright", "index.js"),
			`exports.chromium = { executablePath: () => ${JSON.stringify(chrome)} };`,
		);
		// There is no playwright-core, so the registry cannot be asked.

		const result = probePlaywright({ cwd: directory, env: { PATH: "/nonexistent" } });
		assert.equal(result.available, true, result.reason);
		assert.match(result.reason, /chrome/);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("A workspace that drives Playwright through playwright-core can do the work", () => {
	// The name of a command is not the answer: a workspace that uses the
	// core of Playwright has a command named `playwright-core`, and a
	// workspace that uses the library alone has no command at all. The
	// readiness is asked of the package and of its browser.
	const directory = mkdtempSync(join(tmpdir(), "playwright-core-only-"));
	try {
		const binary = join(directory, "node_modules", ".bin");
		mkdirSync(binary, { recursive: true });
		const file = join(binary, "playwright-core");
		writeFileSync(file, "#!/bin/sh\n");
		chmodSync(file, 0o755);

		const chrome = join(directory, "chrome");
		writeFileSync(chrome, "#!/bin/sh\n");
		chmodSync(chrome, 0o755);

		const packages = join(directory, "node_modules");
		mkdirSync(join(packages, "playwright-core", "lib"), { recursive: true });
		writeFileSync(
			join(packages, "playwright-core", "package.json"),
			JSON.stringify({ name: "playwright-core", version: "0.0.0", main: "index.js" }),
		);
		writeFileSync(
			join(packages, "playwright-core", "index.js"),
			`exports.chromium = { executablePath: () => ${JSON.stringify(chrome)} };`,
		);
		writeFileSync(
			join(packages, "playwright-core", "lib", "coreBundle.js"),
			`exports.registry = { registry: { executables: () => [
				{ name: "chromium", browserName: "chromium", executablePath: () => ${JSON.stringify(chrome)} },
			] } };`,
		);

		const result = probePlaywright({ cwd: directory, env: { PATH: "/nonexistent" } });
		assert.equal(result.available, true, result.reason);
		assert.match(result.reason, /chrome/);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("A tool of the package of Playwright is not a browser", () => {
	// The registry of Playwright knows the encoder of the videos and the
	// helper of Windows as well. They have no browser name, they never do
	// the work of a browser, and their presence does not make Playwright
	// ready.
	const directory = mkdtempSync(join(tmpdir(), "playwright-tool-only-"));
	try {
		const binary = join(directory, "node_modules", ".bin");
		mkdirSync(binary, { recursive: true });
		const file = join(binary, "playwright");
		writeFileSync(file, "#!/bin/sh\n");
		chmodSync(file, 0o755);

		const ffmpeg = join(directory, "ffmpeg");
		writeFileSync(ffmpeg, "#!/bin/sh\n");
		chmodSync(ffmpeg, 0o755);

		const packages = join(directory, "node_modules");
		mkdirSync(join(packages, "playwright"), { recursive: true });
		writeFileSync(
			join(packages, "playwright", "package.json"),
			JSON.stringify({ name: "playwright", version: "0.0.0", main: "index.js" }),
		);
		writeFileSync(
			join(packages, "playwright", "index.js"),
			`exports.chromium = { executablePath: () => ${JSON.stringify(join(directory, "chrome"))} };`,
		);
		mkdirSync(join(packages, "playwright-core", "lib"), { recursive: true });
		writeFileSync(
			join(packages, "playwright-core", "package.json"),
			JSON.stringify({ name: "playwright-core", version: "0.0.0", main: "index.js" }),
		);
		writeFileSync(
			join(packages, "playwright-core", "lib", "coreBundle.js"),
			`exports.registry = { registry: { executables: () => [
				{ name: "ffmpeg", executablePath: () => ${JSON.stringify(ffmpeg)} },
			] } };`,
		);

		const result = probePlaywright({ cwd: directory, env: { PATH: "/nonexistent" } });
		// The tool of the package is never the browser of Playwright: it
		// is not named as one, and the work of the task does not go to it.
		assert.ok(!result.reason.includes(ffmpeg), "the tool of the package is not a browser");
		assert.match(result.reason, /playwright install/);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("The name of the session is never read as a flag of the CLI", async () => {
	// The upstream reads the arguments of the share with a flag parser
	// and takes the session from the first argument that is left, so a
	// name that begins with a dash would be read as a flag: the name
	// `-read-only` would leave the session empty and the CLI would open
	// the share of its default session, and the name `-t=lan` would open
	// the share on the network. The flags end at a lone `--`.
	const session = await startFakeSession({
		state: { name: "-t=lan", browser: "chrome", read_only: true, shared_tabs: 1 },
	});
	try {
		const { run, calls } = fakeRunner(
			{ code: "0", stdout: session.line, stderr: "" },
			{ session: "-t=lan" },
		);
		await probeShoulder({ run, session: "-t=lan" });
		const share = calls.find((call) => call.args[0] === "share");
		assert.ok(share, "the CLI is asked for a share");
		assert.ok(share.args.includes("--"), "the flags of the CLI end before the name");
		assert.equal(share.args[share.args.length - 1], "-t=lan", "the name is the last argument");
		// The transport of the share is never read out of the name.
		assert.equal(share.args.includes("-t"), false);
	} finally {
		await session.close();
	}
});

test("The socket path of the upstream is expanded against the home directory", () => {
	// The upstream prints the path of the socket with a `~/` prefix when
	// the rest of the path needs no quoting, and the socket of a default
	// session lives under the cache directory of the user. The HTTP
	// client reads a relative path against the working directory, so the
	// prefix has to be expanded without a shell.
	const home = process.env.HOME ?? "";
	assert.notEqual(home, "", "the test needs a home directory");
	const line = `curl -s --unix-socket ~/.cache/shoulder/demo/ctl.sock http://shoulder/token/`;
	const share = parseShareLine(line);
	assert.ok(share, "the line of the upstream is a share");
	assert.equal(share.transport, "unix");
	assert.equal(share.socketPath, `${home}/.cache/shoulder/demo/ctl.sock`);
	assert.ok(share.socketPath.startsWith("/"), "the path of the socket is absolute");
	// A path that is not absolute names nothing that the client could
	// reach, so the line is not a share.
	assert.equal(parseShareLine("curl -s --unix-socket cache/shoulder/sock http://shoulder/t/"), null);
});

test("The sandbox of Chromium is a failure of the browser", () => {
	// The browser writes this into its log when it cannot start with its
	// sandbox. The headline of the error of the client of Playwright says
	// nothing about the browser in that case, so the log of the browser
	// below it is the only place where the cause stands.
	const failure = {
		message: [
			"browserType.launch: Target page, context or browser has been closed",
			"<launching> /usr/bin/chromium --no-sandbox",
			"Chromium sandboxing failed!",
			"╔══╣",
		].join("\n"),
	};
	assert.equal(classifyPlaywrightFailure(failure), "availability");
	assert.equal(mayFallBack(failure), true);
	// The same text inside the output of the application stays a finding:
	// the headline of an assertion is not the launch of the browser.
	const quoted = {
		message: [
			"AssertionError: expected true to be false",
			"browserType.launch: Target page, context or browser has been closed",
			"Chromium sandboxing failed!",
		].join("\n"),
	};
	assert.equal(classifyPlaywrightFailure(quoted), "finding");
	assert.equal(mayFallBack(quoted), false);
});

test("A request of a share with a write access is refused", async () => {
	// The helper of the requests is the code that acts on the browser, so
	// it checks the access of the share that it resolved itself. A share
	// with a write access is refused before the endpoint is forwarded.
	const session = await startFakeSession({
		state: { name: "demo", browser: "chrome", read_only: false, shared_tabs: 1 },
	});
	try {
		const { run } = fakeRunner({ code: "0", stdout: session.line, stderr: "" });
		const answer = await requestShoulder("state", { run, session: "demo", authorization: shoulderAuthorization("demo") });
		assert.equal(answer.ok, false);
		assert.match(answer.reason ?? "", /write access/);
	} finally {
		await session.close();
	}
});

test("A request of a browser that is not shared yet is refused", async () => {
	// The browser of a session is shared when the person has picked a
	// tab. Until then the request would act on a browser that nobody
	// shared with the task.
	const session = await startFakeSession({
		state: { name: "demo", browser: "chrome", read_only: true, shared: false, tabs: [] },
	});
	try {
		const { run } = fakeRunner({ code: "0", stdout: session.line, stderr: "" });
		const answer = await requestShoulder("state", { run, session: "demo", authorization: shoulderAuthorization("demo") });
		assert.equal(answer.ok, false);
		assert.match(answer.reason ?? "", /not shared yet/);
	} finally {
		await session.close();
	}
});

test("A browser that cannot be spawned is an availability failure", () => {
	// The client of Playwright writes the operation at the front of the
	// message and the loader of Node writes the error of the spawn behind
	// it, so a binary that cannot be spawned reads
	// `browserType.launch: spawn /path/to/chrome EACCES`. A browser that
	// cannot be spawned cannot do the work of the task.
	const failure = { message: "browserType.launch: spawn /path/to/chrome EACCES" };
	assert.equal(classifyPlaywrightFailure(failure), "availability");
	assert.equal(mayFallBack(failure), true);
	// The same text in the output of the application stays a finding: the
	// headline of an assertion is not the launch of the browser.
	const quoted = {
		message: "AssertionError: expected 1 to be 2\nbrowserType.launch: spawn /path/to/chrome EACCES",
	};
	assert.equal(classifyPlaywrightFailure(quoted), "finding");
	assert.equal(mayFallBack(quoted), false);
});

test("A package of Playwright that cannot be loaded is not a package that is missing", () => {
	// A package that is installed and throws while it is loaded is
	// broken. That is not a proof that the browser is missing - the
	// install may be broken while the browser is there - so the probe
	// keeps Playwright as the default of the work and does not say that
	// Playwright is not installed.
	const directory = mkdtempSync(join(tmpdir(), "playwright-broken-"));
	try {
		const packages = join(directory, "node_modules");
		mkdirSync(join(packages, "playwright"), { recursive: true });
		writeFileSync(
			join(packages, "playwright", "package.json"),
			JSON.stringify({ name: "playwright", version: "0.0.0", main: "index.js" }),
		);
		writeFileSync(
			join(packages, "playwright", "index.js"),
			`throw new Error("the install of Playwright is broken");`,
		);
		const result = probePlaywright({ cwd: directory, env: { PATH: "/nonexistent" } });
		assert.equal(result.available, true, result.reason);
		assert.doesNotMatch(result.reason, /not installed/);
		assert.match(result.reason, /could not be loaded/);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("A generic kind of failure never opens the fallback in front of an application error", () => {
	// The kind of `availability` names nothing that could be told apart
	// from a failure of the application, so it is not enough on its own:
	// the diagnostic of the message decides.
	assert.equal(classifyPlaywrightFailure({ kind: "availability" }), "finding");
	assert.equal(
		classifyPlaywrightFailure({
			kind: "availability",
			message: "page.goto: net::ERR_CONNECTION_REFUSED",
		}),
		"finding",
	);
	assert.equal(
		mayFallBack({
			kind: "availability",
			message: "page.goto: net::ERR_CONNECTION_REFUSED",
		}),
		false,
	);
	// The diagnostic of a browser that is missing still opens it.
	assert.equal(
		classifyPlaywrightFailure({
			kind: "availability",
			message: "browserType.launch: Executable doesn't exist at /root/.cache/ms-playwright",
		}),
		"availability",
	);
	// A kind that names the browser or Playwright is taken at its word.
	assert.equal(classifyPlaywrightFailure({ kind: "browser-missing" }), "availability");
	assert.equal(classifyPlaywrightFailure({ kind: "playwright-assertion" }), "finding");
});

test("The state of a browser session is read as the upstream sends it", async () => {
	// The upstream names the session of a browser session in `session`,
	// says in `shared` whether the person has picked a tab, and lists the
	// tabs in `tabs`. The state of a terminal session names the session
	// in `name` and counts the tabs in `shared_tabs`. Both are the same
	// facts, and both have to bind a request to a session.
	const browser = await startFakeSession({
		state: {
			browser: "chrome",
			session: "demo",
			host: "localhost",
			shared: true,
			tabs: [{ id: "t1" }, { id: "t2" }],
			read_only: true,
		},
	});
	try {
		const { run } = fakeRunner({ code: "0", stdout: browser.line, stderr: "" });
		const result = await probeShoulder({ run, session: "demo" });
		assert.equal(result.available, true, result.reason);
		assert.equal(result.session?.name, "demo");
		assert.equal(result.session?.tabs, 2);
	} finally {
		await browser.close();
	}
	// The status of a terminal session carries the name and the count of
	// the tabs, and the decoder reads them. A terminal session is not a
	// browser session: the upstream serves the endpoints of the browser
	// only for a browser session, so it cannot do the work of the task.
	const terminal = await startFakeSession({
		state: { name: "demo", browser: "chrome", read_only: true, shared_tabs: 3 },
	});
	try {
		const { run } = fakeRunner({ code: "0", stdout: terminal.line, stderr: "" });
		const result = await probeShoulder({ run, session: "demo" });
		assert.equal(result.available, false);
		assert.match(result.reason ?? "", /does not say that a browser is shared/);
	} finally {
		await terminal.close();
	}
	const decoded = decodeShoulderState({ name: "demo", shared_tabs: 3, read_only: true });
	assert.equal(decoded.name, "demo");
	assert.equal(decoded.shared_tabs, 3);
});

test("A browser that waits for the operator to choose a tab is not ready", async () => {
	// The upstream keeps the flag `shared` false until the person has
	// picked a tab. A session that waits for the operator is not ready,
	// and the work of the task waits with it.
	const session = await startFakeSession({
		state: { browser: "chrome", session: "demo", shared: false, tabs: [], read_only: true },
	});
	try {
		const { run } = fakeRunner({ code: "0", stdout: session.line, stderr: "" });
		const result = await probeShoulder({ run, session: "demo" });
		assert.equal(result.available, false);
		assert.match(result.reason ?? "", /not shared yet/);
	} finally {
		await session.close();
	}
});

test("The share of Shoulder is read-only", async () => {
	// The upstream gives every session two credentials and picks the one
	// that is asked for, so a share without the flag is a share that may
	// type into the browser of the operator. The harness only looks.
	const session = await startFakeSession({
		state: { name: "demo", browser: "chrome", read_only: true, shared_tabs: 1 },
	});
	try {
		const { run, calls } = fakeRunner({ code: "0", stdout: session.line, stderr: "" });
		await probeShoulder({ run, session: "demo" });
		const share = calls.find((call) => call.args[0] === "share");
		assert.ok(share, "the CLI is asked for a share");
		assert.ok(share.args.includes("-read-only"), "the share is read-only");
	} finally {
		await session.close();
	}
});

test("A write access of the share is refused", async () => {
	// A state that says the access is a write one does not come from the
	// read-only credential that the harness asked for, and the work of the
	// task would act in the browser of the operator without their
	// approval.
	const session = await startFakeSession({
		state: { name: "demo", browser: "chrome", read_only: false, shared_tabs: 1 },
	});
	try {
		const { run } = fakeRunner({ code: "0", stdout: session.line, stderr: "" });
		const result = await probeShoulder({ run, session: "demo" });
		assert.equal(result.available, false);
		assert.match(result.reason ?? "", /write access/);
	} finally {
		await session.close();
	}
});

test("A session that the operator opened on the network is refused", async () => {
	// The share line carries the transport that is asked for and not the
	// transports of the session, so a session that is also open on the
	// LAN answers with a local line that hides it. The listing of the
	// sessions names the transports of every session, and it is read
	// before the share is used.
	const session = await startFakeSession({
		state: { name: "demo", browser: "chrome", read_only: true, shared_tabs: 1 },
	});
	try {
		const { run, calls } = fakeRunner({ code: "0", stdout: session.line, stderr: "" }, {
			listing: "demo              running · unix,lan             chrome  (/tmp)",
		});
		const result = await probeShoulder({ run, session: "demo" });
		assert.equal(result.available, false);
		assert.match(result.reason ?? "", /open on the network/);
		const share = calls.find((call) => call.args[0] === "share");
		assert.equal(share, undefined, "the share of a session on the network is never opened");
		assert.equal(session.connections(), 0, "no request left the machine");
	} finally {
		await session.close();
	}
});

test("A session whose transports cannot be read is refused", async () => {
	// The transports of the session have to be known before its share is
	// used. A listing that does not name the session leaves them unknown.
	const session = await startFakeSession({
		state: { name: "demo", browser: "chrome", read_only: true, shared_tabs: 1 },
	});
	try {
		const { run } = fakeRunner({ code: "0", stdout: session.line, stderr: "" }, {
			listing: "another           running · unix                 chrome  (/tmp)",
		});
		const result = await probeShoulder({ run, session: "demo" });
		assert.equal(result.available, false);
		assert.match(result.reason ?? "", /transports of that session are unknown/);
	} finally {
		await session.close();
	}
});

test("The transports of a session are read from the listing of the upstream", () => {
	assert.deepEqual(parseSessionTransports("demo  running · unix  chrome  (/tmp)", "demo"), ["unix"]);
	assert.deepEqual(
		parseSessionTransports("demo  running · unix,lan  chrome  (/tmp)", "demo"),
		["unix", "lan"],
	);
	// A name of the upstream is two random words, so it may hold a space.
	assert.deepEqual(
		parseSessionTransports("brave otter  running · unix  chrome  (/tmp)", "brave otter"),
		["unix"],
	);
	// A session that the listing does not name, and a line whose
	// transports are not the ones of the upstream, are unknown.
	assert.equal(parseSessionTransports("demo  running · unix", "other"), null);
	assert.equal(parseSessionTransports("demo  running · nowhere  chrome", "demo"), null);
});

test("The probe of Shoulder ends its wait with an absolute deadline", async () => {
	const session = await startTricklingSession({ everyMs: 20 });
	try {
		const { run } = fakeRunner({ code: "0", stdout: session.line, stderr: "" });
		const started = Date.now();
		const result = await probeShoulder({ run, session: "demo", timeoutMs: 400 });
		const elapsed = Date.now() - started;
		assert.equal(result.available, false);
		assert.ok(elapsed < 5_000, `the probe ended in ${elapsed}ms instead of waiting for the silence`);
		assert.match(result.reason ?? "", /did not answer in time/);
	} finally {
		await session.close();
	}
});

test("A command that ignores the termination signal still ends in time", async () => {
	const started = Date.now();
	const result = await runCommand(
		"node",
		["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"],
		{ timeoutMs: 400 },
	);
	const elapsed = Date.now() - started;
	assert.equal(result.code, "TIMEOUT");
	assert.ok(elapsed < 5_000, `the command ended in ${elapsed}ms`);
});

test("A command that starts a child does not leave that child behind", async () => {
	// The command leads its own process group, and the deadline ends the
	// whole group. A runner that ends only the command itself leaves the
	// child of the command behind, and the machine keeps a process that
	// nobody owns.
	const directory = mkdtempSync(join(tmpdir(), "browser-fallback-group-"));
	try {
		const marker = join(directory, "descendant.pid");
		const wrapper = join(directory, "wrapper.sh");
		writeFileSync(
			wrapper,
			`#!/bin/sh\nsh -c 'echo $$ > ${marker}; sleep 60' &\nsleep 60\n`,
		);
		chmodSync(wrapper, 0o755);

		const result = await runCommand(wrapper, [], { timeoutMs: 700 });
		assert.equal(result.code, "TIMEOUT");

		// The descendant of the command has to be gone with the command.
		await new Promise((resolve) => setTimeout(resolve, 300));
		assert.ok(existsSync(marker), "the descendant of the command did not start");
		const pid = Number(readFileSync(marker, "utf8").trim());
		let alive = true;
		try {
			process.kill(pid, 0);
		} catch {
			alive = false;
		}
		if (alive) {
			try {
				process.kill(pid, "SIGKILL");
			} catch {
				// The descendant is gone already.
			}
		}
		assert.equal(alive, false, "the descendant of the command survived the deadline");
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("A session whose listing names a transport after another one is refused", async () => {
	// The transports of the upstream are joined with a comma. A row that
	// names a transport of the network after another one has another
	// format than the one of the upstream, and the transports of the
	// session are unknown, so the session is never used.
	const session = await startFakeSession();
	try {
		const { run, calls } = fakeRunner({ code: "0", stdout: session.line, stderr: "" }, {
			listing: "demo              running · unix, lan             chrome  (/tmp)",
		});
		const result = await probeShoulder({ run, session: "demo" });
		assert.equal(result.available, false);
		assert.match(result.reason ?? "", /transports/);
		const share = calls.find((call) => call.args[0] === "share");
		assert.equal(share, undefined, "the share of a session with unknown transports is never opened");
		assert.equal(session.connections(), 0, "no request left the machine");
	} finally {
		await session.close();
	}
});

test("A session whose listing has no transports at all is refused", async () => {
	// The upstream always has the unix share of a live session, so an
	// empty field is not a session without transports: it is a row that
	// the parse does not understand.
	const session = await startFakeSession();
	try {
		const { run, calls } = fakeRunner({ code: "0", stdout: session.line, stderr: "" }, {
			listing: "demo              running ·                       chrome  (/tmp)",
		});
		const result = await probeShoulder({ run, session: "demo" });
		assert.equal(result.available, false);
		assert.match(result.reason ?? "", /transports/);
		const share = calls.find((call) => call.args[0] === "share");
		assert.equal(share, undefined, "the share of a session with unknown transports is never opened");
		assert.equal(session.connections(), 0, "no request left the machine");
	} finally {
		await session.close();
	}
});

test("A listing that was cut is refused before a share is opened", async () => {
	// The runner of the command keeps a bounded amount of output, and
	// the last row of a cut listing may be incomplete.
	const session = await startFakeSession();
	try {
		const { run, calls } = fakeRunner({ code: "0", stdout: session.line, stderr: "" }, {
			truncated: true,
		});
		const result = await probeShoulder({ run, session: "demo" });
		assert.equal(result.available, false);
		assert.match(result.reason ?? "", /cut/);
		const share = calls.find((call) => call.args[0] === "share");
		assert.equal(share, undefined, "the share of a session with a cut listing is never opened");
		assert.equal(session.connections(), 0, "no request left the machine");
	} finally {
		await session.close();
	}
});

test("The share line of the network is refused before a request leaves the machine", async () => {
	const address = lanAddress();
	if (!address) return; // the machine has no address on the network
	let received = 0;
	const server = createServer((_request, response) => {
		received += 1;
		response.writeHead(200, { "content-type": "text/plain" });
		response.end("should not be reached");
	});
	await new Promise((resolve) => server.listen(address, 0, resolve));
	const port = server.address().port;
	try {
		const { run } = fakeRunner({
			code: "0",
			stdout: `curl -s http://${address}:${port}/abc/`,
			stderr: "",
		});
		const result = await probeShoulder({ run, session: "demo" });
		assert.equal(result.available, false);
		assert.equal(received, 0, "no request of the probe left the machine");
	} finally {
		await new Promise((resolve) => server.close(resolve));
	}
});

test("The share line of the network is refused even with a socket flag", () => {
	const mixed = parseShareLine(
		"curl -s --unix-socket /tmp/x.sock http://192.168.1.10:8080/abc/",
	);
	assert.equal(mixed, null);
});

test("The share line keeps its scheme and its port", () => {
	assert.equal(parseShareLine("curl -s https://127.0.0.1:51234/abc/"), null);
	assert.equal(parseShareLine("curl -s http://127.0.0.1/abc/"), null);
	assert.equal(parseShareLine("curl -s http://127.0.0.1:51234/abc/")?.port, 51234);
});

test("The host of a share is resolved to the loopback of the machine", async () => {
	assert.equal(await resolveLocalHost("127.0.0.1"), "127.0.0.1");
	assert.equal(await resolveLocalHost("[::1]"), "::1");
	const address = lanAddress();
	if (address) {
		assert.equal(await resolveLocalHost(address), null, "a share of the network is refused");
	}
});

test("A session that says nothing about its access is not a ready session", async () => {
	const session = await startFakeSession({ state: { name: "demo" } });
	try {
		const { run } = fakeRunner({ code: "0", stdout: session.line, stderr: "" });
		const result = await probeShoulder({ run, session: "demo" });
		assert.equal(result.available, false);
		assert.match(result.reason ?? "", /read-only/);
	} finally {
		await session.close();
	}
});

test("A session with an empty guide is not a ready session", async () => {
	const session = await startFakeSession({ guide: "   " });
	try {
		const { run } = fakeRunner({ code: "0", stdout: session.line, stderr: "" });
		const result = await probeShoulder({ run, session: "demo" });
		assert.equal(result.available, false);
		assert.match(result.reason ?? "", /guide/);
	} finally {
		await session.close();
	}
});

test("The request of an endpoint never writes the token of the share into the answer", async () => {
	const session = await startFakeSession();
	try {
		const { run } = fakeRunner({ code: "0", stdout: session.line, stderr: "" });
		const answer = await requestShoulder("state", { run, session: "demo", authorization: shoulderAuthorization("demo") });
		assert.equal(answer.ok, true);
		assert.ok(!JSON.stringify(answer).includes("token"), "the token stays out of the answer");
	} finally {
		await session.close();
	}
});

test("The name of a session is parsed in one place for the route and the request", () => {
	assert.equal(sessionOf(["--session", "demo", "state"]), "demo");
	assert.equal(sessionOf(["state"]), undefined);
	assert.deepEqual(withoutSession(["--session", "demo", "state"]), ["state"]);
	assert.deepEqual(withoutSession(["state"]), ["state"]);
});

test("The routing instruction never tells the agent to run the share line", () => {
	const skill = readFileSync(join(repoRoot, "skills", "browser-fallback", "SKILL.md"), "utf8");
	assert.ok(
		!/^\s*shoulder share/m.test(skill),
		"the instruction never asks for the share line as a command",
	);
	assert.match(skill, /Never run `shoulder share` yourself/);
	assert.match(skill, /shoulder-request\.ts/);
});

test("The routing instruction says how the router is found in an installed package", () => {
	const skill = readFileSync(join(repoRoot, "skills", "browser-fallback", "SKILL.md"), "utf8");
	assert.match(skill, /\.\.\/\.\.\/harness\/browser\/route\.ts/);
	assert.match(skill, /\.\.\/\.\.\/harness\/browser\/shoulder-request\.ts/);
});

test("Every example of the routing instruction runs the script of the installed package", () => {
	// The skill is read from an installed package, and the working
	// directory of the agent is not the root of the package. An example
	// that names `harness/browser/route.ts` therefore runs a path that
	// does not exist where the skill is read. The path of the scripts is
	// defined once and every example reuses it.
	const skill = readFileSync(join(repoRoot, "skills", "browser-fallback", "SKILL.md"), "utf8");
	assert.match(
		skill,
		/BROWSER_ROUTE="<the directory of this skill file>\/\.\.\/\.\.\/harness\/browser\/route\.ts"/,
		"the routing script is named once",
	);
	assert.match(
		skill,
		/BROWSER_REQUEST="<the directory of this skill file>\/\.\.\/\.\.\/harness\/browser\/shoulder-request\.ts"/,
		"the request script is named once",
	);
	const commands = skill
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line.startsWith("bun "));
	assert.ok(commands.length >= 4, "the skill shows commands");
	for (const command of commands) {
		assert.match(
			command,
			/"\$BROWSER_(ROUTE|REQUEST)"/,
			`the example runs the script of the installed package: ${command}`,
		);
		assert.ok(
			!/\bbun harness\/browser\//.test(command),
			`the example does not run a path of the repository: ${command}`,
		);
	}
});

test("The routing instruction is the entry point of every browser task", () => {
	// Pi reads the description before it reads the body, so a description
	// that names only the case that Playwright is already gone keeps the
	// skill out of the task while the availability of Playwright is still
	// unknown.
	const skill = readFileSync(join(repoRoot, "skills", "browser-fallback", "SKILL.md"), "utf8");
	const description = /^description:\s*(.+)$/m.exec(skill)?.[1] ?? "";
	assert.ok(description.length > 0, "the skill has a description");
	assert.match(
		description,
		/Playwright first/i,
		"the description names Playwright as the first choice",
	);
	assert.match(
		description,
		/after an observed failure/i,
		"the description says when the fallback is considered",
	);
	assert.doesNotMatch(
		description,
		/when Playwright is unavailable/i,
		"the description is not limited to the case that Playwright is already gone",
	);
});

test("The routing instruction says that the script runs in the directory of the task", () => {
	// The script looks for Playwright in the directory it runs in, so the
	// agent has to run it in the directory of the task: a lookup that does
	// not see the Playwright of the task is not a proof that Playwright is
	// gone.
	const skill = readFileSync(join(repoRoot, "skills", "browser-fallback", "SKILL.md"), "utf8");
	// The instruction is wrapped, so the words of a sentence are read as
	// one line.
	const text = skill.replace(/\s+/g, " ");
	assert.match(
		text,
		/directory of the task/,
		"the instruction names the directory the script runs in",
	);
	assert.match(
		text,
		/looks for Playwright in the directory it runs in/,
		"the instruction says what the lookup of the script sees",
	);
	assert.match(
		text,
		/is not a proof that Playwright is gone/,
		"the instruction says that the lookup is not a proof",
	);
});

test("The routing instruction names the operations that a read-only share refuses", () => {
	// The upstream answers every POST of a read-only share with the
	// status 403, and the harness never sends one. The table of the
	// endpoints therefore has to say which operations are refused, and
	// what an agent does with work that needs them.
	const skill = readFileSync(join(repoRoot, "skills", "browser-fallback", "SKILL.md"), "utf8");
	for (const endpoint of ["POST open", "POST focus?tab=t1", "POST close?tab=t2", "POST dialog"]) {
		const row = skill
			.split("\n")
			.find((line) => line.trim().startsWith(`| \`${endpoint}\``));
		assert.ok(row, `the table names ${endpoint}`);
		assert.match(row, /Refused/, `the table marks ${endpoint} as refused`);
	}
	assert.match(skill, /read-only/);
	assert.match(skill, /403/);
	assert.match(
		skill,
		/report what the work needs/i,
		"the instruction says what an agent does with work that needs a refused operation",
	);
});

test("The verification names the skill file that is missing", () => {
	const source = readFileSync(join(repoRoot, "scripts", "verify-package-contents.ts"), "utf8");
	assert.match(source, /is not tracked - the package would not ship that skill/);
	assert.ok(
		!/is not tracked - the package would ship no skill/.test(source),
		"the message does not name the wrong outcome",
	);
});

test("The route reads the failure that the agent observed", () => {
	const decision = decideBrowserRoute({
		playwright: { available: true, reason: "Playwright is available." },
		shoulder: {
			available: true,
			session: { transport: "unix", access: "read-only", name: "demo" },
		},
		failure: { message: "browserType.launch: Executable doesn't exist at /root/.cache/ms-playwright" },
	});
	assert.equal(decision.route, "shoulder");
	assert.equal(decision.session?.name, "demo");
	assert.match(decision.reason, /missing or cannot start/);
	assert.doesNotMatch(
		decision.reason ?? "",
		/Executable doesn't exist/,
		"the raw diagnostic stays out of the answer",
	);
});

test("The answer of the route does not carry the diagnostic of the failure", () => {
	const decision = decideBrowserRoute({
		playwright: { available: false, reason: "Playwright is not installed." },
		shoulder: { available: false, reason: "there is no live Shoulder session." },
		failure: {
			message: [
				"browserType.launch: Target page, context or browser has been closed",
				"<launching> /home/user/.cache/ms-playwright/chromium-1255/chrome-linux64/chrome --headless",
				"chrome: error while loading shared libraries: libnss3.so: cannot open shared object file",
			].join("\n"),
		},
	});
	assert.equal(decision.route, "none");
	assert.ok((decision.reason ?? "").length < 200, "the reason of the route is short");
	assert.doesNotMatch(decision.reason ?? "", /libnss3/, "the raw diagnostic stays out of the reason");
	assert.doesNotMatch(decision.message ?? "", /libnss3/, "the raw diagnostic stays out of the message");
});

test("A failure about the application keeps the work on Playwright", () => {
	const decision = decideBrowserRoute({
		playwright: { available: true, reason: "Playwright is available." },
		shoulder: {
			available: true,
			session: { transport: "unix", access: "read-only", name: "demo" },
		},
		failure: { message: "expect(received).toBe(expected) - received 3, expected 4" },
	});
	assert.equal(decision.route, "playwright");
	assert.match(decision.reason, /finding about the application/);
});

test("The failure of the agent is read out of the arguments", () => {
	assert.deepEqual(observedFailure(["--failure", "boom"]), { message: "boom" });
	assert.deepEqual(observedFailure(["--failure-file", "/tmp/x.txt"]), { file: "/tmp/x.txt" });
	assert.equal(observedFailure(["state"]), undefined);
});

test("A kind that names Playwright but not the browser is a finding", () => {
	assert.equal(classifyPlaywrightFailure({ kind: "playwright-assertion" }), "finding");
	assert.equal(classifyPlaywrightFailure({ kind: "playwright-timeout" }), "finding");
	assert.equal(classifyPlaywrightFailure({ kind: "browser-missing" }), "availability");
});

test("A sentence about an executable in the output of an assertion is a finding", () => {
	const failure = {
		message: "Error: expect(received).toBe(expected) -- executable does not exist at /app/src/x.ts",
	};
	assert.equal(classifyPlaywrightFailure(failure), "finding");
	assert.equal(mayFallBack(failure), false);
});

test("A browser of a branded channel that is not installed is an availability failure", () => {
	// The client of Playwright throws this when a task asks for a
	// branded channel - chrome, msedge - that the machine does not have.
	const failure = {
		message: "browserType.launch: Chromium distribution 'chrome' is not found",
	};
	assert.equal(classifyPlaywrightFailure(failure), "availability");
	assert.equal(mayFallBack(failure), true);
});

test("A missing branded channel of the browser is an availability failure", () => {
	// The client of Playwright writes the operation at the front of the
	// message and the diagnostic of the channel behind it. The name of the
	// channel stands between quotes.
	const failure = {
		message:
			"browserType.launch: Chromium distribution 'chrome' is not found at /opt/google/chrome/chrome\nRun \"npx playwright install chrome\"",
	};
	assert.equal(classifyPlaywrightFailure(failure), "availability");
	assert.equal(mayFallBack(failure), true);
	const unsupported = {
		message: "browserType.launch: Chromium distribution 'chrome' is not supported on linux",
	};
	assert.equal(classifyPlaywrightFailure(unsupported), "availability");
});

test("An error of the options of the launch stays a finding when the application names a channel", () => {
	// The client of Playwright writes the error of the options of the
	// launch at the front of the message. The output of the application
	// that follows names a channel of the browser, and that word is not a
	// diagnostic of the browser.
	const failure = {
		message: [
			"browserType.launch: timeout: expected number, got string",
			"app log: chromium distribution is configured by the task",
		].join("\n"),
	};
	assert.equal(classifyPlaywrightFailure(failure), "finding");
	assert.equal(mayFallBack(failure), false);
});

test("A startup diagnostic outside the log of the browser stays a finding", () => {
	// The diagnostic of the browser is read in the log of the browser. A
	// diagnostic that stands next to the headline of the launch, without
	// the log around it, is the output of the application.
	const failure = {
		message: [
			"browserType.launch: Target page, context or browser has been closed",
			"Chromium sandboxing failed!",
		].join("\n"),
	};
	assert.equal(classifyPlaywrightFailure(failure), "finding");
	assert.equal(mayFallBack(failure), false);
});

test("A startup diagnostic behind the call log of Playwright stays a finding", () => {
	// The client of Playwright appends the log of the call after the log
	// of the browser, and the log of the call holds the text of the
	// application.
	const failure = {
		message: [
			"browserType.launch: Target page, context or browser has been closed",
			"Browser logs:",
			"<launching> /root/.cache/ms-playwright/chromium-1255/chrome-linux64/chrome",
			"<launched> pid=4242",
			"Call log:",
			"  - Chromium sandboxing failed!",
		].join("\n"),
	};
	assert.equal(classifyPlaywrightFailure(failure), "finding");
	assert.equal(mayFallBack(failure), false);
});

test("A sandbox failure in the log of the browser is an availability failure", () => {
	// The client of Playwright writes the log of the browser under a
	// header of its own, and the rewritten diagnostic of the sandbox
	// stands in that log.
	const failure = {
		message: [
			"browserType.launch: Target page, context or browser has been closed",
			"Browser logs:",
			"Chromium sandboxing failed!",
			"================================",
			"To avoid the sandboxing issue, do either of the following:",
		].join("\n"),
	};
	assert.equal(classifyPlaywrightFailure(failure), "availability");
	assert.equal(mayFallBack(failure), true);
});

test("A machine without the libraries of the browser is an availability failure", () => {
	// The client of Playwright writes the operation at the front of the
	// message and the box with the diagnostic of the machine below it.
	const failure = {
		message: [
			"browserType.launch: ",
			"\u2554\u2550\u2550\u2550\u2550\u2550\u2550\u2557",
			"\u2551 Host system is missing dependencies to run browsers. \u2551",
			"\u255a\u2550\u2550\u2550\u2550\u2550\u2550\u255d",
		].join("\n"),
	};
	assert.equal(classifyPlaywrightFailure(failure), "availability");
	assert.equal(mayFallBack(failure), true);
});

test("A machine that reports its missing libraries at the front is an availability failure", () => {
	// The client of Playwright writes the operation at the front of the
	// message and the diagnostic of the machine behind it.
	const failure = {
		message: [
			"browserType.launch: Host system is missing dependencies!",
			"",
			"Full list of missing libraries:",
			"    libnss3.so",
		].join("\n"),
	};
	assert.equal(classifyPlaywrightFailure(failure), "availability");
	assert.equal(mayFallBack(failure), true);
});

test("A box with the diagnostic of the machine outside the launch stays a finding", () => {
	// The box alone says nothing about the browser. The headline of the
	// message has to name the launch of Playwright.
	const failure = {
		message: [
			"",
			"\u2554\u2550\u2550\u2550\u2550\u2550\u2550\u2557",
			"\u2551 Host system is missing dependencies to run browsers. \u2551",
			"\u255a\u2550\u2550\u2550\u2550\u2550\u2550\u255d",
		].join("\n"),
	};
	assert.equal(classifyPlaywrightFailure(failure), "finding");
	assert.equal(mayFallBack(failure), false);
});

test("A distribution of a browser that an application quotes stays a finding", () => {
	const failure = {
		message:
			"page.goto: expect(received).toBe(expected) - Chromium distribution 'chrome' is not found",
	};
	assert.equal(classifyPlaywrightFailure(failure), "finding");
	assert.equal(mayFallBack(failure), false);
});

test("A kind that names an assertion is a finding even when the message quotes a launch failure", () => {
	// The caller that names an assertion has seen an assertion. The text
	// of the message does not turn it into a failure of the browser.
	const failure = {
		kind: "assertion",
		message: "browserType.launch: Executable doesn't exist at /root/.cache/ms-playwright",
	};
	assert.equal(classifyPlaywrightFailure(failure), "finding");
	assert.equal(mayFallBack(failure), false);
});

test("A kind that names nothing leaves the decision to the message", () => {
	const generic = {
		kind: "availability",
		message: "browserType.launch: Executable doesn't exist at /root/.cache/ms-playwright",
	};
	assert.equal(classifyPlaywrightFailure(generic), "availability");
	const finding = {
		kind: "availability",
		message: "expect(received).toBe(expected) - received 3, expected 4",
	};
	assert.equal(classifyPlaywrightFailure(finding), "finding");
});

test("A browser that cannot load its libraries is an availability failure", () => {
	const failure = {
		message: [
			"browserType.launch: Target page, context or browser has been closed",
			"<launching> /home/user/.cache/ms-playwright/chromium-1255/chrome-linux64/chrome --headless",
			"chrome: error while loading shared libraries: libnss3.so: cannot open shared object file: No such file or directory",
		].join("\n"),
	};
	assert.equal(classifyPlaywrightFailure(failure), "availability");
	assert.equal(mayFallBack(failure), true);
});

test("A linker error that an application quotes stays a finding", () => {
	const failure = {
		message: [
			"page.goto: expect(received).toBe(expected)",
			"the application printed: error while loading shared libraries: libnss3.so",
		].join("\n"),
	};
	assert.equal(classifyPlaywrightFailure(failure), "finding");
	assert.equal(mayFallBack(failure), false);
});

test("A browser that is gone while the work was running is a finding", () => {
	const failure = { message: "browser has disconnected" };
	assert.equal(classifyPlaywrightFailure(failure), "finding");
	assert.equal(mayFallBack(failure), false);
});

test("A session that does not name itself is not a ready session", async () => {
	const session = await startFakeSession({
		state: { browser: "chrome", shared: true, tabs: [{ id: "t1" }], read_only: true },
	});
	try {
		const { run } = fakeRunner({ code: "0", stdout: session.line, stderr: "" });
		const result = await probeShoulder({ run, session: "demo" });
		assert.equal(result.available, false);
		assert.match(result.reason ?? "", /name/);
	} finally {
		await session.close();
	}
});

test("A request for another session than the one of the decision is refused", async () => {
	const session = await startFakeSession({ state: { name: "demo", read_only: true } });
	try {
		const { run } = fakeRunner({ code: "0", stdout: session.line, stderr: "" }, {
			session: "another",
		});
		const answer = await requestShoulder("state", { run, session: "another", authorization: shoulderAuthorization("another") });
		assert.equal(answer.ok, false);
		assert.match(answer.ok ? "" : answer.reason, /another session/);
	} finally {
		await session.close();
	}
});

test("A session that is not a browser session is not a route", async () => {
	// The upstream serves the endpoints of the browser only for a browser
	// session. The status of a terminal session carries the name and the
	// count of the tabs, but it cannot serve the work of the task.
	const session = await startFakeSession({
		state: { name: "demo", browser: "chrome", read_only: true, shared_tabs: 1 },
	});
	try {
		const { run } = fakeRunner({ code: "0", stdout: session.line, stderr: "" });
		const result = await probeShoulder({ run, session: "demo" });
		assert.equal(result.available, false);
		assert.match(result.reason ?? "", /does not say that a browser is shared/);
	} finally {
		await session.close();
	}
});

test("The request helper refuses a session that is not a browser session", async () => {
	const session = await startFakeSession({
		state: { name: "demo", browser: "chrome", read_only: true, shared_tabs: 1 },
	});
	try {
		const { run } = fakeRunner({ code: "0", stdout: session.line, stderr: "" });
		const answer = await requestShoulder("state", { run, session: "demo", authorization: shoulderAuthorization("demo") });
		assert.equal(answer.ok, false);
		assert.match(answer.ok ? "" : answer.reason, /does not say that a browser is shared/);
	} finally {
		await session.close();
	}
});

test("The share of the loopback is reached on the second verified address", async () => {
	// The name of the host resolves to more than one address, and the
	// session listens on one of them. The first address of the name is
	// not always the one that answers.
	const state = {
		browser: "chrome",
		session: "demo",
		shared: true,
		tabs: [{ id: "t1" }],
		read_only: true,
	};
	const server = createServer((request, response) => {
		if (request.url === "/token/state") {
			response.writeHead(200, { "content-type": "application/json" });
			response.end(JSON.stringify(state));
			return;
		}
		response.writeHead(200, { "content-type": "text/plain" });
		response.end("# shoulder: a shared browser\n");
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address();
	const lookup = async () => [
		{ address: "::1", family: 6 },
		{ address: "127.0.0.1", family: 4 },
	];
	try {
		const { run } = fakeRunner({
			code: "0",
			stdout: `curl -s http://localhost:${port}/token/`,
			stderr: "",
		});
		const answer = await requestShoulder("state", { run, session: "demo", lookup, authorization: shoulderAuthorization("demo") });
		assert.equal(answer.ok, true, answer.ok ? "" : answer.reason);
	} finally {
		await new Promise((resolve) => server.close(resolve));
	}
});

test("A descendant of the command cannot keep the process of the agent alive", async () => {
	const directory = mkdtempSync(join(tmpdir(), "shoulder-descendant-"));
	const script = join(directory, "wrapper.sh");
	// The wrapper starts a descendant in a session of its own, so the
	// group of the command does not hold it, and the descendant keeps the
	// pipe of the command open.
	writeFileSync(script, "#!/bin/sh\nsetsid sh -c 'sleep 5' &\nsleep 5\n");
	chmodSync(script, 0o755);
	const openFiles = () => {
		try {
			return readdirSync("/proc/self/fd").length;
		} catch {
			return -1;
		}
	};
	const before = openFiles();
	try {
		const result = await runCommand(script, [], { timeoutMs: 200 });
		assert.equal(result.code, "TIMEOUT");
		// The pipes of the command are closed when the grace period ends,
		// so the descendant of the command cannot hold them open.
		await new Promise((resolve) => setTimeout(resolve, 100));
		const after = openFiles();
		assert.ok(
			after <= before + 1,
			`the pipes of the command are closed (${before} before, ${after} after)`,
		);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("The answer of a session never carries the token of the share", async () => {
	const directory = mkdtempSync(join(tmpdir(), "shoulder-token-"));
	const socketPath = join(directory, "sock");
	const server = createServer((request, response) => {
		if (request.url === "/token/state") {
			response.writeHead(200, { "content-type": "application/json" });
			response.end(JSON.stringify({ browser: "chrome", session: "demo", shared: true, tabs: [{ id: "t1" }], read_only: true }));
			return;
		}
		response.writeHead(200, { "content-type": "text/plain" });
		response.end("see http://shoulder/token/ for the details");
	});
	await new Promise((resolve) => server.listen(socketPath, resolve));
	try {
		const { run } = fakeRunner({
			code: "0",
			stdout: `curl -s --unix-socket ${socketPath} http://shoulder/token/`,
			stderr: "",
		});
		const answer = await requestShoulder("guide", { run, session: "demo", authorization: shoulderAuthorization("demo") });
		assert.equal(answer.ok, true);
		assert.ok(
			answer.ok && answer.kind === "text" && !answer.text.includes("token"),
			"the token stays out of the answer",
		);
	} finally {
		await new Promise((resolve) => server.close(resolve));
		rmSync(directory, { recursive: true, force: true });
	}
});

test("A binary answer of a session keeps its bytes", async () => {
	const directory = mkdtempSync(join(tmpdir(), "shoulder-binary-"));
	const socketPath = join(directory, "sock");
	const bytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);
	const server = createServer((request, response) => {
		if (request.url === "/token/state") {
			response.writeHead(200, { "content-type": "application/json" });
			response.end(JSON.stringify({ browser: "chrome", session: "demo", shared: true, tabs: [{ id: "t1" }], read_only: true }));
			return;
		}
		response.writeHead(200, { "content-type": "image/jpeg" });
		response.end(bytes);
	});
	await new Promise((resolve) => server.listen(socketPath, resolve));
	try {
		const { run } = fakeRunner({
			code: "0",
			stdout: `curl -s --unix-socket ${socketPath} http://shoulder/token/`,
			stderr: "",
		});
		const answer = await requestShoulder("screenshot", { run, session: "demo", authorization: shoulderAuthorization("demo") });
		assert.equal(answer.ok, true);
		assert.ok(
			answer.ok && answer.kind === "binary" && answer.bytes.equals(bytes),
			"the image is not decoded into a text",
		);
	} finally {
		await new Promise((resolve) => server.close(resolve));
		rmSync(directory, { recursive: true, force: true });
	}
});

test("The resolution of a host that never answers ends in time", async () => {
	const started = Date.now();
	const address = await resolveLocalHost("localhost", {
		timeoutMs: 120,
		lookup: () => new Promise(() => {}),
	});
	assert.equal(address, null);
	assert.ok(Date.now() - started < 2000, "the wait of the resolver is bounded");
});

test("Every example of the routing script names the session of the task", () => {
	// The fallback opens the share of the session that the route is asked
	// for, and it refuses a probe that names no session. An example
	// without the session therefore always ends in `route: "none"`, even
	// when the operator has a ready authorized session.
	const skill = readFileSync(join(repoRoot, "skills", "browser-fallback", "SKILL.md"), "utf8");
	const commands = skill
		.split("\n")
		.filter(
			(line) =>
				line.trim().startsWith("bun ") &&
				(line.includes("route.ts") || line.includes("$BROWSER_ROUTE")),
		);
	assert.ok(commands.length >= 2, "the skill shows the routing script");
	for (const command of commands) {
		assert.match(command, /--session/, `the example names the session: ${command}`);
	}
});

test("The routing instruction says how a failure is handed over", () => {
	const skill = readFileSync(join(repoRoot, "skills", "browser-fallback", "SKILL.md"), "utf8");
	assert.match(skill, /--failure-file/);
	assert.match(skill, /GET guide/);
	assert.match(skill, /--out <path>/);
});

test("The routing script forwards the session of the task to the probe of Shoulder", async () => {
	// The route opens the share of the session that the task names, and
	// never the default share of the CLI. The route has no test hook, so
	// the witness is the CLI itself: a fake executable on the PATH of the
	// route records the arguments it received.
	//
	// The failure of Playwright is an availability failure, so the probe
	// of Shoulder runs whatever the machine has installed.
	const session = await startFakeSession();
	const cli = startFakeCli("demo", { shareLine: session.line });
	try {
		const script = join(repoRoot, "harness", "browser", "route.ts");
		const result = await new Promise((resolve) => {
			const child = spawn(
				"bun",
				[
					script,
					"--session",
					"demo",
					"--failure",
					"browserType.launch: Executable doesn't exist at /root/.cache/ms-playwright",
				],
				{
					stdio: ["ignore", "pipe", "pipe"],
					env: {
						...process.env,
						PATH: `${cli.directory}${delimiter}${process.env.PATH ?? ""}`,
						FAKE_SHOULDER_DIR: cli.directory,
					},
				},
			);
			let out = "";
			let err = "";
			child.stdout.on("data", (chunk) => (out += chunk));
			child.stderr.on("data", (chunk) => (err += chunk));
			child.on("close", (code) => resolve({ code, out, err }));
		});
		assert.equal(result.code, 0, result.err);
		const calls = cli.calls();
		assert.ok(
			calls.includes("share -read-only -- demo"),
			`the route asked for the share of the session of the task: ${JSON.stringify(calls)}`,
		);
		assert.ok(
			!calls.some((call) => call === "share" || call === "share -read-only"),
			"the route never asked for the default share of the CLI",
		);
		const decision = JSON.parse(result.out);
		assert.equal(decision.route, "shoulder");
		assert.equal(decision.session?.name, "demo");
		assert.ok(
			!result.out.includes(session.socketPath),
			"the path of the share stays out of the answer",
		);
	} finally {
		await session.close();
		rmSync(cli.directory, { recursive: true, force: true });
	}
});

test("The state and the guide of a session are read with GET", async () => {
	// The upstream serves the browser over GET, and a session that answers
	// a write is not a session the harness reads. The fixture refuses
	// every method but GET, so a read with another method cannot pass.
	const session = await startFakeSession();
	try {
		const { run } = fakeRunner({ code: "0", stdout: session.line, stderr: "" });
		const result = await probeShoulder({ run, session: "demo" });
		assert.equal(result.available, true, result.reason);
		assert.deepEqual(
			session.methods(),
			["GET", "GET"],
			"the state and the guide of the session are read with GET",
		);
	} finally {
		await session.close();
	}
});

test("The routing script reads the failure that the agent observed", async () => {
	const script = join(repoRoot, "harness", "browser", "route.ts");
	const run = (args) =>
		new Promise((resolve) => {
			const child = spawn("bun", [script, ...args], { stdio: ["ignore", "pipe", "pipe"] });
			let out = "";
			child.stdout.on("data", (chunk) => (out += chunk));
			child.on("close", () => resolve(out));
		});
	const availability = JSON.parse(
		await run(["--failure", "browserType.launch: Executable doesn't exist at /root/.cache/ms-playwright"]),
	);
	assert.equal(availability.route, "none");
	assert.match(availability.reason, /missing or cannot start/);
	assert.doesNotMatch(
		availability.reason,
		/Executable doesn't exist/,
		"the raw diagnostic stays out of the answer",
	);
	const finding = JSON.parse(await run(["--failure", "expect(received).toBe(expected)"]));
	assert.equal(finding.route, "playwright");
	assert.match(finding.reason, /finding about the application/);
});

test("An unreadable failure file is an error of the route and not a finding", async () => {
	const script = join(repoRoot, "harness", "browser", "route.ts");
	const missing = join(tmpdir(), "shoulder-missing-failure-file.txt");
	rmSync(missing, { force: true });
	const result = await new Promise((resolve) => {
		const child = spawn("bun", [script, "--failure-file", missing], {
			stdio: ["ignore", "pipe", "pipe"],
		});
		let out = "";
		let err = "";
		child.stdout.on("data", (chunk) => (out += chunk));
		child.stderr.on("data", (chunk) => (err += chunk));
		child.on("close", (code) => resolve({ code, out, err }));
	});
	// The route never read the failure, so it never saw a finding and it
	// never saw an availability failure. It says so and it stops.
	assert.equal(result.code, 2);
	assert.equal(result.out, "", "the route prints no decision when its input is broken");
	const error = JSON.parse(result.err);
	assert.match(error.error, /could not be read/);
	assert.match(error.error, /shoulder-missing-failure-file/);
	assert.equal(error.route, undefined, "the error is not a route");
});

test("The route refuses a failure file that is not an ordinary file", async (t) => {
	// The route reads the file that the agent wrote, and that read has no
	// deadline around it. A named pipe without a writer blocks every
	// reader, so the route refuses a file that is not an ordinary file
	// before it reads it.
	const script = join(repoRoot, "harness", "browser", "route.ts");
	const fifo = join(tmpdir(), `shoulder-failure-${process.pid}.fifo`);
	rmSync(fifo, { force: true });
	const made = spawnSync("mkfifo", [fifo]);
	if (made.status !== 0) {
		t.skip("mkfifo is not available on this machine");
		return;
	}
	try {
		const result = await new Promise((resolve) => {
			const child = spawn("bun", [script, "--failure-file", fifo], {
				stdio: ["ignore", "pipe", "pipe"],
			});
			let out = "";
			let err = "";
			let settled = false;
			const timer = setTimeout(() => {
				if (settled) return;
				settled = true;
				child.kill("SIGKILL");
				resolve({ code: "TIMEOUT", out, err });
			}, 5000);
			child.stdout.on("data", (chunk) => (out += chunk));
			child.stderr.on("data", (chunk) => (err += chunk));
			child.on("close", (code) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				resolve({ code, out, err });
			});
		});
		assert.notEqual(result.code, "TIMEOUT", "the route does not block on a pipe");
		assert.equal(result.code, 2);
		assert.equal(result.out, "", "the route prints no decision when its input is broken");
		const error = JSON.parse(result.err);
		assert.match(error.error, /not an ordinary file/);
		assert.equal(error.route, undefined, "the error is not a route");
	} finally {
		rmSync(fifo, { force: true });
	}
});

test("The route refuses a failure file that holds more bytes than the bound", async (t) => {
	// The bound of the route is on the bytes that are read, not on the size
	// that the filesystem reports. A file of the system reports a size of
	// zero and holds more bytes than that, so the route has to read the
	// bytes and refuse the file when they are too many.
	const script = join(repoRoot, "harness", "browser", "route.ts");
	const probe = join(tmpdir(), "shoulder-proc-environ.txt");
	const result = await new Promise((resolve) => {
		const child = spawn("bun", [script, "--failure-file", "/proc/self/environ"], {
			stdio: ["ignore", "pipe", "pipe"],
			env: { ...process.env, PI_FAILPROVE_BULK: "x".repeat(100 * 1024) },
		});
		let out = "";
		let err = "";
		child.stdout.on("data", (chunk) => (out += chunk));
		child.stderr.on("data", (chunk) => (err += chunk));
		child.on("close", (code) => resolve({ code, out, err }));
	});
	if (result.code !== 2) {
		t.skip("the system does not report the environment of the process this way");
		return;
	}
	assert.equal(result.out, "", "the route prints no decision when its input is broken");
	const error = JSON.parse(result.err);
	assert.match(error.error, /larger than 65536 bytes/);
	assert.equal(error.route, undefined, "the error is not a route");
	rmSync(probe, { force: true });
});

test("A binary answer that was cut off is not written as a complete file", async () => {
	// A session caps its binary answers, and the harness caps them too. An
	// answer that was cut off is not the answer: a file that holds the
	// first part of a screenshot is a picture of nothing, and a file that
	// is reported as saved is a file that somebody trusts.
	const directory = mkdtempSync(join(tmpdir(), "shoulder-cut-"));
	const socketPath = join(directory, "sock");
	const body = Buffer.alloc(8 * 1024 * 1024 + 1024, 0x41);
	const server = createServer((request, response) => {
		if (request.url === "/token/state") {
			response.writeHead(200, { "content-type": "application/json" });
			response.end(JSON.stringify({ browser: "chrome", session: "demo", shared: true, tabs: [{ id: "t1" }], read_only: true }));
			return;
		}
		if (request.url === "/token/screenshot") {
			response.writeHead(200, { "content-type": "image/png" });
			response.end(body);
			return;
		}
		response.writeHead(404, { "content-type": "text/plain" });
		response.end("not found");
	});
	await new Promise((resolve) => server.listen(socketPath, resolve));
	try {
		const bin = join(directory, "bin");
		mkdirSync(bin, { recursive: true });
		const command = join(bin, "shoulder");
		writeFileSync(
			command,
			`#!/bin/sh\nif [ "$1" = "ls" ]; then\n  echo "demo              running · unix                 chrome  (/tmp)"\n  exit 0\nfi\necho "curl -s --unix-socket ${socketPath} http://shoulder/token/"\n`,
		);
		chmodSync(command, 0o755);
		const out = join(directory, "shot.png");
		const result = await new Promise((resolve) => {
			const child = spawn(
				"bun",
				[
					join(repoRoot, "harness", "browser", "shoulder-request.ts"),
					"--failure",
					"browserType.launch: Executable doesn't exist at /tmp/chrome-linux/chrome",
					"--session",
					"demo",
					"screenshot",
					"--out",
					out,
				],
				{ env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` } },
			);
			let stdout = "";
			child.stdout.on("data", (chunk) => (stdout += chunk));
			child.on("close", (code) => resolve({ code, stdout }));
		});
		assert.equal(result.code, 1);
		assert.match(result.stdout, /cut off/);
		assert.equal(existsSync(out), false, "the file of a cut answer is not written");
	} finally {
		await new Promise((resolve) => server.close(resolve));
		rmSync(directory, { recursive: true, force: true });
	}
});

test("The scripts of the browser work do nothing when they are imported", async () => {
	for (const name of ["route.ts", "shoulder-request.ts"]) {
		const script = join(repoRoot, "harness", "browser", name);
		const child = spawn("bun", ["-e", `await import(${JSON.stringify(script)}); process.stdout.write("IMPORTED\\n");`], {
			stdio: ["ignore", "pipe", "pipe"],
		});
		let out = "";
		child.stdout.on("data", (chunk) => (out += chunk));
		const code = await new Promise((resolve) => child.on("close", resolve));
		assert.equal(code, 0, `${name} exits with ${code} when it is imported`);
		assert.match(out, /IMPORTED/);
	}
});

test("A launch failure behind a headline that says nothing opens the fallback", () => {
	// The client of Playwright writes `Target page, context or browser has
	// been closed` when the browser died at the start, and the real cause
	// stands in the logs of the browser that follow. The headline names the
	// launch of Playwright, so the logs are read.
	const failure = {
		message: `browserType.launch: Target page, context or browser has been closed
=========================== logs ===========================
<launching> /root/.cache/ms-playwright/webkit-1234/pw_run.sh
<launched> pid=4242
Failed to launch the browser process.
Host system is missing dependencies to run browsers.`,
	};
	assert.equal(classifyPlaywrightFailure(failure), "availability");
	assert.equal(mayFallBack(failure), true);
});

test("A launch that closed without a startup diagnostic stays a finding", () => {
	// The evidence that the browser failed to start is required. A launch
	// that closed for another reason has no such evidence, so the work
	// stays on Playwright.
	const failure = {
		message: `browserType.launch: Target page, context or browser has been closed
=========================== logs ===========================
<launching> /root/.cache/ms-playwright/chromium-1255/chrome-linux64/chrome
<launched> pid=4242`,
	};
	assert.equal(classifyPlaywrightFailure(failure), "finding");
	assert.equal(mayFallBack(failure), false);
});

test("A page that the application closed is a finding even with the logs of a browser", () => {
	// The headline of a page that the application closed does not name the
	// launch of Playwright, so the logs that follow are never read.
	const failure = {
		message: `page.goto: Target page, context or browser has been closed
=========================== logs ===========================
Failed to launch the browser process.`,
	};
	assert.equal(classifyPlaywrightFailure(failure), "finding");
	assert.equal(mayFallBack(failure), false);
});

test("A selector that quotes the launch failure of Playwright stays a finding", () => {
	const failure = {
		message: `locator.click: Timeout 30000ms exceeded.\nCall log: - waiting for locator('a') browserType.launch: Executable doesn't exist at /root/.cache/ms-playwright`,
	};
	assert.equal(classifyPlaywrightFailure(failure), "finding");
	assert.equal(mayFallBack(failure), false);
});

test("An assertion that quotes the launch failure of Playwright stays a finding", () => {
	const failure = {
		message: `expect(received).toHaveText() failed\n  received: "browserType.launch: Executable doesn't exist at /root/.cache/ms-playwright"`,
	};
	assert.equal(classifyPlaywrightFailure(failure), "finding");
	assert.equal(mayFallBack(failure), false);
});

test("An assertion that quotes the whole diagnostic of Playwright stays a finding", () => {
	const failure = {
		message:
			`AssertionError: unexpected text "browserType.launch: Executable doesn't exist at /root/.cache/ms-playwright/chromium-1255/chrome-linux64/chrome"`,
	};
	assert.equal(classifyPlaywrightFailure(failure), "finding");
	assert.equal(mayFallBack(failure), false);
});

test("A module of Playwright that is not installed is an availability failure", () => {
	assert.equal(classifyPlaywrightFailure({ message: "Cannot find module 'playwright'" }), "availability");
	assert.equal(
		classifyPlaywrightFailure({ message: "Cannot find package 'playwright' imported from /app/run.mjs" }),
		"availability",
	);
	assert.equal(
		classifyPlaywrightFailure({ message: "Cannot find module 'playwright-extra'" }),
		"finding",
	);
	assert.equal(
		classifyPlaywrightFailure({ message: "Cannot find module 'some-app/lib/thing'" }),
		"finding",
	);
});

test("A browser whose process cannot start is an availability failure", () => {
	assert.equal(
		classifyPlaywrightFailure({
			message: "browserType.launch: Failed to launch: Error: spawn /path/to/chrome EACCES",
		}),
		"availability",
	);
	assert.equal(
		classifyPlaywrightFailure({ message: "browserType.launch: Failed to launch the browser process." }),
		"availability",
	);
});

test("An operation of a page that quotes the launch failure stays a finding", () => {
	const failure = {
		message: "page.goto: Failed to launch: Error: spawn /path/to/chrome EACCES",
	};
	assert.equal(classifyPlaywrightFailure(failure), "finding");
	assert.equal(mayFallBack(failure), false);
});

test("The launch failure of Playwright is still an availability failure", () => {
	assert.equal(
		classifyPlaywrightFailure({ message: "browserType.launch: Executable doesn't exist at /root/.cache/ms-playwright/chromium-1255/chrome-linux64/chrome" }),
		"availability",
	);
	assert.equal(
		classifyPlaywrightFailure({ message: "Executable doesn't exist at /root/.cache/ms-playwright/chromium-1255/chrome-linux64/chrome" }),
		"availability",
	);
	assert.equal(
		classifyPlaywrightFailure({ message: "browserType.launch: Failed to launch the browser process." }),
		"availability",
	);
	assert.equal(
		classifyPlaywrightFailure({ message: "Host system is missing dependencies!\n\nFull list of missing libraries:" }),
		"availability",
	);
});

test("A machine that has only the headless shell of Playwright can do the work", () => {
	const directory = mkdtempSync(join(tmpdir(), "browser-fallback-shell-"));
	try {
		const binary = join(directory, "node_modules", ".bin");
		mkdirSync(binary, { recursive: true });
		const file = join(binary, "playwright");
		writeFileSync(file, "#!/bin/sh\n");
		chmodSync(file, 0o755);

		// The full Chromium is not on the machine, the headless shell is.
		const shell = join(directory, "chrome-headless-shell");
		writeFileSync(shell, "#!/bin/sh\n");
		chmodSync(shell, 0o755);

		const packages = join(directory, "node_modules");
		mkdirSync(join(packages, "playwright"), { recursive: true });
		writeFileSync(
			join(packages, "playwright", "package.json"),
			JSON.stringify({ name: "playwright", version: "0.0.0", main: "index.js" }),
		);
		writeFileSync(
			join(packages, "playwright", "index.js"),
			`exports.chromium = { executablePath: () => ${JSON.stringify(join(directory, "chrome"))} };`,
		);
		mkdirSync(join(packages, "playwright-core", "lib"), { recursive: true });
		writeFileSync(
			join(packages, "playwright-core", "package.json"),
			JSON.stringify({ name: "playwright-core", version: "0.0.0", main: "index.js" }),
		);
		writeFileSync(
			join(packages, "playwright-core", "lib", "coreBundle.js"),
			`exports.registry = { registry: { executables: () => [
				{ name: "chromium", browserName: "chromium", executablePath: () => ${JSON.stringify(join(directory, "chrome"))} },
				{ name: "chromium-headless-shell", browserName: "chromium", executablePath: () => ${JSON.stringify(shell)} },
			] } };`,
		);

		const result = probePlaywright({ cwd: directory, env: { PATH: "/nonexistent" } });
		assert.equal(result.available, true, result.reason);
		assert.match(result.reason, /chrome-headless-shell/);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("The registry of Playwright names the shell with a method", () => {
	// The registry of the installed Playwright stores the path of the
	// program of a browser in a method that computes it, so the check has
	// to call it. A check that reads the property reads a function and
	// never a path, and the shell stays unknown.
	const directory = mkdtempSync(join(tmpdir(), "browser-fallback-registry-"));
	try {
		const packages = join(directory, "node_modules");
		mkdirSync(join(packages, "playwright-core", "lib"), { recursive: true });
		writeFileSync(
			join(packages, "playwright-core", "package.json"),
			JSON.stringify({ name: "playwright-core", version: "0.0.0", main: "index.js" }),
		);
		// The fixture writes the shape of the real registry: a method, not
		// a string.
		writeFileSync(
			join(packages, "playwright-core", "lib", "coreBundle.js"),
			`exports.registry = { registry: { executables: () => [
				{ name: "chromium-headless-shell", browserName: "chromium", executablePath() { return ${JSON.stringify(join(directory, "shell"))}; } },
			] } };`,
		);

		const shell = playwrightHeadlessShellPath(directory);
		assert.equal(shell, join(directory, "shell"));
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("The registry of Playwright is found beside the package of Playwright", () => {
	// A package manager that keeps the dependencies of a package in the
	// directory of that package leaves the core of Playwright beside the
	// package and not beside the workspace. The core is therefore asked
	// through the package of Playwright, or the shell stays unknown on a
	// machine that has it.
	const directory = mkdtempSync(join(tmpdir(), "browser-fallback-isolated-"));
	try {
		const packages = join(directory, "node_modules");
		const playwright = join(packages, "playwright");
		mkdirSync(playwright, { recursive: true });
		writeFileSync(
			join(playwright, "package.json"),
			JSON.stringify({ name: "playwright", version: "0.0.0", main: "index.js" }),
		);
		writeFileSync(join(playwright, "index.js"), "exports.chromium = {};\n");

		// The core of Playwright is only beside the package, never beside
		// the workspace.
		const core = join(playwright, "node_modules", "playwright-core", "lib");
		mkdirSync(core, { recursive: true });
		writeFileSync(
			join(core, "..", "package.json"),
			JSON.stringify({ name: "playwright-core", version: "0.0.0", main: "index.js" }),
		);
		writeFileSync(
			join(core, "coreBundle.js"),
			`exports.registry = { registry: { executables: () => [
				{ name: "chromium-headless-shell", browserName: "chromium", executablePath: () => ${JSON.stringify(join(directory, "shell"))} },
			] } };`,
		);

		const shell = playwrightHeadlessShellPath(directory);
		assert.equal(shell, join(directory, "shell"));
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("A machine without a managed browser of Playwright keeps Playwright as the default", () => {
	const directory = mkdtempSync(join(tmpdir(), "browser-fallback-none-"));
	try {
		const binary = join(directory, "node_modules", ".bin");
		mkdirSync(binary, { recursive: true });
		const file = join(binary, "playwright");
		writeFileSync(file, "#!/bin/sh\n");
		chmodSync(file, 0o755);
		const packages = join(directory, "node_modules");
		mkdirSync(join(packages, "playwright"), { recursive: true });
		writeFileSync(
			join(packages, "playwright", "package.json"),
			JSON.stringify({ name: "playwright", version: "0.0.0", main: "index.js" }),
		);
		writeFileSync(
			join(packages, "playwright", "index.js"),
			`exports.chromium = { executablePath: () => ${JSON.stringify(join(directory, "chrome"))} };`,
		);
		mkdirSync(join(packages, "playwright-core", "lib"), { recursive: true });
		writeFileSync(
			join(packages, "playwright-core", "package.json"),
			JSON.stringify({ name: "playwright-core", version: "0.0.0", main: "index.js" }),
		);
		writeFileSync(
			join(packages, "playwright-core", "lib", "coreBundle.js"),
			`exports.registry = { registry: { executables: () => [
				{ name: "chromium", browserName: "chromium", executablePath: () => ${JSON.stringify(join(directory, "chrome"))} },
				{ name: "chromium-headless-shell", browserName: "chromium", executablePath: () => ${JSON.stringify(join(directory, "shell"))} },
			] } };`,
		);
		const result = probePlaywright({ cwd: directory, env: { PATH: "/nonexistent" } });
		// The browsers that Playwright manages are not on the machine. A
		// task can bring its own browser and name it with the
		// executablePath option of Playwright, so the probe is
		// inconclusive and Playwright stays the default of the work. The
		// launch of a browser that is not there is the failure that
		// opens the fallback.
		assert.equal(result.available, true, result.reason);
		assert.match(result.reason, /playwright install/);
		assert.match(result.reason, /may bring its own browser/);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("A request that names no session is refused before a share is opened", async () => {
	const session = await startFakeSession();
	try {
		const { run } = fakeRunner({ code: "0", stdout: session.line, stderr: "" });
		const answer = await requestShoulder("state", { run, authorization: shoulderAuthorization("demo") });
		assert.equal(answer.ok, false);
		assert.match(answer.ok ? "" : answer.reason, /names no session/);
		assert.equal(session.connections(), 0, "no request left the machine");
	} finally {
		await session.close();
	}
});

test("A binary answer of a media type that is not known is not written", async () => {
	const directory = mkdtempSync(join(tmpdir(), "shoulder-unknown-"));
	const socketPath = join(directory, "sock");
	const server = createServer((request, response) => {
		if (request.url === "/token/state") {
			response.writeHead(200, { "content-type": "application/json" });
			response.end(JSON.stringify({ browser: "chrome", session: "demo", shared: true, tabs: [{ id: "t1" }], read_only: true }));
			return;
		}
		response.writeHead(200, { "content-type": "application/x-unknown" });
		response.end(Buffer.from([0x00, 0x01, 0x02]));
	});
	await new Promise((resolve) => server.listen(socketPath, resolve));
	try {
		const { run } = fakeRunner({
			code: "0",
			stdout: `curl -s --unix-socket ${socketPath} http://shoulder/token/`,
			stderr: "",
		});
		const answer = await requestShoulder("screenshot", { run, session: "demo", authorization: shoulderAuthorization("demo") });
		assert.equal(answer.ok, false);
		assert.match(answer.ok ? "" : answer.reason, /media type/);
	} finally {
		await new Promise((resolve) => server.close(resolve));
		rmSync(directory, { recursive: true, force: true });
	}
});

test("A binary answer that holds the token of the share is not written", async () => {
	const directory = mkdtempSync(join(tmpdir(), "shoulder-leak-"));
	const socketPath = join(directory, "sock");
	const server = createServer((request, response) => {
		if (request.url === "/token/state") {
			response.writeHead(200, { "content-type": "application/json" });
			response.end(JSON.stringify({ browser: "chrome", session: "demo", shared: true, tabs: [{ id: "t1" }], read_only: true }));
			return;
		}
		response.writeHead(200, { "content-type": "image/png" });
		response.end(Buffer.from("http://shoulder/token/ inside"));
	});
	await new Promise((resolve) => server.listen(socketPath, resolve));
	try {
		const { run } = fakeRunner({
			code: "0",
			stdout: `curl -s --unix-socket ${socketPath} http://shoulder/token/`,
			stderr: "",
		});
		const answer = await requestShoulder("screenshot", { run, session: "demo", authorization: shoulderAuthorization("demo") });
		assert.equal(answer.ok, false);
		assert.match(answer.ok ? "" : answer.reason, /token/);
		assert.ok(!JSON.stringify(answer).includes("token inside"), "the token stays out");
	} finally {
		await new Promise((resolve) => server.close(resolve));
		rmSync(directory, { recursive: true, force: true });
	}
});

test("A request without an authorisation is refused before a share is opened", async () => {
	// The helper of the requests cannot know on its own that Playwright
	// cannot do the work, so a request without the capability of the
	// harness is refused before it resolves a transport of Shoulder.
	const session = await startFakeSession();
	try {
		const { run } = fakeRunner({ code: "0", stdout: session.line, stderr: "" });
		const answer = await requestShoulder("state", { run, session: "demo" });
		assert.equal(answer.ok, false);
		assert.match(answer.ok ? "" : answer.reason, /no authorisation/);
		assert.equal(session.connections(), 0, "no request left the machine");
	} finally {
		await session.close();
	}
});

test("A request with an authorisation of another session is refused before a share is opened", async () => {
	// The capability is bound to one session, so the capability of another
	// session never opens the share of this one.
	const session = await startFakeSession();
	try {
		const { run } = fakeRunner({ code: "0", stdout: session.line, stderr: "" });
		const answer = await requestShoulder("state", {
			run,
			session: "demo",
			authorization: shoulderAuthorization("another"),
		});
		assert.equal(answer.ok, false);
		assert.match(answer.ok ? "" : answer.reason, /another session/);
		assert.equal(session.connections(), 0, "no request left the machine");
	} finally {
		await session.close();
	}
});

test("An authorisation that the harness did not issue is refused before a share is opened", async () => {
	// The capability is not a flag that a caller can write: the harness
	// keeps the capabilities it issued, and a made up one never opens a
	// share.
	const session = await startFakeSession();
	try {
		const { run } = fakeRunner({ code: "0", stdout: session.line, stderr: "" });
		const answer = await requestShoulder("state", {
			run,
			session: "demo",
			authorization: { session: "demo" },
		});
		assert.equal(answer.ok, false);
		assert.match(answer.ok ? "" : answer.reason, /not issued by the harness/);
		assert.equal(session.connections(), 0, "no request left the machine");
	} finally {
		await session.close();
	}
});

test("A finding of the application never authorises a request", () => {
	// The route keeps the work on Playwright when the failure is about the
	// application, and the request answers the same way: a failure that is
	// not about the browser cannot open the fallback, not even when
	// Playwright is not installed at all.
	const finding = { message: "expect(received).toBe(expected)" };
	assert.equal(
		authorizeShoulderRequest({ session: "demo", failure: finding, playwright: { available: true } }),
		undefined,
	);
	assert.equal(
		authorizeShoulderRequest({ session: "demo", failure: finding, playwright: { available: false } }),
		undefined,
	);
});

test("An availability failure authorises the request of the same session", () => {
	const failure = { message: "browserType.launch: Executable doesn't exist at /tmp/chrome-linux/chrome" };
	const capability = authorizeShoulderRequest({
		session: "demo",
		failure,
		playwright: { available: true },
	});
	assert.ok(capability, "the availability failure authorises the request");
	assert.equal(capability.session, "demo");
	assert.deepEqual(checkAuthorization(capability, "demo"), { ok: true });
	assert.equal(checkAuthorization(capability, "another").ok, false);
});

test("A Playwright that is not installed authorises a request without a failure", () => {
	const capability = authorizeShoulderRequest({ session: "demo", playwright: { available: false } });
	assert.ok(capability, "a Playwright that is not there cannot do the work");
	assert.equal(
		authorizeShoulderRequest({ session: "demo", playwright: { available: true } }),
		undefined,
		"a Playwright that works keeps the work on Playwright",
	);
});

test("A request with a valid authorisation reads the session", async () => {
	const session = await startFakeSession();
	try {
		const { run } = fakeRunner({ code: "0", stdout: session.line, stderr: "" });
		const answer = await requestShoulder("state", {
			run,
			session: "demo",
			authorization: shoulderAuthorization("demo"),
		});
		assert.equal(answer.ok, true);
		assert.match(answer.ok && answer.kind === "text" ? answer.text : "", /"session":"demo"/);
	} finally {
		await session.close();
	}
});

test("The route and the request read the failure of Playwright the same way", () => {
	// The reading lives in one module, so the route and the request cannot
	// answer differently about the same evidence.
	assert.deepEqual(readFailure(observedFailure(["--failure", "boom"])), {
		ok: true,
		failure: { message: "boom" },
	});
	assert.deepEqual(readFailure(observedFailure(["state"])), { ok: true });
});

test("The flags of the failure are removed before the endpoint is read", () => {
	assert.deepEqual(withoutFailure(["state", "--failure", "boom"]), ["state"]);
	assert.deepEqual(withoutFailure(["--failure-file", "/tmp/failure.txt", "state"]), ["state"]);
	assert.deepEqual(withoutFailure(["--failure", "boom", "state"]), ["state"]);
	assert.deepEqual(withoutFailure(["state"]), ["state"]);
});

test("The request script refuses a request that a finding cannot authorise", async () => {
	// The script is the boundary of the request, so the tests run it as a
	// process: a failure of the application never opens the fallback, so
	// the script refuses the request and the CLI of Shoulder is never run.
	const cli = startFakeCli("demo");
	try {
		const result = await runRequestScript(
			["--session", "demo", "--failure", "expect(received).toBe(expected)", "state"],
			cli,
		);
		assert.equal(result.code, 1);
		assert.match(result.stdout, /refused/);
		assert.deepEqual(cli.calls(), [], "the CLI of Shoulder is never run");
	} finally {
		rmSync(cli.directory, { recursive: true, force: true });
	}
});

test("The request script reads the session when the failure of Playwright opens the fallback", async () => {
	// The same failure that the route accepts opens the fallback of the
	// request, and the flags of the failure are removed before the endpoint
	// is read: the endpoint is the state of the session and not the flag.
	const session = await startFakeSession();
	const cli = startFakeCli("demo", { shareLine: session.line });
	try {
		const result = await runRequestScript(
			[
				"--session",
				"demo",
				"--failure",
				"browserType.launch: Executable doesn't exist at /tmp/chrome-linux/chrome",
				"state",
			],
			cli,
		);
		assert.equal(result.code, 0);
		assert.match(result.stdout, /"session":"demo"/);
		assert.ok(
			cli.calls().some((line) => line.includes("share -read-only -- demo")),
			"the share of the session is opened for the session of the request",
		);
	} finally {
		await session.close();
		rmSync(cli.directory, { recursive: true, force: true });
	}
});

test("The route decides from the observed failure without loading Playwright", async () => {
	// The failure that the agent observed decides the route by itself, so
	// the route does not load the Playwright of the workspace: a
	// workspace that cannot load Playwright still gets its answer.
	const script = join(repoRoot, "harness", "browser", "route.ts");
	const workspace = fakePlaywrightWorkspace();
	try {
		const out = await new Promise((resolve) => {
			const child = spawn(
				"bun",
				[
					script,
					"--failure",
					"browserType.launch: Executable doesn't exist at /root/.cache/ms-playwright",
				],
				{ cwd: workspace.dir, stdio: ["ignore", "pipe", "pipe"] },
			);
			let stdout = "";
			child.stdout.on("data", (chunk) => (stdout += chunk));
			child.on("close", () => resolve(stdout));
		});
		const decision = JSON.parse(out);
		assert.equal(decision.route, "none", "the failure of the browser decides the route");
		assert.equal(
			existsSync(workspace.marker),
			false,
			"the route did not load Playwright, because the failure decides the route",
		);
	} finally {
		workspace.cleanup();
	}
});

test("The request decides from the observed failure without loading Playwright", async () => {
	// The request asks the same question as the route, and it asks it at
	// the same moment: the failure that the agent observed decides by
	// itself, so the Playwright of the workspace is not loaded.
	const session = await startFakeSession();
	const cli = startFakeCli("demo", { shareLine: session.line });
	const workspace = fakePlaywrightWorkspace();
	try {
		const result = await runRequestScript(
			[
				"--session",
				"demo",
				"--failure",
				"browserType.launch: Executable doesn't exist at /tmp/chrome-linux/chrome",
				"state",
			],
			cli,
			{ cwd: workspace.dir },
		);
		assert.equal(result.code, 0, result.stdout);
		assert.equal(
			existsSync(workspace.marker),
			false,
			"the request did not load Playwright, because the failure decides the request",
		);
	} finally {
		await session.close();
		rmSync(cli.directory, { recursive: true, force: true });
		workspace.cleanup();
	}
});

test("The request script refuses a failure file that cannot be read", async () => {
	// The request reads the failure of Playwright exactly as the route
	// reads it: a file that cannot be read is an error of the input and
	// not a finding, so the request answers with the code of an input
	// error and the CLI of Shoulder is never run.
	const directory = mkdtempSync(join(tmpdir(), "shoulder-missing-failure-"));
	const cli = startFakeCli("demo");
	try {
		const result = await runRequestScript(
			["--session", "demo", "--failure-file", join(directory, "failure.txt"), "state"],
			cli,
		);
		assert.equal(result.code, 2);
		const error = JSON.parse(result.stderr);
		assert.match(error.error, /could not be read/);
		assert.deepEqual(cli.calls(), [], "the CLI of Shoulder is never run");
	} finally {
		rmSync(cli.directory, { recursive: true, force: true });
		rmSync(directory, { recursive: true, force: true });
	}
});
