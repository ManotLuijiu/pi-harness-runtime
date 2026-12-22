/**
 * Tests for the deployment example of the reviewed learning workflow.
 *
 * The plan asks for an executable deployment example and a documented
 * versioned manifest. The tests prove that the manifest is a versioned
 * document with the placeholders of a public example, that the three
 * scopes of the graph are separated, and that the check script reports
 * what is missing without ever printing a credential.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const manifest = JSON.parse(
	readFileSync(join(root, "deploy", "learning", "manifest.example.json"), "utf8"),
);
const script = join(root, "deploy", "learning", "check-setup.sh");

/**
 * The output of the check of a machine.
 *
 * The script exits with 1 when something is missing, so the output is
 * read without failing on the exit code: the report is the evidence.
 */
function runCheckResult(home, extra = {}) {
	const result = spawnSync("bash", [script], {
		env: { HOME: home, PATH: process.env.PATH ?? "", ...extra },
		encoding: "utf8",
	});
	return {
		output: `${result.stdout ?? ""}${result.stderr ?? ""}`,
		status: result.status,
	};
}

function runCheck(home, extra = {}) {
	return runCheckResult(home, extra).output;
}

test("the manifest is a versioned document", () => {
	assert.equal(manifest.schemaVersion, 1);
	assert.equal(typeof manifest.name, "string");
	assert.ok(manifest.name.length > 0);
});

test("the manifest names the status of the deployment", () => {
	assert.equal(manifest.status, "planned");
	assert.ok(
		String(manifest.summary).includes("not implemented"),
		"the summary says what is not implemented",
	);
});

test("the public examples use the placeholders of a documentation", () => {
	const text = JSON.stringify(manifest);
	assert.ok(text.includes("logs.example.invalid"));
	assert.ok(text.includes("graph.example.invalid"));
	assert.ok(!text.includes("bunchee.online"));
});

test("the three scopes of the graph are separated", () => {
	const names = manifest.scopes.map((scope) => scope.name);
	assert.deepEqual(names, ["reader", "draft-writer", "publisher"]);
	const reader = manifest.scopes[0];
	assert.ok(reader.mustNot.includes("write:published"));
	assert.ok(reader.mustNot.includes("write:drafts"));
	const writer = manifest.scopes[1];
	assert.ok(writer.may.includes("write:drafts:own"));
	assert.ok(writer.mustNot.includes("write:published"));
	const publisher = manifest.scopes[2];
	assert.ok(publisher.may.includes("write:published"));
	assert.ok(publisher.mustNot.includes("write:drafts"));
});

test("the scopes of the graph are never the credential of the logging", () => {
	const text = JSON.stringify(manifest);
	assert.ok(!text.includes("log-ingest-token.txt\", \"scopes"));
	for (const scope of manifest.scopes) {
		assert.notEqual(scope.file, "log-ingest-token.txt");
		assert.ok(scope.file.startsWith("omnigraph-"));
	}
});

test("the worker of the plan is bounded and starts at one", () => {
	assert.equal(manifest.worker.concurrency, 1);
	assert.ok(manifest.worker.maxCandidates > 0);
	assert.ok(manifest.worker.maxTokens > 0);
	assert.ok(manifest.worker.maxWallTimeMs > 0);
	assert.ok(manifest.worker.debounceMs > 0);
});

test("the check script reports the missing files of an empty machine", () => {
	const home = mkdtempSync(join(tmpdir(), "learning-deploy-"));
	try {
		const output = runCheck(home);
		assert.ok(output.includes("omnigraph-skills-token.txt"));
		assert.ok(output.includes("PI_LEARNING"));
		assert.ok(output.includes("missing"));
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test("the check script never prints the value of a credential", () => {
	const home = mkdtempSync(join(tmpdir(), "learning-deploy-"));
	const keys = join(home, ".pi-harness-runtime", "keys");
	const secret = "s3cret-value-that-must-never-be-printed";
	try {
		mkdirSync(keys, { recursive: true });
		for (const name of [
			"omnigraph-skills-token.txt",
			"omnigraph-draft-token.txt",
			"omnigraph-publisher-token.txt",
			"log-ingest-token.txt",
		]) {
			writeFileSync(join(keys, name), `${secret}\n`);
			chmodSync(join(keys, name), 0o600);
		}
		const output = runCheck(home);
		assert.ok(!output.includes(secret));
		assert.ok(output.includes("omnigraph-skills-token.txt exists"));
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test("the check accepts the endpoint of the environment without a key file", () => {
	const home = mkdtempSync(join(tmpdir(), "learning-deploy-"));
	try {
		const output = runCheck(home, {
			OMNIGRAPH_URL: "https://graph.example.invalid",
		});
		// The runtime accepts the environment as well as the key file, so
		// the check may not report a setting that is already given.
		assert.ok(output.includes("OMNIGRAPH_URL is set"));
		assert.ok(!output.includes("omnigraph-url.txt"));
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test("the check accepts the reader credential of the environment without a key file", () => {
	const home = mkdtempSync(join(tmpdir(), "learning-deploy-"));
	try {
		const output = runCheck(home, { OMNIGRAPH_SKILLS_TOKEN: "reader-secret" });
		assert.ok(output.includes("OMNIGRAPH_SKILLS_TOKEN is set"));
		assert.ok(!output.includes("omnigraph-skills-token.txt"));
		assert.ok(!output.includes("reader-secret"));
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test("an optional credential file never fails the check", () => {
	const home = mkdtempSync(join(tmpdir(), "learning-deploy-"));
	const keys = join(home, ".pi-harness-runtime", "keys");
	try {
		mkdirSync(keys, { recursive: true });
		for (const name of [
			"omnigraph-url.txt",
			"omnigraph-skills-token.txt",
			"omnigraph-write-path.txt",
		]) {
			writeFileSync(join(keys, name), "value\n");
			chmodSync(join(keys, name), 0o600);
		}
		const { output, status } = runCheckResult(home, {
			PI_SESSION_DIAGNOSTICS: "local",
			PI_LEARNING: "local",
		});
		// The draft and the publisher credential are optional: their
		// absence is reported, and it does not fail the check.
		assert.ok(output.includes("[optional]"));
		assert.ok(output.includes("omnigraph-draft-token.txt"));
		assert.equal(status, 0);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test("an optional credential file with a wide mode is reported but does not fail the check", () => {
	const home = mkdtempSync(join(tmpdir(), "learning-deploy-"));
	const keys = join(home, ".pi-harness-runtime", "keys");
	try {
		mkdirSync(keys, { recursive: true });
		for (const name of [
			"omnigraph-url.txt",
			"omnigraph-skills-token.txt",
			"omnigraph-write-path.txt",
		]) {
			writeFileSync(join(keys, name), "value\n");
			chmodSync(join(keys, name), 0o600);
		}
		// The draft credential is optional: a wide mode is reported, and it
		// does not turn the check into a failure.
		writeFileSync(join(keys, "omnigraph-draft-token.txt"), "value\n");
		chmodSync(join(keys, "omnigraph-draft-token.txt"), 0o644);
		const { output, status } = runCheckResult(home, {
			PI_SESSION_DIAGNOSTICS: "local",
			PI_LEARNING: "local",
		});
		assert.match(output, /\[optional\] omnigraph-draft-token\.txt has the mode 644/);
		assert.equal(status, 0);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test("the check script is shipped with the package", () => {
	const manifestOfPackage = JSON.parse(
		readFileSync(join(root, "package.json"), "utf8"),
	);
	assert.ok(manifestOfPackage.files.includes("/deploy/learning/**"));
});
