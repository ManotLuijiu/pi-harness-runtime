/**
 * The progress of a request that the harness observes.
 *
 * The open work of a request is the list of its todos, but a chunk that
 * edits files does not always change that list: the agent works, the todo
 * keeps its id and its status, and the list alone cannot tell that work
 * from a loop.
 *
 * The harness observes the tool calls of the request and counts the ones
 * that changed the state of the workspace. The counter is the bounded
 * evidence of the progress: it is a number, it belongs to the request, and
 * a change of it means that the request moved.
 *
 * The text of a call is never the proof. A command that prints the word
 * "rm" does not remove a file, and a command that removes nothing does not
 * move the request. The text of a call only says whether the state has to
 * be looked at; the state before and after the call decides.
 *
 * The counter is not a judgement about the quality of the work. A call
 * that changed a file counts, even when the change was wrong: the
 * lifecycle of the request only needs to know that the agent did
 * something, and the review of the diff decides whether it was right.
 */

import type { Observation } from "./workspace-fingerprint.ts";

/**
 * The tools that write into a file by themselves.
 */
const FILE_TOOLS = new Set(["edit", "write"]);

/**
 * The shell calls that may write into a file.
 */
const SHELL_TOOLS = new Set(["bash", "powershell", "shell"]);

/**
 * The commands that only read.
 *
 * A call that only reads does not have to be verified: it cannot change
 * the state. Every other call is verified, so a change through a command
 * that nobody knows is still seen.
 */
const READ_ONLY_COMMANDS = new Set([
	"ls",
	"cat",
	"head",
	"tail",
	"grep",
	"egrep",
	"fgrep",
	"rg",
	"ag",
	"wc",
	"stat",
	"file",
	"pwd",
	"echo",
	"printf",
	"date",
	"whoami",
	"id",
	"uname",
	"which",
	"type",
	"env",
	"printenv",
	"ps",
	"sleep",
	"true",
	"false",
	"test",
	"basename",
	"dirname",
	"realpath",
	"readlink",
	"du",
	"df",
	"tree",
	"jq",
	"man",
	"help",
	"diff",
	"cmp",
	"md5sum",
	"sha256sum",
	"nl",
	"cut",
	"tr",
	"paste",
	"comm",
	"od",
	"xxd",
	"strings",
	"uptime",
	"hostname",
	"less",
	"more",
	"seq",
	"tac",
	"rev",
]);

/**
 * The Git commands that only read.
 */
const READ_ONLY_GIT = new Set([
	"status",
	"log",
	"diff",
	"show",
	"branch",
	"remote",
	"rev-parse",
	"ls-files",
	"blame",
	"describe",
	"shortlog",
	"cat-file",
	"config",
	"tag",
	"whatchanged",
	"diff-tree",
	"show-ref",
	"name-rev",
	"grep",
	"reflog",
]);

/**
 * May the call change a file?
 *
 * The answer is not a proof: it only says that the state of the workspace
 * has to be looked at. A call that only reads is cheap to skip, and every
 * other call is verified by the fingerprint of the state, so a command
 * that only prints the word "rm" never counts as progress.
 */
export function mightChangeFiles(toolName: string, input?: unknown): boolean {
	const name = (toolName ?? "").trim();
	// The tools that write into a file write into it themselves.
	if (FILE_TOOLS.has(name)) return true;
	if (!SHELL_TOOLS.has(name)) return false;
	const command = commandOf(input);
	if (!command) return false;
	// A redirection writes into a file.
	if (/(?:^|[^0-9a-zA-Z_>\-])>{1,2}\s*[^\s|&;]/.test(command)) return true;
	const parts = commandParts(command);
	if (parts.length === 0) return false;
	return parts.some((part) => !isReadOnlyPart(part));
}

/**
 * The command of a shell call.
 */
