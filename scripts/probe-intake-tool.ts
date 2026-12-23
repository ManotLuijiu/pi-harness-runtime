/**
 * Bounded probe: start a Pi session that loads the working-tree extension and
 * the todo extension, then report the tool inventory of that session.
 *
 * The probe owns the process group it creates, ends only that group, and
 * reports what it proved. The deadline of the probe is absolute and measured
 * on the monotonic clock, and the output of the probe never extends it: every
 * step checks the deadline, and the group the probe created is ended when the
 * deadline is reached. The evidence of a run is written to a path that names
 * the run, so two probes never overwrite the evidence of each other.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { join } from "node:path";

import { createDeadline, probeOutputPath } from "./lib/pilot-evidence.ts";

const repo = "/home/frappe/pi-harness-runtime";
const todo = "/home/frappe/.pi/agent/npm/node_modules/@juicesharp/rpiv-todo/index.ts";

const BUDGET_MS = 60_000;
const RUN_ID = `${Date.now()}-${process.pid}`;
const OUTPUT_PATH = probeOutputPath(RUN_ID);

const args = [
	"--mode",
	"rpc",
	"--no-session",
	"--no-extensions",
	"--no-mcp",
	"--no-skills",
	"--no-prompt-templates",
	"-e",
	join(repo, "index.ts"),
	"-e",
	todo,
];

const child = spawn("pi", args, {
	cwd: repo,
	stdio: ["pipe", "pipe", "pipe"],
	detached: true,
});

const captured: string[] = [];
let buffer = "";
const deadline = createDeadline(BUDGET_MS);

child.stdout.on("data", (chunk: Buffer) => {
	buffer += chunk.toString("utf8");
	let index = buffer.indexOf("\n");
	while (index >= 0) {
		const line = buffer.slice(0, index).trim();
		buffer = buffer.slice(index + 1);
		if (line) captured.push(line);
		index = buffer.indexOf("\n");
	}
});
child.stderr.on("data", (chunk: Buffer) => {
	captured.push(`[stderr] ${chunk.toString("utf8").trim()}`);
});

/**
 * The end of the group that the probe created.
 *
 * The probe ends only the group it created, and it reaps the child: a
 * group that survives the probe outlives its owner.
 */
async function endOwnedGroup(target: ChildProcess): Promise<void> {
	if (!target.pid) return;
	try {
		process.kill(-target.pid, "SIGTERM");
	} catch {
		/* the group is already gone */
	}
	if (await waitForExit(target, 1_000)) return;
	try {
		process.kill(-target.pid, "SIGKILL");
	} catch {
		/* the group is already gone */
	}
	try {
		target.kill("SIGKILL");
	} catch {
		/* already reaped */
	}
}

function waitForExit(target: ChildProcess, ms: number): Promise<boolean> {
	if (target.exitCode !== null || target.signalCode !== null) {
		return Promise.resolve(true);
	}
	return new Promise((resolve) => {
		const timer = setTimeout(() => resolve(false), ms);
		target.once("exit", () => {
			clearTimeout(timer);
			resolve(true);
		});
	});
}

/**
 * A step that never sleeps past the deadline of the probe.
 */
const sleep = async (ms: number): Promise<void> => {
	await new Promise((resolve) =>
		setTimeout(resolve, Math.min(ms, deadline.remainingMs())),
	);
	deadline.assert();
};

let probeError = "";
try {
	await sleep(4000);
	child.stdin.write(`${JSON.stringify({ id: "probe-1", type: "prompt", message: "noop" })}\n`);
	await sleep(2000);
	child.stdin.write(`${JSON.stringify({ id: "probe-2", type: "get_state" })}\n`);
	await sleep(6000);
} catch (error) {
	probeError = error instanceof Error ? error.message : String(error);
} finally {
	await endOwnedGroup(child);
}

const toolNames = new Set<string>();
let state = "";
for (const line of captured) {
	try {
		const record = JSON.parse(line) as Record<string, unknown>;
		const tools = record.tools as Array<{ name?: string }> | undefined;
		if (Array.isArray(tools)) {
			for (const tool of tools) if (tool?.name) toolNames.add(tool.name);
		}
		if (record.type === "state") {
			state = line.slice(0, 2000);
		}
	} catch {
		/* not a JSON line */
	}
}

await Bun.write(OUTPUT_PATH, captured.join("\n"));
console.log(`output=${OUTPUT_PATH}`);
console.log(`lines=${captured.length}`);
console.log(`tools=${[...toolNames].sort().join(",") || "NONE"}`);
console.log(`hasIntake=${toolNames.has("plan_handoff_intake")}`);
console.log(`hasTodo=${toolNames.has("todo")}`);
if (state) console.log(`state=${state}`);
if (captured.length === 0) console.log("NO_OUTPUT");
console.log(`elapsed=${Math.round(BUDGET_MS - deadline.remainingMs())}ms`);
console.log(`deadlineReached=${deadline.expired()}`);
if (probeError) console.log(`error=${probeError}`);
if (probeError || captured.length === 0) {
	// The probe proved nothing: the exit status says the same thing.
	process.exitCode = 1;
}
