/**
 * Which session serves which Paperclip project. Each test has a runtime
 * folder of its own; the real one is never touched.
 */

import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PaperclipSession, projectsOfWorkspace } from "../harness/paperclip-session.ts";

let root;
let logs;
beforeEach(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "paperclip-session-")));
	logs = [];
	for (const name of ["shop", "shop/src", "shop-old", "blog"]) mkdirSync(join(root, name), { recursive: true });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const configure = (content) =>
	writeFileSync(join(root, "paperclip-projects.json"), typeof content === "string" ? content : JSON.stringify(content));
const session = (folder) =>
	new PaperclipSession({ runtimeDir: root, workspace: () => join(root, folder), log: (line) => logs.push(line) });

test("a project belongs to its folder and to the folders inside", () => {
	const folders = { p1: join(root, "shop"), p2: join(root, "blog"), p3: join(root, "missing"), p4: 7 };
	assert.deepEqual(projectsOfWorkspace(folders, join(root, "shop")), ["p1"]);
	assert.deepEqual(projectsOfWorkspace(folders, join(root, "shop/src")), ["p1"]);
	assert.deepEqual(projectsOfWorkspace(folders, join(root, "shop-old")), []);
});

test("one session at a time takes a task of a project", () => {
	configure({ p1: join(root, "shop"), p2: join(root, "blog") });
	const first = session("shop");
	const second = session("shop");
	assert.deepEqual(first.projects(), ["p1"]);
	assert.deepEqual(second.projects(), ["p1"]);
	assert.deepEqual(session("blog").projects(), ["p2"]);
	const release = first.reserve("p1");
	assert.equal(second.reserve("p1"), undefined);
	assert.match(logs.at(-1), /project p1 is taken now: .*lock/i);
	const other = second.reserve("p2");
	assert.ok(other, "another project is free");
	other();
	release();
	const next = second.reserve("p1");
	assert.ok(next);
	next();
});

test("the lock of a session that crashed is free", () => {
	const first = session("shop");
	first.reserve("p1");
	const gone = spawnSync(process.execPath, ["-e", ""]).pid;
	const lock = join(root, "paperclip-sessions", readdirSync(join(root, "paperclip-sessions"))[0], ".lock");
	writeFileSync(lock, readFileSync(lock, "utf8").replace(/^\d+/, String(gone)));
	const release = session("shop").reserve("p1");
	assert.ok(release);
	release();
});

test("without a usable file nothing is served, and the reason is written once", () => {
	const one = session("shop");
	assert.deepEqual(one.projects(), []);
	assert.deepEqual(one.projects(), []);
	assert.equal(logs.length, 1);
	configure("{ broken");
	assert.deepEqual(one.projects(), []);
	configure({ p1: join(root, "shop") });
	assert.deepEqual(one.projects(), ["p1"], "a repaired file needs no restart");
	configure({});
	assert.deepEqual(one.projects(), [], "a project that was removed is not served");
	assert.deepEqual(session("shop").projects(), []);
});

test("the watcher starts and ends with the session", () => {
	const source = readFileSync(new URL("../index.ts", import.meta.url), "utf8");
	const start = source.indexOf("let stopPaperclip");
	const region = source.slice(start, source.indexOf("Not configured. Set PAPERCLIP_API_KEY", start));
	assert.match(region, /pi\.on\("session_start", \(_event, ctx\) => \{\s*stopPaperclip\?\.\(\);/);
	assert.match(region, /projects: \(\) => session\.projects\(\),/);
	assert.match(region, /workspace: \(\) => ctx\.cwd,/);
	assert.match(region, /reserve: \(project\) => session\.reserve\(project\),/);
	assert.match(region, /stopPaperclip = \(\) => watcher\.stop\(\);/);
	assert.match(region, /pi\.on\("session_shutdown", \(\) => \{\s*stopPaperclip\?\.\(\);/);
});
