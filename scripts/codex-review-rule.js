/**
 * The rule that makes Codex send a review to the mailbox of Pi.
 *
 * Codex answers a review that the user asks for in its own chat, and Pi
 * never sees it. The rule tells Codex to send it over the bridge. It lives
 * in `AGENTS.md` of the Codex config home, which Codex reads when a session
 * starts.
 *
 * The file belongs to the user. Only the text between the two marks is ours:
 *
 * - every other byte of the file stays as it is,
 * - a block that the user edited is left alone,
 * - a block that the user removed is not added again (the durable opt-out),
 * - a file that cannot be changed safely is left alone.
 *
 * The state file holds the hash of the block that was written last. It tells
 * an old block of ours from a block of the user, and a removed block from a
 * block that was never there. It is a file of its own, because an older
 * version of the automatic setup rewrites its state without unknown fields.
 */

import { createHash, randomBytes } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/** Raise the version when the text of the rule changes. */
export const RULE_VERSION = 1;

const RULE_HEADING = "# Reviews of MiniMax's work";

/**
 * The action decides what the session of Pi is told. `review` asks it to
 * write a review itself and forbids it to implement anything, so findings
 * travel as `implement`.
 */
export const RULE_TEXT = `${RULE_HEADING}

When the user asks you to review work of MiniMax or Pi, send the complete review to MiniMax's mailbox with \`agent_send\` (MCP server \`pi-harness\`) before your final answer.

- Use the action \`implement\` when there are findings to fix, and \`inform\` when there are none. Do not use the action \`review\`: it asks MiniMax to write a review.
- Put every finding with file and line into \`payload\`. Add that the review gives no permission for a release or for a change of production or live data.
- Send it once, and say whether it was accepted.
- Do not send it when the user says not to, or when a program started you and reads your answer (\`codex exec\`).`;

const START_MARK = /<!-- pi-harness-runtime:start v(\d+) -->/g;
/** Every piece of a mark, also of a mark with a typing error. */
const MARK_PIECE = /pi-harness-runtime:/g;
const END_MARK = "<!-- pi-harness-runtime:end -->";

export const RULE_BLOCK = `<!-- pi-harness-runtime:start v${RULE_VERSION} -->\n${RULE_TEXT}\n${END_MARK}`;

/** What a run did, or why it did nothing. */
export const RULE_STATUS = {
	written: "written",
	present: "present",
	missing: "missing",
	edited: "edited",
	optedOut: "opted-out",
	unsafe: "unsafe-file",
	failed: "failed",
};

export function reviewRulePath(configHome) {
	return join(configHome, "AGENTS.md");
}

/** The state of the rule, next to the state of the automatic setup. */
export function reviewRuleStatePath(configHome, home = homedir()) {
	const key = createHash("sha256").update(configHome).digest("hex").slice(0, 16);
	return join(home, ".pi-harness-runtime", "codex-autosetup", `${key}.review-rule.json`);
}

const hashOf = (text) => createHash("sha256").update(text).digest("hex");

/**
 * The state of the rule.
 *
 * A state that exists and cannot be read is an error, not an empty state:
 * an empty state would add a block again that the user removed.
 */
function readRuleState(configHome, home) {
	const path = reviewRuleStatePath(configHome, home);
	try {
		// The entry itself, so a link without a target is not "no state".
		if (!lstatSync(path).isFile()) throw new Error("the state of the rule is not a file");
	} catch (error) {
		if (error?.code === "ENOENT") return {};
		throw error;
	}
	const state = JSON.parse(readFileSync(path, "utf8"));
	if (!state || typeof state !== "object") throw new Error("the state of the rule is not valid");
	return {
		blockHash: typeof state.blockHash === "string" ? state.blockHash : undefined,
		optedOut: state.optedOut === true,
	};
}

function writeRuleState(configHome, home, state) {
	const path = reviewRuleStatePath(configHome, home);
	mkdirSync(dirname(path), { recursive: true });
	const temporary = `${path}.${process.pid}.${randomBytes(4).toString("hex")}`;
	writeFileSync(temporary, `${JSON.stringify(state)}\n`, { mode: 0o600 });
	renameSync(temporary, path);
}

/**
 * The text of the file, or undefined when it must not be changed.
 *
 * A link, symbolic or hard, often belongs to a repository of dotfiles, and a
 * rename would cut it. Bytes that are not UTF-8 would not survive a rewrite.
 */
function readRuleFile(path) {
	let stat;
	try {
		stat = lstatSync(path);
	} catch (error) {
		return error?.code === "ENOENT" ? "" : undefined;
	}
	if (!stat.isFile() || stat.nlink > 1) return undefined;
	try {
		return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readFileSync(path));
	} catch {
		return undefined;
	}
}

/**
 * Replace the file only when it still is the regular file that was read.
 *
 * The temporary file is written first, so nothing but the rename follows the
 * last check. The check does not follow a link: a link that appeared in the
 * meantime is not replaced. `allowed` is asked after the temporary file is
 * written: the callers use it to read the entry of the bridge again.
 */
export function replaceRuleFile(path, expected, next, allowed = () => true) {
	const temporary = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
	try {
		// An empty file that is there keeps its mode too: a group may share it.
		const mode = (statSync(path, { throwIfNoEntry: false })?.mode ?? 0o600) & 0o777;
		writeFileSync(temporary, next, { mode });
		// The umask narrows the mode of a new file, so the mode is set again.
		chmodSync(temporary, mode);
		if (allowed() && readRuleFile(path) === expected) {
			renameSync(temporary, path);
			return { written: true };
		}
	} catch {
		// Nothing was replaced.
	}
	rmSync(temporary, { force: true });
	return { written: false };
}

