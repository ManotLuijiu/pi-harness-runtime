/**
 * The wiring of the recovery of the task memory.
 *
 * The behaviour of the pieces is tested in their own suites: the
 * selection of the occasion, the nudge about the task list and the
 * delivery of the reminder are tested in
 * `test/task-memory-reminder.test.mjs`.
 *
 * This suite checks that the harness wires them the way the contract of
 * the handoff asks:
 *
 * - the recovery of a compaction replays the saved continuation of the
 *   request, and the replay stops when the work of the request is
 *   complete,
 * - an unknown state of the work is not a completion: the replay goes on,
 * - the state of the work comes from the same accessor that the other
 *   guards use, so the three gates cannot drift apart.
 *
 * The wiring lives in the source of the harness, so the suite reads the
 * source. A fixed window of characters cannot tell the options of one
 * registration from the options of the next one: a property of the
 * following registration, or a property that only a comment names, can
 * satisfy such a window. The suite therefore extracts the options
 * themselves, with a scanner that knows what code is:
 *
 *   - a comment is not code,
 *   - the content of a string or of a template literal is not code,
 *   - the body of a regular expression is not code.
 *
 * A brace that is not code does not open or close a block, so the
 * options of a registration end where their own braces end.
 *
 * The scanner reads two views of the same region:
 *
 *   - `text` is the source of the region without its comments. It shows
 *     what the source says, so an assertion about an exact expression
 *     reads it.
 *   - `program` is the same region with the content of the literals
 *     blanked out. A property that only a string names is invisible
 *     there, so an assertion about a property reads it.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
// The helper is a repository script, not a published package, and the
// repository does not compile it. The ".js" specifier therefore has no
// file behind it outside bun, which maps the specifier to the
// TypeScript source. Naming the source keeps the test runnable under
// node as well, the way the other test files name their sources.
import { scanSource } from "../scripts/lib/runtime-imports.ts";

const indexSource = readFileSync(new URL("../index.ts", import.meta.url), "utf8");
const reminderSource = readFileSync(
	new URL("../harness/task-memory-reminder.ts", import.meta.url),
	"utf8",
);

/** The call that passes the options of the reminders of the task memory. */
const REMINDER_CALL = "registerTaskMemoryReminders(pi, {";
/** The call that passes the options of the exploration context. */
const CONTEXT_CALL = "registerExplorationContext(pi, {";
/** The branch of the recovery in the reminder. */
const RECOVERY_BRANCH = 'if (reason === "recovery")';

/**
 * The code that can stand in front of a regular expression.
 *
 * A slash after an operator, after an opening bracket or after a
 * keyword that expects a value starts a regular expression. A slash
 * after anything else divides.
 */
const REGEX_OPERATORS = new Set([
	"(", ",", "=", ":", "[", "!", "&", "|", "?", "{", ";", "*", "%", "^", "~", "<", ">",
]);
/** The keywords after which a slash starts a regular expression. */
const REGEX_KEYWORDS = new Set([
	"return", "typeof", "instanceof", "in", "of", "new", "delete", "void",
	"do", "else", "yield", "await", "case",
]);

/**
 * The program of a source: the code, with the comments removed and the
 * content of the literals marked as something that is not code.
 */
function programOf(source) {
	const scanned = scanSource(source);
	const code = scanned.code;
	const isProgram = [];
	for (let index = 0; index < code.length; index += 1) {
		isProgram.push(scanned.isCodeAt(index));
	}
	markRegularExpressions(code, isProgram);
	return { code, isProgram };
}

/**
 * Mark the body of a regular expression as something that is not code.
 *
 * A regular expression may contain a brace or a quote, and neither
 * opens nor closes a block of the program.
 */
function markRegularExpressions(code, isProgram) {
	for (let index = 0; index < code.length; index += 1) {
		if (!isProgram[index] || code[index] !== "/") continue;
		if (!startsRegularExpression(code, isProgram, index)) continue;
		const end = endOfRegularExpression(code, index);
		if (end === -1) continue;
		for (let inner = index; inner <= end; inner += 1) isProgram[inner] = false;
		index = end;
	}
}

/**
 * Whether the slash at the given index starts a regular expression.
 */