function commandOf(input: unknown): string {
	if (!input || typeof input !== "object") return "";
	const record = input as Record<string, unknown>;
	for (const key of ["command", "cmd", "script", "code"]) {
		const value = record[key];
		if (typeof value === "string") return value;
	}
	return "";
}

/**
 * The parts of a command line.
 *
 * The quoted text is data, not a command: "echo 'rm'" prints a word, it
 * does not remove a file. A command line can hold several parts, and every
 * part has its own command.
 */
function commandParts(command: string): string[][] {
	const withoutText = command
		.replace(/'[^']*'/g, " ")
		.replace(/"[^"]*"/g, " ");
	return withoutText
		.split(/[;&|\n]+/)
		.map((part) => part.trim())
		.filter(Boolean)
		.map((part) =>
			part
				.split(/[^A-Za-z0-9_.\-/]+/)
				.filter(Boolean)
				.map((word) => word.replace(/^.*\//, "").toLowerCase()),
		)
		.filter((words) => words.length > 0);
}

/**
 * Does the part of a command line only read?
 *
 * The command of a part is its first word. An option and an environment
 * assignment are not commands.
 */
function isReadOnlyPart(words: string[]): boolean {
	const commandWords = words.filter(
		(word) => !word.includes("=") && !word.startsWith("-"),
	);
	const command = commandWords[0] ?? "";
	if (command === "git") return READ_ONLY_GIT.has(commandWords[1] ?? "");
	return READ_ONLY_COMMANDS.has(command);
}

/**
 * The path of the file that a call writes into.
 *
 * The tools of Pi name the file they write ("path"), so the fingerprint of
 * a structured call is the fingerprint of that one file.
 */
export function pathOfCall(toolName: string, input?: unknown): string | undefined {
	const name = (toolName ?? "").trim();
	if (!FILE_TOOLS.has(name)) return undefined;
	if (!input || typeof input !== "object") return undefined;
	const record = input as Record<string, unknown>;
	for (const key of ["path", "file", "filePath"]) {
		const value = record[key];
		if (typeof value === "string" && value.trim()) return value.trim();
	}
	return undefined;
}

/**
 * Reads the fingerprint of the state that a call may change.
 *
 * The observation is read before and after the call: the difference of the
 * two is the change of the call. The observation also says how much of the
 * workspace it covered, because an observation that could not read a part
 * of the workspace is not evidence that the workspace did not change.
 */
export type FingerprintReader = (
	toolName: string,
	input: unknown,
) => Observation;

export interface RequestProgressOptions {
	/** Reads the fingerprint of the state that a call may change. */
	fingerprint: FingerprintReader;
}

/** A call that is running. */
interface RunningCall {
	toolName: string;
	input: unknown;
	before: Observation;
}

/**
 * The progress of the request that is running.
 *
 * The counter is bounded in size and it belongs to the request: a new
 * request of the human starts a new counter, because the progress of the
 * old one says nothing about the new one.
 */
export class RequestProgress {
	private count = 0;
	private readonly options: RequestProgressOptions;
	private readonly running = new Map<string, RunningCall>();
	private observation: Observation | undefined;

	constructor(options: RequestProgressOptions) {
		this.options = options;
	}

	/**
	 * A call begins.
	 *
	 * The state before the call is read now, so the difference to the
	 * state after the call is the change of the call. A call that cannot
	 * change a file is not watched at all.
	 */
	beginCall(callId: string, toolName: string, input: unknown): void {
		if (!callId) return;
		if (!mightChangeFiles(toolName, input)) return;
		this.running.set(callId, {
			toolName,
			input,
			before: this.options.fingerprint(toolName, input),
		});
	}

	/**
	 * A call ended.
	 *
	 * A call that failed changed nothing that can be shown. A call that
	 * succeeded but left the state as it was is not progress either: the
	 * text of the call is not the proof, the state is.
	 *
	 * An observation that could not read the workspace says nothing about
	 * the change: it is neither progress nor a verified no-progress, and
	 * the reason of the observation says so.
	 */
	endCall(callId: string, isError: boolean): void {
		const call = this.running.get(callId);
		if (!call) return;
		this.running.delete(callId);
		const after = this.options.fingerprint(call.toolName, call.input);
		// The outcome of the comparison covers both observations: a pair
		// that cannot be compared keeps the reason of the uncertainty.
		const comparison = compare(call.before, after);
		this.observation = comparison.observation;
		if (isError) return;
		if (!comparison.changed) return;
		this.noteChange();
	}

	/**
	 * The reason of an observation that could not see the whole workspace.
	 *
	 * The reason is empty when the workspace was observed completely. A
	 * pause that follows a limited observation is not a verified
	 * no-progress: the reason says that the observation was limited.
	 */
	observationReason(): string | undefined {
		const observation = this.observation;
		if (!observation || observation.coverage === "complete") return undefined;
		return (
			observation.reason ??
			"the observation of the workspace was limited, so a change of the files could not be verified"
		);
	}

	/**
	 * A call changed a file.
	 */
	noteChange(): void {
		this.count += 1;
	}

	/**
	 * The token of the progress of the request.
	 *
	 * The token is empty when nothing changed: a request that changed
	 * nothing has no progress to show.
	 */
	token(): string {
		return this.count === 0 ? "" : `c${this.count}`;
	}

	/** How many changes the request made. */
	get changeCount(): number {
		return this.count;
	}

	/**
	 * A new request of the human begins.
	 *
	 * The progress of the old request is its own: the new one starts with
	 * an empty counter. The calls that are running belong to the old
	 * request as well, so their change says nothing about the new one.
	 */
	reset(): void {
		this.count = 0;
		this.running.clear();
		this.observation = undefined;
	}
}

/**
 * The outcome of the comparison of two observations.
 *
 * The outcome covers both observations, because a pair that cannot be
 * compared is not evidence that nothing changed.
 */
interface Comparison {
	/** Did the state change in a way that could be shown? */
	changed: boolean;
	/** The observation of the pair: its coverage and its reason. */
	observation: Observation;
}

/**
 * Compare the two observations of a call.
 *
 * Two observations describe the same state when they covered the same
 * amount of the workspace and neither of them is unknown. Such a pair
 * shows a change or shows that nothing changed.
 *
 * A pair that cannot be compared shows nothing: it is neither progress
 * nor a verified no-progress. The reason of the uncertainty survives, so
 * the pause of the request never announces that the files did not change
 * when nobody could see them.
 */
function compare(before: Observation, after: Observation): Comparison {
	if (!comparable(before, after)) {
		return { changed: false, observation: unknownOutcome(before, after) };
	}
	if (after.digest === before.digest) {
		// The state did not change, and the observation saw everything it
		// covered. A limited observation keeps its reason: the content of
		// the files that were not read was never seen.
		return { changed: false, observation: after };
	}
	return { changed: true, observation: after };
}

/**
 * Can two observations be compared?
 *
 * Two observations describe the same state when they covered the same
 * amount of the workspace. An observation that covered more or less says
 * nothing about the change, and an unknown observation says nothing at
 * all: neither of them is a verified no-progress.
 */
function comparable(before: Observation, after: Observation): boolean {
	if (before.coverage === "unknown" || after.coverage === "unknown") return false;
	return before.coverage === after.coverage;
}

/**
 * The observation of a pair that cannot be compared.
 *
 * The reason of the uncertain side survives, so the caller can tell an
 * unknown difference from a verified no-change.
 */
function unknownOutcome(before: Observation, after: Observation): Observation {
	const reasons = [
		...new Set(
			[before.reason, after.reason].filter((reason): reason is string =>
				Boolean(reason),
			),
		),
	];
	const reason =
		reasons.length > 0
			? reasons.join("; ")
			: "the two observations did not cover the same amount of the workspace";
	return { digest: "", coverage: "unknown", reason };
}
