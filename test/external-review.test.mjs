/**
 * The outside review of a change.
 *
 * The rules that must hold, whatever the reviewer does:
 *
 * - The review is opt-in: it lives behind the switch of the consultation.
 * - The reviewer may not be a known author of the scope. A scope whose
 *   authors are unknown may be reviewed, and the review says that its
 *   independence is unverified.
 * - The review is bound to the exact patch: the reviewer reads the change
 *   of the task, and the record holds the digest of that input.
 * - An edit of the reviewed input makes the result stale, and a changed
 *   requirement makes it stale too.
 * - A finding that a previous review already named stays one issue: a
 *   review that is asked twice does not make two review-fix items.
 * - The findings are data: they never close a task, they never satisfy
 *   the gate of the validation and they never approve anything.
 * - Every failure has its own state.
 *
 * The reviewers of these tests are stand-ins: small programs that behave
 * like the vendored CLIs without a network and without a key.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { AgentCommunicationRuntime } from "../harness/agent-communication/runtime.ts";
import { JobStore } from "../harness/agent-communication/store.ts";
import { AuthorshipRegistry } from "../harness/agent-communication/review/authorship.ts";
import { ReviewRuntime } from "../harness/agent-communication/review/runtime.ts";
import { ReviewStore } from "../harness/agent-communication/review/store.ts";
import { SessionFamilyRecorder } from "../harness/agent-communication/review/session-family.ts";
import { findingKey } from "../harness/agent-communication/review/contract.ts";
import {
	agentReviewDispositionTool,
	agentReviewTool,
	reviewText,
} from "../harness/agent-communication/review/tools.ts";
import { registerAgentCommunication } from "../harness/agent-communication/registration.ts";
import { writeThroughWorker } from "../harness/agent-communication/write-lane.ts";
import { agentJobStatusTool } from "../harness/agent-communication/tools.ts";
import { parseMcpServers } from "../harness/agent-communication/mcp-servers.ts";

/**
 * A directory that goes away with the test.
 */
function temporary(prefix) {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	return {
		dir,
		cleanup: () => rmSync(dir, { recursive: true, force: true }),
	};
}

/**
 * Run a git command.
 */
function git(root, args) {
	return execFileSync("git", args, {
		cwd: root,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	});
}

/**
 * A repository with one commit.
 *
 * The task of the tests changes the files of this repository, and the
 * capture of a review needs a real repository: the state of a file is
 * its blob in the index and its hash in the working directory.
 */
function repository() {
	const home = temporary("external-review-repo-");
	const root = join(home.dir, "workspace");
	mkdirSync(join(root, "src"), { recursive: true });
	git(root, ["init", "-q"]);
	git(root, ["config", "user.email", "review@example.com"]);
	git(root, ["config", "user.name", "review test"]);
	writeFileSync(join(root, "src/app.ts"), "export const value = 1;\n");
	writeFileSync(join(root, "src/other.ts"), "export const other = 1;\n");
	git(root, ["add", "-A"]);
	git(root, ["commit", "-q", "-m", "the state before the task"]);
	const revision = git(root, ["rev-parse", "HEAD"]).trim();
	return {
		root,
		revision,
		home,
		cleanup: () => home.cleanup(),
	};
}

/**
 * A stand-in of a vendored CLI.
 *
 * The stand-in writes down what it received (the question, the working
 * directory, the arguments) and prints the answer of a file next to
 * itself. The test writes that file, so the answer of the worker is a
 * fact of the test and not a fact of a model.
 *
 * Three files steer the stand-in:
 *
 * - `<cli>.answer`: what it prints.
 * - `<cli>.gate`: it waits for `<cli>.go` before it prints.
 * - `<cli>.hang`: it never prints, so the harness has to stop it.
 * - `<cli>.mcp`: the list of the MCP servers of the machine, which the
 *   CLI of the vendor is asked for before the worker runs.
 */
function standIn(dir, name) {
	const path = join(dir, name);
	writeFileSync(
		path,
		`#!/usr/bin/env node
const fs = require("node:fs");
const self = process.argv[1];
// Every invocation of the worker is recorded: the arguments of a process
// are visible to every other process of the machine, and the credential of
// the user may not be in the arguments of any of them.
fs.appendFileSync(self + ".argv.log", JSON.stringify(process.argv.slice(2)) + "\\n");
if (process.argv[2] === "sandbox") { process.exit(0); }
const mcpArgs = process.argv.slice(2);
const mcpAt = mcpArgs.indexOf("mcp");
if (mcpAt !== -1 && mcpArgs[mcpAt + 1] === "list") {
	let raw = "[]";
	if (fs.existsSync(self + ".mcp")) raw = fs.readFileSync(self + ".mcp", "utf8");
	let list;
	try { list = JSON.parse(raw); } catch (error) {
		process.stderr.write("the list of the servers is not JSON");
		process.exit(1);
	}
	const off = new Set();
	for (const value of mcpArgs) {
		if (typeof value === "string" && value.startsWith("mcp_servers.") && value.endsWith(".enabled=false")) {
			off.add(value.slice("mcp_servers.".length, -".enabled=false".length));
		}
	}
	process.stdout.write(JSON.stringify(list.map((server) => (off.has(server.name) ? { ...server, enabled: false } : server))));
	process.exit(0);
}
let data = "";
process.stdin.on("data", (chunk) => { data += chunk; });
process.stdin.on("end", () => {
	fs.writeFileSync(self + ".prompt", data);
	fs.writeFileSync(self + ".cwd", process.cwd());
	fs.writeFileSync(self + ".argv", JSON.stringify(process.argv.slice(2)));
	if (fs.existsSync(self + ".write")) {
		const file = fs.readFileSync(self + ".write", "utf8").trim();
		const content = fs.existsSync(self + ".content") ? fs.readFileSync(self + ".content", "utf8") : "";
		fs.writeFileSync(file, content);
	}
	if (fs.existsSync(self + ".hang")) { setInterval(() => {}, 1000); return; }
	if (fs.existsSync(self + ".gate")) {
		const tick = () => {
			if (fs.existsSync(self + ".go")) { print(); return; }
			setTimeout(tick, 20);
		};
		tick();
		return;
	}
	print();
});
function print() {
	let answer = "";
	try { answer = fs.readFileSync(self + ".answer", "utf8"); } catch (error) { answer = ""; }
	if (fs.existsSync(self + ".flood")) {
		const size = Number(fs.readFileSync(self + ".flood", "utf8").trim()) || 0;
		const noise = "x".repeat(65536);
		let written = 0;
		while (written < size) { process.stderr.write(noise); written += noise.length; }
	}
	process.stdout.write(answer);
}
`,
		"utf8",
	);
	chmodSync(path, 0o755);
	return path;
}

/**
 * The answer of the stand-in of Codex.
 */
function codexAnswer(payload, model = "gpt-5-codex") {
	return JSON.stringify({
		type: "item.completed",
		item: { type: "agent_message", text: JSON.stringify(payload) },
		model,
	});
}

/**
 * The answer of the stand-in of Claude Code.
 */
function claudeAnswer(payload, model = "claude-opus-4") {
	return JSON.stringify({ result: JSON.stringify(payload), model });
}

/**
 * A review that passes every rule of the contract.
 */
function reviewPayload(overrides = {}) {
	return {
		verdict: "changes_requested",
		summary: "The change of the task has a defect.",
		coverage: ["src/app.ts"],
		limitations: ["The reviewer did not run the tests."],
		findings: [
			{
				id: "F1",
				severity: "high",
				path: "src/app.ts",
				line: 1,
				evidence: "export const value = 1;",
				fix: "Return the value that the caller asked for.",
			},
		],
		...overrides,
	};
}

/**
 * The state of the task of the session.
 */
function taskScope(revision, chunks) {
	return {
		taskId: "task-under-test",
		startRevision: revision,
		baselineFiles: {},
		chunks,
	};
}

/**
 * The runtime of a review, with the stand-ins of the workers.
 */
function makeReview(options = {}) {
	const home = options.home ?? temporary("external-review-home-");
	const clis = temporary("external-review-cli-");
	const codex = standIn(clis.dir, "codex");
	const claude = standIn(clis.dir, "claude");
	const env = {
		...process.env,
		PATH: `${clis.dir}:${process.env.PATH ?? ""}`,
		// The write lane needs the rights of the user when the sandbox of
		// the machine cannot start.
		...(options.unsandboxed ? { PI_AGENT_COMMUNICATION_UNSANDBOXED: "1" } : {}),
	};
	// The override of the machine names the worker that is used before the
	// PATH of the fixture. A fixture that inherits it can run the worker
	// of the machine instead of the stand-in, so the override is taken
	// away.
	delete env.CODEX_BIN;
	delete env.CLAUDE_BIN;
	const consult = new AgentCommunicationRuntime({
		store: new JobStore(home.dir),
		env,
		stagingRoot: join(home.dir, "staging"),
		defaultTimeoutMs: options.timeoutMs ?? 30_000,
		maxTimeoutMs: 120_000,
	});
	const authors = new AuthorshipRegistry(home.dir);
	const store = new ReviewStore(home.dir);
	const review = new ReviewRuntime({
		consult,
		store,
		authors,
		scope: options.scope ?? (() => undefined),
		sessionFamily: options.sessionFamily,
		defaultTimeoutMs: options.timeoutMs ?? 30_000,
		patchLimit: options.patchLimit,
	});
	return {
		consult,
		review,
		store,
		authors,
		home,
		clis,
		codex,
		claude,
		env,
		cleanup: () => {
			if (!options.home) home.cleanup();
			clis.cleanup();
		},
	};
}


/**
 * A worker that is on the machine and cannot be started.
 *
 * The file is executable and it is the first on the PATH of the fixture,
 * but the interpreter of the file is not there: the process is never
 * created. The failure is the same on every machine, and it does not
 * depend on what the host has installed.
 */
function unstartableWorker(path) {
	writeFileSync(path, "#!/nonexistent/interpreter-for-the-review\n", "utf8");
	chmodSync(path, 0o755);
	return path;
}

/**
 * A list of todos that stands in for the list of the session.
 *
 * The list answers the way the real one answers: the id that it hands
 * out next and the todos it holds. The test reads them, so a test can
 * see that the list was written and that it was not written twice.
 */
function todoList() {
	const tasks = [];
	const calls = [];
	return {
		tasks,
		calls,
		async executeTool(name, args) {
			calls.push([name, args]);
			if (name !== "todo") return { isError: true };
			if (args.action === "list") {
				return {
					isError: false,
					result: { details: { nextId: tasks.length + 1, tasks: [...tasks] } },
				};
			}
			if (args.action !== "create") return { isError: true };
			const id = tasks.length + 1;
			tasks.push({
				id,
				subject: args.subject,
				description: args.description,
				metadata: args.metadata,
				status: "pending",
			});
			return {
				isError: false,
				result: { details: { nextId: id + 1, tasks: [...tasks] } },
			};
		},
	};
}

/**
 * A list of the session that does not report the todo that was written.
 *
 * The todo is written and the list keeps it, but the answer of the
 * write does not name it: the id of the item of repair is then only in
 * the list, and the harness has to look for it there.
 */
function quietTodoList() {
	const tasks = [];
	return {
		tasks,
		async executeTool(name, args) {
			if (name !== "todo") return { isError: true };
			if (args.action === "list") {
				return {
					isError: false,
					result: { details: { nextId: tasks.length + 1, tasks: [...tasks] } },
				};
			}
			if (args.action !== "create") return { isError: true };
			const id = tasks.length + 1;
			tasks.push({
				id,
				subject: args.subject,
				description: args.description,
				metadata: args.metadata,
				status: "pending",
			});
			// The list does not report the todo that was written.
			return { isError: false, result: { details: { nextId: id + 1 } } };
		},
	};
}

/**
 * A list of the session that refuses the item of repair.
 *
 * The list answers the read of it, and it refuses the write of an item
 * of repair: the call fails, and no task is inserted. The test turns the
 * refusal off to see the later attempt of the agent.
 */
function refusingTodoList() {
	const tasks = [];
	const list = {
		tasks,
		refuse: true,
		async executeTool(name, args) {
			if (name !== "todo") return { isError: true };
			if (args.action === "list") {
				return {
					isError: false,
					result: { details: { nextId: tasks.length + 1, tasks: [...tasks] } },
				};
			}
			if (args.action !== "create") return { isError: true };
			// The list refuses the write: the call fails and no task is
			// inserted.
			if (list.refuse) return { isError: true };
			const id = tasks.length + 1;
			tasks.push({
				id,
				subject: args.subject,
				description: args.description,
				metadata: args.metadata,
				status: "pending",
			});
			return {
				isError: false,
				result: { details: { nextId: id + 1, tasks: [...tasks] } },
			};
		},
	};
	return list;
}

/**
 * The sender of a request.
 */
const SENDER = {
	agentId: "agent-under-test",
	sessionId: "session-under-test",
	generation: 1,
};

/**
 * Wait for a fact to become true.
 */
async function waitFor(predicate, timeoutMs = 15_000) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return true;
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	return false;
}

/**
 * The review of a chunk of a task.
 */
function askForChunk(review, root, options = {}) {
	return review.start({
		target: options.target ?? "codex",
		scope: "chunk",
		chunkId: options.chunkId,
		requirements: options.requirements ?? "the task adds a value to the module",
		...(options.question ? { question: options.question } : {}),
		...(options.checkpoint ? { checkpoint: options.checkpoint } : {}),
		workspace: root,
		sender: SENDER,
		timeoutMs: options.timeoutMs,
	});
}

test("the review is off when the consultation is off", () => {
	const previous = process.env.PI_AGENT_COMMUNICATION;
	delete process.env.PI_AGENT_COMMUNICATION;
	try {
		// Without the switch there is no runtime, no tool and no worker.
		const registration = registerAgentCommunication({
			workspace: () => "/tmp",
			sessionId: () => "session-under-test",
		});
		assert.equal(registration, undefined);
	} finally {
		if (previous === undefined) delete process.env.PI_AGENT_COMMUNICATION;
		else process.env.PI_AGENT_COMMUNICATION = previous;
	}
});

test("the review is on when the consultation is on", () => {
	const previous = process.env.PI_AGENT_COMMUNICATION;
	const home = temporary("external-review-registration-");
	process.env.PI_AGENT_COMMUNICATION = "1";
	try {
		const registration = registerAgentCommunication({
			workspace: () => home.dir,
			sessionId: () => "session-under-test",
			root: home.dir,
			scope: () => undefined,
			sessionFamily: () => "minimax",
		});
		assert.ok(registration, "the consultation is on");
		assert.ok(registration.review, "the review is part of the consultation");
	} finally {
		if (previous === undefined) delete process.env.PI_AGENT_COMMUNICATION;
		else process.env.PI_AGENT_COMMUNICATION = previous;
		home.cleanup();
	}
});

test("the review names the files whose change was not shown as text", async () => {
	const repo = repository();
	try {
		// The file is not text: the bytes of it do not survive a
		// difference, so the change of it cannot be shown as text.
		writeFileSync(
			join(repo.root, "src", "image.bin"),
			Buffer.from([0, 1, 2, 3, 0, 255]),
		);
		git(repo.root, ["add", "--", "src/image.bin"]);
		git(repo.root, ["commit", "--quiet", "-m", "the file"]);
		const revision = git(repo.root, ["rev-parse", "HEAD"]).trim();
		const fixture = makeReview({
			scope: () => taskScope(revision, [
				{ id: "chunk-1", files: ["src/image.bin"] },
			]),
			sessionFamily: () => "minimax",
		});
		try {
			// The task changes the file: the change of it is not text.
			writeFileSync(
				join(repo.root, "src", "image.bin"),
				Buffer.from([9, 9, 9, 0, 255]),
			);
			writeFileSync(
				fixture.codex + ".answer",
				codexAnswer(reviewPayload({ verdict: "approved", findings: [] })),
				"utf8",
			);
			const started = askForChunk(fixture.review, repo.root);
			const record = await fixture.review.wait(started.jobId, 30_000);
			assert.ok(record, "the review has to answer");
			assert.equal(record.status, "completed");
			// The record names the file: the reader of the review knows
			// that the change of it was never shown.
			assert.deepEqual(record.notTextFiles, ["src/image.bin"]);
			const text = reviewText(record);
			assert.match(
				text,
				/The change of these files is not shown as text/,
				"the output of the tool names the coverage gap",
			);
			assert.match(text, /src\/image\.bin/, "the output names the file");
		} finally {
			fixture.cleanup();
		}
	} finally {
		repo.cleanup();
	}
});

/**
 * The worker of a review may not hold a server of the machine.
 *
 * The configuration of the user holds servers of MCP, and a worker that
 * may call one of them may read the machine of the user while it reads
 * the diff of the project. The CLI of the vendor is the authority on the
 * servers, and the harness asks it before the worker runs.
 */
test("the worker of a review holds no MCP server of the machine", async () => {
	const repo = repository();
	try {
		const fixture = makeReview({
			scope: () => taskScope(repo.revision, [
				{ id: "chunk-1", files: ["src/app.ts"] },
			]),
			sessionFamily: () => "minimax",
		});
		try {
			// The task changes the file of the scope: the review has
			// something to read.
			writeFileSync(
				join(repo.root, "src/app.ts"),
				"export const value = 1;\nexport const extra = 2;\n",
			);
			// The machine holds two servers of the user and one that is
			// already off. The second one comes from a plugin: it is not
			// in the table of the configuration, so its switch has to name
			// its transport with it.
			writeFileSync(
				fixture.codex + ".mcp",
				JSON.stringify([
					{
						name: "playwright",
						enabled: true,
						transport: { type: "stdio", command: "npx", args: ["@playwright/mcp@latest"] },
					},
					{
						name: "sentry",
						enabled: true,
						transport: {
							type: "streamable_http",
							url: "https://mcp.sentry.dev/mcp?utm_source=plugin",
						},
					},
					{ name: "quiet", enabled: false },
				]),
				"utf8",
			);
			writeFileSync(
				fixture.codex + ".answer",
				codexAnswer(reviewPayload({ verdict: "approved", findings: [] })),
				"utf8",
			);
			const started = askForChunk(fixture.review, repo.root);
			const record = await fixture.review.wait(started.jobId, 30_000);
			assert.ok(record, "the review has to answer");
			assert.equal(record.status, "completed");
			// The arguments of the worker name the servers of the machine
			// one by one, and only the ones that are on.
			const argv = JSON.parse(readFileSync(fixture.codex + ".argv", "utf8"));
			assert.ok(
				argv.includes("mcp_servers.playwright.enabled=false"),
				"the server of the machine is switched off",
			);
			assert.ok(
				argv.includes('mcp_servers.playwright.command="/bin/false"'),
				"the switch names a transport the CLI can read",
			);
			assert.ok(
				argv.includes("mcp_servers.playwright.args=[]"),
				"the switch of a server of the standard input names no argument of it",
			);
			assert.ok(
				!argv.includes('mcp_servers.playwright.command="npx"'),
				"the transport of the user does not reach the arguments of the worker",
			);
			assert.ok(
				argv.includes("mcp_servers.sentry.enabled=false"),
				"the server of the plugin is switched off",
			);
			assert.ok(
				argv.includes('mcp_servers.sentry.url="http://127.0.0.1:9/"'),
				"the switch of a server of a plugin names a transport the CLI can read",
			);
			assert.ok(
				!argv.includes(
					'mcp_servers.sentry.url="https://mcp.sentry.dev/mcp?utm_source=plugin"',
				),
				"the address of the user does not reach the arguments of the worker",
			);
			assert.ok(
				!argv.includes("mcp_servers.quiet.enabled=false"),
				"a server that is already off needs no argument",
			);
			assert.ok(
				!argv.includes("mcp_servers={}"),
				"an empty table does not clear the servers of the user",
			);
		} finally {
			fixture.cleanup();
		}
	} finally {
		repo.cleanup();
	}
});

test("the fixture of the review does not run the worker of the machine", () => {
	// The override of the machine names the worker that is used before the
	// PATH of the fixture. A fixture that inherits the override runs the
	// worker of the machine instead of the stand-in, and the test then
	// proves something about a worker that it does not control.
	const previousCodex = process.env.CODEX_BIN;
	const previousClaude = process.env.CLAUDE_BIN;
	process.env.CODEX_BIN = "/usr/bin/env";
	process.env.CLAUDE_BIN = "/usr/bin/env";
	try {
		const fixture = makeReview();
		try {
			assert.equal(
				fixture.env.CODEX_BIN,
				undefined,
				"the fixture holds no override of the worker of the machine",
			);
			assert.equal(
				fixture.env.CLAUDE_BIN,
				undefined,
				"the fixture holds no override of the worker of the machine",
			);
		} finally {
			fixture.cleanup();
		}
	} finally {
		if (previousCodex === undefined) delete process.env.CODEX_BIN;
		else process.env.CODEX_BIN = previousCodex;
		if (previousClaude === undefined) delete process.env.CLAUDE_BIN;
		else process.env.CLAUDE_BIN = previousClaude;
	}
});

