/**
 * The scope of the servers of Pi and the filter of the surface of REA.
 *
 * The exclusion of REA has two layers: the connector refuses the server
 * before it creates a transport, and the filter removes the surface of REA
 * from the transcript that the provider reads.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "./helpers/strip-types.mjs";

/** The source of a module of the harness, loaded the way the tests load it. */
function loadModule(relative, exports) {
	const source = readFileSync(new URL(relative, import.meta.url), "utf8");
	const outputText =
		stripTypeScriptTypes(source, { mode: "transform" })
			.replace(
				/import\s+\{([^}]+)\}\s+from\s+"([^"]+)";/g,
				(_, names, id) => `const {${names}} = require(${JSON.stringify(id)});`,
			)
			.replace(/\bexport\s+(?=(?:async\s+)?(?:function|class|const|let)\b)/g, "")
			.replace(/\bexport\s*\{[^}]*\};?/g, "") +
		`\nObject.assign(exports, { ${exports.join(",")} });`;
	const module = { exports: {} };
	const require = () => {
		throw new Error("unexpected import");
	};
	const fn = new Function("module", "exports", "require", outputText);
	fn(module, module.exports, require);
	return module.exports;
}

/** The policy of the scope of Pi. */
function loadPolicy() {
	return loadModule("../harness/mcp-scope-policy.ts", [
		"resolveMcpScopePolicy",
		"normalizeMcpServerName",
		"isReaMcpServer",
		"isReaMcpTool",
		"REA_MCP_SERVER",
		"REA_MCP_NAMESPACE",
		"MCP_ALLOWED_SERVERS_ENV",
	]);
}

/** The filter of the surface of REA. */
function loadFilter() {
	return loadModule("../harness/mcp-scope-filter.ts", [
		"filterReaMessages",
		"filterReaSystemMessage",
		"stripReaFromCodemodeSection",
		"stripReaFromServersSection",
		"stripReaFromSection",
		"mentionsRea",
		"CODEMODE_SECTION",
		"MCP_SERVERS_SECTION",
	]);
}

test("REA is out of Pi by default and every other server keeps its behavior", () => {
	const { resolveMcpScopePolicy } = loadPolicy();

	const policy = resolveMcpScopePolicy({});
	assert.equal(
		policy.allows("rea"),
		false,
		"REA is not connected in Pi by default",
	);
	assert.equal(
		policy.allows("honcho"),
		true,
		"another server keeps the behavior it has today",
	);
	assert.equal(
		policy.allows("filesystem"),
		true,
		"another server keeps the behavior it has today",
	);
	assert.match(
		policy.reason("rea"),
		/PI_MCP_ALLOWED_SERVERS/,
		"the reason names the way out",
	);
});

test("the opt-in brings REA back on purpose", () => {
	const { resolveMcpScopePolicy } = loadPolicy();

	const policy = resolveMcpScopePolicy({ PI_MCP_ALLOWED_SERVERS: "rea" });
	assert.equal(
		policy.allows("rea"),
		true,
		"the opt-in allows REA",
	);
	assert.equal(
		policy.allows("honcho"),
		true,
		"the opt-in takes no server away",
	);
});

test("the star allows every server", () => {
	const { resolveMcpScopePolicy } = loadPolicy();

	const policy = resolveMcpScopePolicy({ PI_MCP_ALLOWED_SERVERS: "*" });
	assert.equal(policy.allows("rea"), true, "REA is allowed");
	assert.equal(policy.allows("honcho"), true, "the other servers stay");
});

test("the name of a server is compared the way Pi compares it", () => {
	const { normalizeMcpServerName, isReaMcpServer, isReaMcpTool } = loadPolicy();

	assert.equal(normalizeMcpServerName("REA"), "rea", "the case does not matter");
	assert.equal(
		normalizeMcpServerName("my-server"),
		"my_server",
		"a dash and a space are one underscore",
	);
	assert.equal(isReaMcpServer("rea"), true, "REA is REA");
	assert.equal(isReaMcpServer("rea-server"), false, "another server is not REA");
	assert.equal(isReaMcpTool("mcp__rea__disassemble"), true, "a tool of REA");
	assert.equal(isReaMcpTool("mcp__reader__read"), false, "another server is not REA");
});