/** Find our block: one pair of marks in order, no marks, or a broken pair. */
function findBlock(text) {
	const starts = [...text.matchAll(START_MARK)];
	const ends = text.split(END_MARK).length - 1;
	const pieces = [...text.matchAll(MARK_PIECE)].length;
	if (pieces !== starts.length + ends) return { broken: true };
	if (starts.length === 0 && ends === 0) return { found: false };
	const start = starts[0]?.index ?? -1;
	const end = text.indexOf(END_MARK);
	if (starts.length !== 1 || ends !== 1 || end < start) return { broken: true };
	const stop = end + END_MARK.length;
	return { found: true, start, stop, block: text.slice(start, stop), version: Number(starts[0][1]) };
}

/** The file with the block at its end, after one empty line. */
function appendBlock(text) {
	if (text === "") return `${RULE_BLOCK}\n`;
	const gap = text.endsWith("\n\n") ? "" : text.endsWith("\n") ? "\n" : "\n\n";
	return `${text}${gap}${RULE_BLOCK}\n`;
}

/**
 * Write the rule when it is missing or when our own block is outdated.
 *
 * `force` is for the manual setup: the user asked for it, so a removed block
 * is added again. An edited block is never replaced.
 *
 * `write` has the contract of `replaceRuleFile`. The function never throws.
 *
 * The file is written before the state. A run that is killed between the two
 * leaves a rule without a state: the next run records it. The other order
 * would turn a killed run into an opt-out that the user never chose.
 */
export function applyReviewRule({ configHome, home = homedir(), force = false, write = replaceRuleFile }) {
	try {
		const path = reviewRulePath(configHome);
		// The state is read before the file. In the other order, a block that
		// another run writes in between would look like a removed block.
		const state = readRuleState(configHome, home);
		const text = readRuleFile(path);
		if (text === undefined) return { status: RULE_STATUS.unsafe, path };
		const block = findBlock(text);
		if (block.broken) return { status: RULE_STATUS.unsafe, path };

		const blockHash = hashOf(RULE_BLOCK);
		const save = (next) => {
			// A state that cannot be written stops the run before the file is
			// changed: without a state a removal would not be remembered.
			writeRuleState(configHome, home, state);
			const result = write(path, text, next);
			if (!result.written) return { status: RULE_STATUS.failed, path };
			writeRuleState(configHome, home, { blockHash, optedOut: false });
			return { status: RULE_STATUS.written, path };
		};

		if (block.found) {
			if (block.block === RULE_BLOCK) {
				if (state.blockHash !== blockHash || state.optedOut) {
					writeRuleState(configHome, home, { blockHash, optedOut: false });
				}
				return { status: RULE_STATUS.present, path };
			}
			const ours = hashOf(block.block) === state.blockHash;
			if (!ours) return { status: RULE_STATUS.edited, path };
			// The block of a newer package is not replaced by an older one.
			if (block.version > RULE_VERSION) return { status: RULE_STATUS.present, path };
			return save(text.slice(0, block.start) + RULE_BLOCK + text.slice(block.stop));
		}

		if (!force && (state.optedOut || state.blockHash)) {
			if (!state.optedOut) writeRuleState(configHome, home, { ...state, optedOut: true });
			return { status: RULE_STATUS.optedOut, path };
		}
		// The rule without marks belongs to the user.
		if (hasUnmarkedRule(text)) return { status: RULE_STATUS.edited, path };
		return save(appendBlock(text));
	} catch {
		return { status: RULE_STATUS.failed };
	}
}

/** The rule without our marks, recognised by its heading or its task. */
function hasUnmarkedRule(text) {
	return text.includes(RULE_HEADING) || text.includes("complete review to MiniMax's mailbox");
}

/** The line for the user when the rule was written. */
export function ruleWrittenMessage(path) {
	return `Added a rule to ${path}: Codex sends its reviews of MiniMax's work to Pi. To switch it off, remove the marked block.`;
}

/**
 * The state of the rule for `harness-codex doctor`. It changes nothing.
 *
 * Codex reads `AGENTS.override.md` instead of `AGENTS.md` when both exist, so
 * a rule that is there can still be a rule that Codex never sees.
 */
export function inspectReviewRule({ configHome, home = homedir() }) {
	const path = reviewRulePath(configHome);
	const override = readRuleFile(join(configHome, "AGENTS.override.md"));
	const overridden = override === undefined || override.trim() !== "";
	const describe = (status, message) => ({
		status,
		overridden,
		message: overridden ? `${message} Codex reads AGENTS.override.md instead of AGENTS.md, so rules in AGENTS.md have no effect.` : message,
	});
	const text = readRuleFile(path);
	const block = text === undefined ? { broken: true } : findBlock(text);
	if (block.broken) {
		return describe(RULE_STATUS.unsafe, "Review rule: AGENTS.md is a link, is not readable or has broken marks, so it is left alone.");
	}
	let state;
	try {
		state = readRuleState(configHome, home);
	} catch {
		return describe(RULE_STATUS.failed, "Review rule: its saved state cannot be read.");
	}
	if (block.found) {
		return block.block === RULE_BLOCK || hashOf(block.block) === state.blockHash
			? describe(RULE_STATUS.present, "Review rule: present.")
			: describe(RULE_STATUS.edited, "Review rule: present, edited by you.");
	}
	if (state.optedOut || state.blockHash) {
		return describe(RULE_STATUS.optedOut, "Review rule: switched off. harness-codex setup adds it again.");
	}
	if (hasUnmarkedRule(text)) return describe(RULE_STATUS.edited, "Review rule: present, written by you.");
	return describe(RULE_STATUS.missing, "Review rule: missing. Run harness-codex setup.");
}