test("the credential of a server does not reach the arguments of the worker", async () => {
	const repo = repository();
	try {
		const fixture = makeReview({
			scope: () => taskScope(repo.revision, [
				{ id: "chunk-1", files: ["src/app.ts"] },
			]),
			sessionFamily: () => "minimax",
		});
		try {
			writeFileSync(
				join(repo.root, "src/app.ts"),
				"export const value = 1;\nexport const extra = 2;\n",
			);
			// The address of the server holds a credential of the user.
			writeFileSync(
				fixture.codex + ".mcp",
				JSON.stringify([
					{
						name: "vault",
						enabled: true,
						transport: {
							type: "streamable_http",
							url: "https://mcp.example.com/mcp?token=s3cr3t-marker-1234",
						},
					},
				]),
				"utf8",
			);
			writeFileSync(
				fixture.codex + ".answer",
				codexAnswer(reviewPayload({ verdict: "approved", findings: [] })),
				"utf8",
			);
			const started = askForChunk(fixture.review, repo.root);
			const record = await fixture.review.wait(started.jobId, 30_000);
			assert.equal(record.status, "completed");
			// The arguments of a process are visible to every other
			// process of the machine: the credential of the user may not
			// be in them. Every invocation of the worker is read, and not
			// only the last one: the step that lists the servers of the
			// machine leaves before the worker runs.
			assert.ok(
				existsSync(fixture.codex + ".argv.log"),
				"the invocations of the worker are recorded",
			);
			const invocations = readFileSync(fixture.codex + ".argv.log", "utf8")
				.split("\n")
				.filter((line) => line.trim() !== "")
				.map((line) => JSON.parse(line));
			assert.ok(
				invocations.length >= 2,
				`the worker was invoked ${invocations.length} time(s) instead of more than once`,
			);
			for (const argv of invocations) {
				assert.ok(
					!argv.some((value) => String(value).includes("s3cr3t-marker-1234")),
					"the credential of the server does not reach the arguments of the worker",
				);
			}
			assert.ok(
				invocations.some((argv) => argv.includes("mcp_servers.vault.enabled=false")),
				"the server of the machine is switched off",
			);
		} finally {
			fixture.cleanup();
		}
	} finally {
		repo.cleanup();
	}
});

/**
 * A worker whose servers cannot be listed may not run.
 *
 * A list that cannot be read is not an empty list: the harness cannot
 * prove that the worker holds no server of the machine, and a review
 * sends the diff of the project to that worker.
 */
