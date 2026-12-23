/**
 * The focused checks of the evidence of the live pilots.
 *
 * The pilots prove one thing about the live system: that a session really
 * called a tool, that a durable proof exists, that the temporary directory
 * of the run is gone. The checks below keep that proof honest.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	cleanupPilotSessions,
	createDeadline,
	DeadlineReached,
	missingProofError,
	probeOutputPath,
	toolCallsOf,
	transcriptNamesOf,
} from "../scripts/lib/pilot-evidence.ts";

function temporaryDirectory() {
	return mkdtempSync(join(tmpdir(), "pilot-evidence-"));
}

describe("the evidence of the live pilots", () => {
	test("removes the temporary directory of a run that keeps no evidence", () => {
		const root = temporaryDirectory();
		const sessions = join(root, "sessions");
		mkdirSync(sessions, { recursive: true });
		writeFileSync(join(sessions, "session.jsonl"), "{}\n");

		expect(cleanupPilotSessions(sessions, false)).toEqual([sessions]);
		expect(existsSync(sessions)).toBe(false);
	});

	test("keeps the temporary directory when the caller asks to keep it", () => {
		const root = temporaryDirectory();
		const sessions = join(root, "sessions");
		mkdirSync(sessions, { recursive: true });

		expect(cleanupPilotSessions(sessions, true)).toEqual([]);
		expect(existsSync(sessions)).toBe(true);
	});

	test("removes nothing when the directory of the run does not exist", () => {
		const root = temporaryDirectory();
		expect(cleanupPilotSessions(join(root, "absent"), false)).toEqual([]);
	});

	test("counts the tool calls of the session", () => {
		const transcript = [
			JSON.stringify({
				type: "message",
				message: {
					role: "assistant",
					content: [
						{
							type: "toolCall",
							id: "call_1",
							name: "todo",
							arguments: { action: "create" },
						},
						{ type: "text", text: "done" },
					],
				},
			}),
			JSON.stringify({
				type: "message",
				message: {
					role: "assistant",
					content: [
						{
							type: "toolCall",
							id: "call_2",
							name: "plan_handoff_intake",
							arguments: { handoffId: "h1" },
						},
					],
				},
			}),
		].join("\n");

		expect(toolCallsOf(transcript)).toEqual(["plan_handoff_intake", "todo"]);
	});

	test("never counts a name that is not a tool call", () => {
		const transcript = [
			JSON.stringify({
				type: "session",
				id: "session-1",
				name: "plan_handoff_intake",
			}),
			JSON.stringify({
				type: "message",
				message: {
					role: "assistant",
					name: "plan_handoff_intake",
					content: [{ type: "text", text: "no tool here" }],
				},
			}),
			JSON.stringify({
				type: "custom",
				customType: "tool-result",
				data: { name: "todo", status: "ok" },
			}),
		].join("\n");

		expect(toolCallsOf(transcript)).toEqual([]);
		// The diagnostic still names what the transcript mentions.
		expect(transcriptNamesOf(transcript)).toEqual([
			"plan_handoff_intake",
			"todo",
		]);
	});

	test("ignores a transcript that is not JSON", () => {
		expect(toolCallsOf("not json\n{\"broken\":\n")).toEqual([]);
	});

	test("names the proof that is missing", () => {
		expect(missingProofError("the durable intake receipt")).toBe(
			"the proof of the pilot is missing: the durable intake receipt",
		);
	});

	test("measures the deadline on the monotonic clock", () => {
		let now = 1_000;
		const deadline = createDeadline(500, () => now);

		expect(deadline.expired()).toBe(false);
		expect(deadline.remainingMs()).toBe(500);

		now = 1_200;
		expect(deadline.remainingMs()).toBe(300);
		expect(deadline.expired()).toBe(false);

		now = 1_500;
		expect(deadline.expired()).toBe(true);
		expect(() => deadline.assert()).toThrow(DeadlineReached);
	});

	test("names the run in the path of the evidence", () => {
		const first = probeOutputPath("2026-12-22T10:00:00-123");
		const second = probeOutputPath("2026-12-22T10:00:01-124");

		expect(first).not.toBe(second);
		expect(first).toBe("/tmp/probe-intake-out-2026-12-22T10-00-00-123.txt");
		expect(first.startsWith("/tmp/probe-intake-out-")).toBe(true);
	});
});
