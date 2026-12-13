/**
 * The enforcement of the fallback deadline in the installed Pi.
 *
 * The suite of the segment (test/tool-fallback-timeout.test.mjs) exercises
 * the helper of the harness (runPtyProbe), so it proves the deadline and
 * the cleanup of the helper. It does not prove that the deadline reaches
 * the executor of the host: the real bash tool of the installed Pi is
 * what turns the field `timeout` of the input into a bound.
 *
 * The case therefore drives the two halves of the real path:
 *
 *   the installed copy of the harness writes the deadline into the input
 *   of the call, and the real bash tool of the installed Pi honours it.
 *
 * The work runs in a bun process, because the installed copy of the
 * harness ships TypeScript sources and the runtime of the extension is
 * bun (a node runtime cannot strip the types of a file under
 * node_modules). The case therefore works under both suites of the
 * repository.
 *
 * Nothing here needs a model and nothing here replays the original
 * diagnostic of the incident: the command is disposable, the deadline is
 * short and the whole case runs under a hard outer deadline.
 *
 * The case needs the installation of Pi on the machine. A machine without
 * it cannot prove anything about it, so the case is skipped and says so.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

const AGENT_HOME = join(homedir(), ".pi", "agent");

/**
 * Compare two version directories of the installation.
 *
 * The releases of the installation are directories of a version, so the
 * newest one is the one with the highest numbers.
 */
function compareVersions(left, right) {
	const parts = (value) => value.split(".").map((part) => Number(part) || 0);
	const a = parts(left);
	const b = parts(right);
	for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
		const diff = (a[index] ?? 0) - (b[index] ?? 0);
		if (diff !== 0) return diff;
	}
	return 0;
}

/**
 * The bash tool of the newest installed Pi that ships one.
 */
function installedBashModule() {
	const releases = join(AGENT_HOME, "install", "releases");
	if (!existsSync(releases)) return undefined;
	const versions = readdirSync(releases)
		.filter((version) => existsSync(join(releases, version, "node_modules")))
		.sort(compareVersions)
		.reverse();
	for (const version of versions) {
		const module = join(
			releases,
			version,
			"node_modules",
			"@earendil-works",
			"pi-coding-agent",
			"dist",
			"core",
			"tools",
			"bash.js",
		);
		if (existsSync(module)) return module;
	}
	return undefined;
}

/**
 * The budget of the calls of the installed copy of the harness.
 */
function installedBudgetModule() {
	const module = join(
		AGENT_HOME,
		"npm",
		"node_modules",
		"pi-harness-runtime",
		"harness",
		"tool-budget-wiring.ts",
	);
	return existsSync(module) ? module : undefined;
}

/**
 * The probe that runs in the bun process.
 *
 * It imports the installed copy of the harness and the real bash tool of
 * the installed Pi, lets the harness write the deadline into the input of
 * the call, runs the call and reports what happened as one line of JSON.
 */
const PROBE = `
import { pathToFileURL } from "node:url";

const { createBashTool } = await import(
	pathToFileURL(process.env.PROBE_BASH_MODULE).href
);
const { applyToolCallBudgetForTool } = await import(
	pathToFileURL(process.env.PROBE_BUDGET_MODULE).href
);

const input = process.env.PROBE_EXPLICIT_TIMEOUT
	? { command: process.env.PROBE_COMMAND, timeout: Number(process.env.PROBE_EXPLICIT_TIMEOUT) }
	: { command: process.env.PROBE_COMMAND };
const application = applyToolCallBudgetForTool("bash", input, undefined);
const started = Date.now();
let ok = true;
let error = null;
let text = "";
try {
	const tool = createBashTool(process.env.PROBE_CWD);
	const result = await tool.execute("call-1", input, undefined, undefined, undefined);
	text = String(result?.content?.[0]?.text ?? "");
} catch (failure) {
	ok = false;
	error = String(failure?.message ?? failure);
}
process.stdout.write(
	JSON.stringify({
		applied: application.applied,
		source: application.budget?.source ?? null,
		deadlineMs: application.budget?.deadlineMs ?? null,
		hostTimeoutSeconds: application.budget?.hostTimeoutSeconds ?? null,
		reason: application.reason,
		inputTimeout: input.timeout ?? null,
		ok,
		error,
		text,
		elapsedMs: Date.now() - started,
	}) + "\\n",
);
`;

/**
 * Run the probe in a bun process and read its answer.
 *
 * The probe is bounded by the outer deadline of the case: a probe that
 * does not answer is a failure of the case, not a probe that waits.
 */
