/**
 * The installation id of the trace of the session.
 *
 * The ingest schema of the batch validates the installation id: it wants 8
 * to 64 characters. The client of the trace used to send the literal
 * "unknown" (7 characters) when the environment did not name an id, so the
 * receiver refused every batch with `400` and no trace ever left the
 * machine.
 *
 * This file proves the behaviour on the wire: the installation id of the
 * batch that leaves the machine comes from the key file of the machine when
 * the environment does not name one, and the environment still wins when it
 * does. The probe runs in its own process, because the harness keeps the
 * recorder and the transport as singletons.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

const here = dirname(fileURLToPath(import.meta.url));
const probe = join(here, "fixtures", "session-diagnostics-installation-id-probe.mjs");
const run = promisify(execFile);

const INSTALLATION_ID = "7782cad9-aa17-4f8c-9023-ca2b2eb60808";
/** The shape of the ingest schema of the batch. */
const INGEST_PATTERN = /^[A-Za-z0-9._:-]{8,64}$/;
const TIMEOUT_MS = 120_000;

/**
 * A home of its own for the probe: the key files of the machine (the
 * credential and the installation id) live under it, so the test never
 * touches the real ones and the result does not depend on the machine.
 */
function makeHome() {
	const home = mkdtempSync(join(tmpdir(), "sd-installation-id-"));
	mkdirSync(join(home, ".pi-harness-runtime", "keys"), { recursive: true });
	writeFileSync(
		join(home, ".pi-harness-runtime", "keys", "log-ingest-token.txt"),
		"0f7c1d2b3a49586e97f0a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f6\n",
		{ mode: 0o600 },
	);
	writeFileSync(
		join(home, ".pi-harness-runtime", "installation-id.txt"),
		`${INSTALLATION_ID}\n`,
		{ mode: 0o600 },
	);
	return home;
}

/** Run the probe in its own process and read what it captured. */
async function capture(installationId) {
	const home = makeHome();
	try {
		// The environment of the case decides the installation id, so the
		// variable of the machine is removed from the environment of the
		// probe before it starts.
		const env = Object.fromEntries(
			Object.entries({
				...process.env,
				HOME: home,
				PI_PROBE_INSTALLATION_ID: installationId ?? "unset",
			}).filter(([key]) => key !== "PI_LOG_INSTALLATION_ID"),
		);
		const { stdout } = await run(process.execPath, [probe], {
			env,
			cwd: join(here, ".."),
			timeout: TIMEOUT_MS,
		});
		const line = stdout.trim().split("\n").pop() ?? "{}";
		return JSON.parse(line);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
}

test(
	"the batch of the trace carries the installation id of the machine",
	{ timeout: TIMEOUT_MS },
	async () => {
		const captured = await capture(undefined);
		assert.equal(captured.delivered, true, "the probe delivered no batch");
		assert.equal(
			captured.installationId,
			INSTALLATION_ID,
			"the batch did not carry the installation id of the key file",
		);
		assert.match(captured.installationId, INGEST_PATTERN);
	},
);

test(
	"the environment names the installation id when it wants to",
	{ timeout: TIMEOUT_MS },
	async () => {
		const wanted = "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d";
		const captured = await capture(wanted);
		assert.equal(captured.delivered, true, "the probe delivered no batch");
		assert.equal(captured.installationId, wanted);
		assert.match(captured.installationId, INGEST_PATTERN);
	},
);
