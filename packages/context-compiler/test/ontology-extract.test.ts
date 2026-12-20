/**
 * Ontology Pilot - Extraction
 *
 * The extraction has to fail in a bounded way: a missing binary, a wrong
 * version, a wrong contract, a timeout, oversized output and malformed
 * output all return a short reason instead of hanging or throwing.
 */

import assert from "node:assert";
import { mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
	extractFacts,
	minimalEnv,
	parseGraph,
	PINNED_CLI,
	validateInputs,
} from "../src/ontology/extract.js";

const workspace = mkdtempSync(join(tmpdir(), "ontology-pilot-"));

function script(name: string, body: string): string {
	const path = join(workspace, name);
	writeFileSync(path, body, { mode: 0o755 });
	return path;
}

function graph(overrides: Record<string, unknown> = {}): string {
	return JSON.stringify({
		meta: {
			contract: PINNED_CLI.contract,
			contract_version: PINNED_CLI.contractVersion,
		},
		schema: {},
		entities: [],
		relations: [],
		...overrides,
	});
}

const okCli = script(
	"ok-cli.sh",
	`#!/bin/sh
if [ "$1" = "--version" ]; then echo "ontology-anything ${PINNED_CLI.version}"; exit 0; fi
cat <<'JSON'
${graph()}
JSON
`,
);

/** A CLI that writes a warning to stderr and the graph to stdout. */
const noisyCli = script(
	"noisy-cli.sh",
	`#!/bin/sh
if [ "$1" = "--version" ]; then echo "ontology-anything ${PINNED_CLI.version}"; exit 0; fi
echo "warning: the schema was repaired" >&2
cat <<'JSON'
${graph()}
JSON
`,
);
/** A CLI that fails and explains itself on stderr. */
const failingCli = script(
	"failing-cli.sh",
	`#!/bin/sh
if [ "$1" = "--version" ]; then echo "ontology-anything ${PINNED_CLI.version}"; exit 0; fi
echo "the schema of the input does not match" >&2
exit 3
`,
);
const wrongVersionCli = script(
	"wrong-version.sh",
	`#!/bin/sh
if [ "$1" = "--version" ]; then echo "ontology-anything 9.9.9"; exit 0; fi
echo '{}'
`,
);

const hangingCli = script(
	"hanging.sh",
	`#!/bin/sh
if [ "$1" = "--version" ]; then echo "ontology-anything ${PINNED_CLI.version}"; exit 0; fi
sleep 30
`,
);

const garbageCli = script(
	"garbage.sh",
	`#!/bin/sh
if [ "$1" = "--version" ]; then echo "ontology-anything ${PINNED_CLI.version}"; exit 0; fi
echo "this is not json"
`,
);

const hugeCli = script(
	"huge.sh",
	`#!/bin/sh
if [ "$1" = "--version" ]; then echo "ontology-anything ${PINNED_CLI.version}"; exit 0; fi
head -c 200000 /dev/zero | tr '\\0' 'x'
`,
);

const wrongContractCli = script(
	"wrong-contract.sh",
	`#!/bin/sh
if [ "$1" = "--version" ]; then echo "ontology-anything ${PINNED_CLI.version}"; exit 0; fi
cat <<'JSON'
${graph({ meta: { contract: PINNED_CLI.contract, contract_version: "9.9" } })}
JSON
`,
);

const schemaPath = join(workspace, "schema.yaml");
writeFileSync(schemaPath, "entity_types: []\n");
const inputPath = join(workspace, "input.csv");
writeFileSync(inputPath, "a,b\n1,2\n");