function runProbe(options, milliseconds) {
	const cwd = mkdtempSync(join(tmpdir(), "pi-fallback-installed-"));
	const script = join(cwd, "probe.mjs");
	writeFileSync(script, PROBE);
	return new Promise((resolve) => {
		const child = spawn(
			"bun",
			[script],
			{
				cwd,
				env: {
					...process.env,
					PROBE_BASH_MODULE: installedBashModule(),
					PROBE_BUDGET_MODULE: installedBudgetModule(),
					PROBE_CWD: cwd,
					PROBE_COMMAND: options.command,
					...(options.explicitTimeout
						? { PROBE_EXPLICIT_TIMEOUT: String(options.explicitTimeout) }
						: {}),
				},
				stdio: ["ignore", "pipe", "pipe"],
			},
		);
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (chunk) => {
			stdout += String(chunk);
		});
		child.stderr.on("data", (chunk) => {
			stderr += String(chunk);
		});
		const timer = setTimeout(() => {
			child.kill("SIGKILL");
		}, milliseconds);
		child.on("close", (code) => {
			clearTimeout(timer);
			const line = stdout.trim().split("\n").filter(Boolean).pop() ?? "";
			let answer;
			try {
				answer = JSON.parse(line);
			} catch {
				answer = undefined;
			}
			resolve({ code, answer, stderr, cwd });
		});
	});
}

const bashModule = installedBashModule();
const budgetModule = installedBudgetModule();
const installed = Boolean(bashModule && budgetModule);
const skip = installed
	? false
	: "the installation of Pi is not on this machine, so the case cannot prove anything about it";

test("the fallback deadline of the installed harness reaches the bash tool of the installed Pi", { skip, timeout: 60_000 }, async () => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-fallback-installed-"));
	const marker = join(cwd, "marker");
	const previous = process.env.PI_HARNESS_SHELL_FALLBACK_TIMEOUT_S;
	process.env.PI_HARNESS_SHELL_FALLBACK_TIMEOUT_S = "2";
	try {
		// A call whose scope of the request is unknown gets the fallback.
		// The command is disposable: it writes a marker five seconds after
		// the start, and the marker never appears when the command is
		// killed with its children.
		const outcome = await runProbe(
			{ command: `sleep 5; touch ${JSON.stringify(marker)}` },
			30_000,
		);
		assert.ok(outcome.answer, `the probe did not answer: ${outcome.stderr}`);
		const answer = outcome.answer;
		assert.equal(answer.applied, true);
		assert.equal(answer.source, "fallback");
		assert.equal(answer.deadlineMs, 2000);
		// The deadline reaches the host as the field the bash tool reads.
		// The host timeout carries a margin over the deadline, so it is a
		// little larger than the deadline and still small.
		assert.equal(answer.inputTimeout, answer.hostTimeoutSeconds);
		assert.ok(
			answer.inputTimeout >= 2 && answer.inputTimeout <= 5,
			`the host timeout was ${answer.inputTimeout}`,
		);
		// The host ended the call with its documented message, inside the
		// bound of the fallback.
		assert.equal(answer.ok, false);
		assert.match(String(answer.error), /timed out after \d+ seconds/i);
		assert.ok(answer.elapsedMs < 15_000, `the call returned after ${answer.elapsedMs}ms`);
		// The command was killed with its children: the marker of the
		// command would appear five seconds after the start, and the
		// assertion runs after that moment.
		await new Promise((resolve) => setTimeout(resolve, 3_000));
		assert.equal(existsSync(marker), false);
	} finally {
		if (previous === undefined) {
			delete process.env.PI_HARNESS_SHELL_FALLBACK_TIMEOUT_S;
		} else {
			process.env.PI_HARNESS_SHELL_FALLBACK_TIMEOUT_S = previous;
		}
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("an explicit longer timeout survives in the installed Pi", { skip, timeout: 60_000 }, async () => {
	const previous = process.env.PI_HARNESS_SHELL_FALLBACK_TIMEOUT_S;
	process.env.PI_HARNESS_SHELL_FALLBACK_TIMEOUT_S = "2";
	try {
		const outcome = await runProbe(
			{ command: "echo ready", explicitTimeout: 60 },
			30_000,
		);
		assert.ok(outcome.answer, `the probe did not answer: ${outcome.stderr}`);
		const answer = outcome.answer;
		// The harness neither shortens nor extends a timeout that the call
		// declares: it only names the budget of the call.
		assert.equal(answer.applied, false);
		assert.match(String(answer.reason), /declares its own timeout/i);
		// The explicit timeout of the call wins over the fallback.
		assert.equal(answer.inputTimeout, 60);
		// The call completes.
		assert.equal(answer.ok, true);
		assert.match(String(answer.text), /ready/);
	} finally {
		if (previous === undefined) {
			delete process.env.PI_HARNESS_SHELL_FALLBACK_TIMEOUT_S;
		} else {
			process.env.PI_HARNESS_SHELL_FALLBACK_TIMEOUT_S = previous;
		}
	}
});
