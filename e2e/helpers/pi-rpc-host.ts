/**
 * The host of the live acceptances: the real pi in its headless RPC mode.
 *
 * The commands are JSON lines on stdin, the events of the session are JSON
 * lines on stdout. The host stays alive between the prompts, so a deadline or
 * a wait that belongs to the harness arrives while the session is idle.
 *
 * The host is the installed release of the machine (`pi --version` reports the
 * release of `~/.pi/agent/install/current-version`), not the dependency of
 * the repository. The extension of the repository imports only types from the
 * SDK, so the runtime of the extension is the runtime of the host.
 */

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** The log of the harness. */
export const HARNESS_LOG = "/tmp/pi-harness.log";

/**
 * The options of the host.
 */
export interface PiRpcHostOptions {
	/** The directory the session runs in. */
	workDir: string;
	/** The directory of the sessions of the host. */
	sessionDir: string;
	/** The extra environment of the host. */
	env?: Record<string, string>;
	/** The model of the session. */
	model?: string;
	/**
	 * The extensions of the host.
	 *
	 * The default is the harness of this repository and the todo provider.
	 */
	extensions?: string[];
}

/**
 * The part of the harness log that a run wrote.
 *
 * The log of the harness is shared by every session of the machine, so a run
 * reads only what was written after it started.
 */
export class HarnessLogTail {
	private readonly offset: number;
	private readonly path: string;

	constructor(path: string = HARNESS_LOG) {
		this.path = path;
		this.offset = existsSync(path) ? statSync(path).size : 0;
	}

	read(): string {
		if (!existsSync(this.path)) return "";
		return readFileSync(this.path, "utf-8").slice(this.offset);
	}

	/** Wait until the log holds the marker. */
	async waitFor(marker: string, timeoutMs: number): Promise<string | null> {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			const text = this.read();
			if (text.includes(marker)) return text;
			await sleep(500);
		}
		return null;
	}
}

/**
 * The host of the acceptance.
 */
export class PiRpcHost {
	private readonly child: ChildProcessWithoutNullStreams;
	/** The number of turns the session finished. */
	turns = 0;
	/**
	 * The moments at which a turn of the session started.
	 *
	 * A turn that starts is the evidence that the session ran again. A turn
	 * that ends is the evidence that it finished, and a session that keeps
	 * working never ends a turn: Pi drains the queued messages before it
	 * reports the end of a run, so the end of a run may come long after the
	 * work has resumed.
	 */
	readonly turnStarts: number[] = [];
	/**
	 * The moments at which the model answered with a text.
	 *
	 * The proof that the work really happened: the model produced output.
	 */
	readonly answers: number[] = [];
	/** The number of times the session settled. */
	settled = 0;
	/** The text of the last answer of the model. */
	lastAnswer = "";
	/**
	 * The texts of the answers of the model, in the order they arrived.
	 *
	 * The first answer of a case may be the malformed text of the provider,
	 * so the texts are kept apart: the last answer alone would hide it.
	 */
	readonly answerTexts: string[] = [];
	/**
	 * The texts of the assistant messages, in the order they arrived.
	 *
	 * The end of the turn repeats the answer of the model, so the answers
	 * are counted at the end of the message alone: the count of the answers
	 * is the count of the messages.
	 */
	readonly messageEndTexts: string[] = [];
	/** The lines of the protocol that are not events and not answers. */
	readonly notes: string[] = [];
	/** The types of the events of the session, with a short preview. */
	readonly events: string[] = [];
	/**
	 * The errors of the extensions, in the order they arrived.
	 *
	 * The protocol of the host reports an error of an extension as an event
	 * of its own: the name of the event that threw, the message of the error
	 * and the stack. An acceptance that proves that the harness does not
	 * crash reads them here: the stderr of the host carries no error of an
	 * event handler.
	 */
	readonly extensionErrors: string[] = [];
	/** The rows of the footer of the session, in the order they arrived. */
	readonly statusRows: string[] = [];
	/**
	 * The notifications of the extensions, in the order they arrived.
	 *
	 * The RPC context of the host answers a notification of an extension
	 * command with an event of its own, so the answer of a command of the
	 * harness (the trace of the session, for example) is readable here.
	 */
	readonly notifications: string[] = [];
	/** The responses of the protocol of the host. */
	readonly responses: any[] = [];

	constructor(options: PiRpcHostOptions) {
		const repoRoot = join(import.meta.dir, "..", "..");
		const extensions = options.extensions ?? [
			join(repoRoot, "index.ts"),
			join(
				homedir(),
				".pi",
				"agent",
				"npm",
				"node_modules",
				"@juicesharp",
				"rpiv-todo",
				"index.ts",
			),
		];
		const args = [
			"--mode",
			"rpc",
			// The published packages of the machine are not loaded: the
			// acceptance runs the harness of this repository.
			"--no-extensions",
		];
		for (const extension of extensions) {
			args.push("--extension", extension);
		}
		args.push(
			"--session-dir",
			options.sessionDir,
			"--model",
			options.model ?? "minimax/MiniMax-M2.7",
		);
		this.child = spawn("pi", args, {
			cwd: options.workDir,
			env: { ...process.env, ...(options.env ?? {}) },
			stdio: ["pipe", "pipe", "pipe"],
		});
		this.child.stdout.on("data", (chunk: Buffer) => this.onStdout(chunk));
		this.child.stderr.on("data", (chunk: Buffer) => {
			this.notes.push(`stderr: ${chunk.toString().trim()}`);
		});
	}