describe("ontology pilot extraction", () => {
	it("reports a missing binary", async () => {
		const result = await extractFacts({
			cliPath: join(workspace, "does-not-exist"),
			schemaPath,
			inputs: [inputPath],
		});
		assert.equal(result.status, "unavailable");
		assert.equal(result.status === "unavailable" && result.code, "missing_binary");
	});

	it("reports a version that is not the pinned one", async () => {
		const result = await extractFacts({
			cliPath: wrongVersionCli,
			schemaPath,
			inputs: [inputPath],
		});
		assert.equal(result.status, "unavailable");
		assert.equal(
			result.status === "unavailable" && result.code,
			"version_mismatch",
		);
	});

	it("returns inside the deadline when the child hangs", async () => {
		const startedAt = Date.now();
		const result = await extractFacts({
			cliPath: hangingCli,
			schemaPath,
			inputs: [inputPath],
			limits: { deadlineMs: 1_500 },
		});
		const elapsed = Date.now() - startedAt;
		assert.equal(result.status, "unavailable");
		assert.equal(result.status === "unavailable" && result.code, "timeout");
		assert.ok(elapsed < 10_000, `the run took ${elapsed} ms`);
	});

	it("reports malformed output", async () => {
		const result = await extractFacts({
			cliPath: garbageCli,
			schemaPath,
			inputs: [inputPath],
			limits: { deadlineMs: 10_000 },
		});
		assert.equal(result.status, "unavailable");
		assert.equal(
			result.status === "unavailable" && result.code,
			"malformed_output",
		);
	});

	it("reports output that is bigger than the cap", async () => {
		const result = await extractFacts({
			cliPath: hugeCli,
			schemaPath,
			inputs: [inputPath],
			limits: { deadlineMs: 10_000, maxOutputBytes: 1_024 },
		});
		assert.equal(result.status, "unavailable");
		assert.equal(
			result.status === "unavailable" && result.code,
			"output_too_large",
		);
	});

	it("reports a contract that is not the pinned one", async () => {
		const result = await extractFacts({
			cliPath: wrongContractCli,
			schemaPath,
			inputs: [inputPath],
			limits: { deadlineMs: 10_000 },
		});
		assert.equal(result.status, "unavailable");
		assert.equal(
			result.status === "unavailable" && result.code,
			"contract_mismatch",
		);
	});

	it("returns the graphs of a healthy run", async () => {
		const result = await extractFacts({
			cliPath: okCli,
			schemaPath,
			inputs: [inputPath],
			limits: { deadlineMs: 10_000 },
		});
		assert.equal(result.status, "ok");
		if (result.status !== "ok") return;
		assert.equal(result.graphs.length, 1);
		assert.equal(result.cliVersion, PINNED_CLI.version);
	});

	it("keeps the stderr of the CLI out of the graph", async () => {
		const result = await extractFacts({
			cliPath: noisyCli,
			schemaPath,
			inputs: [inputPath],
			limits: { deadlineMs: 10_000 },
		});
		assert.equal(result.status, "ok");
		if (result.status !== "ok") return;
		assert.equal(result.graphs.length, 1);
		assert.equal(result.graphs[0]?.graph.entities.length, 0);
	});

	it("names the stderr of the CLI in the reason of a failure", async () => {
		const result = await extractFacts({
			cliPath: failingCli,
			schemaPath,
			inputs: [inputPath],
			limits: { deadlineMs: 10_000 },
		});
		assert.equal(result.status, "unavailable");
		if (result.status === "ok") return;
		assert.ok(result.reason.includes("the schema of the input does not match"));
	});

	it("keeps the environment minimal", () => {
		const env = minimalEnv({ OPENROUTER_API_KEY: "secret" });
		assert.deepEqual(Object.keys(env).sort(), [
			"HOME",
			"LANG",
			"OPENROUTER_API_KEY",
			"PATH",
		].sort());
	});
});

describe("ontology pilot input validation", () => {
	it("refuses an input outside the root", () => {
		const result = validateInputs(
			{
				cliPath: okCli,
				schemaPath,
				inputs: [inputPath],
				root: join(workspace, "elsewhere"),
			},
			{
				deadlineMs: 1_000,
				maxOutputBytes: 1_024,
				maxFiles: 4,
				maxFileBytes: 1_024,
				concurrency: 1,
			},
		);
		assert.equal(result.ok, false);
	});

	it("refuses an input that points out of the root", () => {
		const outside = mkdtempSync(join(tmpdir(), "ontology-outside-"));
		const secret = join(outside, "secret.csv");
		writeFileSync(secret, "component_id,name\nCMP-9,Secret\n");
		const root = mkdtempSync(join(tmpdir(), "ontology-root-"));
		const link = join(root, "link.csv");
		symlinkSync(secret, link);
		const result = validateInputs(
			{
				cliPath: okCli,
				schemaPath,
				inputs: [link],
				root,
			},
			{
				deadlineMs: 1_000,
				maxOutputBytes: 1_024,
				maxFiles: 4,
				maxFileBytes: 1_024,
				concurrency: 1,
			},
		);
		assert.equal(result.ok, false);
	});

	it("refuses more files than the limit", () => {
		const result = validateInputs(
			{
				cliPath: okCli,
				schemaPath,
				inputs: [inputPath, inputPath, inputPath],
			},
			{
				deadlineMs: 1_000,
				maxOutputBytes: 1_024,
				maxFiles: 2,
				maxFileBytes: 1_024,
				concurrency: 1,
			},
		);
		assert.equal(result.ok, false);
	});

	it("refuses a file that is bigger than the limit", () => {
		const result = validateInputs(
			{ cliPath: okCli, schemaPath, inputs: [inputPath] },
			{
				deadlineMs: 1_000,
				maxOutputBytes: 1_024,
				maxFiles: 4,
				maxFileBytes: 2,
				concurrency: 1,
			},
		);
		assert.equal(result.ok, false);
	});
});

describe("ontology pilot graph parsing", () => {
	it("refuses a graph without a meta section", () => {
		const result = parseGraph(JSON.stringify({ entities: [], relations: [] }));
		assert.equal(result.ok, false);
	});

	it("refuses a graph without entities", () => {
		const result = parseGraph(
			JSON.stringify({
				meta: {
					contract: PINNED_CLI.contract,
					contract_version: PINNED_CLI.contractVersion,
				},
			}),
		);
		assert.equal(result.ok, false);
	});
});
