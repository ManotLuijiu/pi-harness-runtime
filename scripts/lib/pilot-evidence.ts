/**
 * The shared evidence of the live pilots.
 *
 * A pilot proves one thing about the live system: that a session really
 * called a tool, that a durable receipt exists, that a temporary
 * directory is gone at the end of the run. The helpers here keep that
 * proof honest, and the focused test of the pilots covers them.
 */
import { existsSync, rmSync } from "node:fs";

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function parseJsonLine(line: string): Record<string, unknown> | undefined {
	const trimmed = line.trim();
	if (!trimmed.startsWith("{")) return undefined;
	try {
		const parsed = JSON.parse(trimmed) as unknown;
		return isRecord(parsed) ? parsed : undefined;
	} catch {
		return undefined;
	}
}

/**
 * The tools that a session really called.
 *
 * The proof of a pilot is the tool call that the session made: the
 * assistant tool-call records of the transcript give the names of the
 * tools. A record that carries a `name` field without being a tool call
 * - a server name, a session field, a tool result - says nothing about
 * the tools of the session.
 */
export function toolCallsOf(transcript: string): string[] {
	const names = new Set<string>();
	for (const line of transcript.split("\n")) {
		const record = parseJsonLine(line);
		if (!record || record.type !== "message") continue;
		const message = record.message;
		if (!isRecord(message)) continue;
		const content = message.content;
		if (!Array.isArray(content)) continue;
		for (const block of content) {
			if (!isRecord(block)) continue;
			if (block.type !== "toolCall") continue;
			const name = block.name;
			if (typeof name === "string" && name.length > 0) names.add(name);
		}
	}
	return [...names].sort();
}

/**
 * The names that the transcript carries, a diagnostic only.
 *
 * The list says what the transcript mentions, not what the session
 * called. It never proves the presence of a tool.
 */
export function transcriptNamesOf(transcript: string): string[] {
	const names = new Set<string>();
	for (const match of transcript.matchAll(/"name":"([a-z_]+)"/g)) {
		names.add(match[1] as string);
	}
	return [...names].sort();
}

/**
 * Remove the temporary directory of a pilot.
 *
 * The directory of a pilot is temporary: a repeated run must not
 * accumulate the evidence of the earlier runs. The caller that wants to
 * keep the evidence passes `keep`.
 */
export function cleanupPilotSessions(
	directory: string,
	keep: boolean,
): string[] {
	if (keep) return [];
	if (!existsSync(directory)) return [];
	rmSync(directory, { recursive: true, force: true });
	return [directory];
}

/**
 * The error of a pilot whose proof never arrived.
 *
 * The report and the exit status of a pilot say the same thing: a
 * missing proof is a failure, not a diagnostic.
 */
export function missingProofError(proof: string): string {
	return `the proof of the pilot is missing: ${proof}`;
}

/**
 * The deadline of a bounded probe.
 *
 * The deadline is absolute and measured on the monotonic clock, and the
 * output of the probe never extends it. A step that reaches the deadline
 * ends the probe.
 */
export class DeadlineReached extends Error {
	constructor(readonly budgetMs: number) {
		super(`the deadline of ${budgetMs} ms was reached`);
		this.name = "DeadlineReached";
	}
}

export function createDeadline(
	budgetMs: number,
	clock: () => number = () => performance.now(),
): {
	remainingMs: () => number;
	expired: () => boolean;
	assert: () => void;
} {
	const deadline = clock() + budgetMs;
	const remainingMs = () => Math.max(0, deadline - clock());
	return {
		remainingMs,
		expired: () => clock() >= deadline,
		assert: () => {
			if (clock() >= deadline) throw new DeadlineReached(budgetMs);
		},
	};
}

/**
 * The path of the evidence of a probe run.
 *
 * The path names the run, so two probes never overwrite the evidence of
 * each other.
 */
export function probeOutputPath(runId: string): string {
	const safe = runId.replace(/[^a-zA-Z0-9._-]/g, "-");
	return `/tmp/probe-intake-out-${safe}.txt`;
}