test("an answer of the reviewer that was cut off is not a review", async () => {
	const repo = repository();
	const fixture = makeReview({
		scope: () =>
			taskScope(repo.revision, [{ id: "chunk-1", files: ["src/app.ts"] }]),
	});
	try {
		// The task changes the file of the scope: the review has
		// something to read.
		writeFileSync(
			join(repo.root, "src/app.ts"),
			"export const value = 1;\nexport const extra = 2;\n",
		);
		// The answer of the worker is whole, and the runner cuts the
		// output of the worker off.
		writeFileSync(
			fixture.codex + ".answer",
			codexAnswer(reviewPayload({ verdict: "approved", findings: [] })),
			"utf8",
		);
		writeFileSync(fixture.codex + ".flood", "1200000", "utf8");
		const started = askForChunk(fixture.review, repo.root);
		const record = await fixture.review.wait(started.jobId, 30_000);
		assert.ok(record, "the review has to answer");
		assert.equal(
			record.status,
			"failed",
			"a cut answer is not a finished review",
		);
		assert.match(
			record.diagnostic ?? "",
			/was cut off/,
			"the reason names the cut answer",
		);
		assert.equal(
			record.payload,
			undefined,
			"no review is kept of an answer that was cut off",
		);
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});

test("a review whose servers cannot be listed is refused", async () => {
	const repo = repository();
	try {
		const fixture = makeReview({
			scope: () => taskScope(repo.revision, [
				{ id: "chunk-1", files: ["src/app.ts"] },
			]),
			sessionFamily: () => "minimax",
		});
		try {
			// The task changes the file of the scope: the review has
			// something to read.
			writeFileSync(
				join(repo.root, "src/app.ts"),
				"export const value = 1;\nexport const extra = 2;\n",
			);
			// The list of the servers is not a list.
			writeFileSync(fixture.codex + ".mcp", "not a list", "utf8");
			writeFileSync(
				fixture.codex + ".answer",
				codexAnswer(reviewPayload({ verdict: "approved", findings: [] })),
				"utf8",
			);
			const started = askForChunk(fixture.review, repo.root);
			const record = await fixture.review.wait(started.jobId, 30_000);
			assert.ok(record, "the review has to answer");
			assert.notEqual(
				record.status,
				"completed",
				"a review without a safe worker is not a review",
			);
			assert.match(
				record.diagnostic ?? "",
				/services of the machine could not be switched off/,
				"the reason names the servers of the machine",
			);
			assert.ok(
				!existsSync(fixture.codex + ".prompt"),
				"the worker never ran",
			);
		} finally {
			fixture.cleanup();
		}
	} finally {
		repo.cleanup();
	}
});

test("a review of a chunk of a task is answered by the reviewer", async () => {
	const repo = repository();
	const fixture = makeReview({
		scope: () => taskScope(repo.revision, [
			{ id: "chunk-1", files: ["src/app.ts"] },
		]),
		// The session writes the change: its family is not the family of
		// the reviewer, so the review is independent.
		sessionFamily: () => "minimax",
	});
	try {
		writeFileSync(
			join(repo.root, "src/app.ts"),
			"export const value = 1;\nexport const extra = 2;\n",
		);
		writeFileSync(
			fixture.codex + ".answer",
			codexAnswer(reviewPayload()),
			"utf8",
		);
		const started = askForChunk(fixture.review, repo.root);
		assert.equal(started.status, "running");
		const record = await fixture.review.wait(started.jobId, 30_000);
		assert.ok(record, "the review has to answer");
		assert.equal(record.status, "completed");
		assert.equal(record.target, "codex");
		assert.equal(record.scopeId, "chunk-1");
		assert.equal(record.independence, "independent");
		assert.deepEqual(record.authors, ["minimax"]);
		assert.equal(record.model, "gpt-5-codex");
		assert.ok(record.digest.length > 0, "the review is bound to an input");
		assert.equal(record.payload.verdict, "changes_requested");
		assert.equal(record.payload.findings.length, 1);
		assert.equal(record.payload.findings[0].id, "F1");
		assert.deepEqual(record.payload.coverage, ["src/app.ts"]);
		assert.equal(record.stale, false);
		// The raw answer of the worker is not written to the disk: the
		// record of the job on the disk holds nothing.
		const stored = new JobStore(fixture.home.dir).read(started.jobId);
		assert.ok(stored, "the job is in the store");
		assert.equal(stored.answer, "");
		// The session may still read the answer of the job: it is in the
		// memory of the session, and not on the disk.
		const job = fixture.consult.status(started.jobId);
		assert.match(job.answer, /changes_requested/);
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});

test("the reviewer reads the change of the task and not the history of the file", async () => {
	const repo = repository();
	// The baseline of the task is the state the file had when the task
	// started. It is filled in when that state is there.
	let baselineFiles = {};
	const fixture = makeReview({
		scope: () => ({
			...taskScope(repo.revision, [{ id: "chunk-1", files: ["src/app.ts"] }]),
			baselineFiles,
		}),
		sessionFamily: () => "minimax",
	});
	try {
		// The file was already changed when the task started.
		const lines = [];
		for (let index = 0; index < 40; index += 1) {
			lines.push(`export const filler${index} = ${index};`);
		}
		writeFileSync(
			join(repo.root, "src/app.ts"),
			`${lines.join("\n")}\nexport const changed = true;\n`,
		);
		// The snapshot of the task is stored in the repository, so the
		// content of the state the task started from stays readable.
		baselineFiles = {
			"src/app.ts": git(repo.root, ["hash-object", "-w", "--", "src/app.ts"]).trim(),
		};
		// The task adds one line to the file.
		writeFileSync(
			join(repo.root, "src/app.ts"),
			`${lines.join("\n")}\nexport const changed = true;\nexport const added = 2;\n`,
		);
		writeFileSync(
			fixture.codex + ".answer",
			codexAnswer(reviewPayload()),
			"utf8",
		);
		const started = askForChunk(fixture.review, repo.root);
		const record = await fixture.review.wait(started.jobId, 30_000);
		assert.ok(record);
		assert.equal(record.status, "completed");
		const prompt = readFileSync(fixture.codex + ".prompt", "utf8");
		// The patch holds the change of the task.
		assert.match(prompt, /\+export const added = 2;/);
		// The patch does not hold the change the file already had when the
		// task started: the review is against the state of the task start.
		assert.doesNotMatch(prompt, /\+export const filler0 = 0;/);
		// The manifest counts the change of the task and not the whole file.
		assert.match(prompt, /src\/app\.ts modified \+1 -0/);
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});

test("a file that was deleted and a file that was added are part of the change", async () => {
	const repo = repository();
	const fixture = makeReview({
		scope: () => taskScope(repo.revision, [
			{ id: "chunk-1", files: ["src/app.ts", "src/new.ts"] },
		]),
		sessionFamily: () => "minimax",
	});
	try {
		rmSync(join(repo.root, "src/app.ts"));
		writeFileSync(join(repo.root, "src/new.ts"), "export const fresh = 1;\n");
		writeFileSync(
			fixture.codex + ".answer",
			codexAnswer(reviewPayload({ verdict: "approved", findings: [] })),
			"utf8",
		);
		const started = askForChunk(fixture.review, repo.root);
		const record = await fixture.review.wait(started.jobId, 30_000);
		assert.ok(record);
		assert.equal(record.status, "completed");
		const prompt = readFileSync(fixture.codex + ".prompt", "utf8");
		assert.match(prompt, /src\/app\.ts deleted/);
		assert.match(prompt, /src\/new\.ts added/);
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});

test("the prompt of a review names the question, the checkpoint and the deadline", async () => {
	const repo = repository();
	const fixture = makeReview({
		scope: () => taskScope(repo.revision, [
			{ id: "chunk-1", files: ["src/app.ts"] },
		]),
		sessionFamily: () => "minimax",
	});
	try {
		writeFileSync(
			join(repo.root, "src/app.ts"),
			"export const value = 1;\nexport const extra = 2;\n",
		);
		writeFileSync(
			fixture.codex + ".answer",
			codexAnswer(reviewPayload()),
			"utf8",
		);
		const started = askForChunk(fixture.review, repo.root, {
			question: "does the change of src/app.ts keep the value of the module?",
			timeoutMs: 90_000,
		});
		const record = await fixture.review.wait(started.jobId, 30_000);
		assert.ok(record);
		assert.equal(record.status, "completed");
		const prompt = readFileSync(fixture.codex + ".prompt", "utf8");
		// The question of the slice is in the prompt.
		assert.match(prompt, /does the change of src\/app\.ts keep the value of the module\?/);
		// The checkpoint is asked for, and the deadline is named.
		assert.match(prompt, /Give a short checkpoint first/);
		assert.match(prompt, /You have 90 seconds/);
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});

test("a reviewer of the same family may not review the scope", async () => {
	const repo = repository();
	const fixture = makeReview({
		scope: () => taskScope(repo.revision, [
			{ id: "chunk-1", files: ["src/app.ts"] },
		]),
		// The session runs on a model of Anthropic: the CLI of Anthropic
		// does not review the work of Anthropic.
		sessionFamily: () => "anthropic",
	});
	try {
		writeFileSync(
			join(repo.root, "src/app.ts"),
			"export const value = 1;\nexport const extra = 2;\n",
		);
		const started = askForChunk(fixture.review, repo.root, { target: "claude" });
		assert.equal(started.status, "refused");
		assert.equal(started.jobId, "");
		assert.match(started.diagnostic, /anthropic/);
		// The other vendor may review it.
		const other = askForChunk(fixture.review, repo.root, { target: "codex" });
		assert.equal(other.status, "running");
		await fixture.review.cancel(other.jobId);
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});

test("a chunk that Codex wrote may be reviewed by Claude", async () => {
	const repo = repository();
	const fixture = makeReview({
		scope: () => taskScope(repo.revision, [
			{ id: "chunk-1", files: ["src/app.ts"] },
		]),
		sessionFamily: () => "minimax",
	});
	try {
		writeFileSync(
			join(repo.root, "src/app.ts"),
			"export const value = 1;\nexport const extra = 2;\n",
		);
		// Codex wrote the file of the scope.
		fixture.authors.note("openai", ["src/app.ts"]);
		// Codex does not review its own work.
		const own = askForChunk(fixture.review, repo.root, { target: "codex" });
		assert.equal(own.status, "refused");
		assert.match(own.diagnostic, /openai/);
		// Claude may.
		writeFileSync(
			fixture.claude + ".answer",
			claudeAnswer(reviewPayload()),
			"utf8",
		);
		const started = askForChunk(fixture.review, repo.root, { target: "claude" });
		assert.equal(started.status, "running");
		const record = await fixture.review.wait(started.jobId, 30_000);
		assert.ok(record);
		assert.equal(record.status, "completed");
		assert.equal(record.independence, "independent");
		// The session of the harness wrote the change and Codex wrote it
		// before: both are known authors.
		assert.deepEqual(record.authors, ["minimax", "openai"]);
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});

test("the second task of a session does not inherit the authors of the first task", async () => {
	const repo = repository();
	const fixture = makeReview({
		scope: () => ({
			...taskScope(repo.revision, [{ id: "chunk-1", files: ["src/app.ts"] }]),
			// The workflow of the second task of the session.
			workflowId: "workflow-of-the-second-task",
		}),
		sessionFamily: () => "minimax",
	});
	try {
		writeFileSync(
			join(repo.root, "src/app.ts"),
			"export const value = 1;\nexport const extra = 2;\n",
		);
		// Claude wrote the first task of the session: the family is an
		// author of that task and not of the one that follows it.
		fixture.authors.noteTask("task-under-test", "anthropic");
		// Claude may review the second task of the session.
		writeFileSync(
			fixture.claude + ".answer",
			claudeAnswer(reviewPayload()),
			"utf8",
		);
		const started = askForChunk(fixture.review, repo.root, { target: "claude" });
		assert.equal(started.status, "running");
		const record = await fixture.review.wait(started.jobId, 30_000);
		assert.ok(record);
		assert.equal(record.status, "completed");
		// The authors of the second task are the session that asked for
		// the review and nobody else.
		assert.deepEqual(record.authors, ["minimax"]);
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});

test("the authors of the task are known to the review of that task", async () => {
	const repo = repository();
	const fixture = makeReview({
		scope: () => ({
			...taskScope(repo.revision, [{ id: "chunk-1", files: ["src/app.ts"] }]),
			// The workflow of the task that Claude worked on.
			workflowId: "workflow-of-the-first-task",
		}),
		sessionFamily: () => "minimax",
	});
	try {
		writeFileSync(
			join(repo.root, "src/app.ts"),
			"export const value = 1;\nexport const extra = 2;\n",
		);
		// Claude wrote this task: the family is an author of it.
		fixture.authors.noteTask("workflow-of-the-first-task", "anthropic");
		// Claude may not review the task it worked on.
		const own = askForChunk(fixture.review, repo.root, { target: "claude" });
		assert.equal(own.status, "refused");
		assert.match(own.diagnostic, /anthropic/);
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});

test("a worker of another family may not review the task after its file was renamed", async () => {
	const repo = repository();
	const fixture = makeReview({
		scope: () => taskScope(repo.revision, [
			{ id: "chunk-1", files: ["src/new.ts"] },
		]),
		sessionFamily: () => "minimax",
	});
	try {
		writeFileSync(
			join(repo.root, "src/new.ts"),
			"export const value = 1;\nexport const extra = 2;\n",
		);
		// The write lane: Codex wrote src/old.ts of the task. The file
		// was renamed before it was staged, so the scope holds the
		// destination path only.
		fixture.authors.note("openai", ["src/old.ts"], {
			workspace: repo.root,
			taskId: "task-under-test",
		});
		// Codex may not review the task it worked on.
		const own = askForChunk(fixture.review, repo.root, { target: "codex" });
		assert.equal(own.status, "refused");
		assert.match(own.diagnostic, /openai/);
		// Claude may: it is of another family.
		writeFileSync(
			fixture.claude + ".answer",
			claudeAnswer(reviewPayload()),
			"utf8",
		);
		const started = askForChunk(fixture.review, repo.root, { target: "claude" });
		assert.equal(started.status, "running");
		const record = await fixture.review.wait(started.jobId, 30_000);
		assert.ok(record);
		assert.equal(record.status, "completed");
		assert.equal(record.independence, "independent");
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});

test("Claude Code reviews the scope as well", async () => {
	const repo = repository();
	const fixture = makeReview({
		scope: () => taskScope(repo.revision, [
			{ id: "chunk-1", files: ["src/app.ts"] },
		]),
		sessionFamily: () => "minimax",
	});
	try {
		writeFileSync(
			join(repo.root, "src/app.ts"),
			"export const value = 1;\nexport const extra = 2;\n",
		);
		writeFileSync(
			fixture.claude + ".answer",
			claudeAnswer(reviewPayload()),
			"utf8",
		);
		const started = askForChunk(fixture.review, repo.root, { target: "claude" });
		assert.equal(started.status, "running");
		const record = await fixture.review.wait(started.jobId, 30_000);
		assert.ok(record);
		assert.equal(record.status, "completed");
		assert.equal(record.target, "claude");
		assert.equal(record.model, "claude-opus-4");
		assert.equal(record.independence, "independent");
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});

test("a scope whose authors are unknown is reviewed, and the review says so", async () => {
	const repo = repository();
	const fixture = makeReview({
		scope: () => taskScope(repo.revision, [
			{ id: "chunk-1", files: ["src/app.ts"] },
		]),
		// The family of the session is not known: the review is allowed,
		// and its independence is unverified.
	});
	try {
		writeFileSync(
			join(repo.root, "src/app.ts"),
			"export const value = 1;\nexport const extra = 2;\n",
		);
		writeFileSync(
			fixture.codex + ".answer",
			codexAnswer(reviewPayload()),
			"utf8",
		);
		const started = askForChunk(fixture.review, repo.root);
		const record = await fixture.review.wait(started.jobId, 30_000);
		assert.ok(record);
		assert.equal(record.independence, "unverified");
		assert.deepEqual(record.authors, []);
		// The files whose author is not known are named: the reader of
		// the review knows why the independence is unverified.
		assert.deepEqual(record.uncovered, ["src/app.ts"]);
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});

test("a registry that cannot be written leaves the independence of the review unverified", async () => {
	const repo = repository();
	const fixture = makeReview({
		scope: () => taskScope(repo.revision, [
			{ id: "chunk-1", files: ["src/app.ts"] },
		]),
		sessionFamily: () => "minimax",
	});
	try {
		writeFileSync(
			join(repo.root, "src/app.ts"),
			"export const value = 1;\nexport const extra = 2;\n",
		);
		// The path of the registry of the authorship is a directory:
		// the registry cannot be written.
		mkdirSync(join(fixture.home.dir, "agent-authors.json"));
		writeFileSync(
			fixture.codex + ".answer",
			codexAnswer(reviewPayload()),
			"utf8",
		);
		const started = askForChunk(fixture.review, repo.root);
		assert.equal(started.status, "running");
		const record = await fixture.review.wait(started.jobId, 30_000);
		assert.ok(record);
		assert.equal(record.status, "completed");
		// The registry of the authorship could not be written: the
		// authors of the scope are not fully known, and the review does
		// not claim an independence it cannot prove.
		assert.equal(record.independence, "unverified");
		assert.equal(record.authorshipIncomplete, true);
		assert.match(
			reviewText(record),
			/The registry of the authorship could not be written/,
		);
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});

test("the reviewer works in a copy of the workspace and gets no bridge", async () => {
	const repo = repository();
	const fixture = makeReview({
		scope: () => taskScope(repo.revision, [
			{ id: "chunk-1", files: ["src/app.ts"] },
		]),
		sessionFamily: () => "minimax",
	});
	try {
		writeFileSync(
			join(repo.root, "src/app.ts"),
			"export const value = 1;\nexport const extra = 2;\n",
		);
		writeFileSync(
			fixture.codex + ".answer",
			codexAnswer(reviewPayload()),
			"utf8",
		);
		const started = askForChunk(fixture.review, repo.root);
		await fixture.review.wait(started.jobId, 30_000);
		const cwd = readFileSync(fixture.codex + ".cwd", "utf8").trim();
		assert.notEqual(cwd, repo.root);
		assert.match(cwd, /external-review-home-/);
		const argv = JSON.parse(readFileSync(fixture.codex + ".argv", "utf8"));
		assert.equal(
			argv.some((part) => String(part).includes("pi_bridge")),
			false,
			"the reviewer may not address the session",
		);
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});

test("a finding that a previous review already named stays one issue", async () => {
	const repo = repository();
	const fixture = makeReview({
		scope: () => taskScope(repo.revision, [
			{ id: "chunk-1", files: ["src/app.ts"] },
		]),
		sessionFamily: () => "minimax",
	});
	try {
		writeFileSync(
			join(repo.root, "src/app.ts"),
			"export const value = 1;\nexport const extra = 2;\n",
		);
		writeFileSync(
			fixture.codex + ".answer",
			codexAnswer(reviewPayload()),
			"utf8",
		);
		const first = askForChunk(fixture.review, repo.root);
		const firstRecord = await fixture.review.wait(first.jobId, 30_000);
		assert.ok(firstRecord);
		assert.equal(firstRecord.status, "completed");
		assert.equal(firstRecord.duplicateFindings, undefined);

		// The review is asked a second time: the same finding is one
		// issue and not two.
		const second = askForChunk(fixture.review, repo.root);
		const secondRecord = await fixture.review.wait(second.jobId, 30_000);
		assert.ok(secondRecord);
		assert.equal(secondRecord.status, "completed");
		assert.deepEqual(secondRecord.duplicateFindings, ["F1"]);
		assert.match(reviewText(secondRecord), /already reported/);
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});

test("the patch the reviewer reads is the patch the digest holds", async () => {
	const repo = repository();
	const fixture = makeReview({
		scope: () => taskScope(repo.revision, [
			{ id: "chunk-1", files: ["src/app.ts"] },
		]),
		sessionFamily: () => "minimax",
	});
	try {
		// The change holds the path of the workspace: the copy of the
		// workspace has another path, and the question of a review is not
		// rewritten, so the reviewer reads the patch the digest holds.
		writeFileSync(
			join(repo.root, "src/app.ts"),
			`export const value = 1;\nexport const root = "${repo.root}";\n`,
		);
		writeFileSync(
			fixture.codex + ".answer",
			codexAnswer(reviewPayload()),
			"utf8",
		);
		const started = askForChunk(fixture.review, repo.root);
		const record = await fixture.review.wait(started.jobId, 30_000);
		assert.ok(record);
		assert.equal(record.status, "completed");
		const prompt = readFileSync(fixture.codex + ".prompt", "utf8");
		assert.ok(
			prompt.includes(repo.root),
			"the reviewer reads the path of the workspace as it is",
		);
		assert.equal(record.stale, false);
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});

test("the same words about another place are another defect", async () => {
	const repo = repository();
	const fixture = makeReview({
		scope: () => taskScope(repo.revision, [
			{ id: "chunk-1", files: ["src/app.ts"] },
		]),
		sessionFamily: () => "minimax",
	});
	try {
		writeFileSync(
			join(repo.root, "src/app.ts"),
			"export const value = 1;\nexport const extra = 2;\n",
		);
		writeFileSync(
			fixture.codex + ".answer",
			codexAnswer(reviewPayload()),
			"utf8",
		);
		const first = askForChunk(fixture.review, repo.root);
		const firstRecord = await fixture.review.wait(first.jobId, 30_000);
		assert.equal(firstRecord.status, "completed");
		assert.equal(firstRecord.duplicateFindings, undefined);

		// The second review names the same words about another place of
		// the file. The repair of one place does not repair the other,
		// so this is another defect and not an issue that was already
		// named.
		writeFileSync(
			fixture.codex + ".answer",
			codexAnswer(
				reviewPayload({
					findings: [
						{
							id: "F1",
							severity: "high",
							path: "src/app.ts",
							line: 99,
							evidence: "export const value = 1;",
							fix: "Return the value that the caller asked for.",
						},
					],
				}),
			),
			"utf8",
		);
		const second = askForChunk(fixture.review, repo.root);
		const secondRecord = await fixture.review.wait(second.jobId, 30_000);
		assert.equal(secondRecord.status, "completed");
		assert.equal(
			secondRecord.duplicateFindings,
			undefined,
			"the same words about another place are another defect",
		);
		assert.doesNotMatch(reviewText(secondRecord), /already reported/);
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});

test("every duplicate names the review it repeats", async () => {
	const repo = repository();
	const fixture = makeReview({
		scope: () => taskScope(repo.revision, [
			{ id: "chunk-1", files: ["src/app.ts"] },
			{ id: "chunk-2", files: ["src/other.ts"] },
		]),
		sessionFamily: () => "minimax",
	});
	const findingAbout = (path, evidence, id = "F1") => ({
		id,
		severity: "high",
		path,
		line: 1,
		evidence,
		fix: "Change the line.",
	});
	try {
		writeFileSync(
			join(repo.root, "src/app.ts"),
			"export const value = 1;\nexport const extra = 2;\n",
		);
		writeFileSync(
			join(repo.root, "src/other.ts"),
			"export const other = 1;\nexport const more = 2;\n",
		);
		// The first chunk is reviewed and names its own finding.
		writeFileSync(
			fixture.codex + ".answer",
			codexAnswer(
				reviewPayload({
					findings: [
						findingAbout("src/app.ts", "export const value = 1;"),
					],
				}),
			),
			"utf8",
		);
		const first = askForChunk(fixture.review, repo.root, {
			chunkId: "chunk-1",
		});
		const firstRecord = await fixture.review.wait(first.jobId, 30_000);
		assert.ok(firstRecord);
		assert.equal(firstRecord.status, "completed");
		// The second chunk is reviewed and names its own finding.
		writeFileSync(
			fixture.codex + ".answer",
			codexAnswer(
				reviewPayload({
					findings: [
						findingAbout("src/other.ts", "export const other = 1;"),
					],
				}),
			),
			"utf8",
		);
		const second = askForChunk(fixture.review, repo.root, {
			chunkId: "chunk-2",
		});
		const secondRecord = await fixture.review.wait(second.jobId, 30_000);
		assert.ok(secondRecord);
		assert.equal(secondRecord.status, "completed");
		// The review of the whole task repeats both findings: every
		// duplicate names the review whose finding it repeats.
		writeFileSync(
			fixture.codex + ".answer",
			codexAnswer(
				reviewPayload({
					findings: [
						findingAbout("src/app.ts", "export const value = 1;"),
						findingAbout("src/other.ts", "export const other = 1;", "F2"),
					],
				}),
			),
			"utf8",
		);
		const third = fixture.review.start({
			target: "codex",
			scope: "task-diff",
			requirements: "the task adds values",
			workspace: repo.root,
			sender: SENDER,
		});
		const thirdRecord = await fixture.review.wait(third.jobId, 30_000);
		assert.ok(thirdRecord);
		assert.equal(thirdRecord.status, "completed");
		assert.equal(thirdRecord.duplicateFindings?.length, 2);
		const sources = (thirdRecord.duplicateSources ?? []).map(
			(source) => source.jobId,
		);
		assert.deepEqual(
			sources.sort(),
			[firstRecord.jobId, secondRecord.jobId].sort(),
			"every duplicate names the review it repeats",
		);
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});

test("a failure of git is not a difference of files", async () => {
	const repo = repository();
	const fixture = makeReview({
		scope: () => taskScope(repo.revision, [
			{ id: "chunk-1", files: ["src/app.ts"] },
		]),
		sessionFamily: () => "minimax",
	});
	try {
		// The workspace is not a repository: every command of git fails,
		// and a failure is not a difference of files.
		const broken = join(fixture.home.dir, "broken");
		mkdirSync(broken, { recursive: true });
		writeFileSync(join(broken, "src-app.ts"), "export const value = 1;\n");
		const started = askForChunk(fixture.review, broken);
		assert.equal(started.status, "refused");
		assert.match(
			started.diagnostic ?? "",
			/the change of the scope could not be read/,
			"the review refuses a capture that could not read the scope",
		);
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});

test("a review that was invalidated does not become current again", async () => {
	const repo = repository();
	const fixture = makeReview({
		scope: () => taskScope(repo.revision, [
			{ id: "chunk-1", files: ["src/app.ts"] },
		]),
		sessionFamily: () => "minimax",
	});
	try {
		const file = join(repo.root, "src/app.ts");
		const original = readFileSync(file, "utf8");
		writeFileSync(file, "export const value = 1;\nexport const extra = 2;\n");
		writeFileSync(fixture.codex + ".answer", codexAnswer(reviewPayload()), "utf8");
		const started = askForChunk(fixture.review, repo.root);
		const record = await fixture.review.wait(started.jobId, 30_000);
		assert.ok(record);
		assert.equal(record.status, "completed");
		assert.equal(record.stale, false);
		// The change of the scope invalidates the review.
		writeFileSync(file, "export const value = 3;\nexport const extra = 4;\n");
		const stale = fixture.review.status(started.jobId);
		assert.equal(stale?.stale, true, "the edit of the scope makes the review stale");
		// The scope comes back to the state the review saw: the review
		// stays stale, because nobody looked at the change again.
		writeFileSync(file, original);
		const restored = fixture.review.status(started.jobId);
		assert.equal(
			restored?.stale,
			true,
			"a review that was invalidated does not become current again",
		);
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});

test("a duplicate comes from a review that is current", async () => {
	const repo = repository();
	const fixture = makeReview({
		scope: () => taskScope(repo.revision, [
			{ id: "chunk-1", files: ["src/app.ts"] },
		]),
		sessionFamily: () => "minimax",
	});
	try {
		const file = join(repo.root, "src/app.ts");
		writeFileSync(file, "export const value = 1;\nexport const extra = 2;\n");
		writeFileSync(fixture.codex + ".answer", codexAnswer(reviewPayload()), "utf8");
		const first = askForChunk(fixture.review, repo.root);
		const firstRecord = await fixture.review.wait(first.jobId, 30_000);
		assert.ok(firstRecord);
		assert.equal(firstRecord.status, "completed");
		assert.equal(firstRecord.duplicateFindings, undefined);
		// The scope changes: the first review is stale and was never
		// acted on.
		writeFileSync(file, "export const value = 1;\nexport const extra = 9;\n");
		const stale = fixture.review.status(first.jobId);
		assert.equal(stale?.stale, true);
		// The same finding in a new review is a new issue: the finding
		// of the stale review was never confirmed.
		writeFileSync(fixture.codex + ".answer", codexAnswer(reviewPayload()), "utf8");
		const second = askForChunk(fixture.review, repo.root);
		const secondRecord = await fixture.review.wait(second.jobId, 30_000);
		assert.ok(secondRecord);
		assert.equal(secondRecord.status, "completed");
		assert.deepEqual(
			secondRecord.duplicateFindings,
			["F1"],
			"a finding that was reported before is one issue, even when the review that named it is not current any more",
		);
		assert.equal(
			secondRecord.duplicateSources?.[0]?.stale,
			true,
			"the source of the duplicate says that its review is not current",
		);
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});

test("a switch of the model while the reviewer runs records the family that asked", async () => {
	const repo = repository();
	let family = "minimax";
	const fixture = makeReview({
		scope: () => taskScope(repo.revision, [
			{ id: "chunk-1", files: ["src/app.ts"] },
		]),
		sessionFamily: () => family,
	});
	try {
		writeFileSync(
			join(repo.root, "src/app.ts"),
			"export const value = 1;\nexport const extra = 2;\n",
		);
		writeFileSync(fixture.codex + ".answer", codexAnswer(reviewPayload()), "utf8");
		const started = askForChunk(fixture.review, repo.root);
		// The session switched its model while the reviewer runs.
		family = "anthropic";
		const record = await fixture.review.wait(started.jobId, 30_000);
		assert.ok(record);
		assert.equal(record.status, "completed");
		assert.deepEqual(
			fixture.authors.taskFamilies("task-under-test"),
			["minimax"],
			"the family that asked is the family of the task",
		);
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});

test("a review of the whole task is stale when the task grew and the session moved on", async () => {
	const repo = repository();
	let current = taskScope(repo.revision, []);
	const fixture = makeReview({
		scope: () => current,
		sessionFamily: () => "minimax",
	});
	try {
		writeFileSync(
			join(repo.root, "src/app.ts"),
			"export const value = 1;\nexport const extra = 2;\n",
		);
		writeFileSync(fixture.codex + ".answer", codexAnswer(reviewPayload()), "utf8");
		const started = fixture.review.start({
			target: "codex",
			scope: "task-diff",
			requirements: "the task adds a value",
			workspace: repo.root,
			sender: SENDER,
		});
		const record = await fixture.review.wait(started.jobId, 30_000);
		assert.ok(record);
		assert.equal(record.status, "completed");
		assert.equal(record.stale, false);
		// The task changed another file and the session moved on to
		// another task: the review of the smaller scope is not a review
		// of the bigger one.
		writeFileSync(
			join(repo.root, "src/other.ts"),
			"export const other = 1;\nexport const more = 2;\n",
		);
		current = { ...taskScope(repo.revision, []), taskId: "another-task" };
		const stale = fixture.review.status(started.jobId);
		assert.equal(
			stale?.stale,
			true,
			"the scope of the task grew and the review is stale",
		);
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});

test("an edit of the scope makes the review stale", async () => {
	const repo = repository();
	const fixture = makeReview({
		scope: () => taskScope(repo.revision, [
			{ id: "chunk-1", files: ["src/app.ts"] },
		]),
		sessionFamily: () => "minimax",
	});
	try {
		writeFileSync(
			join(repo.root, "src/app.ts"),
			"export const value = 1;\nexport const extra = 2;\n",
		);
		writeFileSync(
			fixture.codex + ".answer",
			codexAnswer(reviewPayload()),
			"utf8",
		);
		const started = askForChunk(fixture.review, repo.root);
		await fixture.review.wait(started.jobId, 30_000);

		// An edit of another file keeps the review fresh: the review is
		// about the scope and not about the whole project.
		writeFileSync(
			join(repo.root, "src/other.ts"),
			"export const other = 2;\n",
		);
		assert.equal(fixture.review.status(started.jobId).stale, false);

		// An edit of the scope makes it stale.
		writeFileSync(
			join(repo.root, "src/app.ts"),
			"export const value = 1;\nexport const extra = 3;\n",
		);
		const stale = fixture.review.status(started.jobId);
		assert.equal(stale.stale, true);
		assert.match(reviewText(stale), /stale/);
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});

test("a change of the scoped index makes the review stale", async () => {
	const repo = repository();
	const fixture = makeReview({
		scope: () => taskScope(repo.revision, [
			{ id: "chunk-1", files: ["src/app.ts"] },
		]),
		sessionFamily: () => "minimax",
	});
	try {
		writeFileSync(
			join(repo.root, "src/app.ts"),
			"export const value = 1;\nexport const extra = 2;\n",
		);
		writeFileSync(
			fixture.codex + ".answer",
			codexAnswer(reviewPayload()),
			"utf8",
		);
		const started = askForChunk(fixture.review, repo.root);
		await fixture.review.wait(started.jobId, 30_000);
		assert.equal(fixture.review.status(started.jobId).stale, false);
		// The change of the scope is staged: the index holds another
		// version of the file, and the review is about the old one.
		git(repo.root, ["add", "src/app.ts"]);
		const stale = fixture.review.status(started.jobId);
		assert.equal(stale.stale, true);
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});

test("an edit of the scope while the reviewer runs makes the review stale", async () => {
	const repo = repository();
	const fixture = makeReview({
		scope: () => taskScope(repo.revision, [
			{ id: "chunk-1", files: ["src/app.ts"] },
		]),
		sessionFamily: () => "minimax",
	});
	try {
		writeFileSync(
			join(repo.root, "src/app.ts"),
			"export const value = 1;\nexport const extra = 2;\n",
		);
		writeFileSync(
			fixture.codex + ".answer",
			codexAnswer(reviewPayload()),
			"utf8",
		);
		// The reviewer waits: the change of the scope happens while it
		// reads.
		writeFileSync(fixture.codex + ".gate", "", "utf8");
		const started = askForChunk(fixture.review, repo.root);
		const ready = await waitFor(() => existsSync(fixture.codex + ".prompt"));
		assert.equal(ready, true, "the reviewer has to start");
		writeFileSync(
			join(repo.root, "src/app.ts"),
			"export const value = 1;\nexport const extra = 3;\n",
		);
		writeFileSync(fixture.codex + ".go", "", "utf8");
		const record = await fixture.review.wait(started.jobId, 30_000);
		assert.ok(record);
		assert.equal(record.status, "completed");
		assert.equal(record.stale, true);
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});

test("changed requirements make the older review of that scope stale", async () => {
	const repo = repository();
	const fixture = makeReview({
		scope: () => taskScope(repo.revision, [
			{ id: "chunk-1", files: ["src/app.ts"] },
		]),
		sessionFamily: () => "minimax",
	});
	try {
		writeFileSync(
			join(repo.root, "src/app.ts"),
			"export const value = 1;\nexport const extra = 2;\n",
		);
		writeFileSync(
			fixture.codex + ".answer",
			codexAnswer(reviewPayload()),
			"utf8",
		);
		const first = askForChunk(fixture.review, repo.root, {
			requirements: "the task adds a value",
		});
		const firstRecord = await fixture.review.wait(first.jobId, 30_000);
		assert.ok(firstRecord);
		assert.equal(firstRecord.stale, false);

		// The requirements of the scope change: the older review is about
		// another input now.
		const second = askForChunk(fixture.review, repo.root, {
			requirements: "the task adds a value and a test for it",
		});
		const secondRecord = await fixture.review.wait(second.jobId, 30_000);
		assert.ok(secondRecord);
		assert.equal(fixture.review.status(first.jobId).stale, true);
		assert.equal(secondRecord.stale, false);
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});

test("a worker that answers in prose is a failure with a reason", async () => {
	const repo = repository();
	const fixture = makeReview({
		scope: () => taskScope(repo.revision, [
			{ id: "chunk-1", files: ["src/app.ts"] },
		]),
		sessionFamily: () => "minimax",
	});
	try {
		writeFileSync(
			join(repo.root, "src/app.ts"),
			"export const value = 1;\nexport const extra = 2;\n",
		);
		// The worker answers in prose: there is no answer to read.
		writeFileSync(
			fixture.codex + ".answer",
			"I had a look and it looks fine to me.",
			"utf8",
		);
		const started = askForChunk(fixture.review, repo.root);
		const record = await fixture.review.wait(started.jobId, 30_000);
		assert.ok(record);
		assert.equal(record.status, "failed");
		assert.equal(record.payload, undefined);
		assert.ok(record.diagnostic.length > 0, "the failure names the reason");
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});

test("an answer that is not a review is a failure with a reason", async () => {
	const repo = repository();
	const fixture = makeReview({
		scope: () => taskScope(repo.revision, [
			{ id: "chunk-1", files: ["src/app.ts"] },
		]),
		sessionFamily: () => "minimax",
	});
	try {
		writeFileSync(
			join(repo.root, "src/app.ts"),
			"export const value = 1;\nexport const extra = 2;\n",
		);
		// The worker answers, but the answer is not a review.
		writeFileSync(
			fixture.codex + ".answer",
			codexAnswer({ summary: "it looks fine" }),
			"utf8",
		);
		const started = askForChunk(fixture.review, repo.root);
		const record = await fixture.review.wait(started.jobId, 30_000);
		assert.ok(record);
		assert.equal(record.status, "failed");
		assert.equal(record.payload, undefined);
		assert.ok(record.problems.length > 0, "the failure names the problem");
		assert.match(record.diagnostic, /not a review/);
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});

test("a review that approves with a material finding is refused", async () => {
	const repo = repository();
	const fixture = makeReview({
		scope: () => taskScope(repo.revision, [
			{ id: "chunk-1", files: ["src/app.ts"] },
		]),
		sessionFamily: () => "minimax",
	});
	try {
		writeFileSync(
			join(repo.root, "src/app.ts"),
			"export const value = 1;\nexport const extra = 2;\n",
		);
		writeFileSync(
			fixture.codex + ".answer",
			codexAnswer(
				reviewPayload({
					verdict: "approved",
					findings: [
						{
							id: "F1",
							severity: "critical",
							path: "src/app.ts",
							line: 1,
							evidence: "export const value = 1;",
							fix: "Return the value.",
						},
					],
				}),
			),
			"utf8",
		);
		const started = askForChunk(fixture.review, repo.root);
		const record = await fixture.review.wait(started.jobId, 30_000);
		assert.ok(record);
		assert.equal(record.status, "failed");
		assert.ok(record.problems.length > 0);
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});

test("a reviewer that is not on the machine is a refusal, not a job", async () => {
	const repo = repository();
	const fixture = makeReview({
		scope: () => taskScope(repo.revision, [
			{ id: "chunk-1", files: ["src/app.ts"] },
		]),
		sessionFamily: () => "minimax",
	});
	try {
		writeFileSync(
			join(repo.root, "src/app.ts"),
			"export const value = 1;\nexport const extra = 2;\n",
		);
		// The machine has no Claude Code.
		const consult = new AgentCommunicationRuntime({
			store: new JobStore(fixture.home.dir),
			env: { ...process.env, CLAUDE_BIN: join(fixture.clis.dir, "missing") },
			stagingRoot: join(fixture.home.dir, "staging"),
		});
		const review = new ReviewRuntime({
			consult,
			store: fixture.store,
			authors: fixture.authors,
			scope: () => taskScope(repo.revision, [
				{ id: "chunk-1", files: ["src/app.ts"] },
			]),
			sessionFamily: () => "minimax",
		});
		const started = review.start({
			target: "claude",
			scope: "chunk",
			requirements: "the task adds a value",
			workspace: repo.root,
			sender: SENDER,
		});
		assert.equal(started.status, "refused");
		assert.equal(started.jobId, "");
		assert.ok(started.diagnostic.length > 0);
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});

test("a reviewer that runs out of time is a timeout", async () => {
	const repo = repository();
	const fixture = makeReview({
		scope: () => taskScope(repo.revision, [
			{ id: "chunk-1", files: ["src/app.ts"] },
		]),
		sessionFamily: () => "minimax",
		timeoutMs: 1_000,
	});
	try {
		writeFileSync(
			join(repo.root, "src/app.ts"),
			"export const value = 1;\nexport const extra = 2;\n",
		);
		// The worker never answers.
		writeFileSync(fixture.codex + ".hang", "", "utf8");
		const started = askForChunk(fixture.review, repo.root, {
			timeoutMs: 1_000,
			question: "does the change of src/app.ts keep the value of the module?",
		});
		const record = await fixture.review.wait(started.jobId, 30_000);
		assert.ok(record);
		assert.equal(record.status, "timed-out");
		assert.equal(record.payload, undefined);
		// A timeout leaves the review open: the input did not change, so the
		// record is not stale, and the scope that is still open is named.
		assert.equal(record.stale, false);
		assert.deepEqual(record.outstandingFiles, ["src/app.ts"]);
		assert.equal(record.question, "does the change of src/app.ts keep the value of the module?");
		// The agent is told that the review stays open and what is left.
		const text = reviewText(record);
		assert.match(text, /the review stays open/);
		assert.match(text, /src\/app\.ts/);
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});

test("a review that ran out of time leaves the scope another review of the slice covered alone", async () => {
	const repo = repository();
	const fixture = makeReview({
		scope: () => taskScope(repo.revision, [
			{ id: "chunk-1", files: ["src/app.ts"] },
		]),
		sessionFamily: () => "minimax",
		timeoutMs: 1_000,
	});
	try {
		writeFileSync(
			join(repo.root, "src/app.ts"),
			"export const value = 1;\nexport const extra = 2;\n",
		);
		// The first review of the slice answers and finds nothing.
		writeFileSync(
			fixture.codex + ".answer",
			codexAnswer(reviewPayload({ verdict: "approved", findings: [] })),
			"utf8",
		);
		const first = askForChunk(fixture.review, repo.root);
		const firstRecord = await fixture.review.wait(first.jobId, 30_000);
		assert.ok(firstRecord, "the first review has to answer");
		assert.equal(firstRecord.status, "completed");
		assert.equal(firstRecord.payload.findings.length, 0);
		// The coverage of a review is the scope it read: a file that was
		// read and found sound is covered, although it has no finding.
		assert.deepEqual(firstRecord.coveredFiles, ["src/app.ts"]);

		// The second reviewer of the same slice never answers.
		writeFileSync(fixture.codex + ".hang", "", "utf8");
		const second = askForChunk(fixture.review, repo.root, {
			timeoutMs: 1_000,
		});
		const record = await fixture.review.wait(second.jobId, 30_000);
		assert.ok(record);
		assert.equal(record.status, "timed-out");
		// The scope of the slice was covered by the review that answered:
		// the timeout leaves nothing outstanding.
		assert.deepEqual(record.outstandingFiles, []);
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});

test("a review that is stopped never answers", async () => {
	const repo = repository();
	const fixture = makeReview({
		scope: () => taskScope(repo.revision, [
			{ id: "chunk-1", files: ["src/app.ts"] },
		]),
		sessionFamily: () => "minimax",
	});
	try {
		writeFileSync(
			join(repo.root, "src/app.ts"),
			"export const value = 1;\nexport const extra = 2;\n",
		);
		writeFileSync(fixture.codex + ".hang", "", "utf8");
		const started = askForChunk(fixture.review, repo.root);
		const ready = await waitFor(() => existsSync(fixture.codex + ".prompt"));
		assert.equal(ready, true);
		assert.equal(await fixture.review.cancel(started.jobId), true);
		const record = await fixture.review.wait(started.jobId, 30_000);
		assert.ok(record);
		assert.equal(record.status, "cancelled");
		assert.equal(record.payload, undefined);
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});

test("the tool of the review shows the findings and never approves anything", async () => {
	const repo = repository();
	const fixture = makeReview({
		scope: () => taskScope(repo.revision, [
			{ id: "chunk-1", files: ["src/app.ts"] },
		]),
		sessionFamily: () => "minimax",
	});
	try {
		writeFileSync(
			join(repo.root, "src/app.ts"),
			"export const value = 1;\nexport const extra = 2;\n",
		);
		writeFileSync(
			fixture.codex + ".answer",
			codexAnswer(reviewPayload()),
			"utf8",
		);
		const tool = agentReviewTool({
			runtime: fixture.review,
			sender: () => SENDER,
			workspace: () => repo.root,
			waitMs: 30_000,
		});
		const result = await tool.execute("call-1", {
			target: "codex",
			scope: "chunk",
			requirements: "the task adds a value",
		});
		assert.equal(result.details.status, "completed");
		assert.equal(result.details.verdict, "changes_requested");
		assert.equal(result.details.independence, "independent");
		const text = result.content[0].text;
		assert.match(text, /\[REVIEW\] codex completed/);
		assert.match(text, /\[high\] src\/app\.ts:1 \(F1\)/);
		// The findings are data: the tool does not approve anything.
		assert.match(text, /never close a task and they never approve anything/);
		assert.equal(result.details.approved, undefined);
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});

test("the tool of the review tells why a review was refused", async () => {
	const repo = repository();
	const fixture = makeReview({
		scope: () => taskScope(repo.revision, [
			{ id: "chunk-1", files: ["src/app.ts"] },
		]),
		sessionFamily: () => "anthropic",
	});
	try {
		writeFileSync(
			join(repo.root, "src/app.ts"),
			"export const value = 1;\nexport const extra = 2;\n",
		);
		const tool = agentReviewTool({
			runtime: fixture.review,
			sender: () => SENDER,
			workspace: () => repo.root,
			waitMs: 30_000,
		});
		const result = await tool.execute("call-1", {
			target: "claude",
			scope: "chunk",
		});
		assert.equal(result.details.status, "refused");
		assert.match(result.content[0].text, /anthropic/);
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});

test("a review never touches the todos and never satisfies the validation", async () => {
	const repo = repository();
	const fixture = makeReview({
		scope: () => taskScope(repo.revision, [
			{ id: "chunk-1", files: ["src/app.ts"] },
		]),
		sessionFamily: () => "minimax",
	});
	try {
		writeFileSync(
			join(repo.root, "src/app.ts"),
			"export const value = 1;\nexport const extra = 2;\n",
		);
		writeFileSync(
			fixture.codex + ".answer",
			codexAnswer(reviewPayload()),
			"utf8",
		);
		const started = askForChunk(fixture.review, repo.root);
		const record = await fixture.review.wait(started.jobId, 30_000);
		assert.ok(record);

		// The runtime of a review knows nothing about the todos and
		// nothing about the ledger of the validation: the review is data.
		const source = readFileSync(
			new URL("../harness/agent-communication/review/runtime.ts", import.meta.url),
			"utf8",
		);
		assert.equal(/from ".*todo-provider/m.test(source), false);
		assert.equal(/validation-run/.test(source), false);

		// The store of a review holds the review and nothing else.
		const files = readdirSync(join(fixture.home.dir, "agent-reviews"));
		assert.deepEqual(files, [`${started.jobId}.json`]);
		const stored = JSON.parse(
			readFileSync(
				join(fixture.home.dir, "agent-reviews", `${started.jobId}.json`),
				"utf8",
			),
		);
		assert.equal(stored.approved, undefined);
		assert.equal(stored.todoId, undefined);
		assert.equal(stored.validationPassed, undefined);
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});

test("the scope of the review is the change of the task when the scope is the whole diff", async () => {
	const repo = repository();
	const fixture = makeReview({
		scope: () => taskScope(repo.revision, []),
		sessionFamily: () => "minimax",
	});
	try {
		writeFileSync(
			join(repo.root, "src/app.ts"),
			"export const value = 1;\nexport const extra = 2;\n",
		);
		writeFileSync(
			fixture.codex + ".answer",
			codexAnswer(reviewPayload()),
			"utf8",
		);
		const started = fixture.review.start({
			target: "codex",
			scope: "task-diff",
			requirements: "the task adds a value",
			workspace: repo.root,
			sender: SENDER,
		});
		assert.equal(started.status, "running");
		const record = await fixture.review.wait(started.jobId, 30_000);
		assert.ok(record);
		assert.equal(record.status, "completed");
		assert.equal(record.scopeId, "task-diff");
		assert.deepEqual(record.scopeFiles, ["src/app.ts"]);
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});


test("the files that an outside worker wrote are known to the review", async () => {
	const repo = repository();
	const fixture = makeReview({
		scope: () => taskScope(repo.revision, [
			{ id: "chunk-1", files: ["src/app.ts"] },
		]),
		sessionFamily: () => "minimax",
		unsandboxed: true,
	});
	try {
		// The worker of Codex writes the file of the chunk in the copy of
		// the workspace, and the lane applies it.
		writeFileSync(fixture.codex + ".answer", codexAnswer({ done: true }), "utf8");
		writeFileSync(fixture.codex + ".write", "src/app.ts", "utf8");
		writeFileSync(
			fixture.codex + ".content",
			"export const value = 2;\n",
			"utf8",
		);
		const outcome = await writeThroughWorker(fixture.consult, {
			workspace: repo.root,
			target: "codex",
			paths: ["src/app.ts"],
			prompt: "change the value",
			sender: SENDER,
			authors: fixture.authors,
		});
		assert.equal(outcome.status, "written");
		// The registry of the session knows who wrote the file: the file
		// is named with the workspace it was written in.
		assert.deepEqual(
			fixture.authors.authorsOf(["src/app.ts"], { workspace: repo.root }),
			["openai"],
		);
		// The same path in another workspace is another file: a write
		// there is not an authorship of this one.
		assert.deepEqual(
			fixture.authors.authorsOf(["src/app.ts"], {
				workspace: "/tmp/another-workspace",
			}),
			[],
		);
		// A review of that file by the worker of the same family is
		// refused: it would review its own work.
		const started = askForChunk(fixture.review, repo.root);
		assert.equal(started.status, "refused");
		assert.match(started.diagnostic, /openai/);
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});

test("the authorship of a delegated write belongs to its task", async () => {
	const repo = repository();
	const fixture = makeReview({
		scope: () => taskScope(repo.revision, [
			{ id: "chunk-1", files: ["src/app.ts"] },
		]),
		sessionFamily: () => "minimax",
		unsandboxed: true,
	});
	try {
		writeFileSync(fixture.codex + ".answer", codexAnswer({ done: true }), "utf8");
		writeFileSync(fixture.codex + ".write", "src/app.ts", "utf8");
		writeFileSync(
			fixture.codex + ".content",
			"export const value = 2;\n",
			"utf8",
		);
		const outcome = await writeThroughWorker(fixture.consult, {
			workspace: repo.root,
			target: "codex",
			paths: ["src/app.ts"],
			prompt: "change the value",
			sender: SENDER,
			authors: fixture.authors,
			taskId: "task-under-test",
		});
		assert.equal(outcome.status, "written");
		// The write belongs to the task that asked for it: the review of
		// that task may not go to the family of the worker.
		assert.deepEqual(
			fixture.authors.authorsOf(["src/app.ts"], {
				workspace: repo.root,
				taskId: "task-under-test",
			}),
			["openai"],
		);
		// Another task of the same workspace changed the file on its own:
		// its review may go to the same reviewer.
		assert.deepEqual(
			fixture.authors.authorsOf(["src/app.ts"], {
				workspace: repo.root,
				taskId: "another-task",
			}),
			[],
		);
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});

test("the family that asked for a review is a potential author of the task", { timeout: 60_000 }, async () => {
	const repo = repository();
	const fixture = makeReview({
		scope: () => taskScope(repo.revision, [
			{ id: "chunk-1", files: ["src/app.ts"] },
		]),
		sessionFamily: () => "minimax",
	});
	try {
		writeFileSync(
			join(repo.root, "src/app.ts"),
			"export const value = 1;\nexport const extra = 2;\n",
		);
		// The reviewer is on the machine and it cannot be started: the
		// interpreter of the file is not there. The reviewer never runs,
		// and the job says so at once instead of waiting for a worker
		// that will never answer.
		unstartableWorker(fixture.codex);
		const started = askForChunk(fixture.review, repo.root);
		const record = await fixture.review.wait(started.jobId, 30_000);
		assert.ok(record);
		assert.equal(
			record.status,
			"failed",
			"a worker that cannot be started is a failure, not a review",
		);
		assert.match(
			record.diagnostic ?? "",
			/codex could not be started/,
			"the reason names the worker that could not be started",
		);
		assert.match(
			record.diagnostic ?? "",
			/ENOENT/,
			"the reason keeps the words of the machine",
		);
		assert.ok(
			(record.diagnostic ?? "").includes(fixture.codex),
			"the reason names the binary of the worker",
		);
		assert.ok(
			(record.durationMs ?? Number.MAX_SAFE_INTEGER) < 10_000,
			"the job settles at once and not at the end of the wait",
		);
		assert.ok(
			!existsSync(fixture.codex + ".prompt"),
			"the worker never ran",
		);
		// The family of the session is a potential author of the change:
		// the session that asks for a review is very likely the session
		// that wrote the code, and a reviewer of that family may not
		// review it.
		assert.deepEqual(
			fixture.authors.taskFamilies("task-under-test"),
			["minimax"],
			"the family that asked is an author of the task",
		);
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});

test("a session that comes back knows the requirements of the scope", async () => {
	const repo = repository();
	const scope = () => taskScope(repo.revision, [
		{ id: "chunk-1", files: ["src/app.ts"] },
	]);
	const first = makeReview({ scope, sessionFamily: () => "minimax" });
	try {
		writeFileSync(
			join(repo.root, "src/app.ts"),
			"export const value = 1;\nexport const extra = 2;\n",
		);
		writeFileSync(first.codex + ".answer", codexAnswer(reviewPayload()), "utf8");
		const started = askForChunk(first.review, repo.root, {
			requirements: "the first requirements",
		});
		const record = await first.review.wait(started.jobId, 30_000);
		assert.equal(record.status, "completed");
		assert.equal(record.stale, false);
		// A session that comes back: a new runtime over the same store.
		const second = makeReview({ home: first.home, scope, sessionFamily: () => "minimax" });
		writeFileSync(second.codex + ".answer", codexAnswer(reviewPayload()), "utf8");
		const again = askForChunk(second.review, repo.root, {
			requirements: "the other requirements",
		});
		const other = await second.review.wait(again.jobId, 30_000);
		assert.equal(other.status, "completed");
		// The older review was asked with other requirements: it is stale.
		const older = second.store.read(record.jobId);
		assert.ok(older, "the older review is in the store");
		assert.equal(older.stale, true);
	} finally {
		first.cleanup();
		repo.cleanup();
	}
});

test("a refused review leaves the older review of the scope as it is", async () => {
	const repo = repository();
	const fixture = makeReview({
		scope: () => taskScope(repo.revision, [
			{ id: "chunk-1", files: ["src/app.ts"] },
		]),
		sessionFamily: () => "anthropic",
	});
	try {
		writeFileSync(
			join(repo.root, "src/app.ts"),
			"export const value = 1;\nexport const extra = 2;\n",
		);
		writeFileSync(fixture.codex + ".answer", codexAnswer(reviewPayload()), "utf8");
		const started = askForChunk(fixture.review, repo.root, {
			requirements: "the first requirements",
		});
		const record = await fixture.review.wait(started.jobId, 30_000);
		assert.equal(record.status, "completed");
		// A request with other requirements by a reviewer of the family of
		// the session is refused.
		const refused = askForChunk(fixture.review, repo.root, {
			target: "claude",
			requirements: "the other requirements",
		});
		assert.equal(refused.status, "refused");
		// The older review is still the review of its input.
		const older = fixture.store.read(record.jobId);
		assert.equal(older.stale, false);
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});

test("a scope that grows makes the review stale", async () => {
	const repo = repository();
	const fixture = makeReview({
		scope: () => taskScope(repo.revision, []),
		sessionFamily: () => "minimax",
	});
	try {
		writeFileSync(
			join(repo.root, "src/app.ts"),
			"export const value = 1;\nexport const extra = 2;\n",
		);
		writeFileSync(fixture.codex + ".answer", codexAnswer(reviewPayload()), "utf8");
		const started = fixture.review.start({
			target: "codex",
			scope: "task-diff",
			requirements: "the task adds a value",
			workspace: repo.root,
			sender: SENDER,
		});
		const record = await fixture.review.wait(started.jobId, 30_000);
		assert.equal(record.status, "completed");
		assert.equal(record.stale, false);
		// Another file of the task changes: the scope of the review grew,
		// and the review does not cover it any more.
		writeFileSync(
			join(repo.root, "src/other.ts"),
			"export const other = 2;\n",
		);
		const status = fixture.review.status(record.jobId);
		assert.equal(status.stale, true);
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});

test("the digest holds the patch that the reviewer read", async () => {
	const repo = repository();
	const scope = () => taskScope(repo.revision, [
		{ id: "chunk-1", files: ["src/app.ts"] },
	]);
	const cut = makeReview({ scope, sessionFamily: () => "minimax", patchLimit: 40 });
	const whole = makeReview({ scope, sessionFamily: () => "minimax" });
	try {
		writeFileSync(
			join(repo.root, "src/app.ts"),
			"export const value = 1;\nexport const extra = 2;\n",
		);
		writeFileSync(cut.codex + ".answer", codexAnswer(reviewPayload()), "utf8");
		writeFileSync(whole.codex + ".answer", codexAnswer(reviewPayload()), "utf8");
		const first = askForChunk(cut.review, repo.root);
		const cutRecord = await cut.review.wait(first.jobId, 30_000);
		const second = askForChunk(whole.review, repo.root);
		const wholeRecord = await whole.review.wait(second.jobId, 30_000);
		assert.equal(cutRecord.status, "completed");
		assert.equal(wholeRecord.status, "completed");
		// The patch of the first review was cut, and the record says it.
		assert.equal(cutRecord.patchTruncated, true);
		assert.equal(wholeRecord.patchTruncated, false);
		// Two patches are two inputs: the digests differ.
		assert.notEqual(cutRecord.digest, wholeRecord.digest);
		assert.ok(cutRecord.patchHash.length > 0);
	} finally {
		cut.cleanup();
		whole.cleanup();
		repo.cleanup();
	}
});

test("a review of a cut patch covers the files that were delivered", async () => {
	const repo = repository();
	const fixture = makeReview({
		scope: () => taskScope(repo.revision, [
			{ id: "chunk-1", files: ["src/app.ts", "src/other.ts"] },
		]),
		sessionFamily: () => "minimax",
		patchLimit: 300,
	});
	try {
		writeFileSync(
			join(repo.root, "src/app.ts"),
			"export const value = 1;\nexport const extra = 2;\n",
		);
		writeFileSync(
			join(repo.root, "src/other.ts"),
			"export const other = 1;\nexport const more = 2;\n",
		);
		// The reviewer names a finding about the file whose patch was
		// cut away: it read that change, so the finding is not refused.
		const first = reviewPayload({
			findings: [
				{
					id: "issue-1",
					severity: "high",
					path: "src/app.ts",
					line: 1,
					evidence: "export const value = 1;",
					fix: "Return the value that the caller asked for.",
				},
			],
		});
		writeFileSync(fixture.codex + ".answer", codexAnswer(first), "utf8");
		const started = askForChunk(fixture.review, repo.root);
		const record = await fixture.review.wait(started.jobId, 30_000);
		assert.equal(record.status, "completed");
		assert.equal(record.patchTruncated, true);
		// The file whose patch was not delivered is named.
		assert.deepEqual(record.undeliveredFiles, ["src/other.ts"]);
		// The prompt says that the change of that file was not reviewed.
		const prompt = readFileSync(fixture.codex + ".prompt", "utf8");
		assert.match(prompt, /src\/other\.ts/);
		assert.match(prompt, /was not in the patch/);
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});

test("a finding about a file that was not delivered is kept out of the review", async () => {
	const repo = repository();
	const fixture = makeReview({
		scope: () => taskScope(repo.revision, [
			{ id: "chunk-1", files: ["src/app.ts", "src/other.ts"] },
		]),
		sessionFamily: () => "minimax",
		patchLimit: 300,
	});
	try {
		writeFileSync(
			join(repo.root, "src/app.ts"),
			"export const value = 1;\nexport const extra = 2;\n",
		);
		writeFileSync(
			join(repo.root, "src/other.ts"),
			"export const other = 1;\nexport const more = 2;\n",
		);
		// The reviewer names a finding about a file whose patch it never
		// read: the finding is refused.
		const payload = reviewPayload({
			findings: [
				{
					id: "issue-1",
					severity: "high",
					path: "src/other.ts",
					line: 1,
					evidence: "export const other = 1;",
					fix: "Return the other that the caller asked for.",
				},
			],
		});
		writeFileSync(fixture.codex + ".answer", codexAnswer(payload), "utf8");
		const started = askForChunk(fixture.review, repo.root);
		const record = await fixture.review.wait(started.jobId, 30_000);
		// The finding is about a change the reviewer did not read: it is
		// kept out of the review and named, so that Pi may check it.
		assert.equal(record.status, "completed");
		assert.equal(record.payload.findings.length, 0);
		assert.equal(record.droppedFindings.length, 1);
		assert.equal(record.droppedFindings[0].id, "issue-1");
		assert.equal(record.droppedFindings[0].path, "src/other.ts");
		assert.equal(
			record.droppedFindings[0].evidence,
			"export const other = 1;",
			"the dropped finding keeps its evidence, so Pi may check it",
		);
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});

test("the family of the session is remembered for the task", async () => {
	const repo = repository();
	let family = "openai";
	const fixture = makeReview({
		scope: () => taskScope(repo.revision, [
			{ id: "chunk-1", files: ["src/app.ts"] },
		]),
		sessionFamily: () => family,
	});
	try {
		writeFileSync(
			join(repo.root, "src/app.ts"),
			"export const value = 1;\nexport const extra = 2;\n",
		);
		writeFileSync(fixture.claude + ".answer", claudeAnswer(reviewPayload()), "utf8");
		// A session of the family of OpenAI asks Claude Code: the two
		// families are apart, so the review runs.
		const started = askForChunk(fixture.review, repo.root, { target: "claude" });
		const record = await fixture.review.wait(started.jobId, 30_000);
		assert.equal(record.status, "completed");
		assert.deepEqual(record.authors, ["openai"]);
		// The session switches its model: the family that wrote the code
		// is still known, so Codex may not review the change.
		family = "anthropic";
		const refused = askForChunk(fixture.review, repo.root, { target: "codex" });
		assert.equal(refused.status, "refused");
		assert.match(refused.diagnostic, /openai/);
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});

test("a finding of the whole task is one issue after a review of a chunk", async () => {
	const repo = repository();
	const fixture = makeReview({
		scope: () => taskScope(repo.revision, [
			{ id: "chunk-1", files: ["src/app.ts"] },
		]),
		sessionFamily: () => "minimax",
	});
	try {
		writeFileSync(
			join(repo.root, "src/app.ts"),
			"export const value = 1;\nexport const extra = 2;\n",
		);
		writeFileSync(fixture.codex + ".answer", codexAnswer(reviewPayload()), "utf8");
		const first = askForChunk(fixture.review, repo.root);
		const chunkRecord = await fixture.review.wait(first.jobId, 30_000);
		assert.equal(chunkRecord.status, "completed");
		assert.equal(chunkRecord.duplicateFindings, undefined);
		// The review of the whole task finds the same defect.
		const second = fixture.review.start({
			target: "codex",
			scope: "task-diff",
			requirements: "the task adds a value",
			workspace: repo.root,
			sender: SENDER,
		});
		const taskRecord = await fixture.review.wait(second.jobId, 30_000);
		assert.equal(taskRecord.status, "completed");
		assert.deepEqual(taskRecord.duplicateFindings, ["F1"]);
		assert.equal(taskRecord.duplicateSource, chunkRecord.jobId);
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});

test("the status of the job of a review is the status of the record", async () => {
	const repo = repository();
	const fixture = makeReview({
		scope: () => taskScope(repo.revision, [
			{ id: "chunk-1", files: ["src/app.ts"] },
		]),
		sessionFamily: () => "minimax",
	});
	try {
		writeFileSync(
			join(repo.root, "src/app.ts"),
			"export const value = 1;\nexport const extra = 2;\n",
		);
		// The worker answers, but the answer is not a review.
		writeFileSync(fixture.codex + ".answer", codexAnswer({ hello: "world" }), "utf8");
		const started = askForChunk(fixture.review, repo.root);
		const record = await fixture.review.wait(started.jobId, 30_000);
		assert.equal(record.status, "failed");
		// The tool of the status of the job shows the same truth.
		const tool = agentJobStatusTool({
			runtime: fixture.consult,
			review: { status: (jobId) => fixture.review.status(jobId) },
		});
		const status = await tool.execute("call-1", { jobId: started.jobId });
		assert.equal(status.details.status, "failed");
		assert.match(status.content[0].text, /failed/);
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});


test("a chunk that the task dropped makes the review stale", async () => {
	const repo = repository();
	let chunks = [{ id: "chunk-1", files: ["src/app.ts"] }];
	const fixture = makeReview({
		scope: () => taskScope(repo.revision, chunks),
		sessionFamily: () => "minimax",
	});
	try {
		writeFileSync(
			join(repo.root, "src/app.ts"),
			"export const value = 1;\nexport const extra = 2;\n",
		);
		writeFileSync(fixture.codex + ".answer", codexAnswer(reviewPayload()), "utf8");
		const started = askForChunk(fixture.review, repo.root);
		const record = await fixture.review.wait(started.jobId, 30_000);
		assert.equal(record.status, "completed");
		assert.equal(record.stale, false);
		// The task drops the chunk: the scope of the review is not there
		// any more, so the review is not current.
		chunks = [];
		const status = fixture.review.status(record.jobId);
		assert.equal(status.stale, true);
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});

test("a file that was absent when the task started is an addition of the task", async () => {
	const repo = repository();
	const fixture = makeReview({
		scope: () => ({
			taskId: "task-under-test",
			startRevision: repo.revision,
			// The workflow marks a file that was absent when the task
			// started with the marker "absent".
			baselineFiles: { "src/app.ts": "absent" },
			chunks: [{ id: "chunk-1", files: ["src/app.ts"] }],
		}),
		sessionFamily: () => "minimax",
	});
	try {
		writeFileSync(
			join(repo.root, "src/app.ts"),
			"export const value = 1;\nexport const extra = 2;\n",
		);
		writeFileSync(fixture.codex + ".answer", codexAnswer(reviewPayload()), "utf8");
		const started = askForChunk(fixture.review, repo.root);
		const record = await fixture.review.wait(started.jobId, 30_000);
		assert.equal(record.status, "completed");
		// The manifest of the change names the file as an addition of the
		// task, and not as a change of a file that was there.
		const prompt = readFileSync(fixture.codex + ".prompt", "utf8");
		assert.match(prompt, /src\/app\.ts added \+/);
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});

test("the deletion of a file that was dirty at the task start shows the change of the task", async () => {
	const repo = repository();
	// The file was already changed when the task started: the workflow
	// keeps the blob of that state.
	writeFileSync(
		join(repo.root, "src/app.ts"),
		"export const value = 1;\nexport const dirty = 2;\n",
	);
	const blob = git(repo.root, ["hash-object", "-w", "--", "src/app.ts"]).trim();
	const fixture = makeReview({
		scope: () => ({
			taskId: "task-under-test",
			startRevision: repo.revision,
			baselineFiles: { "src/app.ts": blob },
			chunks: [{ id: "chunk-1", files: ["src/app.ts"] }],
		}),
		sessionFamily: () => "minimax",
	});
	try {
		// The task deletes the file.
		rmSync(join(repo.root, "src/app.ts"), { force: true });
		writeFileSync(fixture.codex + ".answer", codexAnswer(reviewPayload()), "utf8");
		const started = askForChunk(fixture.review, repo.root);
		const record = await fixture.review.wait(started.jobId, 30_000);
		assert.equal(record.status, "completed");
		// The patch shows the deletion of the state the task started
		// from, and not the deletion of the committed revision.
		const prompt = readFileSync(fixture.codex + ".prompt", "utf8");
		assert.match(prompt, /--- a\/src\/app\.ts/);
		assert.match(prompt, /\+\+\+ \/dev\/null/);
		assert.match(prompt, /export const dirty = 2;/);
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});

test("the source of a duplicate is checked again before it is named", async () => {
	const repo = repository();
	const fixture = makeReview({
		scope: () => taskScope(repo.revision, [
			{ id: "chunk-1", files: ["src/app.ts"] },
		]),
		sessionFamily: () => "minimax",
	});
	try {
		writeFileSync(
			join(repo.root, "src/app.ts"),
			"export const value = 1;\nexport const extra = 2;\n",
		);
		const first = reviewPayload({
			findings: [
				{
					id: "issue-7",
					severity: "high",
					path: "src/app.ts",
					line: 1,
					evidence: "export const value = 1;",
					fix: "Return the value that the caller asked for.",
				},
			],
		});
		writeFileSync(fixture.codex + ".answer", codexAnswer(first), "utf8");
		const started = askForChunk(fixture.review, repo.root);
		const chunkRecord = await fixture.review.wait(started.jobId, 30_000);
		assert.equal(chunkRecord.status, "completed");
		// The user changes the file after the first review: the input of
		// that review is gone.
		writeFileSync(
			join(repo.root, "src/app.ts"),
			"export const value = 1;\nexport const extra = 2;\nexport const third = 3;\n",
		);
		// The second review asks again, and nobody asked about the first
		// one in between.
		writeFileSync(fixture.codex + ".answer", codexAnswer(reviewPayload()), "utf8");
		const second = fixture.review.start({
			target: "codex",
			scope: "task-diff",
			requirements: "the task adds a value",
			workspace: repo.root,
			sender: SENDER,
		});
		const taskRecord = await fixture.review.wait(second.jobId, 30_000);
		assert.equal(taskRecord.status, "completed");
		assert.deepEqual(taskRecord.duplicateFindings, ["F1"]);
		assert.equal(taskRecord.duplicateSources.length, 1);
		assert.equal(taskRecord.duplicateSources[0].jobId, chunkRecord.jobId);
		assert.equal(
			taskRecord.duplicateSources[0].stale,
			true,
			"the source of a duplicate says that its review is not current any more",
		);
		// The check is written to the store: the review itself is stale.
		const stored = fixture.review.status(chunkRecord.jobId);
		assert.equal(stored?.stale, true);
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});

test("the source of a duplicate names the review whose finding matched", async () => {
	const repo = repository();
	const fixture = makeReview({
		scope: () => taskScope(repo.revision, [
			{ id: "chunk-1", files: ["src/app.ts"] },
		]),
		sessionFamily: () => "minimax",
	});
	try {
		writeFileSync(
			join(repo.root, "src/app.ts"),
			"export const value = 1;\nexport const extra = 2;\n",
		);
		// The first review names its finding in its own way.
		const first = reviewPayload({
			findings: [
				{
					id: "issue-7",
					severity: "high",
					path: "src/app.ts",
					line: 1,
					evidence: "export const value = 1;",
					fix: "Return the value that the caller asked for.",
				},
			],
		});
		writeFileSync(fixture.codex + ".answer", codexAnswer(first), "utf8");
		const started = askForChunk(fixture.review, repo.root);
		const chunkRecord = await fixture.review.wait(started.jobId, 30_000);
		assert.equal(chunkRecord.status, "completed");
		// The second review finds the same defect with another id.
		writeFileSync(fixture.codex + ".answer", codexAnswer(reviewPayload()), "utf8");
		const second = fixture.review.start({
			target: "codex",
			scope: "task-diff",
			requirements: "the task adds a value",
			workspace: repo.root,
			sender: SENDER,
		});
		const taskRecord = await fixture.review.wait(second.jobId, 30_000);
		assert.equal(taskRecord.status, "completed");
		assert.deepEqual(taskRecord.duplicateFindings, ["F1"]);
		// The source is the review that really named the defect.
		assert.equal(taskRecord.duplicateSource, chunkRecord.jobId);
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});

test("a reviewer that runs past the timeout of the request is a failure, not a running review", async () => {
	const repo = repository();
	const fixture = makeReview({
		scope: () => taskScope(repo.revision, [
			{ id: "chunk-1", files: ["src/app.ts"] },
		]),
		sessionFamily: () => "minimax",
	});
	try {
		writeFileSync(
			join(repo.root, "src/app.ts"),
			"export const value = 1;\nexport const extra = 2;\n",
		);
		writeFileSync(fixture.codex + ".hang", "", "utf8");
		const started = askForChunk(fixture.review, repo.root, { timeoutMs: 1_000 });
		const record = await fixture.review.wait(started.jobId, 30_000);
		assert.ok(record, "the review has to answer");
		// The timeout of the request is the timeout of the worker: the
		// review ends with the timeout of the consultation and not with
		// the default timeout of the runtime.
		assert.equal(record.status, "timed-out");
		assert.ok(
			record.finishedAt - record.startedAt < 20_000,
			"the review has to end with the timeout of the request",
		);
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});


test("a staged change that the working directory does not have any more is in the review", async () => {
	const repo = repository();
	const fixture = makeReview({
		scope: () => taskScope(repo.revision, [
			{ id: "chunk-1", files: ["src/app.ts"] },
		]),
		sessionFamily: () => "minimax",
	});
	try {
		// The task stages a change and puts the working directory back.
		writeFileSync(join(repo.root, "src/app.ts"), "export const value = 2;\n");
		git(repo.root, ["add", "src/app.ts"]);
		writeFileSync(join(repo.root, "src/app.ts"), "export const value = 1;\n");
		writeFileSync(fixture.codex + ".answer", codexAnswer(reviewPayload()), "utf8");
		const started = askForChunk(fixture.review, repo.root);
		const record = await fixture.review.wait(started.jobId, 30_000);
		assert.equal(record.status, "completed");
		// The staged change is part of the input of the reviewer.
		const prompt = readFileSync(fixture.codex + ".prompt", "utf8");
		assert.match(prompt, /export const value = 2;/);
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});

test("a baseline that the task took again makes the review stale", async () => {
	const repo = repository();
	let baselineFiles = {};
	const fixture = makeReview({
		scope: () => ({
			taskId: "task-under-test",
			startRevision: repo.revision,
			baselineFiles,
			chunks: [{ id: "chunk-1", files: ["src/app.ts"] }],
		}),
		sessionFamily: () => "minimax",
	});
	try {
		writeFileSync(
			join(repo.root, "src/app.ts"),
			"export const value = 1;\nexport const extra = 2;\n",
		);
		writeFileSync(fixture.codex + ".answer", codexAnswer(reviewPayload()), "utf8");
		const started = askForChunk(fixture.review, repo.root);
		const record = await fixture.review.wait(started.jobId, 30_000);
		assert.equal(record.status, "completed");
		assert.equal(record.stale, false);
		// The task takes the snapshot of the file again: the input of the
		// review is another one, even when the revision, the scope and
		// the working directory are the same.
		baselineFiles = {
			"src/app.ts": git(repo.root, [
				"hash-object",
				"src/app.ts",
			]).trim(),
		};
		const status = fixture.review.status(record.jobId);
		assert.equal(status.stale, true);
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});


test("a baseline with the same number of lines is another input", async () => {
	const repo = repository();
	let baselineFiles = {
		"src/app.ts": git(repo.root, ["hash-object", "src/app.ts"]).trim(),
	};
	const fixture = makeReview({
		scope: () => ({
			taskId: "task-under-test",
			startRevision: repo.revision,
			baselineFiles,
			chunks: [{ id: "chunk-1", files: ["src/app.ts"] }],
		}),
		sessionFamily: () => "minimax",
	});
	try {
		writeFileSync(
			join(repo.root, "src/app.ts"),
			"export const value = 1;\nexport const extra = 2;\n",
		);
		writeFileSync(fixture.codex + ".answer", codexAnswer(reviewPayload()), "utf8");
		const started = askForChunk(fixture.review, repo.root);
		const record = await fixture.review.wait(started.jobId, 30_000);
		assert.equal(record.status, "completed");
		assert.equal(record.stale, false);
		// The task takes the snapshot of the file again, with the same
		// number of lines: the input of the review is another one.
		writeFileSync(join(repo.root, "src/app.ts"), "export const value = 3;\n");
		baselineFiles = {
			"src/app.ts": git(repo.root, ["hash-object", "src/app.ts"]).trim(),
		};
		writeFileSync(
			join(repo.root, "src/app.ts"),
			"export const value = 1;\nexport const extra = 2;\n",
		);
		const status = fixture.review.status(record.jobId);
		assert.equal(status.stale, true);
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});

test("a file that the task deleted from the index is in the review", async () => {
	const repo = repository();
	const fixture = makeReview({
		scope: () => taskScope(repo.revision, [
			{ id: "chunk-1", files: ["src/app.ts"] },
		]),
		sessionFamily: () => "minimax",
	});
	try {
		// The task removes the file from the index and keeps it in the
		// working directory.
		git(repo.root, ["rm", "--cached", "-q", "src/app.ts"]);
		writeFileSync(fixture.codex + ".answer", codexAnswer(reviewPayload()), "utf8");
		const started = askForChunk(fixture.review, repo.root);
		const record = await fixture.review.wait(started.jobId, 30_000);
		assert.equal(record.status, "completed");
		const prompt = readFileSync(fixture.codex + ".prompt", "utf8");
		assert.match(prompt, /src\/app\.ts/);
		assert.match(prompt, /\+\+\+ \/dev\/null/);
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});

test("a change of the mode is a change of the file", async () => {
	const repo = repository();
	const fixture = makeReview({
		scope: () => taskScope(repo.revision, [
			{ id: "chunk-1", files: ["src/app.ts"] },
		]),
		sessionFamily: () => "minimax",
	});
	try {
		// The task makes the file executable and stages it: the content
		// is the same and the file is another file.
		git(repo.root, ["update-index", "--chmod=+x", "src/app.ts"]);
		writeFileSync(fixture.codex + ".answer", codexAnswer(reviewPayload()), "utf8");
		const started = askForChunk(fixture.review, repo.root);
		const record = await fixture.review.wait(started.jobId, 30_000);
		assert.equal(record.status, "completed");
		const prompt = readFileSync(fixture.codex + ".prompt", "utf8");
		assert.match(prompt, /the mode changed/);
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});


test("the authorship of another session is not lost", () => {
	const home = temporary("external-review-authors-");
	try {
		const first = new AuthorshipRegistry(home.dir);
		const second = new AuthorshipRegistry(home.dir);
		// Two sessions of the same machine know the authorship of their
		// own work, and the registry of the file holds both.
		first.note("openai", ["src/app.ts"], { workspace: "/tmp/workspace" });
		second.note("anthropic", ["src/other.ts"], { workspace: "/tmp/workspace" });
		// The first session read the registry before the second session
		// wrote it: its write does not lose the entry of the other.
		first.note("minimax", ["src/third.ts"], { workspace: "/tmp/workspace" });
		assert.deepEqual(
			first.authorsOf(["src/other.ts"], { workspace: "/tmp/workspace" }),
			["anthropic"],
		);
		assert.deepEqual(
			first.authorsOf(["src/app.ts"], { workspace: "/tmp/workspace" }),
			["openai"],
		);
	} finally {
		home.cleanup();
	}
});


test("a file that the task staged and took back is in the review", async () => {
	const repo = repository();
	const fixture = makeReview({
		scope: () => taskScope(repo.revision, [
			{ id: "chunk-1", files: ["src/new.ts"] },
		]),
		sessionFamily: () => "minimax",
	});
	try {
		// The task stages a new file and takes the working directory copy
		// back: the staged addition is a change of the task.
		writeFileSync(join(repo.root, "src/new.ts"), "export const added = 1;\n");
		git(repo.root, ["add", "src/new.ts"]);
		rmSync(join(repo.root, "src/new.ts"), { force: true });
		writeFileSync(
			fixture.codex + ".answer",
			codexAnswer(
				reviewPayload({
					coverage: ["src/new.ts"],
					findings: [
						{
							id: "F1",
							severity: "high",
							path: "src/new.ts",
							line: 1,
							evidence: "export const added = 1;",
							fix: "Keep the file that the task staged.",
						},
					],
				}),
			),
			"utf8",
		);
		const started = askForChunk(fixture.review, repo.root);
		const record = await fixture.review.wait(started.jobId, 30_000);
		assert.equal(
			record.status,
			"completed",
			record.diagnostic ?? JSON.stringify(record.problems),
		);
		const prompt = readFileSync(fixture.codex + ".prompt", "utf8");
		assert.match(prompt, /export const added = 1;/);
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});

test("a file that became executable in the working directory is in the review", async () => {
	const repo = repository();
	const fixture = makeReview({
		scope: () => taskScope(repo.revision, [
			{ id: "chunk-1", files: ["src/app.ts"] },
		]),
		sessionFamily: () => "minimax",
	});
	try {
		// The task makes the file executable without staging it: the
		// content is the same and the file is another file.
		chmodSync(join(repo.root, "src/app.ts"), 0o755);
		writeFileSync(fixture.codex + ".answer", codexAnswer(reviewPayload()), "utf8");
		const started = askForChunk(fixture.review, repo.root);
		const record = await fixture.review.wait(started.jobId, 30_000);
		assert.equal(record.status, "completed");
		const prompt = readFileSync(fixture.codex + ".prompt", "utf8");
		assert.match(prompt, /the mode changed/);
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});

test("the spaces at the end of a line are part of the change", async () => {
	const repo = repository();
	const fixture = makeReview({
		scope: () => taskScope(repo.revision, [
			{ id: "chunk-1", files: ["src/app.ts"] },
		]),
		sessionFamily: () => "minimax",
	});
	try {
		writeFileSync(join(repo.root, "src/app.ts"), "export const value = 1;  \n");
		writeFileSync(fixture.codex + ".answer", codexAnswer(reviewPayload()), "utf8");
		const started = askForChunk(fixture.review, repo.root);
		const record = await fixture.review.wait(started.jobId, 30_000);
		assert.equal(record.status, "completed");
		const prompt = readFileSync(fixture.codex + ".prompt", "utf8");
		assert.match(prompt, /export const value = 1; {2}/);
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});


test("the review of the whole task reads a change that is staged", async () => {
	const repo = repository();
	const fixture = makeReview({
		scope: () => taskScope(repo.revision, []),
		sessionFamily: () => "minimax",
	});
	try {
		// The task stages a change and puts the working directory back.
		writeFileSync(join(repo.root, "src/app.ts"), "export const value = 2;\n");
		git(repo.root, ["add", "src/app.ts"]);
		writeFileSync(join(repo.root, "src/app.ts"), "export const value = 1;\n");
		writeFileSync(fixture.codex + ".answer", codexAnswer(reviewPayload()), "utf8");
		const started = fixture.review.start({
			target: "codex",
			scope: "task-diff",
			requirements: "the task adds a value",
			workspace: repo.root,
			sender: SENDER,
		});
		const record = await fixture.review.wait(started.jobId, 30_000);
		assert.equal(record.status, "completed");
		const prompt = readFileSync(fixture.codex + ".prompt", "utf8");
		assert.match(prompt, /export const value = 2;/);
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});

test("a file of the chunk that the task took back does not make the review stale", async () => {
	const repo = repository();
	const fixture = makeReview({
		scope: () => taskScope(repo.revision, [
			{ id: "chunk-1", files: ["src/app.ts", "src/other.ts"] },
		]),
		sessionFamily: () => "minimax",
	});
	try {
		writeFileSync(
			join(repo.root, "src/app.ts"),
			"export const value = 1;\nexport const extra = 2;\n",
		);
		writeFileSync(fixture.codex + ".answer", codexAnswer(reviewPayload()), "utf8");
		const started = askForChunk(fixture.review, repo.root);
		const record = await fixture.review.wait(started.jobId, 30_000);
		assert.equal(record.status, "completed");
		// The scope of the review is the chunk of the task: a file of the
		// chunk that the task took back does not change the scope.
		assert.equal(record.stale, false);
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});

test("a file that was already changed is not shown as a staged change", async () => {
	const repo = repository();
	// The file was already changed when the task started: the workflow
	// keeps the blob of that state.
	writeFileSync(
		join(repo.root, "src/app.ts"),
		"export const value = 1;\nexport const dirty = 2;\n",
	);
	const blob = git(repo.root, ["hash-object", "src/app.ts"]).trim();
	const fixture = makeReview({
		scope: () => ({
			taskId: "task-under-test",
			startRevision: repo.revision,
			baselineFiles: { "src/app.ts": blob },
			chunks: [{ id: "chunk-1", files: ["src/app.ts"] }],
		}),
		sessionFamily: () => "minimax",
	});
	try {
		// The task changes the file and stages nothing: the index never
		// moved and there is no staged change.
		writeFileSync(
			join(repo.root, "src/app.ts"),
			"export const value = 1;\nexport const dirty = 2;\nexport const extra = 3;\n",
		);
		writeFileSync(fixture.codex + ".answer", codexAnswer(reviewPayload()), "utf8");
		const started = askForChunk(fixture.review, repo.root);
		const record = await fixture.review.wait(started.jobId, 30_000);
		assert.equal(record.status, "completed");
		const prompt = readFileSync(fixture.codex + ".prompt", "utf8");
		assert.doesNotMatch(prompt, /staged change/);
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});

test("a file that the task staged and took back is not the whole file as an addition", async () => {
	const repo = repository();
	const fixture = makeReview({
		scope: () => taskScope(repo.revision, [
			{ id: "chunk-1", files: ["src/app.ts"] },
		]),
		sessionFamily: () => "minimax",
	});
	try {
		writeFileSync(join(repo.root, "src/app.ts"), "export const value = 2;\n");
		git(repo.root, ["add", "src/app.ts"]);
		writeFileSync(join(repo.root, "src/app.ts"), "export const value = 1;\n");
		writeFileSync(fixture.codex + ".answer", codexAnswer(reviewPayload()), "utf8");
		const started = askForChunk(fixture.review, repo.root);
		const record = await fixture.review.wait(started.jobId, 30_000);
		assert.equal(record.status, "completed");
		const prompt = readFileSync(fixture.codex + ".prompt", "utf8");
		// The file is in the index: it is not an addition of the whole
		// file.
		assert.doesNotMatch(prompt, /\+\+\+ \/dev\/null/);
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});


test("the patch the reviewer reads does not name the path of the workspace", async () => {
	const repo = repository();
	const fixture = makeReview({
		scope: () => taskScope(repo.revision, [
			{ id: "chunk-1", files: ["src/new.ts"] },
		]),
		sessionFamily: () => "minimax",
	});
	try {
		// The file is not in the index: its difference is shown against
		// the null file and the path of the workspace would be in the
		// header of the difference.
		writeFileSync(join(repo.root, "src/new.ts"), "export const added = 1;\n");
		const payload = reviewPayload();
		payload.findings[0].path = "src/new.ts";
		payload.coverage = ["src/new.ts"];
		writeFileSync(fixture.codex + ".answer", codexAnswer(payload), "utf8");
		const started = askForChunk(fixture.review, repo.root);
		const record = await fixture.review.wait(started.jobId, 30_000);
		assert.equal(record.status, "completed");
		const prompt = readFileSync(fixture.codex + ".prompt", "utf8");
		const root = repo.root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
		assert.doesNotMatch(prompt, new RegExp(root));
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});

test("a review of a scope that holds a link is not cancelled by the copy", async () => {
	const repo = repository();
	const fixture = makeReview({
		scope: () => taskScope(repo.revision, [
			{ id: "chunk-1", files: ["src/app.ts", "src/link.ts"] },
		]),
		sessionFamily: () => "minimax",
	});
	try {
		writeFileSync(
			join(repo.root, "src/app.ts"),
			"export const value = 1;\nexport const extra = 2;\n",
		);
		// The task adds a link: the copy of the workspace leaves every
		// link out, and the review is not cancelled by that.
		symlinkSync("./app.ts", join(repo.root, "src", "link.ts"));
		const payload = reviewPayload();
		payload.findings[0].path = "src/app.ts";
		payload.coverage = ["src/app.ts"];
		writeFileSync(fixture.codex + ".answer", codexAnswer(payload), "utf8");
		const started = askForChunk(fixture.review, repo.root);
		const record = await fixture.review.wait(started.jobId, 30_000);
		assert.equal(record.status, "completed");
		assert.ok(
			!record.diagnostic,
			`the review of a scope that holds a link is not cancelled: ${record.diagnostic}`,
		);
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});

test("a file that the policy of the consultation holds back does not reach the reviewer", async () => {
	const repo = repository();
	const fixture = makeReview({
		scope: () => taskScope(repo.revision, [
			{ id: "chunk-1", files: [".env", "src/app.ts"] },
		]),
		sessionFamily: () => "minimax",
	});
	try {
		// The file holds a secret of the machine: the policy of the copy
		// of the workspace holds it back.
		writeFileSync(join(repo.root, ".env"), "SECRET_TOKEN=abc123\n");
		writeFileSync(
			join(repo.root, "src/app.ts"),
			"export const value = 1;\nexport const extra = 2;\n",
		);
		const payload = reviewPayload();
		payload.findings[0].path = "src/app.ts";
		payload.coverage = ["src/app.ts"];
		writeFileSync(fixture.codex + ".answer", codexAnswer(payload), "utf8");
		const started = askForChunk(fixture.review, repo.root);
		const record = await fixture.review.wait(started.jobId, 30_000);
		assert.equal(record.status, "completed");
		const prompt = readFileSync(fixture.codex + ".prompt", "utf8");
		assert.doesNotMatch(
			prompt,
			/SECRET_TOKEN/,
			"the content of a file that the policy holds back does not reach the reviewer",
		);
		assert.match(
			prompt,
			/\.env/,
			"the review names the path that the policy held back",
		);
		assert.deepEqual(record.withheld, [".env"]);
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});

test("the write of the registry of the authorship leaves no lock behind", () => {
	const home = temporary("external-review-authors-");
	try {
		const first = new AuthorshipRegistry(home.dir);
		const second = new AuthorshipRegistry(home.dir);
		first.noteTask("task-under-test", "openai");
		second.noteTask("task-under-test", "anthropic");
		// The state of both sessions is in the file and the lock is gone.
		const state = JSON.parse(
			readFileSync(join(home.dir, "agent-authors.json"), "utf8"),
		);
		const families = state.tasks["task-under-test"] ?? [];
		assert.ok(families.includes("openai"), "the family of the first session");
		assert.ok(families.includes("anthropic"), "the family of the second session");
		assert.equal(existsSync(join(home.dir, "agent-authors.json.lock")), false);
	} finally {
		home.cleanup();
	}
});

test("the requirements of another session make the review stale", async () => {
	const repo = repository();
	const home = temporary("external-review-home-");
	const scope = () => taskScope(repo.revision, [
		{ id: "chunk-1", files: ["src/app.ts"] },
	]);
	const first = makeReview({ home, scope, sessionFamily: () => "minimax" });
	const second = makeReview({ home, scope, sessionFamily: () => "minimax" });
	try {
		writeFileSync(
			join(repo.root, "src/app.ts"),
			"export const value = 1;\nexport const extra = 2;\n",
		);
		writeFileSync(first.codex + ".answer", codexAnswer(reviewPayload()), "utf8");
		writeFileSync(second.codex + ".answer", codexAnswer(reviewPayload()), "utf8");
		const one = askForChunk(first.review, repo.root, {
			requirements: "the task adds a value",
		});
		await first.review.wait(one.jobId, 30_000);
		const two = askForChunk(second.review, repo.root, {
			requirements: "the task adds a value and a test for it",
		});
		const secondRecord = await second.review.wait(two.jobId, 30_000);
		assert.equal(secondRecord.stale, false);
		// The other session reviewed the same scope with other
		// requirements: the first review is about another input.
		assert.equal(first.review.status(one.jobId).stale, true);
	} finally {
		first.cleanup();
		second.cleanup();
		repo.cleanup();
	}
});

test("a finding about a file that the patch does not show is refused", async () => {
	const repo = repository();
	const fixture = makeReview({
		scope: () => taskScope(repo.revision, [
			{ id: "chunk-1", files: ["src/app.ts", "src/other.ts"] },
		]),
		sessionFamily: () => "minimax",
	});
	try {
		writeFileSync(join(repo.root, "src/app.ts"), "export const value = 2;\n");
		// The reviewer names a file of the chunk that the patch does not
		// show: it could not read it.
		const payload = reviewPayload();
		payload.findings[0].path = "src/other.ts";
		writeFileSync(fixture.codex + ".answer", codexAnswer(payload), "utf8");
		const started = askForChunk(fixture.review, repo.root);
		const record = await fixture.review.wait(started.jobId, 30_000);
		// The finding is not part of the review, and it is named: the
		// other findings of the review are not lost with it.
		assert.equal(record.status, "completed");
		assert.equal(record.payload.findings.length, 0);
		assert.deepEqual(record.refusedFindings, [
			{ id: "F1", path: "src/other.ts" },
		]);
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});

test("a patch that changed without a change of the files makes the review stale", async () => {
	const repo = repository();
	const lines = [];
	for (let index = 0; index < 20; index++) {
		lines.push(`export const line${index} = ${index};`);
	}
	writeFileSync(join(repo.root, "src/app.ts"), `${lines.join("\n")}\n`);
	git(repo.root, ["add", "-A"]);
	git(repo.root, ["commit", "-q", "-m", "a longer file"]);
	const revision = git(repo.root, ["rev-parse", "HEAD"]).trim();
	const fixture = makeReview({
		scope: () => taskScope(revision, [
			{ id: "chunk-1", files: ["src/app.ts"] },
		]),
		sessionFamily: () => "minimax",
	});
	try {
		// The task changes a line in the middle of the file: the context
		// of the difference is part of the patch.
		const changed = [...lines];
		changed[10] = "export const line10 = 99;";
		writeFileSync(join(repo.root, "src/app.ts"), `${changed.join("\n")}\n`);
		writeFileSync(fixture.codex + ".answer", codexAnswer(reviewPayload()), "utf8");
		const started = askForChunk(fixture.review, repo.root);
		const record = await fixture.review.wait(started.jobId, 30_000);
		assert.equal(record.stale, false);
		// The context of the difference changes: the patch is another
		// text and the files are the same.
		git(repo.root, ["config", "diff.context", "5"]);
		assert.equal(fixture.review.status(started.jobId).stale, true);
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});

test("the staged part of the patch says what it is", async () => {
	const repo = repository();
	const fixture = makeReview({
		scope: () => taskScope(repo.revision, [
			{ id: "chunk-1", files: ["src/app.ts"] },
		]),
		sessionFamily: () => "minimax",
	});
	try {
		writeFileSync(join(repo.root, "src/app.ts"), "export const value = 2;\n");
		git(repo.root, ["add", "src/app.ts"]);
		writeFileSync(join(repo.root, "src/app.ts"), "export const value = 1;\n");
		writeFileSync(fixture.codex + ".answer", codexAnswer(reviewPayload()), "utf8");
		const started = askForChunk(fixture.review, repo.root);
		const record = await fixture.review.wait(started.jobId, 30_000);
		assert.equal(record.status, "completed");
		const prompt = readFileSync(fixture.codex + ".prompt", "utf8");
		assert.match(prompt, /the index against the revision the task started at/);
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});


test("a review of a cut patch is a review of a part of the change", async () => {
	const repo = repository();
	const fixture = makeReview({
		scope: () => taskScope(repo.revision, [
			{ id: "chunk-1", files: ["src/app.ts"] },
		]),
		sessionFamily: () => "minimax",
		patchLimit: 120,
	});
	try {
		writeFileSync(
			join(repo.root, "src/app.ts"),
			"export const value = 1;\nexport const extra = 2;\n",
		);
		writeFileSync(fixture.codex + ".answer", codexAnswer(reviewPayload()), "utf8");
		const started = askForChunk(fixture.review, repo.root);
		const record = await fixture.review.wait(started.jobId, 30_000);
		assert.equal(record.status, "completed");
		// The patch was cut: the review says that it covered a part of
		// the change and it does not send the reviewer to a copy for the
		// rest.
		assert.equal(record.patchTruncated, true);
		const prompt = readFileSync(fixture.codex + ".prompt", "utf8");
		assert.match(prompt, /this review covers a part of the change/);
		// The input is rebuilt with the limit of the record: a review
		// that did not change is not stale.
		assert.equal(fixture.review.status(started.jobId).stale, false);
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});

test("a refused request does not persist the family of the session", async () => {
	const repo = repository();
	const fixture = makeReview({
		scope: () => taskScope(repo.revision, [
			{ id: "chunk-1", files: ["src/app.ts"] },
		]),
		// The session of the request belongs to the family of the
		// reviewer: the request is refused.
		sessionFamily: () => "openai",
	});
	try {
		writeFileSync(join(repo.root, "src/app.ts"), "export const value = 2;\n");
		const started = askForChunk(fixture.review, repo.root);
		assert.equal(started.status, "refused");
		// The family of the session never wrote anything: it is not an
		// author of the task.
		const path = join(fixture.home.dir, "agent-authors.json");
		const families = existsSync(path)
			? (JSON.parse(readFileSync(path, "utf8")).tasks["task-under-test"] ?? [])
			: [];
		assert.equal(families.includes("openai"), false);
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});

test("the family of the first provider stays an author of the task when the session resumes", async () => {
	const repo = repository();
	const home = temporary("external-review-home-");
	const scope = () => taskScope(repo.revision, [
		{ id: "chunk-1", files: ["src/app.ts"] },
	]);
	// The session that starts the task runs under the model of OpenAI.
	const first = makeReview({ home, scope, sessionFamily: () => "openai" });
	// The session is resumed under another model.
	const second = makeReview({ home, scope, sessionFamily: () => "anthropic" });
	try {
		writeFileSync(
			join(repo.root, "src/app.ts"),
			"export const value = 1;\nexport const extra = 2;\n",
		);
		// The family of the first turn wrote the change of the task, and
		// it is remembered for the task before any review is asked for.
		const recorder = new SessionFamilyRecorder(() => first.authors);
		recorder.note("openai-codex", "task-under-test");
		// The fact is on the disk: another session of the machine reads
		// it, and a session that comes back reads it.
		const path = join(home.dir, "agent-authors.json");
		const persisted = JSON.parse(readFileSync(path, "utf8"));
		assert.deepEqual(
			persisted.tasks["task-under-test"],
			["openai"],
			"the family of the first turn is remembered for the task",
		);
		// The session asks for a review under another model: Codex may
		// not review the change, because the family of the first turn
		// wrote it.
		writeFileSync(second.codex + ".answer", codexAnswer(reviewPayload()), "utf8");
		const refused = askForChunk(second.review, repo.root, { target: "codex" });
		assert.equal(refused.status, "refused");
		assert.match(
			refused.diagnostic,
			/openai/,
			"the refusal names the family that wrote the change",
		);
	} finally {
		first.cleanup();
		second.cleanup();
		home.cleanup();
		repo.cleanup();
	}
});

test("the files that were delivered are the first files of the change", async () => {
	const repo = repository();
	const fixture = makeReview({
		scope: () => taskScope(repo.revision, [
			{ id: "chunk-1", files: ["src/app.ts", "src/other.ts", "src/third.ts"] },
		]),
		sessionFamily: () => "minimax",
		// The limit holds the change of the first file, and the change
		// of the second one is cut in the middle.
		patchLimit: 700,
	});
	try {
		writeFileSync(
			join(repo.root, "src/app.ts"),
			"export const value = 1;\nexport const extra = 2;\n",
		);
		writeFileSync(
			join(repo.root, "src/other.ts"),
			"export const other = 1;\n" +
				Array.from({ length: 40 }, (_, index) => `export const line${index} = ${index};`).join("\n") +
				"\n",
		);
		writeFileSync(
			join(repo.root, "src/third.ts"),
			"export const third = 1;\nexport const more = 2;\n",
		);
		// The reviewer names a finding about the last file of the scope:
		// its change was not in the text that was sent.
		const payload = reviewPayload({
			findings: [
				{
					id: "issue-1",
					severity: "high",
					path: "src/third.ts",
					line: 1,
					evidence: "export const third = 1;",
					fix: "Return the third that the caller asked for.",
				},
			],
		});
		writeFileSync(fixture.codex + ".answer", codexAnswer(payload), "utf8");
		const started = askForChunk(fixture.review, repo.root);
		const record = await fixture.review.wait(started.jobId, 30_000);
		assert.equal(record.status, "completed");
		assert.equal(record.patchTruncated, true);
		// The patch is a prefix: the file whose change was cut and every
		// file after it were not delivered.
		assert.deepEqual(
			record.undeliveredFiles,
			["src/other.ts", "src/third.ts"],
			"the delivered files are the first files of the change",
		);
		// The finding about a file the reviewer never read is kept out of
		// the review and named, so that Pi may check it.
		assert.equal(record.payload.findings.length, 0);
		assert.equal(record.droppedFindings.length, 1);
		assert.equal(record.droppedFindings[0].path, "src/third.ts");
		// The prompt says which files of the scope were not reviewed.
		const prompt = readFileSync(fixture.codex + ".prompt", "utf8");
		assert.match(prompt, /src\/third\.ts/);
		assert.match(prompt, /was not in the patch/);
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});

test("only the reviews of the requirements that changed are invalidated", async () => {
	const repo = repository();
	const home = temporary("external-review-home-");
	const scope = () => taskScope(repo.revision, [
		{ id: "chunk-1", files: ["src/app.ts"] },
	]);
	const first = makeReview({ home, scope, sessionFamily: () => "minimax" });
	const second = makeReview({ home, scope, sessionFamily: () => "minimax" });
	try {
		writeFileSync(
			join(repo.root, "src/app.ts"),
			"export const value = 1;\nexport const extra = 2;\n",
		);
		writeFileSync(first.codex + ".answer", codexAnswer(reviewPayload()), "utf8");
		writeFileSync(second.codex + ".answer", codexAnswer(reviewPayload()), "utf8");
		// The first session reviews the scope with one set of
		// requirements.
		const one = askForChunk(first.review, repo.root, {
			requirements: "the task adds a value",
		});
		const oneRecord = await first.review.wait(one.jobId, 30_000);
		assert.equal(oneRecord.stale, false);
		// The other session reviews the same scope with other
		// requirements: the first review is about another input.
		const two = askForChunk(second.review, repo.root, {
			requirements: "the task adds a value and a test for it",
		});
		const twoRecord = await second.review.wait(two.jobId, 30_000);
		assert.equal(twoRecord.stale, false);
		assert.equal(
			first.review.status(one.jobId).stale,
			true,
			"the review of the requirements that changed is stale",
		);
		// The first session comes back with the requirements that the
		// other session used: the review of those requirements is about
		// the input that is in force now, and it stays current.
		const three = askForChunk(first.review, repo.root, {
			requirements: "the task adds a value and a test for it",
		});
		await first.review.wait(three.jobId, 30_000);
		assert.equal(
			second.review.status(two.jobId).stale,
			false,
			"the review of the requirements that are in force is not invalidated",
		);
		assert.equal(
			first.review.status(one.jobId).stale,
			true,
			"the review of the requirements that changed stays stale",
		);
	} finally {
		first.cleanup();
		second.cleanup();
		home.cleanup();
		repo.cleanup();
	}
});

test("the provider of the turn that asks decides the family of the session", async () => {
	const repo = repository();
	// The runtime knows the family of an earlier turn: the session ran
	// under MiniMax and switched its model before it asked for a review.
	const fixture = makeReview({
		scope: () => taskScope(repo.revision, [
			{ id: "chunk-1", files: ["src/app.ts"] },
		]),
		sessionFamily: () => "minimax",
	});
	try {
		writeFileSync(
			join(repo.root, "src/app.ts"),
			"export const value = 1;\nexport const extra = 2;\n",
		);
		// The turn that asks runs under Anthropic: the model of that turn
		// may have written the change, so the reviewer of that family
		// may not review it, even though the runtime knows another
		// family.
		const refused = fixture.review.start({
			target: "claude",
			scope: "chunk",
			chunkId: "chunk-1",
			requirements: "the task adds a value",
			workspace: repo.root,
			sender: SENDER,
			provider: "anthropic",
		});
		assert.equal(refused.status, "refused");
		assert.match(
			refused.diagnostic,
			/anthropic/,
			"the refusal names the family of the turn that asks",
		);
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});

test("the family of the turn that asks and the family of the runtime are both authors", async () => {
	const repo = repository();
	// The runtime knows the family of an earlier turn of the session.
	const fixture = makeReview({
		scope: () => taskScope(repo.revision, [
			{ id: "chunk-1", files: ["src/app.ts"] },
		]),
		sessionFamily: () => "minimax",
	});
	try {
		writeFileSync(
			join(repo.root, "src/app.ts"),
			"export const value = 1;\nexport const extra = 2;\n",
		);
		writeFileSync(fixture.codex + ".answer", codexAnswer(reviewPayload()), "utf8");
		// The turn that asks runs under Anthropic, and the turn before it
		// ran under MiniMax: both families may have written the change,
		// so both are authors of the scope.
		const started = fixture.review.start({
			target: "codex",
			scope: "chunk",
			chunkId: "chunk-1",
			requirements: "the task adds a value",
			workspace: repo.root,
			sender: SENDER,
			provider: "anthropic",
		});
		assert.equal(started.status, "running");
		const record = await fixture.review.wait(started.jobId, 30_000);
		assert.ok(record);
		assert.deepEqual(
			record.authors.sort(),
			["anthropic", "minimax"],
			"the family of the turn that asks and the family of the runtime are both authors",
		);
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});

test("the tool of the review refuses the family of the model that asks", async () => {
	const repo = repository();
	// The runtime knows the family of an earlier turn of the session.
	const fixture = makeReview({
		scope: () => taskScope(repo.revision, [
			{ id: "chunk-1", files: ["src/app.ts"] },
		]),
		sessionFamily: () => "minimax",
	});
	try {
		writeFileSync(
			join(repo.root, "src/app.ts"),
			"export const value = 1;\nexport const extra = 2;\n",
		);
		const tool = agentReviewTool({
			runtime: fixture.review,
			sender: () => SENDER,
			workspace: () => repo.root,
			waitMs: 30_000,
		});
		// The context of the call names the model that runs the turn: the
		// model of that turn is a possible author of the change, so the
		// reviewer of its family is refused.
		const result = await tool.execute(
			"call-1",
			{
				target: "claude",
				scope: "chunk",
				requirements: "the task adds a value",
			},
			undefined,
			undefined,
			{ model: { id: "anthropic/claude-sonnet-4-5" } },
		);
		assert.equal(result.details.status, "refused");
		assert.match(result.content[0].text, /anthropic/);
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});

test("a confirmed finding holds one item of repair", async () => {
	const repo = repository();
	const fixture = makeReview({
		scope: () =>
			taskScope(repo.revision, [{ id: "chunk-1", files: ["src/app.ts"] }]),
		sessionFamily: () => "minimax",
	});
	try {
		writeFileSync(
			join(repo.root, "src/app.ts"),
			"export const value = 1;\nexport const extra = 2;\n",
		);
		writeFileSync(
			fixture.codex + ".answer",
			codexAnswer(reviewPayload()),
			"utf8",
		);
		const started = askForChunk(fixture.review, repo.root);
		const record = await fixture.review.wait(started.jobId, 30_000);
		assert.equal(record.status, "completed");

		const list = todoList();
		const tool = agentReviewDispositionTool({
			runtime: fixture.review,
			sender: () => SENDER,
			workspace: () => repo.root,
		});
		const outcome = await tool.execute(
			"call-1",
			{
				jobId: record.jobId,
				findingId: "F1",
				disposition: "confirmed",
				check: { path: "src/app.ts", line: 1, result: "defect" },
				note: "the value is not the value the caller asked for",
			},
			undefined,
			undefined,
			{ executeTool: list.executeTool },
		);
		assert.equal(
			list.tasks.length,
			1,
			"the confirmed finding holds one item of repair",
		);
		assert.match(
			list.tasks[0].subject,
			/^\[REVIEW-FIX\]/,
			"the item of repair is a review-fix item",
		);
		assert.equal(
			list.tasks[0].metadata.kind,
			"review_fix",
			"the item of repair names its kind",
		);
		assert.equal(
			list.tasks[0].metadata.path,
			"src/app.ts",
			"the item of repair names the file of the defect",
		);
		assert.match(
			outcome.content[0].text,
			/todo #1/,
			"the answer names the item of repair",
		);
		// The disposition is a fact of the machine: it is written down.
		const dispositions = fixture.store.dispositions();
		assert.equal(dispositions.length, 1);
		assert.equal(dispositions[0].disposition, "confirmed");
		assert.equal(dispositions[0].todoId, 1);
		// The reader of the review sees that the finding was decided about.
		const shown = reviewText(
			record,
			fixture.review.dispositionsOf(record.jobId),
		);
		assert.match(
			shown,
			/\(confirmed, todo #1\)/,
			"the review names the disposition of the finding",
		);
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});

test("a retry of the review reuses the item of repair of the issue", async () => {
	const repo = repository();
	const fixture = makeReview({
		scope: () =>
			taskScope(repo.revision, [{ id: "chunk-1", files: ["src/app.ts"] }]),
		sessionFamily: () => "minimax",
	});
	try {
		writeFileSync(
			join(repo.root, "src/app.ts"),
			"export const value = 1;\nexport const extra = 2;\n",
		);
		writeFileSync(
			fixture.codex + ".answer",
			codexAnswer(reviewPayload()),
			"utf8",
		);
		const list = todoList();
		const tool = agentReviewDispositionTool({
			runtime: fixture.review,
			sender: () => SENDER,
			workspace: () => repo.root,
		});
		const first = askForChunk(fixture.review, repo.root);
		const firstRecord = await fixture.review.wait(first.jobId, 30_000);
		assert.equal(firstRecord.status, "completed");
		await tool.execute(
			"call-1",
			{
				jobId: firstRecord.jobId,
				findingId: "F1",
				disposition: "confirmed",
				check: { path: "src/app.ts", line: 1, result: "defect" },
			},
			undefined,
			undefined,
			{ executeTool: list.executeTool },
		);
		// The review is asked again: the same defect is named again.
		const second = askForChunk(fixture.review, repo.root);
		const secondRecord = await fixture.review.wait(second.jobId, 30_000);
		assert.equal(secondRecord.status, "completed");
		const outcome = await tool.execute(
			"call-2",
			{
				jobId: secondRecord.jobId,
				findingId: "F1",
				disposition: "confirmed",
				check: { path: "src/app.ts", line: 1, result: "defect" },
			},
			undefined,
			undefined,
			{ executeTool: list.executeTool },
		);
		assert.equal(
			list.tasks.length,
			1,
			"the issue holds one item of repair, however many reviews named it",
		);
		assert.match(
			outcome.content[0].text,
			/already has its item of repair/,
			"the answer says that the item of repair is the one of the first attempt",
		);
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});

test("a list that does not report the item of repair does not get a second one", async () => {
	const repo = repository();
	const fixture = makeReview({
		scope: () =>
			taskScope(repo.revision, [{ id: "chunk-1", files: ["src/app.ts"] }]),
		sessionFamily: () => "minimax",
	});
	try {
		writeFileSync(
			join(repo.root, "src/app.ts"),
			"export const value = 1;\nexport const extra = 2;\n",
		);
		writeFileSync(
			fixture.codex + ".answer",
			codexAnswer(reviewPayload()),
			"utf8",
		);
		const list = quietTodoList();
		const tool = agentReviewDispositionTool({
			runtime: fixture.review,
			sender: () => SENDER,
			workspace: () => repo.root,
		});
		const first = askForChunk(fixture.review, repo.root);
		const firstRecord = await fixture.review.wait(first.jobId, 30_000);
		assert.equal(firstRecord.status, "completed");
		const outcome = await tool.execute(
			"call-1",
			{
				jobId: firstRecord.jobId,
				findingId: "F1",
				disposition: "confirmed",
				check: { path: "src/app.ts", line: 1, result: "defect" },
			},
			undefined,
			undefined,
			{ executeTool: list.executeTool },
		);
		assert.equal(
			list.tasks.length,
			1,
			"the item of repair is written once",
		);
		assert.match(
			outcome.content[0].text,
			/todo #1/,
			"the answer names the item of repair, though the list did not report it",
		);
		// The disposition holds the id of the item of repair: the list is
		// the place where it is.
		const dispositions = fixture.store.dispositions();
		assert.equal(
			dispositions[dispositions.length - 1].todoId,
			1,
			"the disposition names the item of repair",
		);
		// A retry of the review names the same issue: no second item.
		const second = askForChunk(fixture.review, repo.root);
		const secondRecord = await fixture.review.wait(second.jobId, 30_000);
		assert.equal(secondRecord.status, "completed");
		const retry = await tool.execute(
			"call-2",
			{
				jobId: secondRecord.jobId,
				findingId: "F1",
				disposition: "confirmed",
				check: { path: "src/app.ts", line: 1, result: "defect" },
			},
			undefined,
			undefined,
			{ executeTool: list.executeTool },
		);
		// The retry answers with the item of repair of the issue: the list
		// does not report it, and the durable disposition does.
		assert.match(
			retry.content[0].text,
			/todo #1/,
			"the retry names the item of repair that the first call wrote",
		);
		assert.equal(
			list.tasks.length,
			1,
			"the issue holds one item of repair, though the list does not report it",
		);
		const afterRetry = fixture.store.dispositions();
		const issue = afterRetry[afterRetry.length - 1].issueKey;
		assert.equal(
			afterRetry[afterRetry.length - 1].issueKey,
			afterRetry[0].issueKey,
			"the retry is recorded for the issue of the first confirmation",
		);
		assert.equal(
			afterRetry[afterRetry.length - 1].todoId,
			1,
			"the disposition of the retry names the item of repair of the issue",
		);
		assert.ok(
			afterRetry
				.filter((row) => row.issueKey === issue)
				.some((row) => row.todoId === 1),
			"the issue holds the id of its item of repair in its durable dispositions",
		);
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});

test("a todo that was written by hand is the item of repair of the issue", async () => {
	const repo = repository();
	const fixture = makeReview({
		scope: () =>
			taskScope(repo.revision, [{ id: "chunk-1", files: ["src/app.ts"] }]),
		sessionFamily: () => "minimax",
	});
	try {
		writeFileSync(
			join(repo.root, "src/app.ts"),
			"export const value = 1;\nexport const extra = 2;\n",
		);
		writeFileSync(
			fixture.codex + ".answer",
			codexAnswer(reviewPayload()),
			"utf8",
		);
		const list = todoList();
		// The agent wrote the item of repair by hand before it confirmed
		// the finding: the list holds it.
		list.tasks.push({
			id: 1,
			subject: "[REVIEW-FIX] Fix the confirmed defect of src/app.ts:1",
			metadata: { kind: "review_fix" },
			status: "pending",
		});
		const tool = agentReviewDispositionTool({
			runtime: fixture.review,
			sender: () => SENDER,
			workspace: () => repo.root,
		});
		const started = askForChunk(fixture.review, repo.root);
		const record = await fixture.review.wait(started.jobId, 30_000);
		assert.equal(record.status, "completed");
		const outcome = await tool.execute(
			"call-1",
			{
				jobId: record.jobId,
				findingId: "F1",
				disposition: "confirmed",
				check: { path: "src/app.ts", line: 1, result: "defect" },
			},
			undefined,
			undefined,
			{ executeTool: list.executeTool },
		);
		assert.equal(
			list.tasks.length,
			1,
			"the item of repair that was written by hand is the item of the issue",
		);
		assert.match(
			outcome.content[0].text,
			/todo #1/,
			"the answer names the item of repair of the issue",
		);
		const dispositions = fixture.store.dispositions();
		assert.equal(
			dispositions[dispositions.length - 1].todoId,
			1,
			"the disposition names the item of repair",
		);
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});

test("a list of the servers that cannot be read is a failure", () => {
	// An entry of the list that cannot be read is a failure of the whole
	// list: a list that lost an entry is a list of fewer servers, and the
	// proof that every server of the machine is switched off would succeed
	// without the server it could not read.
	assert.throws(
		() =>
			parseMcpServers(
				JSON.stringify([{ name: "pi-harness", enabled: true }, { enabled: true }]),
			),
		/without a name/,
		"a server without a name is a failure of the list",
	);
	assert.throws(
		() =>
			parseMcpServers(
				JSON.stringify([{ name: "pi-harness", enabled: true }, "sentry"]),
			),
		/not a server/,
		"an entry that is not a server is a failure of the list",
	);
	assert.throws(
		() => parseMcpServers(JSON.stringify({ servers: [] })),
		/not a list/,
		"a list that is not a list is a failure",
	);
	assert.deepEqual(
		parseMcpServers(
			JSON.stringify([
				{ name: "pi-harness", enabled: false },
				{ name: "sentry", enabled: true, transport: { type: "http", url: "http://127.0.0.1:9/" } },
			]),
		).map((server) => server.name),
		["pi-harness", "sentry"],
		"the list that can be read holds every server",
	);
});

test("a review that is not current any more creates no item of repair", async () => {
	const repo = repository();
	const fixture = makeReview({
		scope: () =>
			taskScope(repo.revision, [{ id: "chunk-1", files: ["src/app.ts"] }]),
		sessionFamily: () => "minimax",
	});
	try {
		writeFileSync(
			join(repo.root, "src/app.ts"),
			"export const value = 1;\nexport const extra = 2;\n",
		);
		writeFileSync(
			fixture.codex + ".answer",
			codexAnswer(reviewPayload()),
			"utf8",
		);
		const started = askForChunk(fixture.review, repo.root);
		const record = await fixture.review.wait(started.jobId, 30_000);
		assert.equal(record.status, "completed");
		// The input of the review changes after it was captured: the review
		// does not describe the code of today any more.
		writeFileSync(
			join(repo.root, "src/app.ts"),
			"export const value = 1;\nexport const extra = 3;\n",
		);

		const list = todoList();
		const tool = agentReviewDispositionTool({
			runtime: fixture.review,
			sender: () => SENDER,
			workspace: () => repo.root,
		});
		const outcome = await tool.execute(
			"call-1",
			{
				jobId: record.jobId,
				findingId: "F1",
				disposition: "confirmed",
				check: { path: "src/app.ts", line: 1, result: "defect" },
				note: "the value is not the value the caller asked for",
			},
			undefined,
			undefined,
			{ executeTool: list.executeTool },
		);
		assert.equal(
			list.tasks.length,
			0,
			"a review that is not current any more creates no item of repair",
		);
		// The decision of the agent is a fact and it stays.
			const dispositions = fixture.store.dispositions();
		assert.equal(dispositions.length, 1);
		assert.equal(dispositions[0].disposition, "confirmed");
		assert.equal(
			dispositions[0].todoId,
			undefined,
			"the decision names no item of repair",
		);
		assert.match(
			outcome.content[0].text,
			/not current any more/,
			"the answer says that the review is not current any more",
		);
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});

test("two defects of one place have an item of repair each", async () => {
	const repo = repository();
	const fixture = makeReview({
		scope: () =>
			taskScope(repo.revision, [{ id: "chunk-1", files: ["src/app.ts"] }]),
		sessionFamily: () => "minimax",
	});
	try {
		writeFileSync(
			join(repo.root, "src/app.ts"),
			"export const value = 1;\nexport const extra = 2;\n",
		);
		writeFileSync(
			fixture.codex + ".answer",
			codexAnswer(
				reviewPayload({
					findings: [
						{
							id: "F1",
							severity: "high",
							path: "src/app.ts",
							line: 1,
							evidence: "export const value = 1;",
							fix: "Return the value that the caller asked for.",
						},
						{
							id: "F2",
							severity: "high",
							path: "src/app.ts",
							line: 1,
							evidence: "export const extra = 2;",
							fix: "Remove the value that nobody reads.",
						},
					],
				}),
			),
			"utf8",
		);
		const started = askForChunk(fixture.review, repo.root);
		const record = await fixture.review.wait(started.jobId, 30_000);
		assert.equal(record.status, "completed");

		const list = todoList();
		const tool = agentReviewDispositionTool({
			runtime: fixture.review,
			sender: () => SENDER,
			workspace: () => repo.root,
		});
		await tool.execute(
			"call-1",
			{
				jobId: record.jobId,
				findingId: "F1",
				disposition: "confirmed",
				check: { path: "src/app.ts", line: 1, result: "defect" },
			},
			undefined,
			undefined,
			{ executeTool: list.executeTool },
		);
		await tool.execute(
			"call-2",
			{
				jobId: record.jobId,
				findingId: "F2",
				disposition: "confirmed",
				check: { path: "src/app.ts", line: 1, result: "defect" },
			},
			undefined,
			undefined,
			{ executeTool: list.executeTool },
		);
		assert.equal(
			list.tasks.length,
			2,
			"the two defects of one place hold two items of repair",
		);
		assert.notEqual(
			list.tasks[0].subject,
			list.tasks[1].subject,
			"the two items of repair are two items",
		);
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});

test("two findings that hold the same subject have an item of repair each", async () => {
	// The subject of an item of repair is a text and not the identity of
	// the item: two defects of two places may be given the same subject.
	// The identity of the item of repair is the issue that its metadata
	// names, so the second defect never takes the item of the first.
	const repo = repository();
	const fixture = makeReview({
		scope: () =>
			taskScope(repo.revision, [{ id: "chunk-1", files: ["src/app.ts"] }]),
		sessionFamily: () => "minimax",
	});
	try {
		writeFileSync(
			join(repo.root, "src/app.ts"),
			"export const value = 1;\nexport const extra = 2;\n",
		);
		writeFileSync(
			fixture.codex + ".answer",
			codexAnswer(
				reviewPayload({
					findings: [
						{
							id: "F1",
							severity: "high",
							path: "src/app.ts",
							line: 1,
							evidence: "export const value = 1;",
							fix: "Return the value that the caller asked for.",
						},
						{
							id: "F2",
							severity: "high",
							path: "src/app.ts",
							line: 2,
							evidence: "export const extra = 2;",
							fix: "Remove the value that nobody reads.",
						},
					],
				}),
			),
			"utf8",
		);
		const started = askForChunk(fixture.review, repo.root);
		const record = await fixture.review.wait(started.jobId, 30_000);
		assert.equal(record.status, "completed");

		const list = todoList();
		const tool = agentReviewDispositionTool({
			runtime: fixture.review,
			sender: () => SENDER,
			workspace: () => repo.root,
		});
		const subject = "[REVIEW-FIX] Repair the value that is wrong";
		await tool.execute(
			"call-1",
			{
				jobId: record.jobId,
				findingId: "F1",
				disposition: "confirmed",
				check: { path: "src/app.ts", line: 1, result: "defect" },
				subject,
			},
			undefined,
			undefined,
			{ executeTool: list.executeTool },
		);
		await tool.execute(
			"call-2",
			{
				jobId: record.jobId,
				findingId: "F2",
				disposition: "confirmed",
				check: { path: "src/app.ts", line: 2, result: "defect" },
				subject,
			},
			undefined,
			undefined,
			{ executeTool: list.executeTool },
		);
		assert.equal(
			list.tasks.length,
			2,
			"the two defects hold two items of repair",
		);
		const owners = list.tasks.map((task) => task.metadata?.issueKey);
		assert.equal(
			new Set(owners).size,
			2,
			"the two items of repair belong to two issues",
		);
		// The identity of an item of repair is the issue of its metadata.
		// A missing key and an unrelated key are two keys as well, so the
		// keys are checked one by one: every one of them names an issue,
		// and every one of them names the defect of its finding.
		for (const owner of owners) {
			assert.equal(typeof owner, "string", "every item of repair names its issue");
			assert.ok(owner.length > 0, "the issue of an item of repair is not empty");
		}
		const first = owners.findIndex((owner) => owner.includes("export const value = 1;"));
		const second = owners.findIndex((owner) => owner.includes("export const extra = 2;"));
		assert.notEqual(first, -1, "the first item of repair belongs to the first defect");
		assert.notEqual(second, -1, "the second item of repair belongs to the second defect");
		assert.notEqual(first, second, "the two defects do not share an item of repair");
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});

test("two confirmations of one issue that overlap in time write one item of repair", async () => {
	// The item of repair of an issue is one item, however many
	// confirmations of the issue arrive at the same time. The second
	// confirmation waits for the first and finds the item that it wrote.
	const repo = repository();
	const fixture = makeReview({
		scope: () =>
			taskScope(repo.revision, [{ id: "chunk-1", files: ["src/app.ts"] }]),
		sessionFamily: () => "minimax",
	});
	try {
		writeFileSync(
			join(repo.root, "src/app.ts"),
			"export const value = 1;\nexport const extra = 2;\n",
		);
		writeFileSync(
			fixture.codex + ".answer",
			codexAnswer(reviewPayload()),
			"utf8",
		);
		const started = askForChunk(fixture.review, repo.root);
		const record = await fixture.review.wait(started.jobId, 30_000);
		assert.equal(record.status, "completed");

		const list = todoList();
		const tool = agentReviewDispositionTool({
			runtime: fixture.review,
			sender: () => SENDER,
			workspace: () => repo.root,
		});
		const call = () =>
			tool.execute(
				"call-1",
				{
					jobId: record.jobId,
					findingId: "F1",
					disposition: "confirmed",
					check: { path: "src/app.ts", line: 1, result: "defect" },
				},
				undefined,
				undefined,
				{ executeTool: list.executeTool },
			);
		const outcomes = await Promise.all([call(), call()]);
		assert.equal(
			list.tasks.length,
			1,
			"the two confirmations of the issue write one item of repair",
		);
		const ids = outcomes.map((outcome) =>
			(outcome.details ?? {}).status === "recorded" ? 1 : 0,
		);
		assert.equal(
			ids.filter((id) => id === 1).length,
			2,
			"both confirmations are recorded",
		);
		const named = outcomes.map((outcome) => outcome.content[0].text);
		for (const text of named) {
			assert.match(text, /todo #1/, "both confirmations name the same item of repair");
		}
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});

test("a rejected finding holds no item of repair", async () => {
	const repo = repository();
	const fixture = makeReview({
		scope: () =>
			taskScope(repo.revision, [{ id: "chunk-1", files: ["src/app.ts"] }]),
		sessionFamily: () => "minimax",
	});
	try {
		writeFileSync(
			join(repo.root, "src/app.ts"),
			"export const value = 1;\nexport const extra = 2;\n",
		);
		writeFileSync(
			fixture.codex + ".answer",
			codexAnswer(reviewPayload()),
			"utf8",
		);
		const started = askForChunk(fixture.review, repo.root);
		const record = await fixture.review.wait(started.jobId, 30_000);
		assert.equal(record.status, "completed");

		const list = todoList();
		const tool = agentReviewDispositionTool({
			runtime: fixture.review,
			sender: () => SENDER,
			workspace: () => repo.root,
		});
		const outcome = await tool.execute(
			"call-1",
			{
				jobId: record.jobId,
				findingId: "F1",
				disposition: "rejected",
				note: "the value is the value the caller asked for",
			},
			undefined,
			undefined,
			{ executeTool: list.executeTool },
		);
		assert.equal(
			list.tasks.length,
			0,
			"a finding that is not a defect holds no item of repair",
		);
		assert.match(
			outcome.content[0].text,
			/not a defect of the project/,
			"the answer says why there is no item of repair",
		);
		const dispositions = fixture.store.dispositions();
		assert.equal(dispositions.length, 1);
		assert.equal(dispositions[0].disposition, "rejected");
		assert.equal(dispositions[0].todoId, undefined);
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});

test("the model output alone leaves the list of the session untouched", async () => {
	const repo = repository();
	const fixture = makeReview({
		scope: () =>
			taskScope(repo.revision, [{ id: "chunk-1", files: ["src/app.ts"] }]),
		sessionFamily: () => "minimax",
	});
	try {
		writeFileSync(
			join(repo.root, "src/app.ts"),
			"export const value = 1;\nexport const extra = 2;\n",
		);
		writeFileSync(
			fixture.codex + ".answer",
			codexAnswer(reviewPayload()),
			"utf8",
		);
		const list = todoList();
		const tool = agentReviewTool({
			runtime: fixture.review,
			sender: () => SENDER,
			workspace: () => repo.root,
			waitMs: 30_000,
		});
		const outcome = await tool.execute(
			"call-1",
			{ target: "codex", scope: "chunk" },
			undefined,
			undefined,
			{ executeTool: list.executeTool },
		);
		assert.equal(outcome.details.status, "completed");
		assert.equal(
			list.calls.length,
			0,
			"the answer of the reviewer never writes to the list of the session",
		);
		assert.equal(
			fixture.store.dispositions().length,
			0,
			"the answer of the reviewer never disposes of anything",
		);
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});
/**
 * A review of one chunk, with the tool of the disposition.
 *
 * The helper writes the answer of the reviewer, waits for the review
 * and hands the tool of the disposition to the test: the test then
 * disposes of the finding F1 of that review.
 *
 * The list of the session is the one of the test when the test gives
 * one: a list that refuses the item of repair is the seam of the test
 * that proves that the decision of the agent survives the refusal.
 */
async function reviewedChunk(options = {}) {
	const repo = repository();
	let fixture;
	let record;
	try {
		fixture = makeReview({
			scope: () =>
				taskScope(repo.revision, [
					{ id: "chunk-1", files: options.files ?? ["src/app.ts"] },
				]),
			sessionFamily: () => "minimax",
		});
		writeFileSync(
			join(repo.root, "src/app.ts"),
			"export const value = 1;\nexport const extra = 2;\n",
		);
		writeFileSync(
			fixture.codex + ".answer",
			codexAnswer(reviewPayload(options.payload)),
			"utf8",
		);
		const started = askForChunk(fixture.review, repo.root);
		record = await fixture.review.wait(started.jobId, 30_000);
		assert.equal(record.status, "completed");
	} catch (error) {
		// The setup failed: the repository, the home of the runtime and
		// the directory of the CLI are released, so that a failing test
		// leaves nothing behind.
		if (fixture) fixture.cleanup();
		repo.cleanup();
		throw error;
	}
	const list = options.list ?? todoList();
	const tool = agentReviewDispositionTool({
		runtime: fixture.review,
		sender: () => SENDER,
		workspace: () => repo.root,
	});
	const disposeWith = async (params, provider = list) =>
		tool.execute(
			"call-1",
			{
				jobId: record.jobId,
				findingId: "F1",
				disposition: "confirmed",
				...params,
			},
			undefined,
			undefined,
			{ executeTool: provider.executeTool },
		);
	const dispose = async (params) => disposeWith(params);
	return { repo, fixture, record, list, tool, dispose, disposeWith };
}
test("a confirmation without the check of the workspace is refused", async () => {
	const { repo, fixture, list, dispose } = await reviewedChunk();
	try {
		const outcome = await dispose({
			disposition: "confirmed",
			note: "the value is not the value the caller asked for",
		});
		assert.equal(
			outcome.details.status,
			"failed",
			"a confirmation without the check of the workspace is not recorded",
		);
		assert.match(
			outcome.content[0].text,
			/needs the record of the check against the code of the workspace/,
			"the answer names the evidence that is missing",
		);
		assert.equal(
			list.tasks.length,
			0,
			"a confirmation without the check of the workspace holds no item of repair",
		);
		assert.equal(
			fixture.store.dispositions().length,
			0,
			"a confirmation without the check of the workspace is not durable",
		);
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});
test("a check of a file outside the scope of the review is refused", async () => {
	const { repo, fixture, list, dispose } = await reviewedChunk();
	try {
		const outcome = await dispose({
			check: { path: "src/absent.ts", line: 1, result: "defect" },
		});
		assert.equal(
			outcome.details.status,
			"failed",
			"a check of a file outside the scope is not recorded",
		);
		assert.match(
			outcome.content[0].text,
			/not a file of the scope of the review/,
			"the answer names the scope of the review",
		);
		assert.equal(
			fixture.store.dispositions().length,
			0,
			"a check of a file outside the scope is not durable",
		);
		assert.equal(list.tasks.length, 0);
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});
test("a check of another file of the scope is not the check of the finding", async () => {
	const { repo, fixture, dispose } = await reviewedChunk({
		files: ["src/app.ts", "src/other.ts"],
	});
	try {
		const outcome = await dispose({
			check: { path: "src/other.ts", line: 1, result: "defect" },
		});
		assert.equal(
			outcome.details.status,
			"failed",
			"a check of another file of the scope is not the check of the finding",
		);
		assert.match(
			outcome.content[0].text,
			/not the file of the finding/,
			"the answer names the file of the finding",
		);
		assert.equal(
			fixture.store.dispositions().length,
			0,
			"a check of another file of the scope is not durable",
		);
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});
test("a check of another place of the file is refused", async () => {
	const { repo, fixture, dispose } = await reviewedChunk();
	try {
		const outcome = await dispose({
			check: { path: "src/app.ts", line: 40, result: "defect" },
		});
		assert.equal(
			outcome.details.status,
			"failed",
			"a check of another place of the file is not recorded",
		);
		assert.match(
			outcome.content[0].text,
			/not the place of the finding/,
			"the answer names the place of the finding",
		);
		const broken = await dispose({
			check: { path: "src/app.ts", line: 1.5, result: "defect" },
		});
		assert.equal(
			broken.details.status,
			"failed",
			"a check of a line that is not a line is not recorded",
		);
		assert.equal(
			fixture.store.dispositions().length,
			0,
			"a refused check is not durable",
		);
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});
test("a check that found no defect does not confirm the finding", async () => {
	const { repo, fixture, dispose } = await reviewedChunk();
	try {
		for (const result of ["not-a-defect", "unknown"]) {
			const outcome = await dispose({
				check: { path: "src/app.ts", line: 1, result },
			});
			assert.equal(
				outcome.details.status,
				"failed",
				`a check that reports ${result} does not confirm the finding`,
			);
			assert.match(
				outcome.content[0].text,
				/a confirmation needs a check that found the defect/,
				"the answer names the result a confirmation needs",
			);
		}
		const unknown = await dispose({
			check: { path: "src/app.ts", line: 1, result: "perhaps" },
		});
		assert.equal(
			unknown.details.status,
			"failed",
			"a check that reports an unknown result is not recorded",
		);
		assert.equal(
			fixture.store.dispositions().length,
			0,
			"a confirmation without the defect is not durable",
		);
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});
test("the durable record keeps the check of the confirmation", async () => {
	const { repo, fixture, dispose } = await reviewedChunk();
	try {
		const outcome = await dispose({
			check: { path: "src/app.ts", line: 1, result: "defect" },
			note: "the value is not the value the caller asked for",
		});
		assert.equal(outcome.details.status, "recorded");
		const dispositions = fixture.store.dispositions();
		assert.equal(dispositions.length, 1);
		assert.deepEqual(
			dispositions[0].check,
			{ path: "src/app.ts", line: 1, result: "defect" },
			"the durable record keeps the check of the confirmation",
		);
		// The check is on the disk, not only in the memory of the store.
		const reloaded = new ReviewStore(fixture.home.dir).dispositions();
		assert.equal(reloaded.length, 1);
		assert.deepEqual(
			reloaded[0].check,
			{ path: "src/app.ts", line: 1, result: "defect" },
			"the check survives the reading of the durable record",
		);
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});
test("a rejected finding needs no check and keeps one that it carries", async () => {
	const { repo, fixture, dispose } = await reviewedChunk();
	try {
		const outcome = await dispose({
			disposition: "rejected",
			check: { path: "src/app.ts", line: 1, result: "not-a-defect" },
			note: "the value is the value the caller asked for",
		});
		assert.equal(
			outcome.details.status,
			"recorded",
			"a rejected finding keeps the check that it carries",
		);
		const dispositions = fixture.store.dispositions();
		assert.equal(dispositions.length, 1);
		assert.deepEqual(
			dispositions[0].check,
			{ path: "src/app.ts", line: 1, result: "not-a-defect" },
			"the durable record keeps the check of the rejection",
		);
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});

/**
 * A confirmation that the list of the session refused is durable.
 *
 * The list of the session is the place where the id of the item of
 * repair is, and a list that refuses the write of it leaves the
 * confirmation of the agent without an id. The confirmation is a fact of
 * the store: it survives the refusal, and a later attempt of the agent
 * finds it and writes the item of repair then.
 */
test("a confirmation that the list of the session refused is durable, and a later attempt writes the item of repair", async () => {
	const list = refusingTodoList();
	const { repo, fixture, record, dispose } = await reviewedChunk({ list });
	try {
		const refused = await dispose({
			check: { path: "src/app.ts", line: 1, result: "defect" },
			note: "the value is not the value the caller asked for",
		});
		assert.equal(
			refused.details.status,
			"recorded",
			"the decision of the agent is recorded, though the list refused the item of repair",
		);
		assert.match(
			refused.content[0].text,
			/the todo tool refused the call/,
			"the answer names the refusal of the list",
		);
		assert.equal(
			list.tasks.length,
			0,
			"the list that refused the call holds no item of repair",
		);
		// The store is opened again: the confirmation is a durable fact,
		// and it holds no id of an item of repair.
		const reopened = new ReviewStore(fixture.home.dir);
		const durable = reopened.dispositions();
		assert.equal(durable.length, 1, "the decision of the agent is one fact");
		const confirmation = durable[0];
		assert.equal(confirmation.jobId, record.jobId);
		assert.equal(confirmation.findingId, "F1");
		assert.equal(confirmation.disposition, "confirmed");
		assert.equal(
			confirmation.todoId,
			undefined,
			"the durable confirmation holds no id of an item of repair",
		);
		assert.ok(
			confirmation.issueKey,
			"the durable confirmation holds the identity of the issue",
		);
		assert.ok(
			confirmation.todoSubject,
			"the durable confirmation holds the subject of the item of repair",
		);
		assert.equal(
			confirmation.note,
			"the value is not the value the caller asked for",
			"the durable confirmation holds the note of the agent",
		);
		assert.notEqual(
			confirmation.claimed,
			true,
			"the durable confirmation holds no claim: the item of repair was not written",
		);
		assert.deepEqual(
			confirmation.check,
			{ path: "src/app.ts", line: 1, result: "defect" },
			"the durable confirmation holds the check against the code of the workspace",
		);
		// The list of the session works again: the later attempt of the
		// agent writes the item of repair, and the confirmation names it.
		list.refuse = false;
		const again = await dispose({
			check: { path: "src/app.ts", line: 1, result: "defect" },
			note: "the value is not the value the caller asked for",
		});
		assert.equal(again.details.status, "recorded");
		assert.equal(
			list.tasks.length,
			1,
			"the later attempt writes one item of repair",
		);
		const after = new ReviewStore(fixture.home.dir).dispositions();
		assert.equal(
			after.length,
			1,
			"the decision of the agent about one finding is one fact",
		);
		assert.equal(
			after[0].todoId,
			list.tasks[0].id,
			"the durable confirmation names the item of repair of the issue",
		);
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});

/**
 * Two findings of one place do not share the item of repair of the other.
 *
 * The item of repair that the agent wrote by hand holds the plain
 * subject of the place, and it names no issue. The first finding of the
 * place takes it, and the second finding of the place has an item of
 * repair of its own: a defect that is not the defect of the other has
 * work of its own.
 */
test("two findings of one place do not share the item of repair that was written by hand", async () => {
	const list = todoList();
	// The agent wrote the item of repair by hand: the subject is the
	// plain subject of the place, and the todo names no issue.
	list.tasks.push({
		id: 1,
		subject: "[REVIEW-FIX] Fix the confirmed defect of src/app.ts:1",
		metadata: { kind: "review_fix" },
		status: "pending",
	});
	const { repo, fixture, dispose } = await reviewedChunk({
		list,
		payload: {
			findings: [
				{
					id: "F1",
					severity: "high",
					path: "src/app.ts",
					line: 1,
					evidence: "export const value = 1;",
					fix: "Return the value that the caller asked for.",
				},
				{
					id: "F2",
					severity: "high",
					path: "src/app.ts",
					line: 1,
					evidence: "export const extra = 2;",
					fix: "Remove the value that nobody reads.",
				},
			],
		},
	});
	try {
		await dispose({
			findingId: "F1",
			check: { path: "src/app.ts", line: 1, result: "defect" },
		});
		await dispose({
			findingId: "F2",
			check: { path: "src/app.ts", line: 1, result: "defect" },
		});
		const durable = fixture.store.dispositions();
		const first = durable.find((one) => one.findingId === "F1");
		const second = durable.find((one) => one.findingId === "F2");
		assert.ok(first, "the first finding holds a decision");
		assert.ok(second, "the second finding holds a decision");
		assert.equal(
			first.todoId,
			1,
			"the first finding takes the item of repair that was written by hand",
		);
		assert.notEqual(
			second.todoId,
			first.todoId,
			"the second finding of the place does not take the item of repair of the first",
		);
		assert.equal(
			second.todoId,
			2,
			"the second finding of the place writes an item of repair of its own",
		);
		assert.equal(
			list.tasks.length,
			2,
			"the two findings of the place hold two items of repair",
		);
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});

/**
 * A review that was invalidated stays invalid when the reviewed bytes
 * come back.
 *
 * The bytes that the reviewer read are the input of the review, and a
 * workspace that holds them again is the input of a review again. The
 * review that was invalidated stays invalid all the same: nobody looked
 * at the change again, and the decision that was taken on the code of
 * that moment may not be taken on the code of today.
 */
test("a review that was invalidated stays invalid when the reviewed bytes come back", async () => {
	const repo = repository();
	const fixture = makeReview({
		scope: () =>
			taskScope(repo.revision, [{ id: "chunk-1", files: ["src/app.ts"] }]),
		sessionFamily: () => "minimax",
	});
	try {
		const file = join(repo.root, "src/app.ts");
		writeFileSync(file, "export const value = 1;\nexport const extra = 2;\n");
		writeFileSync(fixture.codex + ".answer", codexAnswer(reviewPayload()), "utf8");
		const started = askForChunk(fixture.review, repo.root);
		const record = await fixture.review.wait(started.jobId, 30_000);
		assert.ok(record);
		assert.equal(record.status, "completed");
		assert.equal(record.stale, false);
		// The bytes that the reviewer read.
		const reviewed = readFileSync(file, "utf8");
		assert.equal(reviewed, "export const value = 1;\nexport const extra = 2;\n");
		// The change of the scope invalidates the review.
		writeFileSync(file, "export const value = 3;\nexport const extra = 4;\n");
		const stale = fixture.review.status(started.jobId);
		assert.equal(
			stale?.stale,
			true,
			"the edit of the scope makes the review stale",
		);
		// The exact bytes that the reviewer read come back: the workspace
		// is the input of a review again, and the review stays invalid.
		writeFileSync(file, reviewed);
		const restored = fixture.review.status(started.jobId);
		assert.equal(
			restored?.stale,
			true,
			"a review that was invalidated does not become current again",
		);
		// A new review of the same scope is current: the workspace is the
		// input of a review again, so the invalidation of the old review
		// is its own fact and not the state of the workspace.
		const second = askForChunk(fixture.review, repo.root);
		const secondRecord = await fixture.review.wait(second.jobId, 30_000);
		assert.equal(secondRecord.status, "completed");
		assert.equal(
			secondRecord.stale,
			false,
			"the workspace holds the reviewed bytes again",
		);
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});

/**
 * A retry of a confirmation keeps the item of repair that was written.
 *
 * The list of the session of the first attempt holds the item of repair,
 * and the durable confirmation names it. The later attempt runs in
 * another session, whose list knows nothing about the item of repair:
 * the durable fact is then the only place where the id of it is, and the
 * retry does not write a second item of repair.
 */
test("a retry of a confirmation keeps the item of repair that was written", async () => {
	const list = todoList();
	const { repo, fixture, disposeWith } = await reviewedChunk({ list });
	try {
		const first = await disposeWith({
			check: { path: "src/app.ts", line: 1, result: "defect" },
			note: "the value is not the value the caller asked for",
		});
		assert.equal(first.details.status, "recorded");
		assert.equal(
			list.tasks.length,
			1,
			"the first attempt writes the item of repair",
		);
		const durable = new ReviewStore(fixture.home.dir).dispositions();
		assert.equal(durable.length, 1, "the decision of the agent is one fact");
		assert.equal(
			durable[0].todoId,
			list.tasks[0].id,
			"the durable confirmation names the item of repair",
		);

		// Another session: its list knows nothing about the item of
		// repair, so the durable fact is the only place where the id of
		// it is.
		const other = todoList();
		const again = await disposeWith(
			{
				check: { path: "src/app.ts", line: 1, result: "defect" },
				note: "the value is not the value the caller asked for",
			},
			other,
		);
		assert.equal(again.details.status, "recorded");
		assert.equal(
			other.tasks.length,
			0,
			"the retry writes no second item of repair",
		);
		const after = new ReviewStore(fixture.home.dir).dispositions();
		assert.equal(
			after.length,
			1,
			"the decision of the agent about one finding is one fact",
		);
		assert.equal(
			after[0].todoId,
			list.tasks[0].id,
			"the durable confirmation still names the item of repair",
		);
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});

/**
 * The item of repair of an issue is one item when another session holds
 * the lock of the issue.
 *
 * The lock of the creation is a file of the store: a session of another
 * process holds it while it writes the item of repair, and the session
 * of this process waits for it. The wait ends without the lock, and the
 * decision is recorded without a second item of repair.
 */
test("the item of repair of an issue is one item when another session holds the lock", async () => {
	const list = todoList();
	const { repo, fixture, record, dispose } = await reviewedChunk({ list });
	try {
		const finding = record.payload.findings.find(
			(candidate) => candidate.id === "F1",
		);
		const held = fixture.store.holdIssueLock(
			findingKey(finding),
			finding.line,
		);
		assert.ok(held, "the lock of the issue is taken by the other session");
		try {
			const outcome = await dispose({
				check: { path: "src/app.ts", line: 1, result: "defect" },
				note: "the value is not the value the caller asked for",
			});
			assert.equal(outcome.details.status, "recorded");
			assert.equal(
				list.tasks.length,
				0,
				"the item of repair of the issue belongs to the session that holds the lock",
			);
			assert.match(
				outcome.content[0].text,
				/another session/,
				"the answer names the other session",
			);
		} finally {
			held();
		}
		// The lock is free: the decision writes the item of repair.
		const again = await dispose({
			check: { path: "src/app.ts", line: 1, result: "defect" },
			note: "the value is not the value the caller asked for",
		});
		assert.equal(again.details.status, "recorded");
		assert.equal(
			list.tasks.length,
			1,
			"the item of repair is written when the lock is free",
		);
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});

/**
 * A review that was marked stale creates no item of repair.
 *
 * The review was marked stale when its input changed: the mark is a
 * latch, and a disposition that comes later honors it.
 */
test("a review that was marked stale creates no item of repair", async () => {
	const list = todoList();
	const { repo, fixture, record, dispose } = await reviewedChunk({ list });
	try {
		// The review is marked stale: the input of it changed after it
		// was captured.
		fixture.store.write({ ...record, stale: true });
		const outcome = await dispose({
			check: { path: "src/app.ts", line: 1, result: "defect" },
			note: "the value is not the value the caller asked for",
		});
		assert.equal(outcome.details.status, "recorded");
		assert.equal(
			list.tasks.length,
			0,
			"a review that was marked stale creates no item of repair",
		);
		assert.match(
			outcome.content[0].text,
			/not current any more/,
			"the answer says that the review is not current any more",
		);
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});

/**
 * The input of a review that changes while the disposition waits creates
 * no item of repair.
 *
 * The disposition waits for the list of the session, and the input of
 * the review changes in that wait: the work of the repair is work for
 * the code of today.
 */
test("the input of a review that changes while the disposition waits creates no item of repair", async () => {
	let root = "";
	const list = todoList();
	const answer = list.executeTool;
	list.executeTool = async (name, args) => {
		if (name === "todo" && args.action === "list" && root !== "") {
			// The input of the review changes while the disposition
			// waits for the list of the session.
			writeFileSync(
				join(root, "src/app.ts"),
				"export const value = 1;\nexport const extra = 3;\n",
			);
		}
		return answer(name, args);
	};
	const { repo, fixture, dispose } = await reviewedChunk({ list });
	root = repo.root;
	try {
		const outcome = await dispose({
			check: { path: "src/app.ts", line: 1, result: "defect" },
			note: "the value is not the value the caller asked for",
		});
		assert.equal(outcome.details.status, "recorded");
		assert.equal(
			list.tasks.length,
			0,
			"a review whose input changed while the disposition waited creates no item of repair",
		);
		assert.match(
			outcome.content[0].text,
			/not current any more/,
			"the answer says that the review is not current any more",
		);
	} finally {
		fixture.cleanup();
		repo.cleanup();
	}
});
