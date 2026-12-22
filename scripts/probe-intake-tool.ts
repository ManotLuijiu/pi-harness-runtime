/**
 * Bounded probe: start a Pi session that loads the working-tree extension and
 * the todo extension, then report the tool inventory of that session.
 *
 * The probe owns the process group it creates, ends only that group, and
 * reports what it proved.
 */
import { spawn } from "node:child_process";
import { join } from "node:path";

const repo = "/home/frappe/pi-harness-runtime";
const todo = "/home/frappe/.pi/agent/npm/node_modules/@juicesharp/rpiv-todo/index.ts";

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
const deadline = Date.now() + 60_000;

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

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

try {
	await sleep(4000);
	child.stdin.write(`${JSON.stringify({ id: "probe-1", type: "prompt", message: "noop" })}\n`);
	await sleep(2000);
	child.stdin.write(`${JSON.stringify({ id: "probe-2", type: "get_state" })}\n`);
	await sleep(6000);
} finally {
	if (child.pid) {
		try {
			process.kill(-child.pid, "SIGTERM");
		} catch {
			/* the group is already gone */
		}
	}
	try {
		child.kill("SIGKILL");
	} catch {
		/* already reaped */
	}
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

await Bun.write("/tmp/probe-intake-out.txt", captured.join("\n"));
console.log(`lines=${captured.length}`);
console.log(`tools=${[...toolNames].sort().join(",") || "NONE"}`);
console.log(`hasIntake=${toolNames.has("plan_handoff_intake")}`);
console.log(`hasTodo=${toolNames.has("todo")}`);
if (state) console.log(`state=${state}`);
if (captured.length === 0) console.log("NO_OUTPUT");
console.log(`elapsed=${Date.now() - deadline + 60_000}ms`);
