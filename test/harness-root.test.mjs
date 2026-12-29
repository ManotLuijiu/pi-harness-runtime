/**
 * The root of the state of the harness.
 *
 * The session and the release script have to name the same directory,
 * or the release does not see the push that waits for the review of
 * Codex.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { harnessRoot } from "../harness/harness-root.ts";
import { registerAgentCommunication } from "../harness/agent-communication/registration.ts";

test("an explicit root wins over the environment", () => {
	const root = harnessRoot({
		root: "/tmp/explicit-root",
		env: { PI_HARNESS_HOME: "/tmp/env-root" },
	});
	assert.equal(root, "/tmp/explicit-root");
});

test("the environment names the root when the caller names none", () => {
	const root = harnessRoot({ env: { PI_HARNESS_HOME: "/tmp/env-root" } });
	assert.equal(root, "/tmp/env-root");
});

test("the home of the user is the default", () => {
	const root = harnessRoot({ env: {}, home: "/home/tester" });
	assert.equal(root, join("/home/tester", ".pi-harness-runtime"));
});

test("an empty environment value does not name a root", () => {
	const root = harnessRoot({ env: { PI_HARNESS_HOME: "  " }, home: "/home/tester" });
	assert.equal(root, join("/home/tester", ".pi-harness-runtime"));
});

test("the session and the release script name the same root", () => {
	const home = mkdtempSync(join(tmpdir(), "harness-root-home-"));
	const previousSwitch = process.env.PI_AGENT_COMMUNICATION;
	const previousHome = process.env.PI_HARNESS_HOME;
	try {
		process.env.PI_AGENT_COMMUNICATION = "1";
		process.env.PI_HARNESS_HOME = home;
		const registration = registerAgentCommunication({
			workspace: () => home,
			sessionId: () => "session-under-test",
			scope: () => undefined,
			sessionFamily: () => "minimax",
		});
		assert.ok(registration, "the consultation is on");
		assert.ok(registration.unreviewed, "the records of the pushes exist");
		assert.ok(
			registration.unreviewed.file.startsWith(home),
			`the records live outside the home of the environment: ${registration.unreviewed.file}`,
		);
	} finally {
		if (previousSwitch === undefined) delete process.env.PI_AGENT_COMMUNICATION;
		else process.env.PI_AGENT_COMMUNICATION = previousSwitch;
		if (previousHome === undefined) delete process.env.PI_HARNESS_HOME;
		else process.env.PI_HARNESS_HOME = previousHome;
		rmSync(home, { recursive: true, force: true });
	}
});
