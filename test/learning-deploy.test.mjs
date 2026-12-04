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
function runCheck(home) {
	const result = spawnSync("bash", [script], {
		env: { HOME: home, PATH: process.env.PATH ?? "" },
		encoding: "utf8",
	});
	return `${result.stdout ?? ""}${result.stderr ?? ""}`;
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

test("the check script is shipped with the package", () => {
	const manifestOfPackage = JSON.parse(
		readFileSync(join(root, "package.json"), "utf8"),
	);
	assert.ok(manifestOfPackage.files.includes("/deploy/learning/**"));
});
