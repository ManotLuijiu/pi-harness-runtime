/**
 * The room that is left for another attempt.
 *
 * A compaction that leaves too little room turns a recovery into an attempt
 * that cannot fit. The measurement of the room is therefore the gate of the
 * recovery, and the report of the wait has to name the numbers it used.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import {
	contextWaitNotice,
	formatHeadroom,
	headroomVerdict,
	measureRecoveryHeadroom,
	readPiCompactionReserveTokens,
	resolveCompactionReserveTokens,
	resolveReserveTokens,
} from "../harness/recovery-headroom.ts";

test("the usage that the provider measured after the compaction is the measurement", () => {
	const measurement = measureRecoveryHeadroom({
		contextWindow: 204800,
		postCompactionInputTokens: 198000,
		estimatedContextTokens: 120000,
		lastInputTokens: 199000,
		reserveTokens: 16384,
	});
	assert.equal(measurement.kind, "measured");
	assert.equal(measurement.usedTokens, 198000);
	assert.equal(measurement.headroomTokens, 204800 - 198000 - 16384);
	assert.equal(headroomVerdict(measurement), "insufficient");
});

test("the estimate of the context is used when no provider call followed", () => {
	const measurement = measureRecoveryHeadroom({
		contextWindow: 204800,
		estimatedContextTokens: 120000,
		lastInputTokens: 199000,
		reserveTokens: 16384,
	});
	assert.equal(measurement.kind, "estimated");
	assert.equal(measurement.usedTokens, 120000);
	assert.equal(headroomVerdict(measurement), "enough");
});

test("the last measured usage is the conservative estimate", () => {
	const measurement = measureRecoveryHeadroom({
		contextWindow: 204800,
		lastInputTokens: 199000,
		reserveTokens: 16384,
	});
	assert.equal(measurement.kind, "estimated");
	assert.equal(measurement.usedTokens, 199000);
	assert.equal(measurement.headroomTokens, 204800 - 199000 - 16384);
	assert.equal(headroomVerdict(measurement), "insufficient");
});

test("a context that nobody measured stays unknown", () => {
	const measurement = measureRecoveryHeadroom({ contextWindow: 204800 });
	assert.equal(measurement.kind, "unknown");
	assert.equal(measurement.usedTokens, undefined);
	assert.equal(headroomVerdict(measurement), "unknown");
});

test("the absence of a window stays unknown", () => {
	const measurement = measureRecoveryHeadroom({
		postCompactionInputTokens: 1000,
		reserveTokens: 16384,
	});
	assert.equal(measurement.kind, "measured");
	assert.equal(measurement.headroomTokens, undefined);
	assert.equal(
		headroomVerdict(measurement),
		"unknown",
		"a measurement without a window cannot say that the context has room",
	);
});

test("the reserve of the output is part of the room", () => {
	const withReserve = measureRecoveryHeadroom({
		contextWindow: 10000,
		postCompactionInputTokens: 5000,
		reserveTokens: 6000,
	});
	assert.equal(withReserve.headroomTokens, -1000);
	assert.equal(headroomVerdict(withReserve), "insufficient");
	const withoutReserve = measureRecoveryHeadroom({
		contextWindow: 10000,
		postCompactionInputTokens: 5000,
	});
	assert.equal(withoutReserve.headroomTokens, 5000);
	assert.equal(headroomVerdict(withoutReserve), "enough");
});

test("the report names the numbers it used", () => {
	const measurement = measureRecoveryHeadroom({
		contextWindow: 204800,
		postCompactionInputTokens: 198000,
		reserveTokens: 16384,
	});
	const text = formatHeadroom(measurement);
	assert.match(text, /-9584 tokens of headroom left/);
	assert.match(text, /198000 used/);
	assert.match(text, /16384 reserved/);
	assert.match(text, /window 204800/);
	assert.match(text, /measured/);
});

test("the notice of the wait names the reason, the room and the way out", () => {
	const measurement = measureRecoveryHeadroom({
		contextWindow: 204800,
		postCompactionInputTokens: 198000,
		reserveTokens: 16384,
	});
	const notice = contextWaitNotice(measurement);
	assert.match(
		notice,
		/^\[WAIT\] Context still too large after compaction \|/,
		"the notice says that the context is still too large",
	);
	assert.match(notice, /-9584 tokens of headroom left/);
	assert.match(notice, /the open todos and the checkpoint stay available/);
});

test("an exhausted retry of pi is reported when the headroom is unknown", () => {
	const measurement = measureRecoveryHeadroom({ contextWindow: 204800 });
	const notice = contextWaitNotice(measurement, { retryExhausted: true });
	assert.match(
		notice,
		/\[WAIT\] Context still too large after compaction \|/,
		"the notice has the same head",
	);
	assert.match(
		notice,
		/pi exhausted its retry and the headroom could not be measured/,
		"the notice says that pi is out of retries and that nobody measured the room",
	);
});

test("a reserve that the user did not set is the default of pi and not zero", () => {
	assert.equal(resolveReserveTokens(undefined, undefined, 16384), 16384);
	assert.equal(resolveReserveTokens({}, undefined, 16384), 16384);
	assert.equal(resolveReserveTokens({ reserveTokens: 9000 }, undefined, 16384), 9000);
	assert.equal(resolveReserveTokens({ reserveTokens: 0 }, undefined, 16384), 0);
	assert.equal(
		resolveReserveTokens({ reserveTokens: -1 }, undefined, 16384),
		16384,
		"a reserve that is not a number of tokens is no reserve",
	);
	assert.equal(
		headroomVerdict(
			measureRecoveryHeadroom({
				contextWindow: 204800,
				postCompactionInputTokens: 200000,
				reserveTokens: resolveReserveTokens(undefined, undefined, 16384),
			}),
		),
		"insufficient",
		"a context of 200k in a window of 204.8k has no room",
	);
});

test("the reserve of pi is the reserve of the settings that pi reads", () => {
	const agentSettings = JSON.stringify({ compaction: { reserveTokens: 9000 } });
	const projectSettings = JSON.stringify({ compaction: { reserveTokens: 30000 } });
	assert.equal(
		readPiCompactionReserveTokens({
			cwd: "/proj",
			agentDir: "/agent",
			readFile: (path) =>
				path === "/agent/settings.json"
					? agentSettings
					: path === "/proj/.pi/settings.json"
						? projectSettings
						: undefined,
		}),
		30000,
		"the settings of the project override the settings of the agent",
	);
	assert.equal(
		readPiCompactionReserveTokens({
			cwd: "/proj",
			agentDir: "/agent",
			readFile: (path) =>
				path === "/agent/settings.json"
					? agentSettings
					: path === "/proj/.pi/settings.json"
						? JSON.stringify({ compaction: { enabled: true } })
						: undefined,
		}),
		9000,
		"the settings of the agent answer when the project has no reserve of its own",
	);
	assert.equal(
		readPiCompactionReserveTokens({
			cwd: "/proj",
			agentDir: "/agent",
			readFile: () => undefined,
		}),
		undefined,
		"a file that is missing leaves the reserve unknown",
	);
	assert.equal(
		readPiCompactionReserveTokens({
			cwd: "/proj",
			agentDir: "/agent",
			readFile: () => "{broken",
		}),
		undefined,
		"a file that is broken leaves the reserve unknown",
	);
});

test("the reserve that the api publishes wins over the files", () => {
	const files = {
		"/agent/settings.json": JSON.stringify({ compaction: { reserveTokens: 9000 } }),
	};
	const read = (path) => files[path];
	assert.equal(
		resolveCompactionReserveTokens({
			published: { reserveTokens: 30000 },
			cwd: "/proj",
			agentDir: "/agent",
			defaultReserve: 16384,
			readFile: read,
		}),
		30000,
		"the api of a later pi may publish the reserve",
	);
	assert.equal(
		resolveCompactionReserveTokens({
			cwd: "/proj",
			agentDir: "/agent",
			defaultReserve: 16384,
			readFile: read,
		}),
		9000,
		"the files answer when the api publishes nothing",
	);
	assert.equal(
		resolveCompactionReserveTokens({
			published: { reserveTokens: -1 },
			cwd: "/proj",
			agentDir: "/agent",
			defaultReserve: 16384,
			readFile: read,
		}),
		9000,
		"a reserve that is not a number of tokens leaves the files to answer",
	);
	assert.equal(
		resolveCompactionReserveTokens({
			cwd: "/proj",
			agentDir: "/agent",
			defaultReserve: 16384,
			readFile: () => undefined,
		}),
		16384,
		"the default of pi answers when nobody knows the reserve",
	);
});

test("the root entry reads the reserve of pi from the files that pi reads", () => {
	const indexSource = readFileSync(new URL("../index.ts", import.meta.url), "utf8");
	assert.match(
		indexSource,
		/resolveCompactionReserveTokens\(\{\s*published,\s*cwd: ctx\.cwd,[\s\S]*?defaultReserve: DEFAULT_COMPACTION_SETTINGS\.reserveTokens,/,
		"the root entry asks the composition of the reserve with the project of the session",
	);
	assert.match(
		indexSource,
		/modelKey: ctx\.model\s*\? `\$\{ctx\.model\.provider\}\/\$\{ctx\.model\.id\}`/,
		"the reserve is resolved for the model that runs",
	);
});

test("the reserve of the model wins over the ordinary reserve, as in pi 1.11", () => {
	const override = (reserveTokens) => ({
		modelOverrides: { "minimax/M": { reserveTokens } },
	});
	const reserve = (agent, project, modelKey = "minimax/M") =>
		resolveCompactionReserveTokens({
			modelKey,
			cwd: "/proj",
			agentDir: "/agent",
			defaultReserve: 16384,
			readFile: (path) =>
				JSON.stringify({
					compaction: path.startsWith("/agent") ? agent : project,
				}),
		});
	assert.equal(reserve({ reserveTokens: 9000, ...override(60000) }), 60000);
	assert.equal(reserve({ reserveTokens: 9000, ...override(60000) }, {}, "other/M"), 9000);
	assert.equal(reserve(override(60000), override(30000)), 30000);
	assert.equal(
		reserve(override(60000), { reserveTokens: 9000 }),
		60000,
		"pi merges the files first and resolves the model afterwards",
	);
	assert.equal(resolveReserveTokens(override(0), "minimax/M", 16384), 0);
});

test("the agent directory of a tilde is the home of the user", () => {
	const home = homedir();
	const read = (path) =>
		path === join(home, ".pi", "agent", "settings.json")
			? JSON.stringify({ compaction: { reserveTokens: 9000 } })
			: undefined;
	assert.equal(
		readPiCompactionReserveTokens({
			cwd: "/proj",
			agentDir: "~/.pi/agent",
			readFile: read,
		}),
		9000,
		"the tilde of the agent directory is the home of the user, as pi expands it",
	);
});
