import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
	chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import * as autosetup from "../scripts/codex-autosetup.js";
import {
	applyReviewRule, replaceRuleFile, reviewRulePath, reviewRuleStatePath, ruleWrittenMessage, RULE_BLOCK, RULE_TEXT,
} from "../scripts/codex-review-rule.js";
import { createCodexAutosetupScheduler } from "../harness/codex-autosetup-startup.ts";
import { planDeliveryText } from "../harness/plan-handoff-receiver.ts";
import { installFakeCodex, writeEntries } from "./helpers/codex-fake-cli.mjs";

const autosetupCli = fileURLToPath(new URL("../scripts/codex-autosetup.js", import.meta.url));
const manualCli = fileURLToPath(new URL("../scripts/codex.js", import.meta.url));

/** Every path is disposable: no test touches the real Codex settings. */
function fixture(t) {
	const root = mkdtempSync(join(tmpdir(), "harness-codex-rule-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const home = join(root, "home");
	const configHome = join(root, "codex-home");
	const bin = join(root, "bin");
	mkdirSync(home);
	mkdirSync(configHome);
	installFakeCodex(bin);
	const env = { HOME: home, USERPROFILE: home, CODEX_HOME: configHome, PATH: bin + delimiter + process.env.PATH };
	const path = reviewRulePath(configHome);
	return {
		root, home, configHome, env, path,
		read: () => readFileSync(path, "utf8"),
		put: (text) => writeFileSync(path, text),
		auto: async (extra = {}) => await autosetup.autoSetup({ env: { ...env, ...extra }, home }),
		apply: (options = {}) => applyReviewRule({ configHome, home, ...options }),
		cli: (script, ...args) => spawnSync("node", [script, ...args], {
			cwd: root, env: { ...process.env, ...env }, encoding: "utf8", timeout: 30_000,
		}),
	};
}

test("the automatic setup creates the file, says it once and then stays quiet", (t) => {
	const f = fixture(t);
	const first = f.cli(autosetupCli);
	assert.equal(first.status, 0);
	assert.deepEqual(first.stdout.trim().split("\n"), [autosetup.ADDED_MESSAGE, ruleWrittenMessage(f.path)]);
	assert.equal(f.read(), `${RULE_BLOCK}\n`);
	const second = f.cli(autosetupCli);
	assert.equal(second.stdout, "");
	assert.equal(f.read(), `${RULE_BLOCK}\n`);
});

test("the text of the user stays byte for byte the same, also after ten runs", async (t) => {
	for (const text of ["# My rules\n\nBe short.\n", "no newline at the end", "\uFEFFwith a mark\r\nand CRLF\r\n", "two\n\n"]) {
		const f = fixture(t);
		f.put(text);
		chmodSync(f.path, 0o660);
		for (let run = 0; run < 10; run += 1) await f.auto();
		assert.ok(readFileSync(f.path).subarray(0, Buffer.byteLength(text)).equals(Buffer.from(text)));
		assert.equal(f.read().split(RULE_BLOCK).length, 2);
		assert.equal(statSync(f.path).mode & 0o777, 0o660);
	}
});

test("an empty file keeps its mode, and a new file is private", (t) => {
	const f = fixture(t);
	assert.equal(applyReviewRule({ configHome: f.configHome, home: f.home }).status, "written");
	assert.equal(statSync(f.path).mode & 0o777, 0o600);

	const shared = fixture(t);
	writeFileSync(shared.path, "");
	chmodSync(shared.path, 0o660);
	assert.equal(applyReviewRule({ configHome: shared.configHome, home: shared.home }).status, "written");
	assert.equal(statSync(shared.path).mode & 0o777, 0o660);
});

test("a rule of the user with our heading gets no second copy", (t) => {
	const f = fixture(t);
	for (const text of [
		`${RULE_TEXT}\n`,
		`${RULE_TEXT} And also tell me.\n`,
		RULE_BLOCK.replaceAll("runtime:", "runtime;").replace("# Reviews", "# My reviews"),
	]) {
		f.put(text);
		assert.equal(f.apply({ force: true }).status, "edited");
		assert.equal(f.read(), text);
	}
});

test("a removed block is not added again, until the manual setup asks for it", async (t) => {
	const f = fixture(t);
	f.put("# Mine\n");
	await f.auto();
	for (const text of ["# Mine\n", null]) {
		if (text === null) rmSync(f.path);
		else f.put(text);
		for (let run = 0; run < 2; run += 1) assert.equal((await f.auto()).reviewRule.status, "opted-out");
		assert.equal(existsSync(f.path) ? f.read() : null, text);
	}
	assert.match(f.cli(manualCli, "doctor").stdout, /Review rule: switched off/);
	const setup = f.cli(manualCli, "setup");
	assert.equal(setup.status, 0, setup.stdout);
	assert.equal(f.read(), `${RULE_BLOCK}\n`);
	assert.equal((await f.auto()).reviewRule.status, "present");
});

test("an edited block is left alone, also by the manual setup", async (t) => {
	const f = fixture(t);
	await f.auto();
	const edited = f.read().replace("Send it once", "Send it twice");
	f.put(edited);
	assert.equal((await f.auto()).reviewRule.status, "edited");
	assert.equal(f.cli(manualCli, "setup").status, 0);
	assert.equal(f.read(), edited);
	assert.match(f.cli(manualCli, "doctor").stdout, /edited by you/);
});

test("an update replaces our own old block and nothing else, and never a newer one", async (t) => {
	const { createHash } = await import("node:crypto");
	for (const [version, expected] of [["0", "written"], ["99", "present"]]) {
		const f = fixture(t);
		f.apply();
		const other = RULE_BLOCK.replace("start v1", `start v${version}`).replace("Send it once", "Send it");
		assert.notEqual(other, RULE_BLOCK);
		const text = `before\n${other}\nafter\n`;
		f.put(text);
		writeFileSync(reviewRuleStatePath(f.configHome, f.home), JSON.stringify({
			blockHash: createHash("sha256").update(other).digest("hex"), optedOut: false,
		}));
		assert.equal(f.apply().status, expected);
		assert.equal(f.read(), expected === "written" ? `before\n${RULE_BLOCK}\nafter\n` : text);
	}
});

test("a file that cannot be changed safely is left alone", (t) => {
	const broken = [
		RULE_BLOCK.replace("<!-- pi-harness-runtime:end -->", ""),
		`${RULE_BLOCK}\n${RULE_BLOCK}\n`,
		`<!-- pi-harness-runtime:end -->\n<!-- pi-harness-runtime:start v1 -->\n`,
		RULE_BLOCK.replaceAll("<!-- pi-harness-runtime", "<!- pi-harness-runtime"),
		Buffer.from([0x61, 0xff, 0x0a]),
	];
	for (const content of broken) {
		const f = fixture(t);
		f.put(content);
		assert.equal(f.apply({ force: true }).status, "unsafe-file");
		assert.ok(readFileSync(f.path).equals(Buffer.from(content)));
	}
	const f = fixture(t);
	const target = join(f.root, "dotfiles.md");
	writeFileSync(target, "mine\n");
	linkSync(target, f.path);
	assert.equal(f.apply().status, "unsafe-file");
	assert.equal(statSync(target).nlink, 2);
	rmSync(f.path);
	symlinkSync(target, f.path);
	assert.equal(f.apply().status, "unsafe-file");
	assert.ok(lstatSync(f.path).isSymbolicLink());
	assert.equal(readFileSync(target, "utf8"), "mine\n");
});

test("a change of the user during the write is not lost", (t) => {
	const f = fixture(t);
	f.put("Check MiniMax's mailbox before triage.\n");
	const result = f.apply({
		write: (path, expected, next) => {
			f.put("new text of the user\n");
			return replaceRuleFile(path, expected, next);
		},
	});
	assert.equal(result.status, "failed");
	assert.equal(f.read(), "new text of the user\n");
	assert.equal(f.apply().status, "written");
});

test("a link that appears during the write is not replaced", (t) => {
	const f = fixture(t);
	f.put("same\n");
	const target = join(f.root, "dotfiles.md");
	writeFileSync(target, "same\n");
	const result = f.apply({
		write: (path, expected, next) => {
			rmSync(path);
			symlinkSync(target, path);
			return replaceRuleFile(path, expected, next);
		},
	});
	assert.equal(result.status, "failed");
	assert.ok(lstatSync(f.path).isSymbolicLink());
	assert.deepEqual(readdirSync(f.configHome).filter((name) => name.endsWith(".tmp")), []);
});

test("the rule names actions that make the session of Pi act on the review", () => {
	const text = (action) => planDeliveryText({
		id: "h", action, plan: { payload: "1. a.ts:3 is wrong" },
	});
	assert.match(RULE_TEXT, /`implement` when there are findings/);
	assert.match(text("implement"), /carry it out/);
	assert.match(text("review"), /Do not implement it/);
	assert.match(text("inform"), /for your information/);
});

test("a state that cannot be read writes nothing", (t) => {
	const f = fixture(t);
	f.apply();
	f.put("mine\n");
	writeFileSync(reviewRuleStatePath(f.configHome, f.home), "{ broken");
	assert.equal(f.apply().status, "failed");
	assert.equal(f.read(), "mine\n");
	rmSync(reviewRuleStatePath(f.configHome, f.home));
	symlinkSync(join(f.root, "missing"), reviewRuleStatePath(f.configHome, f.home));
	assert.equal(f.apply().status, "failed");
	assert.equal(f.read(), "mine\n");
});

test("a state that cannot be written leaves the file alone", (t) => {
	const f = fixture(t);
	writeFileSync(join(f.home, ".pi-harness-runtime"), "not a directory");
	assert.equal(f.apply().status, "failed");
	assert.equal(existsSync(f.path), false);
});

test("an entry that was replaced before the write gets no rule", (t) => {
	const f = fixture(t);
	assert.equal(f.apply({
		write: (path, expected, next) => replaceRuleFile(path, expected, next, () => false),
	}).status, "failed");
	assert.equal(existsSync(f.path), false);
	assert.equal(f.apply().status, "written");
});

test("no rule without our bridge, and none with the opt-out of the environment", async (t) => {
	const f = fixture(t);
	await f.auto({ PI_HARNESS_CODEX_AUTOSETUP: "0" });
	assert.equal(existsSync(f.path), false);
	writeEntries(f.configHome, [{
		name: "pi-harness", enabled: true, transport: { type: "stdio", command: "other", args: ["x"] },
	}]);
	assert.equal((await f.auto()).outcome, "conflict");
	assert.equal(f.cli(manualCli, "setup").status, 1);
	assert.equal(existsSync(f.path), false);
});

test("Pi sessions that start together write one block", async (t) => {
	const f = fixture(t);
	f.put("mine\n");
	await Promise.all(Array.from({ length: 5 }, () => new Promise((resolve, reject) => {
		spawn("node", [autosetupCli], { cwd: f.root, env: { ...process.env, ...f.env }, stdio: "ignore" })
			.on("close", resolve).on("error", reject);
	})));
	await f.auto();
	assert.equal(f.read(), `mine\n\n${RULE_BLOCK}\n`);
});

test("the doctor reports a missing rule and an override file, and changes nothing", (t) => {
	const f = fixture(t);
	const report = () => JSON.parse(f.cli(manualCli, "doctor", "--json").stdout).reviewRule;
	assert.equal(report().status, "missing");
	assert.equal(existsSync(f.path), false);
	f.apply();
	assert.deepEqual([report().status, report().overridden], ["present", false]);
	writeFileSync(join(f.configHome, "AGENTS.override.md"), "other rules\n");
	assert.equal(report().overridden, true);
	assert.match(f.cli(manualCli, "doctor").stdout, /AGENTS\.override\.md instead/);
});

test("the start of Pi shows the line to the user only when something was written", async () => {
	for (const [message, expected] of [["Added a rule", ["Added a rule"]], [undefined, []]]) {
		const shown = [];
		const scheduler = createCodexAutosetupScheduler({
			run: async () => ({ outcome: "already-present", message }),
			notify: (line) => shown.push(line),
		});
		scheduler.schedule();
		await scheduler.whenSettled();
		assert.deepEqual(shown, expected);
	}
});