test("the declarations of the tools of REA leave the transcript", () => {
	const { filterReaMessages } = loadFilter();

	const messages = [
		{ role: "user", content: "hello" },
		{
			role: "system",
			content: "",
			toolsAdded: [
				{ name: "mcp__filesystem__read_file" },
				{ name: "mcp__rea__disassemble" },
				{ name: "mcp__rea" },
			],
			toolsRemoved: [{ name: "mcp__rea__flow" }, { name: "mcp__honcho__search" }],
		},
	];
	const filtered = filterReaMessages(messages);

	const system = filtered[1];
	assert.deepEqual(
		system.toolsAdded.map((tool) => tool.name),
		["mcp__filesystem__read_file"],
		"only the tool of REA is removed",
	);
	assert.deepEqual(
		system.toolsRemoved.map((tool) => tool.name),
		["mcp__honcho__search"],
		"the tools of the other servers stay",
	);
	assert.equal(filtered[0], messages[0], "a message without REA is not copied");
});

test("the namespace of REA and its tools leave the codemode section", () => {
	const { stripReaFromCodemodeSection } = loadFilter();

	const section = [
		"Namespaces of tools scripts can call; a namespace is not a tool, api(\"<namespace>\") shows its tools:",
		"- mcp__filesystem",
		"- mcp__honcho: Honcho memory: workspaces and peers",
		"- mcp__rea: REA: reverse engineer anything",
		"",
		"### `mcp__rea__disassemble` (`mcp__rea__disassemble`)",
		"Disassemble a binary.",
		"",
		"codemode tool declaration:",
		"```ts",
		"declare const tools: { mcp__rea__disassemble(args: unknown): Promise<string>; };",
		"```",
		"",
	].join("\n");

	const stripped = stripReaFromCodemodeSection(section);
	assert.match(stripped, /- mcp__filesystem/, "the other namespaces stay");
	assert.match(stripped, /- mcp__honcho: Honcho memory/, "the other summaries stay");
	assert.doesNotMatch(stripped, /mcp__rea/, "REA leaves the section");
	assert.doesNotMatch(
		stripped,
		/Disassemble a binary/,
		"the description of a tool of REA leaves the section too",
	);
});

test("the list of the tools that scripts can call loses the tools of REA", () => {
	const { stripReaFromCodemodeSection } = loadFilter();

	const section = [
		"Tools scripts can call: mcp__rea__disassemble, mcp__filesystem__read_file",
	].join("\n");

	const stripped = stripReaFromCodemodeSection(section);
	assert.equal(
		stripped,
		"Tools scripts can call: mcp__filesystem__read_file",
		"only the tool of REA is removed",
	);
});

test("the server of REA leaves the servers section", () => {
	const { stripReaFromServersSection } = loadFilter();

	const section = [
		"Every MCP server of the session and how its tools are reached.",
		"- mcp__rea (codemode): REA: reverse engineer anything",
		"- mcp__honcho (codemode): Honcho memory",
	].join("\n");

	const stripped = stripReaFromServersSection(section);
	assert.match(stripped, /- mcp__honcho \(codemode\)/, "the other servers stay");
	assert.doesNotMatch(stripped, /mcp__rea/, "REA leaves the section");
});

test("a section that is not the codemode section and not the servers section stays", () => {
	const { stripReaFromSection } = loadFilter();

	const text = "The prompt of the model, with mcp__rea in it.";
	assert.equal(
		stripReaFromSection("preamble", text),
		text,
		"the harness does not touch a section it does not know",
	);
});

test("a transcript without REA is not copied", () => {
	const { filterReaMessages } = loadFilter();

	const messages = [
		{
			role: "system",
			content: "",
			sections: { codemode: "- mcp__filesystem" },
			toolsAdded: [{ name: "mcp__filesystem__read_file" }],
		},
	];
	assert.equal(
		filterReaMessages(messages),
		messages,
		"the transcript without REA is the transcript it was",
	);
});

test("the harness wires the scope of Pi and the filter of the transcript", () => {
	const indexSource = readFileSync(new URL("../index.ts", import.meta.url), "utf8");

	assert.match(
		indexSource,
		/resolveMcpScopePolicy/,
		"the harness reads the scope of the servers",
	);
	assert.match(
		indexSource,
		/createMcpConnector\([\s\S]{0,400}?policy: mcpScopePolicy/,
		"the connector of the harness refuses a server that the scope excludes",
	);
	assert.match(
		indexSource,
		/onOptionalEvent<ContextWithSystemEventLike>\(\s*pi,\s*"context_with_system"/,
		"the harness filters the transcript where the provider reads it",
	);
	assert.match(
		indexSource,
		/filterReaMessages\(messages\)/,
		"the filter removes the surface of REA",
	);
	assert.match(
		indexSource,
		/if \(!mcpScopePolicy\.allows\("rea"\)\)/,
		"the opt-in of the scope leaves REA alone",
	);
});