function startsRegularExpression(code, isProgram, index) {
	let previous = index - 1;
	while (previous >= 0 && (!isProgram[previous] || /\s/.test(code[previous]))) previous -= 1;
	if (previous < 0) return true;
	const char = code[previous];
	if (/[A-Za-z0-9_$]/.test(char)) {
		let word = "";
		let cursor = previous;
		while (cursor >= 0 && /[A-Za-z0-9_$]/.test(code[cursor])) {
			word = code[cursor] + word;
			cursor -= 1;
		}
		return REGEX_KEYWORDS.has(word);
	}
	if (char === "+" || char === "-") {
		// A postfix operator divides: the count of a loop divided by two
		// is not the start of a regular expression.
		let cursor = previous - 1;
		while (cursor >= 0 && (!isProgram[cursor] || /\s/.test(code[cursor]))) cursor -= 1;
		return !(cursor >= 0 && code[cursor] === char);
	}
	return REGEX_OPERATORS.has(char);
}

/**
 * The index of the last character of the regular expression that starts
 * at the given index, or -1 when the slash divides.
 */
function endOfRegularExpression(code, index) {
	let cursor = index + 1;
	let inClass = false;
	while (cursor < code.length) {
		const char = code[cursor];
		if (char === "\\") {
			cursor += 2;
			continue;
		}
		// A regular expression does not cross a line.
		if (char === "\n") return -1;
		if (char === "[") inClass = true;
		else if (char === "]") inClass = false;
		else if (char === "/" && !inClass) {
			let flags = cursor + 1;
			while (flags < code.length && /[A-Za-z]/.test(code[flags])) flags += 1;
			return flags - 1;
		}
		cursor += 1;
	}
	return -1;
}

/**
 * The index of the first occurrence that starts in the program.
 *
 * The first character decides: a call that a comment names was removed
 * with the comment, and a call that a string names starts inside the
 * string, where nothing is code.
 */
function indexOfProgram(code, needle, isProgram) {
	for (let index = code.indexOf(needle); index !== -1; index = code.indexOf(needle, index + 1)) {
		if (isProgram[index]) return index;
	}
	return -1;
}

/**
 * How often a piece of text starts in the program of a source.
 */
function countProgramOccurrences(code, needle, isProgram) {
	let count = 0;
	for (let index = code.indexOf(needle); index !== -1; index = code.indexOf(needle, index + 1)) {
		if (isProgram[index]) count += 1;
	}
	return count;
}

/**
 * The text of a region of a source, with everything that is not program
 * replaced by a space.
 *
 * The length of the text is the length of the region, so an index in
 * one is an index in the other.
 */
function programText(code, isProgram, from, to) {
	let text = "";
	for (let index = from; index < to; index += 1) {
		text += isProgram[index] ? code[index] : " ";
	}
	return text;
}

/**
 * The options that follow a call, with the program of their text.
 *
 * The options end where their own braces end, so the options of the
 * next registration cannot satisfy an assertion about these ones.
 */
function objectAfter(source, opener) {
	const { code, isProgram } = programOf(source);
	const at = indexOfProgram(code, opener, isProgram);
	assert.notEqual(at, -1, `the source has no ${opener}`);
	const searchFrom = opener.endsWith("{") ? at + opener.length - 1 : at + opener.length;
	let open = searchFrom;
	while (open < code.length && !(isProgram[open] && code[open] === "{")) open += 1;
	assert.ok(open < code.length, `the ${opener} opens no object`);
	let depth = 0;
	for (let index = open; index < code.length; index += 1) {
		if (!isProgram[index]) continue;
		const char = code[index];
		if (char === "{") depth += 1;
		else if (char === "}") {
			depth -= 1;
			if (depth === 0) {
				return {
					text: code.slice(open + 1, index),
					program: programText(code, isProgram, open + 1, index),
				};
			}
		}
	}
	assert.fail(`the object of ${opener} is never closed`);
}

/** The options of the reminders of the task memory. */
function reminderOptions() {
	return objectAfter(indexSource, REMINDER_CALL);
}

/** The options of the exploration context. */
function contextOptions() {
	return objectAfter(indexSource, CONTEXT_CALL);
}

test("the recovery of the request replays the saved continuation", () => {
	assert.match(reminderOptions().program, /recoveryText: \(\) => explorationGuard\?\.continuationAfterCompaction\(\)/);
});

test("the recovery knows the work of the request", () => {
	assert.match(reminderOptions().program, /workState: currentRequestWorkState,/);
});