	private onStdout(chunk: Buffer): void {
		for (const line of chunk.toString().split("\n")) {
			const trimmed = line.trim();
			if (!trimmed) continue;
			let event: any;
			try {
				event = JSON.parse(trimmed);
			} catch {
				this.notes.push(`stdout: ${trimmed.slice(0, 300)}`);
				continue;
			}
			this.recordEvent(event);
		}
	}

	/**
	 * Record one event of the session.
	 *
	 * The counters of the host are the evidence of the acceptances: the start
	 * of a turn says that the session ran again, the answer of the model says
	 * that the work really happened, and the end of a turn says that the
	 * session finished.
	 */
	private recordEvent(event: any): void {
		this.recordCounters(event);
		this.recordRows(event);
		// The error of an extension is the crash of a handler of the
		// session, and the protocol of the host is the only place that
		// carries it.
		if (event?.type === "extension_error") {
			this.extensionErrors.push(
				`${event?.event ?? "unknown"}: ${event?.error ?? ""} ${
					event?.stack ?? ""
				}`.trim(),
			);
		}
		this.events.push(
			`${event?.type ?? "unknown"}: ${JSON.stringify(
				event?.message?.content ?? event?.content ?? event?.reason ?? "",
			).slice(0, 120)}`,
		);
		const text = textOf(event?.message?.content ?? event?.content);
		if (text.length > 0 && isAssistant(event)) {
			this.answers.push(Date.now());
			this.lastAnswer = text.slice(0, 400);
			this.answerTexts.push(text);
		}
		// The end of the message is the end of one answer of the model.
		if (event?.type === "message_end" && isAssistant(event)) {
			this.messageEndTexts.push(textOf(event?.message?.content));
		}
	}

	/**
	 * Record the counters of the host.
	 *
	 * The counters are the evidence of the acceptances: the start of a turn
	 * says that the session ran again, the answer of the model says that the
	 * work really happened, and the end of a turn says that the session
	 * finished.
	 */
	private recordCounters(event: any): void {
		if (event?.type === "agent_end") this.turns += 1;
		if (event?.type === "agent_settled") this.settled += 1;
		if (event?.type === "turn_start") this.turnStarts.push(Date.now());
		if (event?.type === "response") {
			this.responses.push(event);
		}
	}

	/**
	 * Record the rows of the footer and the notifications of the extensions.
	 *
	 * The RPC context of the host answers a notification of an extension
	 * command with an event of its own, so the answer of a command of the
	 * harness is readable here.
	 */
	private recordRows(event: any): void {
		if (event?.method === "setStatus") {
			this.statusRows.push(String(event?.statusText ?? ""));
		}
		if (event?.method === "notify") {
			this.notifications.push(String(event?.message ?? ""));
		}
	}

	/** Send a command to the host. */
	send(command: Record<string, unknown>): void {
		this.child.stdin.write(`${JSON.stringify(command)}\n`);
	}

	/** Ask the model something. */
	async prompt(text: string): Promise<void> {
		this.send({ type: "prompt", message: text });
	}

	async stop(): Promise<void> {
		try {
			this.child.stdin.end();
		} catch {
			// The pipe is gone either way.
		}
		this.child.kill("SIGTERM");
		await sleep(500);
		if (!this.child.killed) this.child.kill("SIGKILL");
	}
}

/**
 * The failures of an acceptance.
 */
export class Checklist {
	readonly failures: string[] = [];

	/**
	 * Record a check.
	 *
	 * A check that passes is printed, a check that fails is printed as a
	 * failure and remembered.
	 */
	check(condition: boolean, message: string): void {
		if (condition) {
			console.log(`ok   ${message}`);
			return;
		}
		this.failures.push(message);
		console.error(`FAIL ${message}`);
	}
}

/**
 * Wait for the given number of milliseconds.
 */
export function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Whether an event of the session carries an answer of the model.
 *
 * The events of the session carry the messages of every role, and only the
 * answer of the model is the work that the acceptance observes.
 */
function isAssistant(event: any): boolean {
	const role = event?.message?.role;
	if (typeof role === "string") return role === "assistant";
	// The delta of a message update is always the message of the model.
	return event?.type === "message_update";
}

/**
 * The text of a message of the session.
 *
 * The content of a message is a list of parts, and only the parts of the
 * type "text" carry an answer of the model.
 */
function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter(
			(part: any): part is { type: string; text?: string } =>
				typeof part === "object" && part !== null && part.type === "text",
		)
		.map((part) => String(part.text ?? ""))
		.join("")
		.trim();
}