test("the state of the work comes from the accessor of the work context", () => {
	// One accessor serves the context event, the automatic resume and the
	// recovery of the task memory, so the three gates read one state.
	assert.match(reminderOptions().program, /workState: currentRequestWorkState,/);
	assert.match(contextOptions().program, /workState: currentRequestWorkState,/);
});

test("the options of one registration are not the options of the other", () => {
	// The exploration context is a different registration with its own
	// options. A property of it says nothing about the reminders of the
	// task memory, so the suite cannot read one for the other.
	assert.match(contextOptions().program, /current: \(\) => explorationGuard,/);
	assert.doesNotMatch(contextOptions().program, /recoveryText:/);
	assert.doesNotMatch(reminderOptions().program, /paused:/);
});

test("the options of a registration end where its own braces end", () => {
	// The registration of the checkpoint tool follows the reminders of
	// the task memory. Its options are not the options of the reminders,
	// so a property of it cannot satisfy an assertion about them.
	assert.doesNotMatch(reminderOptions().program, /link:/);
	assert.doesNotMatch(contextOptions().program, /todoList:/);
});

test("each registration is written once", () => {
	// The extraction of the options names one call. A second call would
	// make the extraction ambiguous.
	const { code, isProgram } = programOf(indexSource);
	assert.equal(countProgramOccurrences(code, REMINDER_CALL, isProgram), 1);
	assert.equal(countProgramOccurrences(code, CONTEXT_CALL, isProgram), 1);
});

test("the reminder asks for the work state only for the recovery", () => {
	// The guard belongs to the recovery of a compaction: the other
	// occasions of the reminder are not about the saved checkpoint.
	const branch = objectAfter(reminderSource, RECOVERY_BRANCH);
	// The accessor is called as a method of the options, so it keeps its
	// receiver: the options API declares it as a method, and a method
	// may read the state of the object that owns it.
	assert.match(branch.program, /workStateOf\(\(\) => options\.workState\?\.\(\)\)/);
});

test("a complete state of the work stops the replay and an unknown one does not", () => {
	const branch = objectAfter(reminderSource, RECOVERY_BRANCH);
	assert.match(branch.text, /!== "complete"\) recovery = saved;/);
});

test("a property that only a comment names is not a property of the options", () => {
	const source = [
		"registerTaskMemoryReminders(pi, {",
		"\t// workState: currentRequestWorkState,",
		"\trequestGeneration: () => generation,",
		"});",
	].join("\n");
	const options = objectAfter(source, REMINDER_CALL);
	assert.doesNotMatch(options.text, /workState: currentRequestWorkState,/);
	assert.doesNotMatch(options.program, /workState: currentRequestWorkState,/);
	assert.match(options.program, /requestGeneration: \(\) => generation,/);
});

test("a property that only a string names is not a property of the options", () => {
	const source = [
		"registerTaskMemoryReminders(pi, {",
		'\tlabel: "workState: currentRequestWorkState,",',
		"\trequestGeneration: () => generation,",
		"});",
	].join("\n");
	const options = objectAfter(source, REMINDER_CALL);
	// The string names the property, but the property is not there.
	assert.match(options.text, /label: "workState: currentRequestWorkState,",/);
	assert.doesNotMatch(options.program, /workState: currentRequestWorkState,/);
	assert.match(options.program, /label:/);
	assert.match(options.program, /requestGeneration: \(\) => generation,/);
});

test("a brace in a regular expression does not close the options", () => {
	const source = [
		"registerTaskMemoryReminders(pi, {",
		"\tpattern: /[{}]/,",
		"\trequestGeneration: () => generation,",
		"});",
	].join("\n");
	const options = objectAfter(source, REMINDER_CALL);
	// The braces of the expression are not braces of the program, so the
	// options continue after it.
	assert.ok(options.text.includes("pattern: /[{}]/,"));
	assert.match(options.program, /requestGeneration: \(\) => generation,/);
});

test("a brace in a template literal does not close the options", () => {
	const source = [
		"registerTaskMemoryReminders(pi, {",
		"\tlabel: `a { b`,",
		"\trequestGeneration: () => generation,",
		"});",
	].join("\n");
	const options = objectAfter(source, REMINDER_CALL);
	assert.match(options.text, /label: `a \{ b`,/);
	assert.match(options.program, /requestGeneration: \(\) => generation,/);
});
